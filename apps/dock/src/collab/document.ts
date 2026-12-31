import { DurableObject } from "cloudflare:workers";
import {
	COMMENT_LIMITS,
	type CommentThread,
	DOC_LIMITS,
	type DocContent,
	type DocSocketBatch,
	type DocSocketEditor,
	FIRST_TAB,
	type ThreadState,
	VERSION_LIMITS,
} from "@asterra/contracts";
import {
	clientStep,
	type DocPlace,
	docSchema,
	docText,
	docToContent,
	EMPTY_DOC,
	editSteps,
	mapPlace,
	mergeDocs,
	placeOfText,
	quoteAt,
	rebaseBatch,
	stepOf,
	stepsBetween,
	suggestText,
} from "@asterra/contracts/doc-model";
import {
	audit,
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
import { type BatchRefusal, checkBatch, docBytes, docImages, invalid, type Step } from "./batch.ts";
import {
	type CommentNotice,
	type CommentSubject,
	DocComments,
	movePlaces,
	type NewComment,
	type NewPlace,
	type Places,
	type SuggestionEnd,
	type SuggestionRecord,
} from "./comments.ts";
import { type Doc, DocLog, docJson, docOf, type EditCount, type LogClient } from "./log.ts";
import { type Cursor, DOC_SOCKET_HEADER, DocSockets, type SocketDoc, type SocketState } from "./sockets.ts";
import { readVersionSettings } from "./version-settings.ts";
import { DocVersions, type NameRefusal, type VersionRecord } from "./versions.ts";

/** An expected failure, returned instead of thrown, because RPC does not keep error classes. */
export type DocumentRefusal = {
	error: {
		code: "conflict" | "forbidden" | "invalid" | "not_found" | "unavailable" | "payload_too_large";
		message: string;
	};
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

/** What a write needs when it restores a version. */
export interface RestoreWrite {
	dryRun: boolean;
	/** The idempotency key with the id of the caller, and the hash of the call. A dry run has none. */
	request: { key: string; requestHash: string } | null;
}

/** The restore of a version of a doc. */
export interface DocRestore extends RestoreWrite {
	spaceId: string;
	itemId: string;
	author: DocumentAuthor;
	versionId: string;
	/** The setting of the organization. */
	maxDays: number | null;
	baseRevision: number | null;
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
	/** Set when the content is a version of the sheet. */
	restore?: RestoreWrite;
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
	/** The client whose sockets close before the write. */
	clientId?: string | null;
	/** Set when the content is a version of the doc. */
	restore?: RestoreWrite;
}

/** The edits of a part of a doc (`docs.edit`). The object applies all of them or none. */
export interface DocEditWrite {
	spaceId: string;
	itemId: string;
	author: DocumentAuthor;
	/** The revision that the caller read, or null for the newest one. */
	baseRevision: number | null;
	/** `content` is the JSON of a `DocContent` with the new blocks that the caller checked, or null for a delete. */
	edits: ({ find: string; replace: string } | { index: number; count: number; content: string | null })[];
	dryRun: boolean;
	/** The idempotency key with the id of the caller, and the hash of the call. */
	request: { key: string; requestHash: string } | null;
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
	/** After a restore: the version of the content from just before it. */
	previousVersionId?: string | null;
}

export interface DocWriteResult extends DocumentWriteResult {
	/** The content of the doc, when it is different from the content of the writer. Null when the two are the same. */
	mergedContent: string | null;
}

export interface DocEditResult extends DocumentWriteResult {
	/** The JSON of each new or changed block, with its index. Null when the key was used before with the same edits. */
	blocks: { index: number; content: string }[] | null;
}

/** Where a new comment goes: the end of a thread that exists, or a new thread about a place or about the full document. */
export type CommentTarget =
	| { threadId: string }
	| {
			/** In a sheet, a cell of a tab. Without a tab, the first tab. */
			place: { find: string } | DocPlace | { tabId: string | null; cell: string } | null;
			/** The new text of a suggestion, or null for a comment only. */
			replace: string | null;
			/** The revision that the caller read, or null for the newest one. */
			baseRevision: number | null;
			/** True for an agent or a service account: it has a limit of open threads. */
			limited: boolean;
	  };

/** The object does not know what it holds before the first write, so the caller tells it. */
export type DocumentKind = "doc" | "sheet";

export interface CommentWrite extends NewComment {
	kind: DocumentKind;
	target: CommentTarget;
	/** The idempotency key with the id of the caller, and the hash of the call. */
	request: DocEditWrite["request"];
}

/** The accept of a suggestion. It is an edit of the doc. */
export interface SuggestionAccept extends SuggestionEnd {
	dryRun: boolean;
	/** The idempotency key with the id of the caller, and the hash of the call. */
	request: DocEditWrite["request"];
}

export interface SuggestionAcceptResult extends DocumentWriteResult {
	thread: CommentThread;
	/** The JSON of the block with the new text, with its index. Null when the key was used before. */
	block: { index: number; content: string } | null;
}

/** The change of the text of a comment. */
export interface CommentEdit extends NewComment {
	kind: DocumentKind;
	threadId: string;
	commentId: string;
}

export interface CommentResult {
	thread: CommentThread;
	commentId: string;
	revision: number;
	/** False when a call before this one made the change. */
	changed: boolean;
}

interface PendingRow extends Record<string, SqlStorageValue> {
	payload: string;
	attempts: number;
}

export interface AttachmentRow extends Record<string, SqlStorageValue> {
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

/** The most time between a change of a socket and the write of the content to `document`. */
const WRITE_DELAY_MS = 5000;
/** The time between two messages to the drive while people type. */
const NOTIFY_INTERVAL_MS = 10_000;
/** The time between two audit lines of one principal that types. */
const AUDIT_INTERVAL_MS = 10 * 60 * 1000;
/** The key of the revision that the last restore from a backup gave the doc. */
const RESTORED_KEY = "restored_revision";
/** The newest changes that stay in memory, so a batch of a slow client needs no read of the log. */
const RECENT_CHANGES = 300;

/** The notifications of comments that one alarm sends. The next alarm sends the others. */
const NOTICE_BATCH = 100;

const NO_THREAD: DocumentRefusal = {
	error: {
		code: "not_found",
		message: "The document has no thread with that id. Read the threads with comments.list.",
	},
};

const NO_SUGGESTION: DocumentRefusal = {
	error: { code: "invalid", message: "The thread is not a suggestion. Use comments.set_state to resolve it." },
};

const NO_COMMENT: DocumentRefusal = {
	error: { code: "not_found", message: "The thread has no comment with that id. Read the threads with comments.list." },
};

const OTHER_REQUEST: DocumentRefusal = {
	error: { code: "conflict", message: "The idempotency key was used with a different request." },
};

const NO_VERSION: DocumentRefusal = {
	error: {
		code: "not_found",
		message: "The document has no version with that id. Read the versions with versions.list.",
	},
};

/** The refusal of a name that is over a limit. */
function nameRefused(refusal: NameRefusal): DocumentRefusal {
	const message =
		refusal === "names"
			? `A document can have at most ${VERSION_LIMITS.named} versions with a name. Remove the name of a different version first.`
			: `The versions with a name can use at most ${VERSION_LIMITS.images} different images together. Remove the name of a different version first.`;
	return { error: { code: "invalid", message } };
}

/** The version that versions.create makes. */
export interface VersionCreate {
	kind: DocumentKind;
	name: string;
	baseRevision: number | null;
	request: RestoreWrite["request"];
	/** The setting of the organization. */
	maxDays: number | null;
}

/** The newest state of a doc, in memory. */
interface LiveDoc {
	revision: number;
	doc: Doc;
	modifiedAt: number;
	/** The author of the last change that `document` does not have, with the drive of the item. Null when it has all. */
	unwritten: { spaceId: string | null; itemId: string | null; author: DocumentAuthor } | null;
}

/** A change that the object took a moment ago. */
interface RecentChange {
	before: Doc;
	steps: Step[];
	batch: DocSocketBatch;
}

/** The last state of a doc, in the form that the drive gets. */
interface DriveMessage {
	spaceId: string;
	itemId: string;
	revision: number;
	modifiedAt: number;
	modifiedBy: DocumentAuthor;
	size: number;
	text: string;
}

/** The doc after the steps, or null when one does not apply. */
function applied(doc: Doc, steps: readonly Step[]): Doc | null {
	let next = doc;
	for (const step of steps) {
		try {
			const result = step.apply(next);
			if (!result.doc) return null;
			next = result.doc;
		} catch (error) {
			if (error instanceof RangeError) return null;
			throw error;
		}
	}
	return next;
}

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
	clients: { skip: "the editors that can continue after their socket closed: a restore closes each socket" },
	edit_counts: { skip: "the changes that wait for an audit line" },
	edit_keys: { skip: "the idempotency keys of 24 hours: they are for the changes after the snapshot too" },
	versions: "copy",
	version_attachments: "copy",
	kept_attachments: "copy",
	version_state: {
		skip: "the changes after the last version: the first change of a restored document makes a version",
	},
	comment_threads: "copy",
	comment_suggestions: "copy",
	comment_cells: "copy",
	comment_places: "copy",
	comments: "copy",
	comment_outbox: SKIP_OUTBOX,
};

/**
 * The content of one doc or one sheet, keyed by the id of its Drive item, with a revision counter. An operation has
 * no caller check here: the Worker asks the drive of the item first. The sockets of a doc have their checks in
 * `DocSockets`. After each change, the object tells that drive the new revision, the time, the author
 * and the text for the search index. The message stays in the object until the drive has it, and the
 * alarm sends it again after a failure.
 *
 * A document can hold attachments, for example the images of a doc. The Worker writes the bytes to R2,
 * then records the attachment here. Each write of the content names the attachments that it uses. The
 * alarm deletes an attachment that the content did not use for `ATTACHMENT_KEEP_MS`.
 *
 * Before a change, the object can keep the content that the change replaces, as a version (`DocVersions`).
 *
 * An object that nobody wrote has no tables, and `destroy()` deletes all storage. Such an object costs
 * nothing.
 */
export class DocumentDO extends DurableObject<Env> {
	private readonly sql: SqlStorage;
	private readonly docLog: DocLog;
	private readonly sockets: DocSockets;
	private readonly history: DocVersions;
	private readonly comments: DocComments;
	/** The doc in memory. Null before the first use, and for a sheet. */
	private live: LiveDoc | null = null;
	/** The newest changes, oldest first. Each one starts at the end of the one before it. */
	private recent: RecentChange[] = [];
	/** The time before which the drive gets no message about a live change. */
	private notifyAfter = 0;
	/** The time of the next try after a failed message or a failed delete in R2. */
	private retryAt: number | null = null;
	/** The changes of each editor after its last audit line. Null before the first use. */
	private counts: Map<string, EditCount> | null = null;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.docLog = new DocLog(ctx.storage.sql);
		this.history = new DocVersions(ctx.storage.sql);
		this.comments = new DocComments(ctx.storage.sql);
		this.sockets = new DocSockets(ctx, env, this.socketDoc());
	}

	/** One page of the export of this doc or sheet (`backups.export_object`). */
	async backupExport(input: ExportInput): Promise<ExportPage | BackupRpcRefusal> {
		// The snapshot has no log, so `document` must have the newest content.
		if (input.cursor === null) this.writeLive();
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
				const last = Math.max(prior, this.live?.revision ?? 0);
				if (this.hasTables()) {
					const update = "UPDATE document SET revision = MAX(revision, ?) + 1 WHERE id = 1 RETURNING revision";
					const [row] = this.sql.exec<{ revision: number }>(update, last).toArray();
					if (row) this.comments.restored(row.revision);
				}
				this.forget();
			},
			// The snapshot can hold unused attachments and deletes that wait, so the sweep gets its alarm.
			afterCommit: ({ alreadyCommitted }) => {
				const { kv } = this.ctx.storage;
				// The object can hold a sheet, so nothing here reads the content as a doc.
				const revision = this.row()?.revision ?? 0;
				if (!alreadyCommitted || kv.get(RESTORED_KEY) === undefined) kv.put(RESTORED_KEY, revision);
				return this.schedule();
			},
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

	/** Drops all that the instance has in memory, because a restore or a delete replaces the tables. */
	private forget(): void {
		for (const count of this.counts?.values() ?? []) if (count.changes > 0) this.auditLine(count);
		this.live = null;
		this.recent = [];
		this.counts = null;
		this.notifyAfter = 0;
		this.docLog.reset();
		this.history.reset();
		this.comments.reset();
		this.sockets.reset();
	}

	/** The row of `document`. When an older release wrote it, the row gets a new revision, and the log starts again. */
	private row(): (DocumentState & { modifiedAt: number }) | null {
		if (!this.hasTables()) return null;
		const row = this.sql
			.exec<{ revision: number; content: string; text: string; modified_at: number }>(
				"SELECT revision, content, text, modified_at FROM document WHERE id = 1",
			)
			.toArray()[0];
		if (!row) return null;
		const state = { revision: row.revision, content: row.content, text: row.text, modifiedAt: row.modified_at };
		const logged = this.docLog.state();
		if (logged === null || (logged.revision === row.revision && logged.modifiedAt === row.modified_at)) return state;
		// An older release wrote the content and did not write the log. The content of `document` is the newest. The new
		// revision is higher than each revision that a reader has, so no revision has two different contents.
		state.revision = Math.max(row.revision, logged.revision, this.docLog.newest() ?? 0) + 1;
		this.ctx.storage.transactionSync(() => {
			this.docLog.clear();
			this.history.forgetAuthors();
			this.sql.exec("UPDATE document SET revision = ? WHERE id = 1", state.revision);
		});
		return state;
	}

	/** The newest doc: the row of `document` with the changes of the log after it. For a doc that nobody wrote, revision 0. */
	private current(): LiveDoc {
		if (this.live) return this.live;
		const row = this.row();
		const live: LiveDoc = {
			revision: row?.revision ?? 0,
			doc: docOf(row?.content ?? JSON.stringify(EMPTY_DOC)),
			modifiedAt: row?.modifiedAt ?? Date.now(),
			unwritten: null,
		};
		const comments = this.comments.stored();
		let places = comments?.places ?? null;
		// The object slept, or it stopped, before the alarm wrote the content.
		const newer = row && this.docLog.state() ? this.docLog.since(row.revision) : [];
		if (newer === null) throw new Error("the log of the doc has a gap after the stored content");
		for (const change of newer) {
			const steps = change.steps.map((step) => stepOf(live.doc, step));
			const next = applied(live.doc, steps);
			if (!next) throw new Error("a change of the log does not apply to the stored content");
			const author = JSON.parse(change.author) as DocumentAuthor;
			this.remember(live.doc, steps, { revision: live.revision, author, clientId: change.clientId });
			const client = this.docLog.clientOfDoc(change.clientId);
			// A new thread stores its place at the newest revision, and `document` can be older.
			if (places && comments && comments.revision <= live.revision) places = movePlaces(places, steps);
			live.doc = next;
			live.revision = change.revision;
			live.modifiedAt = change.at;
			live.unwritten = { spaceId: client?.spaceId ?? null, itemId: client?.itemId ?? null, author };
		}
		this.comments.places = places;
		this.live = live;
		return live;
	}

	/** The current content, or null for a document that nobody wrote. */
	read(): DocumentState | null {
		const row = this.row();
		if (row === null) return null;
		// A sheet has no log. A doc in memory without `unwritten` equals its row.
		if (!this.live && (this.docLog.newest() ?? 0) <= row.revision) {
			return { revision: row.revision, content: row.content, text: row.text };
		}
		const live = this.current();
		if (!live.unwritten) return { revision: row.revision, content: row.content, text: row.text };
		const content = docToContent(live.doc);
		return { revision: live.revision, content: JSON.stringify(content), text: docText(content) };
	}

	/** The result of a write of a sheet that changed nothing. */
	private unchanged(content: string): DocumentWriteResult {
		const row = this.row();
		const size = new TextEncoder().encode(content).byteLength;
		return {
			revision: row?.revision ?? 0,
			changed: false,
			modifiedAt: row?.modifiedAt ?? Date.now(),
			size,
			text: row?.text ?? "",
		};
	}

	/**
	 * Replaces the content of a sheet. With `baseRevision`, the write is refused when the document is at a
	 * different revision, so two writers cannot lose the change of each other.
	 */
	async write(input: DocumentWrite): Promise<DocumentWriteResult | DocumentRefusal> {
		const { restore } = input;
		const used = this.usedKey(restore?.request ?? null);
		if (used !== null) return used === "same" ? this.unchanged(this.row()?.content ?? "") : used;
		const current = this.row();
		const revision = current?.revision ?? 0;
		if (input.baseRevision !== null && input.baseRevision !== revision)
			return changedSince(revision, input.baseRevision);
		if (current && current.content === input.content) {
			this.keepKey(restore);
			return this.unchanged(current.content);
		}
		if (restore?.dryRun) return { ...this.unchanged(input.content), changed: true };
		const next = { revision: revision + 1, content: input.content, text: input.text };
		const modifiedAt = Date.now();
		let size = 0;
		this.ctx.storage.transactionSync(() => {
			this.createTables();
			const replaced = {
				revision,
				modifiedAt: current?.modifiedAt ?? modifiedAt,
				content: () => current?.content ?? "",
				attachments: () => [],
			};
			this.history.beforeChange(replaced, input.author, modifiedAt, restore !== undefined);
			if (restore?.request) this.docLog.putEditKey(restore.request.key, restore.request.requestHash, Date.now());
			size = this.store(input, next, modifiedAt);
		});
		this.sockets.publish({ type: "revision", revision: next.revision });
		await this.tellNow();
		const previousVersionId = restore ? this.history.idAt(revision) : null;
		return { revision: next.revision, changed: true, modifiedAt, size, text: input.text, previousVersionId };
	}

	/**
	 * Writes the content of a doc. The object compares the new content with the old one and stores the difference as
	 * steps in the log. With `merge`, a write from an old revision goes on the changes of the others, when no block has
	 * two different changes.
	 */
	async writeDoc(input: DocWrite): Promise<DocWriteResult | DocumentRefusal> {
		const { baseRevision, merge, author, restore } = input;
		// The key comes before the read of the content: no other write can run between that read and the store.
		const request =
			merge === null
				? null
				: await sha256Hex(JSON.stringify([author.principal_id, baseRevision, merge, input.content]));
		// A batch on a connection that the client lost must not arrive after this write: its text is in the write too.
		if (input.clientId) this.sockets.endClient(input.clientId, author.principal_id);
		const { revision, doc: currentDoc, modifiedAt } = this.current();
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
		const size = docBytes(next);
		if (steps.length === 0) {
			this.keepKey(restore);
			const text = revision === 0 ? "" : docText(docToContent(next));
			return { revision, changed: false, modifiedAt, size: revision === 0 ? 0 : size, text, mergedContent };
		}
		if (size > DOC_LIMITS.contentBytes) {
			return {
				error: {
					code: "payload_too_large",
					message: `The content of a doc can be at most ${DOC_LIMITS.contentBytes} bytes.`,
				},
			};
		}
		// A restore can use the images that only versions have. The change moves them back to the doc.
		const held = new Set([
			...this.attachments().map((attachment) => attachment.id),
			...(restore ? this.history.keptIds() : []),
		]);
		const missing = [...docImages(next)].filter((id) => !held.has(id));
		if (missing.length > 0) {
			return {
				error: {
					code: "invalid",
					message: `The document does not hold the attachment ${missing.slice(0, 5).join(", ")}.`,
				},
			};
		}
		if (restore?.dryRun) return { revision, changed: true, modifiedAt, size, text: "", mergedContent };
		// The document with the blocks that it had, so the next batch reads only the blocks that changed.
		const after = applied(currentDoc, steps) ?? next;
		this.change(input, after, steps, {
			request,
			clientId: null,
			editKey: restore?.request ?? null,
			restore: restore !== undefined,
		});
		const stored = this.current();
		await this.tellNow();
		return {
			revision: stored.revision,
			changed: true,
			modifiedAt: stored.modifiedAt,
			size,
			text: docText(docToContent(after)),
			mergedContent,
			previousVersionId: restore ? this.history.idAt(revision) : null,
		};
	}

	/**
	 * Changes parts of a doc. The edits are for the doc at `baseRevision`, and they move over the newer changes. Each
	 * edit is one step, so the text that a person types next to it stays.
	 */
	async editDoc(input: DocEditWrite): Promise<DocEditResult | DocumentRefusal> {
		const { baseRevision, request } = input;
		const { revision, doc, modifiedAt } = this.current();
		const size = revision === 0 ? 0 : docBytes(doc);
		const same = { revision, changed: false, modifiedAt, size, text: "" };
		// A dry run stores no key, and it always tells what the edits do now.
		const used = input.dryRun ? null : this.usedKey(request);
		if (used !== null) return used === "same" ? { ...same, blocks: null } : used;
		const from = this.changesFrom(baseRevision ?? revision);
		if (!from) {
			return {
				error: {
					code: "conflict",
					message: `The doc does not keep revision ${baseRevision}. It is at revision ${revision}. Read it again, then make the edits again.`,
				},
			};
		}
		const edited = editSteps(
			from.before,
			from.newer.flat(),
			doc,
			input.edits.map((edit) =>
				"find" in edit ? edit : { ...edit, blocks: edit.content === null ? [] : docOf(edit.content).children },
			),
		);
		if ("problem" in edited) {
			const at = edited.problem === "conflict" ? ` The doc is at revision ${revision}. Read it again.` : "";
			return {
				error: { code: edited.problem, message: `edits[${edited.edit}] did not apply. ${edited.message}${at}` },
			};
		}
		if (edited.steps.length === 0) {
			// The same edits can change something after a later change of somebody else, so this call uses the key too.
			if (request && !input.dryRun) {
				this.ctx.storage.transactionSync(() => this.docLog.putEditKey(request.key, request.requestHash, Date.now()));
			}
			return { ...same, blocks: [] };
		}
		const blocks = this.editedBlocks(doc, edited.doc);
		if ("error" in blocks) return blocks;
		if (input.dryRun) return { ...same, changed: true, blocks };
		this.change(input, edited.doc, edited.steps, { request: null, clientId: null, editKey: request });
		await this.tellNow();
		return { ...this.written(), blocks };
	}

	/** The new and the changed blocks of an edit, or the refusal of the doc after it. */
	private editedBlocks(before: Doc, after: Doc): NonNullable<DocEditResult["blocks"]> | DocumentRefusal {
		const refused = checkBatch(before, after, (id) => this.attachment(id) !== null);
		if (refused) {
			const code = refused.code === "payload_too_large" ? refused.code : "invalid";
			return { error: { code, message: refused.message } };
		}
		const old = new Set(before.children);
		return after.children.flatMap((block, index) =>
			old.has(block) ? [] : [{ index, content: docJson(docSchema.nodes.doc.create(null, block)) }],
		);
	}

	/** The result of a change that the object took now. */
	private written(): DocumentWriteResult {
		const { revision, doc, modifiedAt } = this.current();
		return { revision, changed: true, modifiedAt, size: docBytes(doc), text: docText(docToContent(doc)) };
	}

	/**
	 * What a restore needs of a version: its content, or null when the call with this key changed the document before.
	 * The key comes first, so a retry gets its answer also after the version went away.
	 */
	restoreSource(
		input: Pick<DocRestore, "versionId" | "maxDays" | "request">,
	): { content: string | null } | DocumentRefusal {
		const used = this.usedKey(input.request);
		if (used !== null) return used === "same" ? { content: null } : used;
		const version = this.history.find(input.versionId, Date.now(), input.maxDays);
		return version ? { content: this.history.content(version) } : NO_VERSION;
	}

	/** Makes the content of a version the content of the doc. It is one change, as a write of an operation is. */
	async restoreDoc(input: DocRestore): Promise<DocWriteResult | DocumentRefusal> {
		const source = this.restoreSource(input);
		if ("error" in source) return source;
		if (source.content === null) {
			const { revision, modifiedAt } = this.current();
			return { revision, changed: false, modifiedAt, size: 0, text: "", mergedContent: null };
		}
		const { spaceId, itemId, author, baseRevision, dryRun, request } = input;
		return await this.writeDoc({
			spaceId,
			itemId,
			author,
			baseRevision,
			content: source.content,
			merge: null,
			restore: { dryRun, request },
		});
	}

	/** Null for a new idempotency key, `same` for a second call, and a refusal for a key of a different call. */
	private usedKey(request: DocEditWrite["request"]): "same" | DocumentRefusal | null {
		const known = request ? this.docLog.editHash(request.key, Date.now()) : null;
		if (known === null) return null;
		if (known === request?.requestHash) return "same";
		return OTHER_REQUEST;
	}

	/** Records the key of a restore that changed nothing: the same call can change something later. */
	private keepKey(restore: RestoreWrite | undefined): void {
		const request = restore?.request;
		if (!request) return;
		this.ctx.storage.transactionSync(() => this.docLog.putEditKey(request.key, request.requestHash, Date.now()));
	}

	/**
	 * Adds a change to the log and to the doc in memory, and sends it to the sockets. The change of an operation goes to
	 * `document` in the same transaction. The alarm writes the changes of the sockets.
	 */
	private change(
		writer: { spaceId: string; itemId: string; author: DocumentAuthor },
		after: Doc,
		steps: Step[],
		source: {
			request: string | null;
			clientId: string | null;
			editKey?: DocEditWrite["request"];
			restore?: boolean;
			/** The suggestion that the change accepts. It ends in the transaction of the change. */
			accepts?: SuggestionEnd;
		},
		socket?: WebSocket,
	): void {
		const { doc: before, revision, modifiedAt } = this.current();
		// Two changes in one millisecond, and a clock that goes back, keep the order of the log.
		const at = Math.max(Date.now(), modifiedAt);
		const next: LiveDoc = {
			revision: revision + steps.length,
			doc: after,
			modifiedAt: at,
			unwritten: { spaceId: writer.spaceId, itemId: writer.itemId, author: writer.author },
		};
		const jsonSteps = steps.map((step) => step.toJSON() as Record<string, unknown>);
		// The change of an operation can bring back a text that a thread is about. A batch of a socket starts no search.
		const old = source.clientId === null && this.comments.places ? new Set(before.children) : null;
		const blocks = old && new Set(after.children.filter((block) => !old.has(block)));
		const comments = this.comments.moved(steps, blocks && { doc: after, blocks });
		this.ctx.storage.transactionSync(() => {
			this.createTables();
			const replaced = { revision, modifiedAt, content: () => docJson(before), attachments: () => docImages(before) };
			const used = docImages(after);
			const restore = source.restore ?? false;
			// Before the limits of the versions: they can remove an image that no version and no content uses.
			if (restore) for (const id of this.history.keptIds()) if (used.has(id)) this.history.bringBack(id, null);
			this.history.beforeChange(replaced, writer.author, at, restore);
			// A doc without a row or without a log cannot start from the log after a sleep.
			const first = this.docLog.state() === null;
			this.docLog.append({
				base: { revision, doc: before },
				steps: jsonSteps,
				author: JSON.stringify(writer.author),
				request: source.request,
				clientId: source.clientId,
				at,
			});
			if (source.editKey) this.docLog.putEditKey(source.editKey.key, source.editKey.requestHash, Date.now());
			if (source.accepts) this.comments.endSuggestion(source.accepts, "accepted", at);
			const usedBefore = docImages(before);
			if (first || used.size !== usedBefore.size || [...used].some((id) => !usedBefore.has(id))) {
				this.markUsed(used, at);
			}
			if (first || source.clientId === null) this.storeLive(next, comments.places);
		});
		// The transaction is complete: from here, the memory has the change too.
		this.live = next;
		this.comments.places = comments.places;
		this.remember(before, steps, { revision, author: writer.author, clientId: source.clientId }, jsonSteps);
		const batch = (this.recent.at(-1) as RecentChange).batch;
		this.sockets.publish({ type: "steps", ...batch }, socket ? { except: socket } : {});
		if (socket) this.sockets.publish({ type: "ack", base_revision: revision, steps: steps.length }, { to: socket });
		// The open pages move the places too, but they do not look for a text that came back.
		if (comments.found) this.sockets.publish({ type: "comments" });
	}

	/** Keeps a change in memory. */
	private remember(
		before: Doc,
		steps: Step[],
		change: { revision: number; author: DocumentAuthor; clientId: string | null },
		jsonSteps = steps.map((step) => step.toJSON() as Record<string, unknown>),
	): void {
		const batch = {
			base_revision: change.revision,
			steps: jsonSteps,
			client_id: change.clientId,
			author: change.author,
		};
		this.recent.push({ before, steps, batch });
		if (this.recent.length > RECENT_CHANGES) this.recent.shift();
	}

	/** Records which attachments the content uses. */
	private markUsed(used: ReadonlySet<string>, at: number): void {
		const ids = JSON.stringify([...used]);
		this.sql.exec(
			"UPDATE attachments SET unused_since = NULL WHERE unused_since IS NOT NULL AND id IN (SELECT value FROM json_each(?))",
			ids,
		);
		this.sql.exec(
			"UPDATE attachments SET unused_since = ? WHERE unused_since IS NULL AND id NOT IN (SELECT value FROM json_each(?))",
			at,
			ids,
		);
	}

	/** Writes the changes of the sockets to `document`, with the message for the drive. */
	private writeLive(): void {
		if (!this.hasTables()) return;
		const row = this.row();
		if (!row || (!this.live && (this.docLog.newest() ?? 0) <= row.revision)) return;
		const live = this.current();
		if (live.unwritten) this.ctx.storage.transactionSync(() => this.storeLive(live, this.comments.places));
	}

	/** In the transaction of the caller: writes the doc of the memory to `document`, with the places of its threads. */
	private storeLive(live: LiveDoc, places: Places | null): void {
		const content = docToContent(live.doc);
		const state = { revision: live.revision, content: JSON.stringify(content), text: docText(content) };
		const { spaceId, itemId, author } = live.unwritten ?? {};
		const writer = spaceId && itemId && author ? { spaceId, itemId, author } : null;
		this.store(writer, state, live.modifiedAt);
		this.docLog.written(live.revision, live.modifiedAt);
		this.comments.store(live.revision, places);
		live.unwritten = null;
	}

	/** In the transaction of the caller: stores new content and the message for the drive. Returns the size. */
	private store(
		writer: { spaceId: string; itemId: string; author: DocumentAuthor } | null,
		next: DocumentState,
		modifiedAt: number,
	): number {
		const { revision, content, text } = next;
		const size = new TextEncoder().encode(content).byteLength;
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
		if (writer) {
			const { spaceId, itemId, author } = writer;
			const message: DriveMessage = { spaceId, itemId, revision, modifiedAt, modifiedBy: author, size, text };
			this.sql.exec(
				`INSERT INTO pending (id, payload, attempts) VALUES (1, ?, 0)
				ON CONFLICT (id) DO UPDATE SET payload = excluded.payload, attempts = 0`,
				JSON.stringify(message),
			);
		}
		return size;
	}

	/** After the write of an operation: the alarm tells the drive now. After that, it sets the time of its next work. */
	private async tellNow(): Promise<void> {
		this.notifyAfter = 0;
		await this.ctx.storage.setAlarm(Date.now());
	}

	// --- Sockets ----------------------------------------------------------------------------------

	/** Opens the socket of a doc or a sheet. The Worker authenticated the caller, and sends who it is in `DOC_SOCKET_HEADER`. */
	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
			return new Response("This object accepts sockets only.", { status: 426, headers: { upgrade: "websocket" } });
		}
		const open = JSON.parse(decodeURIComponent(request.headers.get(DOC_SOCKET_HEADER) ?? "null"));
		if (!open) return new Response("The request does not say who opens the socket.", { status: 400 });
		const response = await this.sockets.accept(open);
		// The resume id goes away after some days.
		await this.schedule();
		return response;
	}

	override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		await this.sockets.message(socket, message);
		// The alarm sets the time of all other work after its run.
		if (this.live?.unwritten) await this.wakeAt(this.live.modifiedAt + WRITE_DELAY_MS);
		// The first change of a doc goes to `document` at once, and its message for the drive waits.
		else if (this.counts?.size) await this.schedule();
	}

	override webSocketClose(socket: WebSocket, code: number, reason: string): void {
		this.sockets.closed(socket, code, reason);
	}

	override webSocketError(socket: WebSocket): void {
		this.sockets.closed(socket, 1011, "The connection failed.");
	}

	/** From the drive: the access to this document changed, or the document moved. Returns false when no socket is open. */
	async accessChanged(): Promise<boolean> {
		return await this.sockets.accessChanged();
	}

	/** Who has the document open now. */
	async editors(): Promise<DocSocketEditor[]> {
		return await this.sockets.editors();
	}

	private socketDoc(): SocketDoc {
		return {
			revision: () => this.current().revision,
			sheetRevision: () => this.row()?.revision ?? 0,
			content: (): DocContent => docToContent(this.current().doc),
			batchesSince: (revision) => this.batchesSince(revision),
			moveCursor: (cursor) => this.moveCursor(cursor),
			client: (resumeId) => this.docLog.client(resumeId, Date.now()),
			putClient: (client: LogClient) => this.docLog.putClient(client, Date.now()),
			restoredAfter: (revision) => revision < (this.ctx.storage.kv.get<number>(RESTORED_KEY) ?? 0),
			keepClients: (clientIds) => {
				this.writeLive();
				this.docLog.keepClients(clientIds);
			},
			dropClients: (principalId) => {
				// The row of a client names the drive of the doc, and the last content can need it.
				this.writeLive();
				this.docLog.dropClients(principalId);
			},
			take: (socket, state, base, steps) => this.take(socket, state, base, steps),
		};
	}

	private batchesSince(revision: number): DocSocketBatch[] | null {
		const live = this.current();
		if (revision === live.revision) return [];
		if (revision > live.revision) return null;
		// More steps than the content has bytes: the content is the shorter answer.
		const changes = this.docLog.since(revision, DOC_LIMITS.contentBytes);
		if (!changes || changes.at(-1)?.revision !== live.revision) return null;
		return changes.map((change) => ({
			base_revision: change.baseRevision,
			steps: change.steps,
			client_id: change.clientId,
			author: JSON.parse(change.author) as DocumentAuthor,
		}));
	}

	/** The doc at a revision, with the steps of each change after it. Null when that revision is not a start of a change. */
	private changesFrom(revision: number): { before: Doc; newer: Step[][] } | null {
		const live = this.current();
		if (revision === live.revision) return { before: live.doc, newer: [] };
		const index = this.recent.findIndex((change) => change.batch.base_revision === revision);
		const first = this.recent[index];
		if (first) return { before: first.before, newer: this.recent.slice(index).map((change) => change.steps) };
		const before = this.docLog.docAt(revision);
		const changes = before && this.docLog.since(revision);
		if (!before || !changes || changes.at(-1)?.revision !== live.revision) return null;
		return { before, newer: changes.map((change) => change.steps.map((step) => stepOf(before, step))) };
	}

	private moveCursor(cursor: Cursor): Cursor | null {
		const live = this.current();
		let { anchor, head } = cursor;
		if (cursor.revision !== live.revision) {
			const index = this.recent.findIndex((change) => change.batch.base_revision === cursor.revision);
			if (index < 0) return null;
			for (const { steps } of this.recent.slice(index)) {
				for (const step of steps) {
					const map = step.getMap();
					anchor = map.map(anchor);
					head = map.map(head);
				}
			}
		}
		const end = live.doc.content.size;
		return anchor > end || head > end ? null : { revision: live.revision, anchor, head };
	}

	/** Takes a batch of a client. A batch on an old revision moves over the newer batches, one batch at a time. */
	private take(
		socket: WebSocket,
		state: SocketState,
		baseRevision: number,
		json: Record<string, unknown>[],
	): BatchRefusal | null {
		const live = this.current();
		const from = baseRevision < state.firstRevision ? null : this.changesFrom(baseRevision);
		if (!from) return invalid(`The doc does not have revision ${baseRevision}.`);
		const steps: Step[] = [];
		for (const entry of json) {
			const step = clientStep(live.doc, entry);
			if (!step) return invalid("The server does not know a step of the change.");
			steps.push(step);
		}
		let moved = steps;
		if (from.newer.length > 0) {
			// Each step must be a change of the doc that the client had.
			if (!applied(from.before, steps)) return invalid("A step does not apply to the doc.");
			moved = rebaseBatch(from.before, steps, from.newer);
		}
		if (moved.length === 0) {
			// The place of each step is gone. The client gets the same result from the newer batches.
			this.sockets.publish({ type: "ack", base_revision: live.revision, steps: 0 }, { to: socket });
			return null;
		}
		const after = applied(live.doc, moved);
		if (!after) return invalid("A step does not apply to the doc.");
		const refused = checkBatch(live.doc, after, (id) => this.attachment(id) !== null);
		if (refused) return refused;
		const author = state.caller.actor;
		const { spaceId, itemId, clientId } = state;
		this.change({ spaceId, itemId, author }, after, moved, { request: null, clientId }, socket);
		this.countEdit(state);
		return null;
	}

	// --- Audit ------------------------------------------------------------------------------------

	private editCounts(): Map<string, EditCount> {
		this.counts ??= new Map(this.docLog.editCounts().map((count) => [count.principalId, count]));
		return this.counts;
	}

	/** Writes an audit line for the first change of a principal. The next changes wait for a line each 10 minutes. */
	private countEdit(state: SocketState): void {
		const { actor, kind } = state.caller;
		const counts = this.editCounts();
		const known = counts.get(actor.principal_id);
		const now = Date.now();
		if (known && now - known.lineAt < AUDIT_INTERVAL_MS) {
			known.changes++;
			return;
		}
		const line = JSON.stringify({
			op: "docs.update",
			actor: actor.principal_id,
			actorKind: kind,
			credential: state.credential.kind,
			target: state.itemId,
			...(state.spaceId === actor.principal_id ? {} : { space: state.spaceId }),
			requestId: state.requestId,
		});
		this.writeLine({ principalId: actor.principal_id, line, lineAt: now, changes: (known?.changes ?? 0) + 1 });
	}

	private auditLine(count: EditCount): void {
		const fields = JSON.parse(count.line) as Omit<Parameters<typeof audit>[0], "result" | "changes">;
		audit({ ...fields, result: "ok", changes: count.changes });
	}

	private writeLine(count: EditCount): void {
		this.auditLine(count);
		const next = { ...count, changes: 0 };
		this.editCounts().set(count.principalId, next);
		this.docLog.putEditCount(next);
	}

	/** Writes each line that is due, and stores the counts that wait, so a sleep does not lose them. */
	private flushCounts(now: number): void {
		for (const count of [...this.editCounts().values()]) {
			if (now - count.lineAt < AUDIT_INTERVAL_MS) {
				if (count.changes > 0) this.docLog.putEditCount(count);
			} else if (count.changes > 0) {
				this.writeLine({ ...count, lineAt: now });
			} else {
				this.editCounts().delete(count.principalId);
				this.docLog.dropEditCount(count.principalId);
			}
		}
	}

	// --- Attachments ------------------------------------------------------------------------------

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
		// The caller wrote the bytes that a version has. A refusal would make the caller delete them, so none comes here.
		const since = input.used ? null : Date.now();
		if (this.ctx.storage.transactionSync(() => this.history.bringBack(input.id, since))) {
			await this.schedule();
			return this.attachment(input.id) as AttachmentRecord;
		}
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
		await this.schedule();
		return this.attachment(input.id) as AttachmentRecord;
	}

	// --- Versions ---------------------------------------------------------------------------------

	/** The versions, newest first. `maxDays` is the setting of the organization: a version that is older is not there. */
	versions(maxDays: number | null): VersionRecord[] {
		return this.history.list(Date.now(), maxDays);
	}

	/** One version with its content and its attachments, or null when there is no such version. */
	version(
		id: string,
		maxDays: number | null,
	): { version: VersionRecord; content: string; attachments: AttachmentRecord[] } | null {
		const version = this.history.find(id, Date.now(), maxDays);
		if (!version) return null;
		return {
			version,
			content: this.history.content(version),
			attachments: this.history.attachments(version).map(toAttachment),
		};
	}

	/** One attachment of a version, or null. */
	versionAttachment(id: string, attachmentId: string, maxDays: number | null): AttachmentRecord | null {
		const version = this.history.find(id, Date.now(), maxDays);
		if (!version) return null;
		return (
			this.history
				.attachments(version)
				.map(toAttachment)
				.find((entry) => entry.id === attachmentId) ?? null
		);
	}

	/** Makes a version of the current content, with a name. `repeated` tells that the call has a key that was used. */
	async createVersion(
		input: VersionCreate,
	): Promise<{ version: VersionRecord; created: boolean; repeated: boolean } | DocumentRefusal> {
		const { kind, name, baseRevision, request, maxDays } = input;
		const find = (id: string) => this.history.find(id, Date.now(), maxDays);
		// The value of the key has the hash of the call and the id of the version, so a retry finds the version.
		const known = request ? this.docLog.editHash(request.key, Date.now()) : null;
		if (known !== null) {
			const [hash, id = ""] = known.split(" ");
			if (hash !== request?.requestHash || id === "") return OTHER_REQUEST;
			const version = find(id);
			return version ? { version, created: false, repeated: true } : NO_VERSION;
		}
		const row = this.row();
		const live = kind === "doc" ? this.current() : null;
		const revision = live?.revision ?? row?.revision ?? 0;
		if (baseRevision !== null && baseRevision !== revision) return changedSince(revision, baseRevision);
		if (!row || revision === 0) {
			return {
				error: { code: "invalid", message: "Nobody wrote in the document yet, so there is no content to keep." },
			};
		}
		const current = {
			revision,
			modifiedAt: live?.modifiedAt ?? row.modifiedAt,
			content: () => (live ? docJson(live.doc) : row.content),
			attachments: () => (live ? docImages(live.doc) : []),
		};
		this.createTables();
		const now = Date.now();
		const result = this.ctx.storage.transactionSync(() => {
			const made = this.history.create(current, name, Math.max(now, current.modifiedAt));
			if (typeof made !== "string" && request) {
				this.docLog.putEditKey(request.key, `${request.requestHash} ${made.id}`, now);
			}
			return made;
		});
		if (typeof result === "string") return nameRefused(result);
		await this.schedule();
		return { version: find(result.id) as VersionRecord, created: result.created, repeated: false };
	}

	/** Gives a version a name, or removes it with null. `deleted` has the versions that went away with it. */
	async renameVersion(
		id: string,
		name: string | null,
		maxDays: number | null,
		dryRun: boolean,
	): Promise<{ version: VersionRecord; changed: boolean; deleted: string[] } | DocumentRefusal> {
		const now = Date.now();
		const version = this.history.find(id, now, maxDays);
		if (!version) return NO_VERSION;
		this.createTables();
		const result = this.ctx.storage.transactionSync(() => this.history.rename(version, name, now, maxDays, dryRun));
		if (typeof result === "string") return nameRefused(result);
		if (!dryRun) await this.schedule();
		return { version: { ...version, name }, changed: version.name !== name, deleted: result.deleted };
	}

	/** Deletes versions. Returns the ids that the document had. The alarm deletes the bytes that nothing uses then. */
	async deleteVersions(ids: string[], dryRun: boolean): Promise<string[]> {
		// An object that nobody wrote gets no tables from this call.
		if (!this.hasTables()) return [];
		this.createTables();
		const deleted = this.ctx.storage.transactionSync(() => this.history.delete(ids, dryRun));
		if (!dryRun && deleted.length > 0) await this.schedule();
		return deleted;
	}

	// --- Comments ---------------------------------------------------------------------------------

	/** The threads of a doc or a sheet, oldest first, with their places at `revision`. */
	threads(
		kind: DocumentKind,
		filter: { state?: ThreadState | undefined; threadId?: string | undefined },
	): { revision: number; threads: CommentThread[] } {
		const { revision, subject } = this.commented(kind);
		return { revision, threads: this.comments.list(subject, filter) };
	}

	/** What the threads are about now. For a doc, it also reads the places of the threads into the memory. */
	private commented(kind: DocumentKind): { revision: number; subject: CommentSubject } {
		if (kind === "sheet") return { revision: this.row()?.revision ?? 0, subject: { tabs: this.sheetTabs() } };
		const { revision, doc } = this.current();
		return { revision, subject: { doc } };
	}

	/** The name of each tab of a sheet by its id, in order. It reads the list of the tabs only, and no cell. */
	private sheetTabs(): Map<string, string> {
		const tabs = this.hasTables()
			? this.sql
					.exec<{ id: string; name: string }>(
						`SELECT tab.value ->> '$.id' AS id, tab.value ->> '$.name' AS name
						FROM document, json_each(document.content, '$.tabs') AS tab ORDER BY tab.key`,
					)
					.toArray()
			: [];
		return new Map((tabs.length > 0 ? tabs : [FIRST_TAB]).map(({ id, name }) => [id, name]));
	}

	/** The principals with a comment in a thread. */
	threadPeople(threadId: string): string[] {
		return this.comments.people(threadId);
	}

	/** The comments of the list that exist, for the check of the notifications. */
	existingComments(ids: string[]): string[] {
		return this.comments.existing(ids);
	}

	/** Starts a thread, or adds a comment to one. The comment and its notifications are one transaction. */
	async addComment(input: CommentWrite): Promise<CommentResult | DocumentRefusal> {
		const { kind, target, request, author } = input;
		// The value of the key has the hash of the call and the two ids, so a retry finds the comment.
		const known = request ? this.docLog.editHash(request.key, Date.now()) : null;
		if (known !== null) {
			const [hash, threadId = "", commentId = ""] = known.split(" ");
			if (hash !== request?.requestHash || commentId === "") return OTHER_REQUEST;
			return this.commentResult(kind, threadId, commentId, false);
		}
		const { revision, subject } = this.commented(kind);
		let place: NewPlace | null = null;
		const replace = "threadId" in target ? null : target.replace;
		if ("threadId" in target) {
			if (this.comments.people(target.threadId).length === 0) return NO_THREAD;
		} else if (target.place) {
			const found = this.newPlace(subject, target.place, target.baseRevision ?? revision, replace);
			if ("error" in found) return found;
			place = found;
		}
		const quote = place && "at" in place ? [quoteAt(place.doc, place.at).slice(0, COMMENT_LIMITS.quoteChars)] : [];
		const agentId = "limited" in target && target.limited ? author.principal_id : null;
		const full =
			this.comments.full("threadId" in target ? target : { agentId }) ??
			this.comments.tooLarge([input.text, ...quote, ...(replace === null ? [] : [replace])]);
		if (full) return { error: { code: "invalid", message: full } };
		this.createTables();
		const now = Date.now();
		const made = this.ctx.storage.transactionSync(() => {
			const ids =
				"threadId" in target
					? { threadId: target.threadId, commentId: this.comments.insert(target.threadId, input, now) }
					: this.comments.startThread(place, replace, input, now);
			if (request) {
				this.docLog.putEditKey(request.key, `${request.requestHash} ${ids.threadId} ${ids.commentId}`, now);
			}
			const places = "places" in ids ? ids.places : this.comments.places;
			if (place && "at" in place) this.comments.store(revision, places);
			return { ...ids, places };
		});
		this.comments.places = made.places;
		await this.commentsChanged();
		return this.commentResult(kind, made.threadId, made.commentId, true);
	}

	/** Changes the text of a comment. Only its author can do this. */
	async editComment(input: CommentEdit): Promise<CommentResult | DocumentRefusal> {
		const { kind, threadId, commentId, author, text } = input;
		const comment = this.comments.find(threadId, commentId);
		if (!comment) return NO_COMMENT;
		if (comment.authorId !== author.principal_id) {
			return { error: { code: "forbidden", message: "Only the author of a comment can change its text." } };
		}
		if (comment.text === text) return this.commentResult(kind, threadId, commentId, false);
		const full = this.comments.tooLarge([text], comment.text);
		if (full) return { error: { code: "invalid", message: full } };
		this.ctx.storage.transactionSync(() =>
			this.comments.change(threadId, commentId, input, comment.mentions, Date.now()),
		);
		await this.commentsChanged();
		return this.commentResult(kind, threadId, commentId, true);
	}

	/**
	 * Deletes one comment, or a full thread with null. `all` is true for a caller that can delete the comments of others.
	 * Without it, each deleted comment must be a comment of the caller.
	 */
	async deleteComments(input: {
		kind: DocumentKind;
		threadId: string;
		commentId: string | null;
		principalId: string;
		all: boolean;
	}): Promise<{ threadDeleted: boolean } | DocumentRefusal> {
		const { threadId, commentId, principalId, all } = input;
		const people = this.comments.people(threadId);
		if (people.length === 0) return NO_THREAD;
		const comment = commentId === null ? null : this.comments.find(threadId, commentId);
		if (commentId !== null && !comment) return NO_COMMENT;
		const authors = comment ? [comment.authorId] : people;
		if (!all && authors.some((id) => id !== principalId)) {
			const message =
				"You can delete your own comments only. The owner of the document, or a manager of its shared drive, can delete the comments of others.";
			return { error: { code: "forbidden", message } };
		}
		const { revision } = this.commented(input.kind);
		const { places } = this.comments;
		const result = this.ctx.storage.transactionSync(() => {
			const threadDeleted = this.comments.delete(threadId, commentId);
			const left = threadDeleted && places ? new Map([...places].filter(([id]) => id !== threadId)) : places;
			if (threadDeleted && places?.has(threadId)) this.comments.store(revision, left);
			return { threadDeleted, left };
		});
		this.comments.places = result.left;
		await this.commentsChanged();
		return { threadDeleted: result.threadDeleted };
	}

	/** Resolves a thread, or opens it again. `limited` is true for a caller with a limit of open threads. */
	async setThreadState(
		kind: DocumentKind,
		threadId: string,
		state: ThreadState,
		actor: DocumentAuthor,
		limited: boolean,
	): Promise<{ thread: CommentThread; revision: number; changed: boolean } | DocumentRefusal> {
		const { revision, subject } = this.commented(kind);
		const [before] = this.comments.list(subject, { threadId });
		if (!before) return NO_THREAD;
		if (before.suggestion) {
			const message =
				"The thread is a suggestion. It ends with comments.accept or comments.reject, and stays closed then.";
			return { error: { code: "invalid", message } };
		}
		if (before.state === state) return { thread: before, revision, changed: false };
		const full = limited && state === "open" ? this.comments.agentFull(actor.principal_id) : null;
		if (full) return { error: { code: "invalid", message: full } };
		this.comments.setState(threadId, state, actor, Date.now());
		await this.commentsChanged();
		const [thread = before] = this.comments.list(subject, { threadId });
		return { thread, revision, changed: true };
	}

	/** Puts the text of a suggestion into the doc, and ends the suggestion. The two are one transaction. */
	async acceptSuggestion(input: SuggestionAccept): Promise<SuggestionAcceptResult | DocumentRefusal> {
		const { threadId, dryRun, request } = input;
		const { revision, doc, modifiedAt } = this.current();
		const [thread] = this.comments.list({ doc }, { threadId });
		if (!thread) return NO_THREAD;
		const same = { thread, revision, changed: false, modifiedAt, size: 0, text: "" };
		const used = dryRun ? null : this.usedKey(request);
		if (used !== null) return used === "same" ? { ...same, block: null } : used;
		const suggestion = this.openSuggestion(threadId);
		if ("error" in suggestion) return suggestion;
		const place = this.comments.places?.get(threadId);
		const edit = place && { at: place, find: suggestion.quote, replace: suggestion.replace };
		const edited = edit && editSteps(doc, [], doc, [edit]);
		if (!edited || "problem" in edited) {
			const message =
				"Somebody changed the text of the suggestion, so nobody can accept it now. Read the doc and the thread again.";
			return { error: { code: "conflict", message } };
		}
		const blocks = this.editedBlocks(doc, edited.doc);
		if ("error" in blocks) return blocks;
		const [block = null] = blocks;
		if (dryRun) return { ...same, changed: true, block };
		this.change(input, edited.doc, edited.steps, {
			request: null,
			clientId: null,
			editKey: request,
			accepts: input,
		});
		this.sockets.publish({ type: "comments" });
		await this.tellNow();
		const [ended = thread] = this.comments.list({ doc: edited.doc }, { threadId });
		return { ...this.written(), thread: ended, block };
	}

	/** Ends a suggestion without a change of the doc. `editor` is true for a caller that can change the doc. */
	async rejectSuggestion(
		input: SuggestionEnd & { editor: boolean },
	): Promise<{ thread: CommentThread; revision: number; changed: boolean } | DocumentRefusal> {
		const { threadId, author, editor } = input;
		const { revision, doc } = this.current();
		const [before] = this.comments.list({ doc }, { threadId });
		if (!before) return NO_THREAD;
		// Before the check of the end: a different commenter gets the same answer for each suggestion.
		if (before.suggestion && !editor && before.suggestion.author.principal_id !== author.principal_id) {
			const message = "You need the editor role to reject the suggestion of somebody else.";
			return { error: { code: "forbidden", message } };
		}
		if (before.suggestion?.result === "rejected") return { thread: before, revision, changed: false };
		const suggestion = this.openSuggestion(threadId);
		if ("error" in suggestion) return suggestion;
		this.ctx.storage.transactionSync(() => this.comments.endSuggestion(input, "rejected", Date.now()));
		await this.commentsChanged();
		const [thread = before] = this.comments.list({ doc }, { threadId });
		return { thread, revision, changed: true };
	}

	/** The suggestion of a thread, or the refusal for a thread that has none and for a suggestion that ended. */
	private openSuggestion(threadId: string): SuggestionRecord | DocumentRefusal {
		const suggestion = this.comments.suggestion(threadId);
		if (!suggestion) return NO_SUGGESTION;
		if (suggestion.result === null) return suggestion;
		return { error: { code: "conflict", message: `Somebody already ${suggestion.result} the suggestion.` } };
	}

	/** The place of a new thread in the document as it is now, or the refusal. */
	private newPlace(
		subject: CommentSubject,
		place: NonNullable<Extract<CommentTarget, { place: unknown }>["place"]>,
		baseRevision: number,
		replace: string | null,
	): NewPlace | DocumentRefusal {
		if ("doc" in subject) {
			if ("cell" in place) return { error: { code: "invalid", message: "cell is for a sheet. In a doc, set find." } };
			const at = this.placeNow(place, baseRevision, replace);
			return "error" in at ? at : { at, doc: subject.doc };
		}
		if (!("cell" in place)) return { error: { code: "invalid", message: "In a sheet, set cell and tab_id." } };
		const id = place.tabId ?? [...subject.tabs.keys()][0] ?? "";
		const name = subject.tabs.get(id);
		if (name === undefined) {
			const message = `The sheet has no tab ${id}. Read the tabs with sheets.get.`;
			return { error: { code: "not_found", message } };
		}
		return { tab: { id, name }, cell: place.cell };
	}

	/**
	 * The place of a new thread in the newest doc, from the place in the doc that the caller read. With `replace`, it is
	 * the place of a suggestion, and its text must be the same in the two docs.
	 */
	private placeNow(
		place: { find: string } | DocPlace,
		baseRevision: number,
		replace: string | null,
	): DocPlace | DocumentRefusal {
		const refuse = (code: "invalid" | "conflict", message: string): DocumentRefusal => ({ error: { code, message } });
		const { revision } = this.current();
		const from = this.changesFrom(baseRevision);
		if (!from) {
			return refuse(
				"conflict",
				`The doc does not keep revision ${baseRevision}. It is at revision ${revision}. Read it again.`,
			);
		}
		let at: DocPlace | null;
		if ("find" in place) {
			const found = placeOfText(from.before, place.find);
			if (found === "none") {
				return refuse(
					"invalid",
					"The text of find is not in the doc. It must be plain text of one paragraph, without the signs of Markdown.",
				);
			}
			if (found === "many") {
				return refuse("invalid", "The text of find is in the doc more than one time. Use a longer text.");
			}
			at = found;
		} else {
			if (place.to > from.before.content.size || quoteAt(from.before, place).trim() === "") {
				return refuse("invalid", "The range has no text at that revision.");
			}
			at = place;
		}
		const quote = replace === null ? null : suggestText(from.before, at);
		if (replace !== null && quote === null) {
			return refuse(
				"invalid",
				`The place of a suggestion must be in one paragraph, heading, list item or code block, without an image, and have at most ${COMMENT_LIMITS.suggestChars} characters.`,
			);
		}
		if (replace !== null && quote === replace) return refuse("invalid", "The new text is the same as the old text.");
		for (const step of from.newer.flat()) at = at && mapPlace(at, step.getMap());
		if (at && quote !== null && quoteAt(this.current().doc, at) !== quote) {
			return refuse(
				"conflict",
				`Somebody changed that text after revision ${baseRevision}. The doc is at revision ${revision}. Read it again.`,
			);
		}
		return (
			at ??
			refuse(
				"conflict",
				`Somebody deleted that text after revision ${baseRevision}. The doc is at revision ${revision}.`,
			)
		);
	}

	private commentResult(
		kind: DocumentKind,
		threadId: string,
		commentId: string,
		changed: boolean,
	): CommentResult | DocumentRefusal {
		const { revision, subject } = this.commented(kind);
		const [thread] = this.comments.list(subject, { threadId });
		// After a retry, the comment or its thread can be gone.
		if (!thread?.comments.some((comment) => comment.id === commentId)) return NO_COMMENT;
		return { thread, commentId, revision, changed };
	}

	/** After a change of a thread: the open pages read the threads again, and the alarm sends the notifications. */
	private async commentsChanged(): Promise<void> {
		this.sockets.publish({ type: "comments" });
		await this.schedule();
	}

	/** Puts each notification that waits into the feed of its principal. The feed knows a second delivery by its id. */
	private async sendNotices(): Promise<void> {
		const notices = this.comments.due(Date.now(), NOTICE_BATCH);
		await Promise.all(
			notices.map(async (notice) => {
				const attempts = notice.attempts + 1;
				let retryAt: number | null = null;
				try {
					await this.sendNotice(notice);
				} catch (error) {
					const last = attempts >= NOTIFY_MAX_ATTEMPTS;
					if (!last) retryAt = Date.now() + backoff(attempts);
					log(last ? "error" : "warn", "a notification of a comment did not reach its principal", {
						attempts,
						error: error instanceof Error ? error.message : String(error),
					});
				}
				this.comments.tried(notice.id, retryAt);
			}),
		);
	}

	private async sendNotice({ principalId, message }: CommentNotice): Promise<void> {
		const { actor, created_at, ...comment } = message;
		await this.env.PRINCIPAL.get(this.env.PRINCIPAL.idFromName(principalId)).recordChatActivity([
			{
				// A thread can give two items: one for its start, and one for the end of its suggestion.
				id: `comment:${comment.comment_id}${comment.reason === "accepted" || comment.reason === "rejected" ? `:${comment.reason}` : ""}`,
				kind: "document_comment",
				// The item is not about a room.
				room_id: "",
				room_name: null,
				message_id: comment.comment_id,
				parent_id: null,
				seq: 0,
				parent_seq: null,
				actor,
				emoji: null,
				preview: "",
				// The name of the doc and of the author come from others.
				untrusted: true,
				comment,
				created_at,
			},
		]);
	}

	/** Deletes the versions that are too old. Without the setting, it deletes nothing and the alarm tries again. */
	private async thinVersions(): Promise<void> {
		const due = this.history.nextThin();
		if (due === null || due > Date.now()) return;
		let maxDays: number | null;
		try {
			({ max_days: maxDays } = await readVersionSettings(this.env.DIRECTORY));
		} catch (error) {
			this.retryAt = Date.now() + SWEEP_RETRY_MS;
			log("warn", "the setting of the version history did not load", {
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		// `destroy()` can run while the call waits. The tables are then gone.
		if (this.history.nextThin() === null) return;
		this.createTables();
		this.ctx.storage.transactionSync(() => this.history.thin(Date.now(), maxDays));
	}

	/**
	 * Deletes the document and the bytes of its attachments. The drive calls this after its item is
	 * deleted permanently. A failed R2 delete throws, and the outbox of the drive calls again.
	 */
	async destroy(): Promise<void> {
		this.sockets.endAll();
		// The delete of the tables takes the counts with it.
		this.editCounts();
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
		this.forget();
	}

	/**
	 * Sets the alarm for the next work of the object, when no earlier alarm waits: the write of the content, the message
	 * for the drive, the audit lines, the delete of attachments, and the delete of old changes and old versions. The alarm does
	 * all the work that is due, so an early alarm is safe.
	 */
	private async schedule(): Promise<void> {
		const times = [this.docLog.nextPrune()];
		if (this.live?.unwritten) times.push(this.live.modifiedAt + WRITE_DELAY_MS);
		for (const count of this.counts?.values() ?? []) times.push(count.lineAt + AUDIT_INTERVAL_MS);
		if (this.hasTables() && this.sql.exec("SELECT 1 AS found FROM pending").toArray().length > 0) {
			times.push(this.retryAt ?? this.notifyAfter);
		}
		if (this.hasTable("attachments")) {
			const { oldest } = this.sql
				.exec<{ oldest: number | null }>("SELECT MIN(unused_since) AS oldest FROM attachments")
				.one();
			times.push(oldest === null ? null : oldest + ATTACHMENT_KEEP_MS);
			// Deletes in R2 that wait, after a failure or a restore.
			const waits = this.sql.exec("SELECT 1 AS found FROM attachment_deletes LIMIT 1").toArray().length > 0;
			if (waits) times.push(this.retryAt ?? Date.now());
		}
		const thin = this.history.nextThin();
		// After a failure, the versions that are due wait for the next try.
		times.push(this.comments.nextDue());
		times.push(thin !== null && thin <= Date.now() ? (this.retryAt ?? thin) : thin);
		const next = Math.min(...times.filter((time): time is number => time !== null));
		if (Number.isFinite(next)) await this.wakeAt(next);
	}

	/** Sets the alarm, when no earlier alarm waits. */
	private async wakeAt(due: number): Promise<void> {
		const time = Math.max(due, Date.now());
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > time) await this.ctx.storage.setAlarm(time);
	}

	/**
	 * Deletes each attachment that the content did not use for `ATTACHMENT_KEEP_MS`, and that no version uses. The rows go first,
	 * with their keys into `attachment_deletes`, in one transaction. Thus a write that uses an attachment
	 * again is refused, and never gets an attachment without bytes. Then R2 deletes the bytes.
	 */
	private async sweep(): Promise<void> {
		if (!this.hasTable("attachments")) return;
		const before = Date.now() - ATTACHMENT_KEEP_MS;
		this.ctx.storage.transactionSync(() => {
			this.history.keepAttachments(before);
			this.sql.exec(
				`INSERT OR IGNORE INTO attachment_deletes (blob_key)
					SELECT blob_key FROM attachments WHERE unused_since IS NOT NULL AND unused_since <= ?`,
				before,
			);
			this.sql.exec("DELETE FROM attachments WHERE unused_since IS NOT NULL AND unused_since <= ?", before);
		});
		for (;;) {
			const keys = this.sql
				.exec<{ blob_key: string }>("SELECT blob_key FROM attachment_deletes ORDER BY blob_key LIMIT ?", DELETE_BATCH)
				.toArray()
				.map((row) => row.blob_key);
			if (keys.length === 0) break;
			try {
				await this.env.BLOBS.delete(keys);
			} catch (error) {
				this.retryAt = Date.now() + SWEEP_RETRY_MS;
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
	}

	/**
	 * The work of one alarm: the write of the content, the message for the drive, the audit lines, then the old changes
	 * and versions, and the attachments that nothing uses.
	 */
	override async alarm(): Promise<void> {
		// A doc of a rebuild waits for the directory (`rebuildHold`).
		if (await rebuildHold(this.ctx, this.env.DIRECTORY, () => this.schedule())) return;
		this.retryAt = null;
		this.writeLive();
		this.ctx.storage.transactionSync(() => this.flushCounts(Date.now()));
		await this.notifyDrive();
		await this.sendNotices();
		const prune = this.docLog.nextPrune();
		if (prune !== null && prune <= Date.now()) this.ctx.storage.transactionSync(() => this.docLog.prune(Date.now()));
		await this.thinVersions();
		await this.sweep();
		await this.schedule();
	}

	/**
	 * Tells the drive of the item about the last change. The drive drops a revision that it has. While people type, the
	 * drive gets one message in `NOTIFY_INTERVAL_MS`. The write of an operation sets `notifyAfter` to 0.
	 */
	private async notifyDrive(): Promise<void> {
		if (!this.hasTables() || Date.now() < this.notifyAfter) return;
		const row = this.sql.exec<PendingRow>("SELECT payload, attempts FROM pending WHERE id = 1").toArray()[0];
		if (!row) return;
		const payload = JSON.parse(row.payload) as DriveMessage;
		this.notifyAfter = Date.now() + NOTIFY_INTERVAL_MS;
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
			this.sql.exec("UPDATE pending SET attempts = ? WHERE id = 1 AND payload = ?", attempts, row.payload);
			this.notifyAfter = 0;
			this.retryAt = Date.now() + backoff(attempts);
			return;
		}
		if (!this.hasTables()) return;
		// A change during the call replaced the message. That one stays, and the next alarm sends it.
		this.sql.exec("DELETE FROM pending WHERE id = 1 AND payload = ?", row.payload);
	}
}
