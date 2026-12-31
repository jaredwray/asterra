import {
	COMMENT_LIMITS,
	type CommentReason,
	type CommentThread,
	type SuggestionResult,
	type ThreadState,
} from "@asterra/contracts";
import { type DocPlace, findQuotes, mapPlace, type Quote, quoteAt, suggestText } from "@asterra/contracts/doc-model";
import { newId } from "../platform/index.ts";
import type { Step } from "./batch.ts";
import type { DocumentAuthor } from "./document.ts";
import type { Doc } from "./log.ts";

// The comment threads of a doc or a sheet: their text, their places, and the notifications that wait. The object of the
// document calls it: it knows the newest text of a doc, and it moves the places with each change.

/** What the threads are about: the newest doc, or the tabs of a sheet, with the name of each tab by its id. */
export type CommentSubject = { doc: Doc } | { tabs: ReadonlyMap<string, string> };

/** The place of a new thread: a place in the newest doc, or a cell of a tab that exists. */
export type NewPlace = { at: DocPlace; doc: Doc } | { tab: { id: string; name: string }; cell: string };

/** The places of the threads about a text, by thread id. Null for a thread whose text is not in the doc now. */
export type Places = ReadonlyMap<string, DocPlace | null>;

/** A mention in a comment. The Worker found the principal of the label. */
export interface CommentMention {
	principal_id: string;
	label: string;
}

export interface NewComment {
	author: DocumentAuthor;
	text: string;
	mentions: CommentMention[];
	/** The drive and the item of the document, for the notifications. */
	spaceId: string;
	itemId: string;
	/** The principals that the drive lets read the threads. Nobody else gets a notification. */
	readers: string[];
}

/** The end of a suggestion: who ends it, and who gets a notification. */
export type SuggestionEnd = Pick<NewComment, "author" | "spaceId" | "itemId" | "readers"> & { threadId: string };

/** A suggestion of a thread. */
export interface SuggestionRecord {
	author: DocumentAuthor;
	quote: string;
	replace: string;
	result: SuggestionResult | null;
}

/** One notification that waits for its principal. */
export interface CommentNotice {
	principalId: string;
	attempts: number;
	message: {
		space_id: string;
		item_id: string;
		thread_id: string;
		comment_id: string;
		reason: CommentReason;
		actor: DocumentAuthor;
		created_at: number;
	};
}

interface ThreadRow extends Record<string, SqlStorageValue> {
	id: string;
	state: ThreadState;
	quote: string | null;
	quote_chars: number;
	created_at: number;
	state_by: string | null;
	state_at: number | null;
}

interface CellRow extends Record<string, SqlStorageValue> {
	thread_id: string;
	tab_id: string;
	tab_name: string;
	cell: string;
}

interface SuggestionRow extends Record<string, SqlStorageValue> {
	thread_id: string;
	author: string;
	new_text: string;
	result: SuggestionResult | null;
}

interface CommentRow extends Record<string, SqlStorageValue> {
	id: string;
	thread_id: string;
	author: string;
	author_id: string;
	text: string;
	mentions: string;
	created_at: number;
	updated_at: number | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The first characters of a text. It does not end in the middle of a character of two code units. */
function start(text: string, chars: number): string {
	if (text.length <= chars) return text;
	return text.slice(0, /[\ud800-\udbff]/.test(text.charAt(chars - 1)) ? chars - 1 : chars);
}

function toComment(row: CommentRow): CommentThread["comments"][number] {
	return {
		id: row.id,
		author: JSON.parse(row.author) as DocumentAuthor,
		text: row.text,
		mentions: JSON.parse(row.mentions) as CommentMention[],
		created_at: iso(row.created_at),
		updated_at: row.updated_at === null ? null : iso(row.updated_at),
	};
}

export class DocComments {
	private readonly sql: SqlStorage;
	/** True when the instance knows that all tables are there. */
	private made = false;
	/** The places at the newest revision. Null when the doc has no thread. */
	places: Places | null = null;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	reset(): void {
		this.made = false;
		this.places = null;
	}

	/** True when the doc had a thread. After a restore, it also makes the tables that a snapshot does not have. */
	private exists(): boolean {
		const found =
			this.sql.exec("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'comment_threads'").toArray()
				.length > 0;
		if (found && !this.made) {
			this.createTables();
			this.made = true;
		}
		return found;
	}

	private createTables(): void {
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS comment_threads (
				seq INTEGER PRIMARY KEY,
				id TEXT NOT NULL UNIQUE,
				state TEXT NOT NULL,
				starter TEXT NOT NULL,
				quote TEXT,
				quote_chars INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				state_by TEXT,
				state_at INTEGER
			)`,
		);
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS comments (
				seq INTEGER PRIMARY KEY,
				id TEXT NOT NULL UNIQUE,
				thread_id TEXT NOT NULL,
				author TEXT NOT NULL,
				author_id TEXT NOT NULL,
				text TEXT NOT NULL,
				mentions TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER
			)`,
		);
		this.sql.exec("CREATE INDEX IF NOT EXISTS comments_by_thread ON comments (thread_id, seq)");
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS comment_suggestions (
				thread_id TEXT PRIMARY KEY,
				author TEXT NOT NULL,
				new_text TEXT NOT NULL,
				result TEXT
			)`,
		);
		// The cell of a thread in a sheet, with the name of its tab at the start. No change of the sheet moves it.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS comment_cells (
				thread_id TEXT PRIMARY KEY,
				tab_id TEXT NOT NULL,
				tab_name TEXT NOT NULL,
				cell TEXT NOT NULL
			)`,
		);
		// The places of all threads at one revision, in one row: JSON of `{ [thread id]: [from, to] }`.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS comment_places (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				revision INTEGER NOT NULL,
				places TEXT NOT NULL
			)`,
		);
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS comment_outbox (
				id TEXT PRIMARY KEY,
				comment_id TEXT NOT NULL,
				principal_id TEXT NOT NULL,
				message TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				due_at INTEGER NOT NULL
			)`,
		);
	}

	// --- Places -----------------------------------------------------------------------------------

	/** The stored places with their revision, or null when the doc has no thread. */
	stored(): { revision: number; places: Places } | null {
		if (!this.exists()) return null;
		const ids = this.sql
			.exec<{ id: string }>("SELECT id FROM comment_threads WHERE quote IS NOT NULL ORDER BY seq")
			.toArray();
		const row = this.sql
			.exec<{ revision: number; places: string }>("SELECT revision, places FROM comment_places WHERE id = 1")
			.toArray()[0];
		if (ids.length === 0) return null;
		const known = JSON.parse(row?.places ?? "{}") as Record<string, [number, number]>;
		const places = ids.map(({ id }): [string, DocPlace | null] => {
			const place = known[id];
			return [id, place ? { from: place[0], to: place[1] } : null];
		});
		return { revision: row?.revision ?? -1, places: new Map(places) };
	}

	/** In the transaction of the caller: stores the places at a revision. A doc with no thread writes no row. */
	store(revision: number, places: Places | null): void {
		if (places === null) return;
		const json = Object.fromEntries(
			[...places].flatMap(([id, place]) => (place ? [[id, [place.from, place.to]]] : [])),
		);
		this.sql.exec(
			`INSERT INTO comment_places (id, revision, places) VALUES (1, ?, ?)
			ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, places = excluded.places`,
			revision,
			JSON.stringify(json),
		);
	}

	/**
	 * After a restore gave the doc a new revision. The export writes the content first and has no change in the middle, so
	 * the places of a snapshot are for its content.
	 */
	restored(revision: number): void {
		if (this.exists()) this.sql.exec("UPDATE comment_places SET revision = ?", revision);
	}

	/**
	 * The places after the steps of a change. `added` has the new doc and its changed blocks when the change can bring a
	 * text back: a thread without a place then gets the place of its quote.
	 */
	moved(
		steps: readonly Step[],
		added: { doc: Doc; blocks: ReadonlySet<Doc> } | null,
	): { places: Places | null; found: boolean } {
		if (this.places === null) return { places: null, found: false };
		const places = movePlaces(this.places, steps);
		const lost = added ? [...places].flatMap(([id, place]) => (place ? [] : [id])) : [];
		const back = added && lost.length > 0 ? findQuotes(added.doc, this.quotes(lost), added.blocks) : null;
		for (const [id, place] of back ?? []) places.set(id, place);
		return { places, found: (back?.size ?? 0) > 0 };
	}

	private quotes(ids: string[]): Map<string, Quote> {
		const rows = this.sql.exec<{ id: string; quote: string; quote_chars: number }>(
			`SELECT id, quote, quote_chars FROM comment_threads
			WHERE quote IS NOT NULL AND id IN (SELECT value FROM json_each(?))`,
			JSON.stringify(ids),
		);
		return new Map([...rows].map((row) => [row.id, { text: row.quote, chars: row.quote_chars }]));
	}

	// --- Threads ----------------------------------------------------------------------------------

	/** The threads, oldest first. */
	list(
		subject: CommentSubject,
		filter: { state?: ThreadState | undefined; threadId?: string | undefined } = {},
	): CommentThread[] {
		if (!this.exists()) return [];
		const { state = null, threadId = null } = filter;
		const where = "(?1 IS NULL OR t.state = ?1) AND (?2 IS NULL OR t.id = ?2)";
		const threads = this.sql
			.exec<ThreadRow>(`SELECT * FROM comment_threads t WHERE ${where} ORDER BY t.seq`, state, threadId)
			.toArray();
		const comments = new Map<string, CommentThread["comments"]>(threads.map((thread) => [thread.id, []]));
		for (const row of this.sql.exec<CommentRow>(
			`SELECT c.* FROM comment_threads t JOIN comments c ON c.thread_id = t.id WHERE ${where} ORDER BY c.seq`,
			state,
			threadId,
		)) {
			comments.get(row.thread_id)?.push(toComment(row));
		}
		const suggestions = new Map(
			this.sql
				.exec<SuggestionRow>(
					`SELECT s.* FROM comment_threads t JOIN comment_suggestions s ON s.thread_id = t.id WHERE ${where}`,
					state,
					threadId,
				)
				.toArray()
				.map((row) => [row.thread_id, row]),
		);
		const cells = new Map(
			this.sql
				.exec<CellRow>(
					`SELECT p.* FROM comment_threads t JOIN comment_cells p ON p.thread_id = t.id WHERE ${where}`,
					state,
					threadId,
				)
				.toArray()
				.map((row) => [row.thread_id, row]),
		);
		const doc = "doc" in subject ? subject.doc : null;
		const tabs = "tabs" in subject ? subject.tabs : null;
		return threads.map((row) => {
			const place = (doc && this.places?.get(row.id)) ?? null;
			const cell = cells.get(row.id);
			const suggestion = suggestions.get(row.id);
			return {
				id: row.id,
				state: row.state,
				place: doc && place && { ...place, block: doc.resolve(place.from).index(0) },
				quote: row.quote,
				quote_chars: row.quote_chars,
				cell: cell
					? {
							tab_id: cell.tab_id,
							cell: cell.cell,
							tab_name: tabs?.get(cell.tab_id) ?? cell.tab_name,
							tab_exists: tabs?.has(cell.tab_id) ?? false,
						}
					: null,
				created_at: iso(row.created_at),
				state_by: row.state_by === null ? null : (JSON.parse(row.state_by) as DocumentAuthor),
				state_at: row.state_at === null ? null : iso(row.state_at),
				suggestion: suggestion
					? {
							author: JSON.parse(suggestion.author) as DocumentAuthor,
							replace: suggestion.new_text,
							result: suggestion.result,
							applies: !!doc && suggestion.result === null && place !== null && suggestText(doc, place) === row.quote,
						}
					: null,
				comments: comments.get(row.id) ?? [],
			};
		});
	}

	/** The suggestion of a thread, or null for a thread that is not a suggestion. */
	suggestion(threadId: string): SuggestionRecord | null {
		if (!this.exists()) return null;
		const row = this.sql
			.exec<SuggestionRow & { quote: string }>(
				`SELECT s.*, t.quote FROM comment_suggestions s JOIN comment_threads t ON t.id = s.thread_id
				WHERE s.thread_id = ?`,
				threadId,
			)
			.toArray()[0];
		return row
			? {
					author: JSON.parse(row.author) as DocumentAuthor,
					quote: row.quote,
					replace: row.new_text,
					result: row.result,
				}
			: null;
	}

	/** The principals with a comment in a thread. */
	people(threadId: string): string[] {
		if (!this.exists()) return [];
		return this.sql
			.exec<{ author_id: string }>("SELECT DISTINCT author_id FROM comments WHERE thread_id = ?", threadId)
			.toArray()
			.map((row) => row.author_id);
	}

	/** The comments of the list that exist. */
	existing(ids: readonly string[]): string[] {
		if (!this.exists()) return [];
		return this.sql
			.exec<{ id: string }>("SELECT id FROM comments WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids))
			.toArray()
			.map((row) => row.id);
	}

	/** The reason why the document takes no new comment, or null. `agentId` is set when an agent starts a thread. */
	full(target: { threadId: string } | { agentId: string | null }): string | null {
		if (!this.exists()) return null;
		if ("threadId" in target) {
			const comments = this.count("SELECT COUNT(*) AS n FROM comments WHERE thread_id = ?", target.threadId);
			return comments >= COMMENT_LIMITS.comments
				? `A thread can have at most ${COMMENT_LIMITS.comments} comments. Start a new thread.`
				: null;
		}
		if (this.count("SELECT COUNT(*) AS n FROM comment_threads") >= COMMENT_LIMITS.threads) {
			return `A doc or a sheet can have at most ${COMMENT_LIMITS.threads} threads. Delete old threads first.`;
		}
		return target.agentId === null ? null : this.agentFull(target.agentId);
	}

	/** The reason why an agent cannot have one more open thread, or null. */
	agentFull(agentId: string): string | null {
		const open = "SELECT COUNT(*) AS n FROM comment_threads WHERE state = 'open' AND starter = ?";
		return this.count(open, agentId) >= COMMENT_LIMITS.agentOpenThreads
			? `An agent can have at most ${COMMENT_LIMITS.agentOpenThreads} open threads in one doc or one sheet. Resolve a thread or reject a suggestion first.`
			: null;
	}

	/** The reason why the document takes no more text, or null. `old` is the text that the new text replaces. */
	tooLarge(texts: readonly string[], old = ""): string | null {
		const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
		const added = texts.reduce((sum, text) => sum + bytes(text), -bytes(old));
		if (added <= 0 || !this.exists()) return null;
		const stored = this.count(
			`SELECT (SELECT COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) FROM comments)
				+ (SELECT COALESCE(SUM(LENGTH(CAST(quote AS BLOB))), 0) FROM comment_threads)
				+ (SELECT COALESCE(SUM(LENGTH(CAST(new_text AS BLOB))), 0) FROM comment_suggestions) AS n`,
		);
		return stored + added > COMMENT_LIMITS.docBytes
			? "The threads of the document are too large. Delete old threads first."
			: null;
	}

	private count(query: string, ...values: string[]): number {
		return this.sql.exec<{ n: number }>(query, ...values).one().n;
	}

	/**
	 * In the transaction of the caller: starts a thread. With `replace`, it is a suggestion of a new text for its place.
	 * Returns its id and the new places.
	 */
	startThread(
		place: NewPlace | null,
		replace: string | null,
		comment: NewComment,
		now: number,
	): { threadId: string; commentId: string; places: Places | null } {
		this.createTables();
		const threadId = newId("cth", now);
		const text = place && "at" in place ? place : null;
		const quote = text && quoteAt(text.doc, text.at);
		this.sql.exec(
			"INSERT INTO comment_threads (id, state, starter, quote, quote_chars, created_at) VALUES (?, 'open', ?, ?, ?, ?)",
			threadId,
			comment.author.principal_id,
			quote && start(quote, COMMENT_LIMITS.quoteChars),
			quote?.length ?? 0,
			now,
		);
		if (place && "cell" in place) {
			this.sql.exec(
				"INSERT INTO comment_cells (thread_id, tab_id, tab_name, cell) VALUES (?, ?, ?, ?)",
				threadId,
				place.tab.id,
				place.tab.name,
				place.cell,
			);
		}
		if (replace !== null) {
			this.sql.exec(
				"INSERT INTO comment_suggestions (thread_id, author, new_text) VALUES (?, ?, ?)",
				threadId,
				JSON.stringify(comment.author),
				replace,
			);
		}
		const commentId = this.insert(threadId, comment, now, replace === null ? "comment" : "suggestion");
		return { threadId, commentId, places: text ? new Map(this.places ?? []).set(threadId, text.at) : this.places };
	}

	/** In the transaction of the caller: adds a comment to the end of a thread. `reason` is for its readers. */
	insert(threadId: string, comment: NewComment, now: number, reason: CommentReason = "reply"): string {
		const { author, text, mentions } = comment;
		const commentId = newId("cmt", now);
		this.sql.exec(
			"INSERT INTO comments (id, thread_id, author, author_id, text, mentions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			commentId,
			threadId,
			JSON.stringify(author),
			author.principal_id,
			text,
			JSON.stringify(mentions),
			now,
		);
		const reasons = new Map<string, CommentReason>();
		// A new thread tells the owner of the document. The Worker put the owner in the readers.
		for (const id of comment.readers) reasons.set(id, reason);
		for (const { principal_id: id } of mentions) reasons.set(id, "mention");
		this.notify(threadId, commentId, comment, reasons, now);
		return commentId;
	}

	/** In the transaction of the caller: puts a notification for each reader into the outbox. */
	private notify(
		threadId: string,
		commentId: string,
		{ author, spaceId, itemId, readers }: Pick<NewComment, "author" | "spaceId" | "itemId" | "readers">,
		reasons: ReadonlyMap<string, CommentReason>,
		now: number,
	): void {
		for (const [principalId, reason] of reasons) {
			if (principalId === author.principal_id || !readers.includes(principalId)) continue;
			const message: CommentNotice["message"] = {
				space_id: spaceId,
				item_id: itemId,
				thread_id: threadId,
				comment_id: commentId,
				reason,
				actor: author,
				created_at: now,
			};
			this.sql.exec(
				"INSERT OR IGNORE INTO comment_outbox (id, comment_id, principal_id, message, due_at) VALUES (?, ?, ?, ?, ?)",
				`${commentId}/${principalId}/${reason}`,
				commentId,
				principalId,
				JSON.stringify(message),
				now,
			);
		}
	}

	/** One comment of a thread with its author, or null. */
	find(threadId: string, commentId: string): { authorId: string; text: string; mentions: CommentMention[] } | null {
		if (!this.exists()) return null;
		const row = this.sql
			.exec<CommentRow>("SELECT * FROM comments WHERE id = ? AND thread_id = ?", commentId, threadId)
			.toArray()[0];
		return row
			? { authorId: row.author_id, text: row.text, mentions: JSON.parse(row.mentions) as CommentMention[] }
			: null;
	}

	/** In the transaction of the caller: replaces the text of a comment. Only a new mention gives a notification. */
	change(threadId: string, commentId: string, comment: NewComment, old: readonly CommentMention[], now: number): void {
		this.sql.exec(
			"UPDATE comments SET text = ?, mentions = ?, updated_at = ? WHERE id = ?",
			comment.text,
			JSON.stringify(comment.mentions),
			now,
			commentId,
		);
		const known = new Set(old.map((mention) => mention.principal_id));
		const added = comment.mentions.filter((mention) => !known.has(mention.principal_id));
		const reasons = new Map(added.map((mention): [string, CommentReason] => [mention.principal_id, "mention"]));
		this.notify(threadId, commentId, comment, reasons, now);
	}

	/** In the transaction of the caller: deletes a comment, or all of a thread. Returns true when the thread is gone. */
	delete(threadId: string, commentId: string | null): boolean {
		const which = "thread_id = ?1 AND (?2 IS NULL OR id = ?2)";
		this.sql.exec(
			`DELETE FROM comment_outbox WHERE comment_id IN (SELECT id FROM comments WHERE ${which})`,
			threadId,
			commentId,
		);
		this.sql.exec(`DELETE FROM comments WHERE ${which}`, threadId, commentId);
		if (this.people(threadId).length > 0) return false;
		this.sql.exec("DELETE FROM comment_suggestions WHERE thread_id = ?", threadId);
		this.sql.exec("DELETE FROM comment_cells WHERE thread_id = ?", threadId);
		this.sql.exec("DELETE FROM comment_threads WHERE id = ?", threadId);
		return true;
	}

	/** In the transaction of the caller: ends a suggestion, resolves its thread, and tells those who wrote in it. */
	endSuggestion({ threadId, ...end }: SuggestionEnd, result: SuggestionResult, now: number): void {
		this.sql.exec("UPDATE comment_suggestions SET result = ? WHERE thread_id = ?", result, threadId);
		this.setState(threadId, "resolved", end.author, now);
		// Each notification has the id of the first comment of its reader, so it stays while that comment exists.
		const firsts = this.sql
			.exec<{ id: string; author_id: string }>(
				"SELECT id, author_id, MIN(seq) FROM comments WHERE thread_id = ? GROUP BY author_id",
				threadId,
			)
			.toArray();
		for (const { id, author_id } of firsts) this.notify(threadId, id, end, new Map([[author_id, result]]), now);
	}

	/** Sets the state of a thread. */
	setState(threadId: string, state: ThreadState, actor: DocumentAuthor, now: number): void {
		this.sql.exec(
			"UPDATE comment_threads SET state = ?, state_by = ?, state_at = ? WHERE id = ?",
			state,
			JSON.stringify(actor),
			now,
			threadId,
		);
	}

	// --- The notifications that wait ----------------------------------------------------------------

	/** The notifications to send now, oldest first. */
	due(now: number, limit: number): (CommentNotice & { id: string })[] {
		if (!this.exists()) return [];
		return this.sql
			.exec<{ id: string; principal_id: string; message: string; attempts: number }>(
				"SELECT id, principal_id, message, attempts FROM comment_outbox WHERE due_at <= ? ORDER BY due_at LIMIT ?",
				now,
				limit,
			)
			.toArray()
			.map((row) => ({
				id: row.id,
				principalId: row.principal_id,
				attempts: row.attempts,
				message: JSON.parse(row.message) as CommentNotice["message"],
			}));
	}

	/** After a try: the notification is done, or it waits until `retryAt`. */
	tried(id: string, retryAt: number | null): void {
		if (!this.exists()) return;
		if (retryAt === null) this.sql.exec("DELETE FROM comment_outbox WHERE id = ?", id);
		else this.sql.exec("UPDATE comment_outbox SET attempts = attempts + 1, due_at = ? WHERE id = ?", retryAt, id);
	}

	/** The time of the next notification, or null. */
	nextDue(): number | null {
		if (!this.exists()) return null;
		return this.sql.exec<{ due: number | null }>("SELECT MIN(due_at) AS due FROM comment_outbox").one().due;
	}
}

/** The places after some steps. */
export function movePlaces(places: Places, steps: readonly Step[]): Map<string, DocPlace | null> {
	const moved = new Map(places);
	for (const step of steps) {
		const map = step.getMap();
		for (const [id, place] of moved) if (place) moved.set(id, mapPlace(place, map));
	}
	return moved;
}
