import { DurableObject } from "cloudflare:workers";
import { DOC_LIMITS } from "@asterra/contracts";
import { docText, docToContent, EMPTY_DOC, imageNodes, mergeDocs, stepsBetween } from "@asterra/contracts/doc-model";
import {
	type BackupRpcRefusal,
	type BackupTables,
	type ExportInput,
	type ExportPage,
	exportDurableObject,
	log,
	type RestoreResult,
	type RestoreStep,
	rebuildHold,
	restoreDurableObject,
	SKIP_OUTBOX,
	sha256Hex,
	type TableRule,
} from "../platform/index.ts";
import { DocLog, docJson, docOf, fitsRow } from "./log.ts";

/** An expected failure, returned instead of thrown, because RPC does not keep error classes. */
export type DocumentRefusal = {
	error: { code: "conflict" | "invalid" | "unavailable" | "payload_too_large"; message: string };
};

/**
 * The time that an attachment stays after the content stopped to use it. In that time, an undo in an
 * editor can bring it back. The contracts tell callers the same time (24 hours).
 */
export const ATTACHMENT_KEEP_MS = 24 * 60 * 60 * 1000;

/** The R2 key of an attachment of a document. The item id is in it, so a move between drives changes no key. */
export function attachmentKey(itemId: string, attachmentId: string): string {
	return `document/${itemId}/${attachmentId}`;
}

/** A file that belongs to a document, for example an image of a doc. The bytes are in R2. */
export interface AttachmentRecord {
	id: string;
	blobKey: string;
	size: number;
	/** What the owning module knows about the file: JSON text. The object does not read it. */
	meta: string;
	createdAt: number;
	/** The time from which the content does not use the attachment, or null while the content uses it. */
	unusedSince: number | null;
}

export interface AttachmentInput {
	id: string;
	/** The R2 object. The caller wrote it before this call. */
	blobKey: string;
	size: number;
	meta: string;
	/** True for an attachment that the content uses now, for example in a copy of a document. */
	used: boolean;
	/** The most attachments that the document can hold. */
	limit: number;
}

/** The person or agent of a change, with the name at that time. */
export interface DocumentAuthor {
	principal_id: string;
	kind: "human" | "agent";
	display_name: string;
}

export interface DocumentState {
	/** 0 for a document that nobody wrote. A change of a sheet adds 1. A change of a doc adds the count of its steps. */
	revision: number;
	/** The content as JSON text. The object reads the content of a doc, and not the content of a sheet. */
	content: string;
	/** The text of the content, for the search index of Drive. */
	text: string;
}

/** A write of the content of a sheet. */
export interface DocumentWrite {
	/** The drive and the item of this document. The object tells that drive about each change. */
	spaceId: string;
	itemId: string;
	content: string;
	text: string;
	/** The revision that the writer read, or null to replace the content in each case. */
	baseRevision: number | null;
	author: DocumentAuthor;
}

/** A write of the content of a doc. The write is refused when the doc does not hold an image of the content. */
export interface DocWrite {
	spaceId: string;
	itemId: string;
	/** The JSON of a `DocContent` that the caller checked. */
	content: string;
	/** The revision that the writer read, or null to replace the content in each case. */
	baseRevision: number | null;
	author: DocumentAuthor;
	/**
	 * What to do when the doc changed after `baseRevision`: null refuses the write. The other values merge the two
	 * changes, and name the form in which the writer read the doc and wrote the content.
	 */
	merge: "content" | "markdown" | null;
}

export interface DocumentWriteResult {
	revision: number;
	/** False when the content was the same, so nothing changed. */
	changed: boolean;
	modifiedAt: number;
	/** The bytes of the content, as UTF-8. */
	size: number;
	/** The text for the search index. */
	text: string;
}

export interface DocWriteResult extends DocumentWriteResult {
	/** The content of the doc, when it is different from the content of the writer. Null when the two are the same. */
	mergedContent: string | null;
}

interface PendingRow extends Record<string, SqlStorageValue> {
	payload: string;
	attempts: number;
}

interface AttachmentRow extends Record<string, SqlStorageValue> {
	id: string;
	blob_key: string;
	size: number;
	meta: string;
	created_at: number;
	unused_since: number | null;
}

function toAttachment(row: AttachmentRow): AttachmentRecord {
	return {
		id: row.id,
		blobKey: row.blob_key,
		size: row.size,
		meta: row.meta,
		createdAt: row.created_at,
		unusedSince: row.unused_since,
	};
}

/** The keys of one R2 delete call. */
const DELETE_BATCH = 1000;

/** The time before the next attempt to delete bytes from R2, after a failure. */
const SWEEP_RETRY_MS = 5 * 60 * 1000;

const NOTIFY_MAX_ATTEMPTS = 8;

/** The most blocks that the message of a merge conflict names. */
const CONFLICT_BLOCKS = 20;

function changedSince(revision: number, base: number): DocumentRefusal {
	return {
		error: {
			code: "conflict",
			message: `The content changed: it is at revision ${revision}, not ${base}. Read it again, then make the change again.`,
		},
	};
}

function backoff(attempts: number): number {
	return Math.min(60_000 * 2 ** (attempts - 1), 60 * 60 * 1000);
}

const SKIP_LOG: TableRule = { skip: "the log of recent changes: a restored doc starts a new log" };

/**
 * The backup rule of each table of a doc or a sheet. A backup copies the content and the images. It leaves out the
 * message to the drive that waits: the restore of the drive puts the size and the revision of the item back.
 */
export const DOCUMENT_BACKUP_TABLES: BackupTables = {
	document: "copy",
	attachments: "copy",
	attachment_deletes: "copy",
	pending: SKIP_OUTBOX,
	changes: SKIP_LOG,
	checkpoints: SKIP_LOG,
	log_state: SKIP_LOG,
};

/**
 * The content of one doc or one sheet, keyed by the id of its Drive item. This first layer holds the
 * current content and a revision counter. It has no caller checks: the Worker asks the drive of the
 * item first. After each change, the object tells that drive the new revision, the time, the author
 * and the text for the search index. The message stays in the object until the drive has it, and the
 * alarm sends it again after a failure.
 *
 * A document can hold attachments, for example the images of a doc. The Worker writes the bytes to R2,
 * then records the attachment here. Each write of the content names the attachments that it uses. The
 * alarm deletes an attachment that the content did not use for `ATTACHMENT_KEEP_MS`.
 *
 * An object that nobody wrote has no tables, and `destroy()` deletes all storage. Such an object costs
 * nothing.
 */
export class DocumentDO extends DurableObject<Env> {
	private readonly sql: SqlStorage;
	private readonly docLog: DocLog;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.docLog = new DocLog(ctx.storage.sql);
	}

	/** One page of the export of this doc or sheet (`backups.export_object`). */
	async backupExport(input: ExportInput): Promise<ExportPage | BackupRpcRefusal> {
		return await exportDurableObject(this.sql, DOCUMENT_BACKUP_TABLES, input);
	}

	/**
	 * One step of a restore of this doc or sheet (`backups.restore_*`). The tables have no schema version: each write
	 * makes a table that is not there, so a snapshot of an older release needs no migration.
	 */
	async backupRestore(step: RestoreStep): Promise<RestoreResult | BackupRpcRefusal> {
		const prior = this.hasTables() ? (this.read()?.revision ?? 0) : 0;
		return await restoreDurableObject(this.ctx, step, 0, {
			// The revision moves past each value that a writer read, so a writer with an old revision cannot write.
			quiesce: () => {
				if (this.hasTables()) this.sql.exec("UPDATE document SET revision = MAX(revision, ?) + 1 WHERE id = 1", prior);
			},
			// The snapshot can hold unused attachments and deletes that wait, so the sweep gets its alarm.
			afterCommit: () => this.scheduleCleanup(Date.now()),
		});
	}

	private hasTable(name: string): boolean {
		return (
			this.sql.exec("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0
		);
	}

	private hasTables(): boolean {
		return this.hasTable("document");
	}

	private createTables(): void {
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS document (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				revision INTEGER NOT NULL,
				content TEXT NOT NULL,
				text TEXT NOT NULL,
				modified_at INTEGER NOT NULL
			)`,
		);
		// The message for the drive of the item. A new change replaces a message that waits.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS pending (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				payload TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0
			)`,
		);
		// An object from before the attachments has the two tables above only, so each change makes these.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS attachments (
				id TEXT PRIMARY KEY,
				blob_key TEXT NOT NULL,
				size INTEGER NOT NULL,
				meta TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				unused_since INTEGER
			)`,
		);
		// The R2 keys of deleted attachments. A key stays here until R2 does not have its object.
		this.sql.exec("CREATE TABLE IF NOT EXISTS attachment_deletes (blob_key TEXT PRIMARY KEY)");
	}

	/** The current content, or null for a document that nobody wrote. */
	read(): DocumentState | null {
		if (!this.hasTables()) return null;
		const row = this.sql
			.exec<{ revision: number; content: string; text: string; modified_at: number }>(
				"SELECT revision, content, text, modified_at FROM document WHERE id = 1",
			)
			.toArray()[0];
		if (!row) return null;
		const state = { revision: row.revision, content: row.content, text: row.text };
		const logged = this.docLog.state();
		if (logged === null || (logged.revision === row.revision && logged.modifiedAt === row.modified_at)) return state;
		// An older release wrote the content and did not write the log. The content of `document` is the newest. The new
		// revision is higher than each revision that a reader has, so no revision has two different contents.
		state.revision = Math.max(row.revision, logged.revision) + 1;
		this.ctx.storage.transactionSync(() => {
			this.docLog.clear();
			this.sql.exec("UPDATE document SET revision = ? WHERE id = 1", state.revision);
		});
		return state;
	}

	/** The result of a write that changed nothing. */
	private unchanged(current: DocumentState | null): DocumentWriteResult {
		if (current === null) return { revision: 0, changed: false, modifiedAt: Date.now(), size: 0, text: "" };
		const { modified_at: modifiedAt } = this.sql
			.exec<{ modified_at: number }>("SELECT modified_at FROM document WHERE id = 1")
			.one();
		const size = new TextEncoder().encode(current.content).byteLength;
		return { revision: current.revision, changed: false, modifiedAt, size, text: current.text };
	}

	/**
	 * Replaces the content of a sheet. With `baseRevision`, the write is refused when the document is at a
	 * different revision, so two writers cannot lose the change of each other.
	 */
	async write(input: DocumentWrite): Promise<DocumentWriteResult | DocumentRefusal> {
		const current = this.read();
		const revision = current?.revision ?? 0;
		if (input.baseRevision !== null && input.baseRevision !== revision)
			return changedSince(revision, input.baseRevision);
		if (current && current.content === input.content) return this.unchanged(current);
		return await this.store(input, { revision: revision + 1, content: input.content, text: input.text });
	}

	/**
	 * Writes the content of a doc. The object compares the new content with the old one and stores the difference as
	 * steps in the log. With `merge`, a write from an old revision goes on the changes of the others, when no block has
	 * two different changes.
	 */
	async writeDoc(input: DocWrite): Promise<DocWriteResult | DocumentRefusal> {
		const { baseRevision, merge, author } = input;
		// The key comes before the read of the content: no other write can run between that read and the store.
		const request =
			merge === null
				? null
				: await sha256Hex(JSON.stringify([author.principal_id, baseRevision, merge, input.content]));
		const current = this.read();
		const revision = current?.revision ?? 0;
		const before = current?.content ?? JSON.stringify(EMPTY_DOC);
		const currentDoc = docOf(before);
		const target = docOf(input.content);
		let next = target;
		if (merge === null || baseRevision === null) {
			if (baseRevision !== null && baseRevision !== revision) return changedSince(revision, baseRevision);
		} else if (request !== null && this.docLog.has(request, baseRevision)) {
			// The answer of the first call did not arrive. Its change is in the doc.
			next = currentDoc;
		} else {
			const base = baseRevision === revision ? currentDoc : this.docLog.docAt(baseRevision);
			if (base === null) {
				return {
					error: {
						code: "conflict",
						message: `The doc cannot merge a change from revision ${baseRevision}: it does not keep that revision. The doc is at revision ${revision}. Read it again, then make the change again.`,
					},
				};
			}
			const merged = mergeDocs(base, currentDoc, target, { markdown: merge === "markdown" });
			if (merged.conflicts) {
				const blocks = merged.conflicts.slice(0, CONFLICT_BLOCKS).join(", ");
				const more = merged.conflicts.length > CONFLICT_BLOCKS ? " and more" : "";
				return {
					error: {
						code: "conflict",
						message: `Somebody changed the same blocks after revision ${baseRevision}: ${blocks}${more}. The number of a block is its index in content.content at revision ${baseRevision}, from 0. The doc is at revision ${revision}. Read it again, then make the change again.`,
					},
				};
			}
			next = merged.doc;
		}
		const content = docJson(next);
		const mergedContent = next === target || next.eq(target) ? null : content;
		const steps = stepsBetween(currentDoc, next);
		if (steps.length === 0) return { ...this.unchanged(current), mergedContent };
		if (!fitsRow(content)) {
			return {
				error: {
					code: "payload_too_large",
					message: `The content of a doc can be at most ${DOC_LIMITS.contentBytes} bytes.`,
				},
			};
		}
		const tree = docToContent(next);
		const used = [...new Set(imageNodes(tree).map((node) => node.attrs.id))];
		const held = new Set(this.attachments().map((attachment) => attachment.id));
		const missing = used.filter((id) => !held.has(id));
		if (missing.length > 0) {
			return {
				error: {
					code: "invalid",
					message: `The document does not hold the attachment ${missing.slice(0, 5).join(", ")}.`,
				},
			};
		}
		const result = await this.store(
			input,
			{ revision: revision + steps.length, content, text: docText(tree) },
			(modifiedAt) => {
				this.docLog.append({
					// The form that the steps apply to, also when an earlier release stored a different form.
					base: { revision, content: docJson(currentDoc) },
					steps,
					author: JSON.stringify(author),
					request,
					at: modifiedAt,
				});
				const ids = JSON.stringify(used);
				this.sql.exec(
					"UPDATE attachments SET unused_since = NULL WHERE unused_since IS NOT NULL AND id IN (SELECT value FROM json_each(?))",
					ids,
				);
				this.sql.exec(
					"UPDATE attachments SET unused_since = ? WHERE unused_since IS NULL AND id NOT IN (SELECT value FROM json_each(?))",
					modifiedAt,
					ids,
				);
			},
		);
		return { ...result, mergedContent };
	}

	/** Stores new content and the message for the drive, in one transaction with the work of `also`. */
	private async store(
		writer: { spaceId: string; itemId: string; author: DocumentAuthor },
		next: DocumentState,
		also?: (modifiedAt: number) => void,
	): Promise<DocumentWriteResult> {
		const { revision, content, text } = next;
		const size = new TextEncoder().encode(content).byteLength;
		const modifiedAt = Date.now();
		this.ctx.storage.transactionSync(() => {
			this.createTables();
			this.sql.exec(
				`INSERT INTO document (id, revision, content, text, modified_at) VALUES (1, ?, ?, ?, ?)
				ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, content = excluded.content,
					text = excluded.text, modified_at = excluded.modified_at`,
				revision,
				content,
				text,
				modifiedAt,
			);
			this.sql.exec(
				`INSERT INTO pending (id, payload, attempts) VALUES (1, ?, 0)
				ON CONFLICT (id) DO UPDATE SET payload = excluded.payload, attempts = 0`,
				JSON.stringify({
					spaceId: writer.spaceId,
					itemId: writer.itemId,
					revision,
					modifiedAt,
					modifiedBy: writer.author,
					size,
					text,
				}),
			);
			also?.(modifiedAt);
		});
		// The alarm tells the drive now. After that, it sets the time of the next cleanup.
		await this.ctx.storage.setAlarm(Date.now());
		return { revision, changed: true, modifiedAt, size, text };
	}

	/**
	 * The content and the attachments at one moment. Two calls can have a write between them: the
	 * content of the first call can then name an attachment that the second call shows as not in use.
	 */
	snapshot(): { state: DocumentState | null; attachments: AttachmentRecord[] } {
		return { state: this.read(), attachments: this.attachments() };
	}

	/** The attachments of the document, oldest first. */
	attachments(): AttachmentRecord[] {
		if (!this.hasTable("attachments")) return [];
		return this.sql
			.exec<AttachmentRow>("SELECT * FROM attachments ORDER BY created_at, id")
			.toArray()
			.map(toAttachment);
	}

	/** One attachment, or null when the document does not hold it. */
	attachment(id: string): AttachmentRecord | null {
		if (!this.hasTable("attachments")) return null;
		const row = this.sql.exec<AttachmentRow>("SELECT * FROM attachments WHERE id = ?", id).toArray()[0];
		return row ? toAttachment(row) : null;
	}

	/**
	 * Records an attachment whose bytes the caller wrote to R2. A second call with an id that the
	 * document holds changes nothing and returns the first attachment, so a retry of a copy is safe.
	 * After a refusal, the caller deletes the R2 object when its key is new.
	 */
	async addAttachment(input: AttachmentInput): Promise<AttachmentRecord | DocumentRefusal> {
		this.createTables();
		const existing = this.attachment(input.id);
		if (existing) return existing;
		// The delete of this key from R2 is in progress, and it can end after the write of the caller.
		if (this.sql.exec("SELECT 1 AS found FROM attachment_deletes WHERE blob_key = ?", input.blobKey).toArray().length) {
			return {
				error: { code: "unavailable", message: "The document deletes this attachment now. Try again later." },
			};
		}
		const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM attachments").one().n;
		if (count >= input.limit) {
			return {
				error: { code: "invalid", message: `The document can hold at most ${input.limit} attachments.` },
			};
		}
		const now = Date.now();
		this.sql.exec(
			"INSERT INTO attachments (id, blob_key, size, meta, created_at, unused_since) VALUES (?, ?, ?, ?, ?, ?)",
			input.id,
			input.blobKey,
			input.size,
			input.meta,
			now,
			input.used ? null : now,
		);
		await this.scheduleCleanup();
		return this.attachment(input.id) as AttachmentRecord;
	}

	/**
	 * Deletes the document and the bytes of its attachments. The drive calls this after its item is
	 * deleted permanently. A failed R2 delete throws, and the outbox of the drive calls again.
	 */
	async destroy(): Promise<void> {
		if (this.hasTable("attachments")) {
			const keys = this.sql
				.exec<{ blob_key: string }>(
					"SELECT blob_key FROM attachments UNION SELECT blob_key FROM attachment_deletes ORDER BY blob_key",
				)
				.toArray()
				.map((row) => row.blob_key);
			for (let start = 0; start < keys.length; start += DELETE_BATCH) {
				await this.env.BLOBS.delete(keys.slice(start, start + DELETE_BATCH));
			}
		}
		// A caller writes the bytes before it records the attachment. When it stopped between the two,
		// R2 has an object without a row, also for a document without tables. Each key of a document has
		// one prefix, so a list finds it. The name of the object is the id of the item.
		const name = this.ctx.id.name;
		for (let cursor: string | undefined; name; ) {
			const listed = await this.env.BLOBS.list({
				prefix: attachmentKey(name, ""),
				limit: DELETE_BATCH,
				...(cursor ? { cursor } : {}),
			});
			if (listed.objects.length > 0) await this.env.BLOBS.delete(listed.objects.map((object) => object.key));
			if (!listed.truncated) break;
			cursor = listed.cursor;
		}
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	/**
	 * Sets the alarm for the next delete of attachments or of old changes in the log, when no earlier alarm waits. An
	 * earlier alarm (a message for the drive) calls this again after its work.
	 */
	private async scheduleCleanup(retryAt: number | null = null): Promise<void> {
		if (!this.hasTable("attachments")) return;
		const oldest = this.sql
			.exec<{ at: number | null }>("SELECT MIN(unused_since) AS at FROM attachments WHERE unused_since IS NOT NULL")
			.one().at;
		const waits = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM attachment_deletes").one().n > 0;
		const times = [
			oldest === null ? null : oldest + ATTACHMENT_KEEP_MS,
			waits ? retryAt : null,
			this.docLog.nextPrune(),
		].filter((time): time is number => time !== null);
		if (times.length === 0) return;
		const next = Math.min(...times);
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > next) await this.ctx.storage.setAlarm(next);
	}

	/**
	 * Deletes each attachment that the content did not use for `ATTACHMENT_KEEP_MS`. The rows go first,
	 * with their keys into `attachment_deletes`, in one transaction. Thus a write that uses an attachment
	 * again is refused, and never gets an attachment without bytes. Then R2 deletes the bytes.
	 */
	private async sweep(): Promise<void> {
		if (!this.hasTable("attachments")) return;
		const before = Date.now() - ATTACHMENT_KEEP_MS;
		this.ctx.storage.transactionSync(() => {
			this.sql.exec(
				`INSERT OR IGNORE INTO attachment_deletes (blob_key)
					SELECT blob_key FROM attachments WHERE unused_since IS NOT NULL AND unused_since <= ?`,
				before,
			);
			this.sql.exec("DELETE FROM attachments WHERE unused_since IS NOT NULL AND unused_since <= ?", before);
		});
		let failed = false;
		for (;;) {
			const keys = this.sql
				.exec<{ blob_key: string }>("SELECT blob_key FROM attachment_deletes ORDER BY blob_key LIMIT ?", DELETE_BATCH)
				.toArray()
				.map((row) => row.blob_key);
			if (keys.length === 0) break;
			try {
				await this.env.BLOBS.delete(keys);
			} catch (error) {
				failed = true;
				log("warn", "attachments of a document did not leave R2", {
					keys: keys.length,
					error: error instanceof Error ? error.message : String(error),
				});
				break;
			}
			// `destroy()` can run while the call waits. The tables are then gone.
			if (!this.hasTable("attachment_deletes")) return;
			this.sql.exec(
				"DELETE FROM attachment_deletes WHERE blob_key IN (SELECT value FROM json_each(?))",
				JSON.stringify(keys),
			);
		}
		await this.scheduleCleanup(failed ? Date.now() + SWEEP_RETRY_MS : null);
	}

	/** The work of one alarm: the message for the drive, then the old changes and the attachments that nothing uses. */
	override async alarm(): Promise<void> {
		// A doc of a rebuild waits for the directory (`rebuildHold`).
		if (await rebuildHold(this.ctx, this.env.DIRECTORY, () => this.scheduleCleanup(Date.now()))) return;
		await this.notifyDrive();
		this.ctx.storage.transactionSync(() => this.docLog.prune(Date.now()));
		await this.sweep();
	}

	/** Tells the drive of the item about the last change. The drive drops a revision that it has. */
	private async notifyDrive(): Promise<void> {
		if (!this.hasTables()) return;
		const row = this.sql.exec<PendingRow>("SELECT payload, attempts FROM pending WHERE id = 1").toArray()[0];
		if (!row) return;
		const payload = JSON.parse(row.payload) as {
			spaceId: string;
			itemId: string;
			revision: number;
			modifiedAt: number;
			modifiedBy: DocumentAuthor;
			size: number;
			text: string;
		};
		try {
			const { spaceId, ...change } = payload;
			await this.env.DRIVE_SPACE.get(this.env.DRIVE_SPACE.idFromName(spaceId)).applyDocumentChange(change);
		} catch (error) {
			// `destroy()` can run while the call waits. The message and its table are then gone.
			if (!this.hasTables()) return;
			const attempts = row.attempts + 1;
			log(attempts >= NOTIFY_MAX_ATTEMPTS ? "error" : "warn", "document change did not reach its drive", {
				attempts,
				error: error instanceof Error ? error.message : String(error),
			});
			if (attempts >= NOTIFY_MAX_ATTEMPTS) {
				// The next change of the document sends its own message, with the newer state.
				this.sql.exec("DELETE FROM pending WHERE id = 1 AND payload = ?", row.payload);
				return;
			}
			const same = this.sql.exec(
				"UPDATE pending SET attempts = ? WHERE id = 1 AND payload = ?",
				attempts,
				row.payload,
			).rowsWritten;
			// A change during the call replaced the message and set its own alarm. That alarm stays.
			if (same > 0) await this.ctx.storage.setAlarm(Date.now() + backoff(attempts));
			return;
		}
		if (!this.hasTables()) return;
		// A change during the call replaced the message. That one stays, and its own alarm sends it.
		this.sql.exec("DELETE FROM pending WHERE id = 1 AND payload = ?", row.payload);
	}
}
