import { DOC_LIMITS, type DocContent } from "@asterra/contracts";
import { applySteps, contentToDoc, type docSchema, docToContent } from "@asterra/contracts/doc-model";

// The log of a doc: each change as steps, in one order, with checkpoints of the content. A merge needs the doc at an
// old revision, and a step cannot go back. Thus the log starts at the checkpoint before that revision and applies the
// steps after it. A sheet has no log.

type Doc = ReturnType<typeof docSchema.node>;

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

/** The JSON of a document, in the form that the object stores. */
export function docJson(doc: Doc): string {
	return JSON.stringify(docToContent(doc));
}

/** The document of a stored content. */
export function docOf(content: string): Doc {
	return contentToDoc(JSON.parse(content) as DocContent);
}

/** True for a content that one row of the object can hold. */
export function fitsRow(content: string): boolean {
	return bytesOf(content) <= DOC_LIMITS.contentBytes;
}

export interface LogChange {
	/** The content and the revision before the change. */
	base: { revision: number; content: string };
	steps: readonly unknown[];
	/** The person or agent of the change. */
	author: string;
	/** The key of a merge call, so a second call after a lost answer changes nothing. */
	request: string | null;
	at: number;
}

interface CheckpointRow extends Record<string, SqlStorageValue> {
	revision: number;
	at: number;
	content: string;
}

export class DocLog {
	private readonly sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	private exists(): boolean {
		return (
			this.sql.exec("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'log_state'").toArray()
				.length > 0
		);
	}

	private createTables(): void {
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
	}

	/** The revision and the time of the last write to `document`, or null for a document without a log. */
	state(): { revision: number; modifiedAt: number } | null {
		if (!this.exists()) return null;
		const row = this.sql
			.exec<{ revision: number; modified_at: number }>("SELECT revision, modified_at FROM log_state WHERE id = 1")
			.toArray()[0];
		return row ? { revision: row.revision, modifiedAt: row.modified_at } : null;
	}

	/** Deletes the full log. */
	clear(): void {
		if (!this.exists()) return;
		this.sql.exec("DELETE FROM changes");
		this.sql.exec("DELETE FROM checkpoints");
		this.sql.exec("DELETE FROM log_state");
	}

	/** Adds a change. Call it in the transaction that writes `document`. */
	append(change: LogChange): void {
		this.createTables();
		const { base, at } = change;
		const revision = base.revision + change.steps.length;
		if (this.needsCheckpoint(base.revision, at)) {
			this.sql.exec(
				"INSERT OR REPLACE INTO checkpoints (revision, at, content, size) VALUES (?, ?, ?, ?)",
				base.revision,
				at,
				base.content,
				bytesOf(base.content),
			);
		}
		const steps = JSON.stringify(change.steps);
		this.sql.exec(
			"INSERT INTO changes (base_revision, revision, at, author, request, steps, size) VALUES (?, ?, ?, ?, ?, ?, ?)",
			base.revision,
			revision,
			at,
			change.author,
			change.request,
			steps,
			bytesOf(steps),
		);
		this.sql.exec(
			`INSERT INTO log_state (id, revision, modified_at) VALUES (1, ?, ?)
			ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, modified_at = excluded.modified_at`,
			revision,
			at,
		);
		this.prune(at);
	}

	private needsCheckpoint(revision: number, at: number): boolean {
		const last = this.sql
			.exec<{ revision: number; at: number }>("SELECT revision, at FROM checkpoints ORDER BY revision DESC LIMIT 1")
			.toArray()[0];
		if (!last) return true;
		if (Math.floor(last.at / DAY_MS) !== Math.floor(at / DAY_MS)) return true;
		if (revision - last.revision >= LOG_LIMITS.checkpointSteps) return true;
		const { bytes } = this.sql
			.exec<{ bytes: number }>(
				"SELECT COALESCE(SUM(size), 0) AS bytes FROM changes WHERE base_revision >= ?",
				last.revision,
			)
			.one();
		return bytes >= LOG_LIMITS.checkpointBytes;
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

	/** Deletes each checkpoint with its changes that is over the limit of time or size. */
	prune(now: number): void {
		if (!this.exists()) return;
		const parts = this.parts();
		let size = parts.reduce((sum, part) => sum + part.size, 0);
		let count = 0;
		for (const part of parts) {
			if (part.last > now - LOG_LIMITS.keepMs && size <= LOG_LIMITS.bytes) break;
			size -= part.size;
			count++;
		}
		if (count === 0) return;
		const next = parts[count]?.revision ?? null;
		this.sql.exec("DELETE FROM changes WHERE ?1 IS NULL OR base_revision < ?1", next);
		this.sql.exec("DELETE FROM checkpoints WHERE ?1 IS NULL OR revision < ?1", next);
	}

	/** The time at which the oldest part of the log goes away, or null for an empty log. */
	nextPrune(): number | null {
		if (!this.exists()) return null;
		const oldest = this.parts()[0];
		return oldest ? oldest.last + LOG_LIMITS.keepMs : null;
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
