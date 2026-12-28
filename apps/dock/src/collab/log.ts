import { DOC_LIMITS, DOC_SOCKET_LIMITS, type DocContent } from "@asterra/contracts";
import { applySteps, contentToDoc, type docSchema, docToContent } from "@asterra/contracts/doc-model";

// The log of a doc: each change as steps, in one order, with checkpoints of the content. A merge needs the doc at an
// old revision, and a step cannot go back. Thus the log starts at the checkpoint before that revision and applies the
// steps after it. A sheet has no change here: it uses only the table of the clients of its sockets.
//
// The object writes the content to `document` some seconds after a change of a socket. Until then, the content is the
// row of `document` with the newer rows of the log. `log_state` tells which revision `document` has.

export type Doc = ReturnType<typeof docSchema.node>;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The limits of the log. Deleted text stays in the log, so a checkpoint and its changes go away together, 7 days after
 * the last of the changes. The changes of one checkpoint are of one day, so deleted text stays for 8 days at most.
 */
export const LOG_LIMITS = {
	keepMs: 7 * DAY_MS,
	/** The log with its checkpoints. Over it, the oldest checkpoint goes first. */
	bytes: 8 * 1024 * 1024,
	/** A checkpoint comes after this count of steps, or after this size of steps. */
	checkpointSteps: 2000,
	checkpointBytes: 1024 * 1024,
} as const;

function bytesOf(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

/** The time that an idempotency key of `docs.edit` or `versions.restore` stays. */
const EDIT_KEY_MS = DOC_LIMITS.editKeyHours * 60 * 60 * 1000;

/** The JSON of a document, in the form that the object stores. */
export function docJson(doc: Doc): string {
	return JSON.stringify(docToContent(doc));
}

/** The document of a stored content. */
export function docOf(content: string): Doc {
	return contentToDoc(JSON.parse(content) as DocContent);
}

export interface LogChange {
	/** The doc and the revision before the change. */
	base: { revision: number; doc: Doc };
	steps: readonly unknown[];
	/** The person or agent of the change, as JSON. */
	author: string;
	/** The key of a merge call, so a second call after a lost answer changes nothing. */
	request: string | null;
	/** The client of the socket that sent the change, or null for an operation. */
	clientId: string | null;
	at: number;
}

/** One change of the log. */
export interface LoggedChange {
	baseRevision: number;
	revision: number;
	at: number;
	author: string;
	clientId: string | null;
	/** The JSON of each step. */
	steps: Record<string, unknown>[];
}

/** An editor that can continue after its socket closed. */
export interface LogClient {
	resumeId: string;
	clientId: string;
	principalId: string;
	/** The drive and the item at the last open. */
	spaceId: string;
	itemId: string;
	/** The revision of the first `hello`. The client never gets a change from before it: the text can be secret. */
	firstRevision: number;
}

const RESUME_MS = DOC_SOCKET_LIMITS.resumeHours * 60 * 60 * 1000;

interface CheckpointRow extends Record<string, SqlStorageValue> {
	revision: number;
	at: number;
	content: string;
}

interface ChangeRow extends Record<string, SqlStorageValue> {
	base_revision: number;
	revision: number;
	at: number;
	author: string;
	client_id: string | null;
	steps: string;
}

interface ClientRow extends Record<string, SqlStorageValue> {
	resume_id: string;
	client_id: string;
	principal_id: string;
	space_id: string;
	item_id: string;
	first_revision: number;
}

function toClient(row: ClientRow): LogClient {
	return {
		resumeId: row.resume_id,
		clientId: row.client_id,
		principalId: row.principal_id,
		spaceId: row.space_id,
		itemId: row.item_id,
		firstRevision: row.first_revision,
	};
}

/** The changes of an editor after its last audit line. */
export interface EditCount {
	principalId: string;
	/** The fields of the audit line, as JSON. */
	line: string;
	/** The time of the last line. */
	lineAt: number;
	changes: number;
}

export class DocLog {
	private readonly sql: SqlStorage;
	/** True after this instance made the tables, so a change does not look at them again. */
	private ready = false;
	/** The size of the changes after the checkpoint at `revision`, so a change does not read them all again. */
	private tail: { revision: number; bytes: number } | null = null;
	/** True when a checkpoint came after the last look at the limits. */
	private grown = false;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	private exists(): boolean {
		return (
			this.sql.exec("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'log_state'").toArray()
				.length > 0
		);
	}

	/** Forgets what the instance knows about the tables, after a restore or a delete replaced them. */
	reset(): void {
		this.ready = false;
		this.tail = null;
		this.grown = false;
	}

	private createTables(): void {
		if (this.ready && this.exists()) return;
		// One row for each change. `revision` is the revision after its last step.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS changes (
				base_revision INTEGER PRIMARY KEY,
				revision INTEGER NOT NULL,
				at INTEGER NOT NULL,
				author TEXT NOT NULL,
				request TEXT,
				steps TEXT NOT NULL,
				size INTEGER NOT NULL
			)`,
		);
		// A doc from the first release of the log has the table without this column.
		const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(changes)").toArray();
		if (!columns.some((column) => column.name === "client_id")) {
			this.sql.exec("ALTER TABLE changes ADD COLUMN client_id TEXT");
		}
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS checkpoints (
				revision INTEGER PRIMARY KEY,
				at INTEGER NOT NULL,
				content TEXT NOT NULL,
				size INTEGER NOT NULL
			)`,
		);
		// The last write of the log to `document`. An older release writes `document` and does not know the log.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS log_state (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				revision INTEGER NOT NULL,
				modified_at INTEGER NOT NULL
			)`,
		);
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS clients (
				resume_id TEXT PRIMARY KEY,
				client_id TEXT NOT NULL,
				principal_id TEXT NOT NULL,
				space_id TEXT NOT NULL,
				item_id TEXT NOT NULL,
				first_revision INTEGER NOT NULL,
				seen_at INTEGER NOT NULL
			) WITHOUT ROWID`,
		);
		// The audit line of an editor comes one time in some minutes. The count of its changes waits here.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS edit_counts (
				principal_id TEXT PRIMARY KEY,
				line TEXT NOT NULL,
				line_at INTEGER NOT NULL,
				changes INTEGER NOT NULL
			) WITHOUT ROWID`,
		);
		// The idempotency keys of `docs.edit` and `versions.restore`, each with the principal that used it, and the hash of
		// its request.
		this.sql.exec(
			"CREATE TABLE IF NOT EXISTS edit_keys (key TEXT PRIMARY KEY, hash TEXT NOT NULL, at INTEGER NOT NULL)",
		);
		this.ready = true;
	}

	/** The revision and the time of the last write to `document`, or null for a document without a log. */
	state(): { revision: number; modifiedAt: number } | null {
		if (!this.exists()) return null;
		const row = this.sql
			.exec<{ revision: number; modified_at: number }>("SELECT revision, modified_at FROM log_state WHERE id = 1")
			.toArray()[0];
		return row ? { revision: row.revision, modifiedAt: row.modified_at } : null;
	}

	/**
	 * Deletes the full log. Also the clients: an older release wrote the doc, so no client can continue with the steps
	 * that it has.
	 */
	clear(): void {
		if (!this.exists()) return;
		this.createTables();
		for (const table of ["changes", "checkpoints", "log_state", "clients"]) this.sql.exec(`DELETE FROM ${table}`);
		this.tail = null;
	}

	/** Adds a change. `document` can have an older revision until the next `written`. */
	append(change: LogChange): void {
		this.createTables();
		const { base, at } = change;
		if (this.needsCheckpoint(base.revision, at)) {
			const content = docJson(base.doc);
			const size = bytesOf(content);
			this.sql.exec(
				"INSERT OR REPLACE INTO checkpoints (revision, at, content, size) VALUES (?, ?, ?, ?)",
				base.revision,
				at,
				content,
				size,
			);
			this.tail = { revision: base.revision, bytes: 0 };
			this.grown = true;
		}
		const steps = JSON.stringify(change.steps);
		const size = bytesOf(steps);
		this.sql.exec(
			`INSERT INTO changes (base_revision, revision, at, author, request, client_id, steps, size)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			base.revision,
			base.revision + change.steps.length,
			at,
			change.author,
			change.request,
			change.clientId,
			steps,
			size,
		);
		if (this.tail) this.tail.bytes += size;
	}

	/** Records that `document` has this revision. Call it in the transaction that writes `document`. */
	written(revision: number, at: number): void {
		this.createTables();
		this.sql.exec(
			`INSERT INTO log_state (id, revision, modified_at) VALUES (1, ?, ?)
			ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, modified_at = excluded.modified_at`,
			revision,
			at,
		);
		// A new checkpoint is the only thing that can bring the log over its size.
		if (this.grown) this.prune(at);
	}

	private needsCheckpoint(revision: number, at: number): boolean {
		const last = this.sql
			.exec<{ revision: number; at: number }>("SELECT revision, at FROM checkpoints ORDER BY revision DESC LIMIT 1")
			.toArray()[0];
		if (!last) return true;
		if (Math.floor(last.at / DAY_MS) !== Math.floor(at / DAY_MS)) return true;
		if (revision - last.revision >= LOG_LIMITS.checkpointSteps) return true;
		if (this.tail?.revision !== last.revision) {
			const { bytes } = this.sql
				.exec<{ bytes: number }>(
					"SELECT COALESCE(SUM(size), 0) AS bytes FROM changes WHERE base_revision >= ?",
					last.revision,
				)
				.one();
			this.tail = { revision: last.revision, bytes };
		}
		return this.tail.bytes >= LOG_LIMITS.checkpointBytes;
	}

	/** The checkpoints, oldest first, with the time of the last change and the size of each one with its changes. */
	private parts(): { revision: number; last: number; size: number }[] {
		return this.sql
			.exec<{ revision: number; last: number; size: number }>(
				`SELECT p.revision, COALESCE(MAX(c.at), p.at) AS last, p.size + COALESCE(SUM(c.size), 0) AS size
				FROM (SELECT revision, at, size, LEAD(revision) OVER (ORDER BY revision) AS next FROM checkpoints) p
				LEFT JOIN changes c ON c.base_revision >= p.revision AND (p.next IS NULL OR c.base_revision < p.next)
				GROUP BY p.revision ORDER BY p.revision`,
			)
			.toArray();
	}

	/**
	 * Deletes each checkpoint with its changes that is over the limit of time or size. A change that `document` does not
	 * have stays. Also deletes the clients that did not come back in time.
	 */
	prune(now: number): void {
		if (!this.exists()) return;
		this.createTables();
		// A doc that nobody wrote also has clients.
		this.sql.exec("DELETE FROM clients WHERE seen_at <= ?", now - RESUME_MS);
		const written = this.state()?.revision;
		if (written === undefined) return;
		this.grown = false;
		const parts = this.parts();
		let size = parts.reduce((sum, part) => sum + part.size, 0);
		let count = 0;
		for (const part of parts) {
			if (part.last > now - LOG_LIMITS.keepMs && size <= LOG_LIMITS.bytes) break;
			if ((parts[count + 1]?.revision ?? this.newest() ?? 0) > written) break;
			size -= part.size;
			count++;
		}
		if (count === 0) return;
		this.tail = null;
		const next = parts[count]?.revision ?? null;
		this.sql.exec("DELETE FROM changes WHERE ?1 IS NULL OR base_revision < ?1", next);
		this.sql.exec("DELETE FROM checkpoints WHERE ?1 IS NULL OR revision < ?1", next);
	}

	/** The time of the next `prune` that has work, or null for an empty log. The time can be too early. */
	nextPrune(): number | null {
		if (!this.exists()) return null;
		this.createTables();
		const { part, client } = this.sql
			.exec<{ part: number | null; client: number | null }>(
				`SELECT (SELECT MAX(at) FROM (
						SELECT at FROM changes WHERE base_revision < COALESCE(
							(SELECT revision FROM checkpoints ORDER BY revision LIMIT 1 OFFSET 1), 9007199254740991)
						ORDER BY base_revision DESC LIMIT 1)) AS part,
					(SELECT MIN(seen_at) FROM clients) AS client`,
			)
			.one();
		const times = [part === null ? null : part + LOG_LIMITS.keepMs, client === null ? null : client + RESUME_MS];
		const next = Math.min(...times.filter((time): time is number => time !== null));
		return Number.isFinite(next) ? next : null;
	}

	/** The revision after the last change of the log, or null for an empty log. */
	newest(): number | null {
		if (!this.exists()) return null;
		const row = this.sql
			.exec<{ revision: number }>("SELECT revision FROM changes ORDER BY base_revision DESC LIMIT 1")
			.toArray()[0];
		return row?.revision ?? null;
	}

	/**
	 * The changes after `revision`, oldest first. Null when the log does not have all of them, when `revision` is in the
	 * middle of a change, or when the steps have more than `maxBytes`.
	 */
	since(revision: number, maxBytes = Number.POSITIVE_INFINITY): LoggedChange[] | null {
		if (!this.exists()) return null;
		this.createTables();
		const { bytes } = this.sql
			.exec<{ bytes: number }>("SELECT COALESCE(SUM(size), 0) AS bytes FROM changes WHERE base_revision >= ?", revision)
			.one();
		if (bytes > maxBytes) return null;
		const changes: LoggedChange[] = [];
		let at = revision;
		for (const row of this.sql.exec<ChangeRow>(
			`SELECT base_revision, revision, at, author, client_id, steps FROM changes WHERE base_revision >= ?
			ORDER BY base_revision`,
			revision,
		)) {
			if (row.base_revision !== at) return null;
			at = row.revision;
			changes.push({
				baseRevision: row.base_revision,
				revision: row.revision,
				at: row.at,
				author: row.author,
				clientId: row.client_id,
				steps: JSON.parse(row.steps) as Record<string, unknown>[],
			});
		}
		return changes;
	}

	// --- Clients ----------------------------------------------------------------------------------

	/** The client of a resume id, or null when the id is not known or is too old. */
	client(resumeId: string, now: number): LogClient | null {
		if (!this.exists()) return null;
		this.createTables();
		const row = this.sql
			.exec<ClientRow>("SELECT * FROM clients WHERE resume_id = ? AND seen_at > ?", resumeId, now - RESUME_MS)
			.toArray()[0];
		return row ? toClient(row) : null;
	}

	/** Stores a client, or the new time and drive of a client that came back. */
	putClient(client: LogClient, now: number): void {
		this.createTables();
		this.sql.exec(
			`INSERT INTO clients (resume_id, client_id, principal_id, space_id, item_id, first_revision, seen_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (resume_id) DO UPDATE SET space_id = excluded.space_id, seen_at = excluded.seen_at`,
			client.resumeId,
			client.clientId,
			client.principalId,
			client.spaceId,
			client.itemId,
			client.firstRevision,
			now,
		);
	}

	/** Deletes the clients of a principal that lost its access. A later access starts with the content of that time. */
	dropClients(principalId: string): void {
		if (!this.exists()) return;
		this.createTables();
		this.sql.exec("DELETE FROM clients WHERE principal_id = ?", principalId);
	}

	/** Deletes each client that is not in the list. */
	keepClients(clientIds: readonly string[]): void {
		if (!this.exists()) return;
		this.createTables();
		this.sql.exec(
			"DELETE FROM clients WHERE client_id NOT IN (SELECT value FROM json_each(?))",
			JSON.stringify(clientIds),
		);
	}

	/** The client that made a change, or a different one that has the doc open: its drive and its item. */
	clientOfDoc(clientId: string | null): LogClient | null {
		if (!this.exists()) return null;
		this.createTables();
		const row = this.sql
			.exec<ClientRow>("SELECT * FROM clients ORDER BY client_id IS ? DESC, seen_at DESC LIMIT 1", clientId)
			.toArray()[0];
		return row ? toClient(row) : null;
	}

	// --- The counts for the audit -----------------------------------------------------------------

	/** The counts of the editors whose audit line waits, or whose last line is not old. */
	editCounts(): EditCount[] {
		if (!this.exists()) return [];
		this.createTables();
		return this.sql
			.exec<{ principal_id: string; line: string; line_at: number; changes: number }>("SELECT * FROM edit_counts")
			.toArray()
			.map((row) => ({ principalId: row.principal_id, line: row.line, lineAt: row.line_at, changes: row.changes }));
	}

	putEditCount(count: EditCount): void {
		this.createTables();
		this.sql.exec(
			`INSERT INTO edit_counts (principal_id, line, line_at, changes) VALUES (?, ?, ?, ?)
			ON CONFLICT (principal_id) DO UPDATE SET line = excluded.line, line_at = excluded.line_at,
				changes = excluded.changes`,
			count.principalId,
			count.line,
			count.lineAt,
			count.changes,
		);
	}

	dropEditCount(principalId: string): void {
		if (this.exists()) this.sql.exec("DELETE FROM edit_counts WHERE principal_id = ?", principalId);
	}

	/** True when a call with this key changed the doc after `revision`. */
	has(request: string, revision: number): boolean {
		return (
			this.exists() &&
			this.sql
				.exec("SELECT 1 AS found FROM changes WHERE request = ? AND base_revision >= ?", request, revision)
				.toArray().length > 0
		);
	}

	/** The hash of the request of an idempotency key that a call used in the last 24 hours, or null for a new key. */
	editHash(key: string, now: number): string | null {
		if (!this.exists()) return null;
		this.createTables();
		return (
			this.sql
				.exec<{ hash: string }>("SELECT hash FROM edit_keys WHERE key = ? AND at > ?", key, now - EDIT_KEY_MS)
				.toArray()[0]?.hash ?? null
		);
	}

	/** Records an idempotency key. Call it in the transaction of the change. */
	putEditKey(key: string, hash: string, now: number): void {
		this.createTables();
		this.sql.exec("DELETE FROM edit_keys WHERE at <= ?", now - EDIT_KEY_MS);
		this.sql.exec("INSERT OR REPLACE INTO edit_keys (key, hash, at) VALUES (?, ?, ?)", key, hash, now);
	}

	/** The doc at an old revision, or null when the log does not have that revision. */
	docAt(revision: number): Doc | null {
		if (!this.exists()) return null;
		const start = this.sql
			.exec<CheckpointRow>(
				"SELECT revision, at, content FROM checkpoints WHERE revision <= ? ORDER BY revision DESC LIMIT 1",
				revision,
			)
			.toArray()[0];
		if (!start) return null;
		let doc = docOf(start.content);
		let at = start.revision;
		const rows = this.sql.exec<{ base_revision: number; revision: number; steps: string }>(
			"SELECT base_revision, revision, steps FROM changes WHERE base_revision >= ? AND revision <= ? ORDER BY base_revision",
			start.revision,
			revision,
		);
		for (const row of rows) {
			if (row.base_revision !== at) return null;
			doc = applySteps(doc, JSON.parse(row.steps) as unknown[]);
			at = row.revision;
		}
		// A revision in the middle of a change: no read returned it.
		return at === revision ? doc : null;
	}
}
