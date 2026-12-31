import {
	type CommentThread,
	DOC_SOCKET_LIMITS,
	DOC_SOCKET_PROTOCOL,
	type DocContent,
	type DocSocketBatch,
	type DocSocketEditor,
	DocSocketEvent,
	type DocSocketRequest,
	docSocketPath,
	type OutputOf,
} from "@asterra/contracts";
import { type DocPlace, docToContent, mergeDocs, quoteAt, stepOf, stepsBetween } from "@asterra/contracts/doc-model";
import type { Node } from "prosemirror-model";
import type { EditorState, Transaction } from "prosemirror-state";
import type { Step } from "prosemirror-transform";
import { type Connection, createLiveSocket, type LiveSocket, type SocketHandlers } from "../chat/socket.ts";
import type { SaveState } from "../drive/DocumentHeader.tsx";
import { canComment, canEdit } from "../drive/model.ts";
import { commentDraft, setMarks } from "./commentPlugin.ts";
import { LiveComments } from "./liveComments.ts";
import {
	confirmSteps,
	docUpTo,
	keepCursors,
	localSteps,
	receiveSteps,
	removedText,
	setCursor,
	shortenSteps,
} from "./livePlugin.ts";
import { contentToDoc } from "./schema.ts";

// The connection of the Docs editor. Each change goes to the server through the socket of the doc a moment after it,
// and the changes of the others arrive the same way. With no socket, the editor saves with `docs.update` and reads the
// doc each 15 seconds. It uses no DOM and no React, so the Node tests can run it.

/** The time with no socket after which the editor saves with `docs.update`. It is approximately three tries. */
export const FALLBACK_MS = 4000;
/** With no socket: the time between the last change and the save, and the time between two reads. */
export const SAVE_DELAY_MS = 1500;
export const POLL_MS = 15_000;
/** The wait before the same save goes out again, when no answer arrived. */
const RETRY_MS = 5000;
/** The wait after `rate_limited`, and the longest wait for the `resume` of a move that stops. */
const RATE_WAIT_MS = 1000;
const MOVE_WAIT_MS = 10_000;
/** The characters of a frame that are not its steps: the names of the fields, the client id and the revision. */
const FRAME_ROOM = 1024;
/** The longest time that a closed page waits for the answer to its last changes. */
export const CLOSE_MS = 10_000;

/** What `EditorView` has, and what a test has without a page. */
export interface LiveEditor {
	readonly state: EditorState;
	dispatch(tr: Transaction): void;
}

/** What the page shows about the connection, and about the text of the person. */
export interface LiveState {
	save: SaveState;
	/** The reason of a failed save. */
	error: string | null;
	/** What the person can do. Null before the first answer of the socket. */
	role: DocSocketEditor["role"] | null;
	/** Who has the doc open, without this client. Empty with no socket. */
	editors: DocSocketEditor[];
	/** False when no socket opened for `FALLBACK_MS`. The editor then saves with `docs.update`. */
	connected: boolean;
	/** The person has no access now, and the last changes did not reach the server. */
	ended: boolean;
	/**
	 * The text of this person that a change of somebody else removed before the server had it. Empty without such text.
	 * No version of the doc has it.
	 */
	removed: string;
}

export const LIVE_START: LiveState = {
	save: "saved",
	error: null,
	role: null,
	editors: [],
	connected: true,
	ended: false,
	removed: "",
};

export interface LiveDocOptions {
	spaceId: string;
	itemId: string;
	connect(path: string, handlers: SocketHandlers): Connection;
	/** `docs.update` with `on_conflict: "merge"`. `content` of the answer is the doc after a merge, or null. */
	save(input: {
		spaceId: string;
		content: DocContent;
		baseRevision: number;
		/** The client whose last batch is in the content, because its answer did not arrive. */
		clientId: string | null;
	}): Promise<{ revision: number; content: DocContent | null }>;
	/** `docs.get`. The page also takes the item and the images from the answer. */
	read(spaceId: string): Promise<{ revision: number; content: DocContent }>;
	/** `comments.list`. */
	readComments(spaceId: string): Promise<OutputOf<"comments.list">>;
	/** The threads of the doc, or null when the person cannot read them. */
	onThreads(threads: CommentThread[] | null): void;
	/** The images that the document has now. The server checked that the doc holds them. */
	expectImages(ids: ReadonlySet<string>): void;
	/** What the error of a save means. `unknown` is for a call with no answer: the server can have the change. */
	kindOf(error: unknown): "conflict" | "refused" | "unknown";
	/** True for an error of `readComments` that means: the person cannot read the threads now. */
	isNoAccess(error: unknown): boolean;
	/** The message for a person, from the error of a failed save. */
	describe(error: unknown): string;
	onState(state: LiveState): void;
	/** The doc is in a different drive now. */
	onMoved(spaceId: string): void;
	/** The role changed. The page reads the item again. */
	onRole(): void;
	/** The access ended, and the editor has no change of its own. */
	onEnd(): void;
	/** A restore from a backup replaced the doc, and the editor has no change of its own. The page loads the doc. */
	onRestored(): void;
}

/** One save with `docs.update`. After a call with no answer, the same save goes out again: the server knows it. */
interface Attempt {
	content: DocContent;
	doc: Node;
	baseRevision: number;
	/** The number of the last local step in it. */
	upTo: number;
	clientId: string | null;
}

const NOT_ACCEPTED = "The server did not accept the change.";

function imagesOf(doc: Node): Set<string> {
	const ids = new Set<string>();
	doc.descendants((node) => {
		if (node.type.name === "image") ids.add(node.attrs.id as string);
	});
	return ids;
}

export class LiveDoc {
	private readonly options: LiveDocOptions;
	private editor: LiveEditor | null = null;
	private spaceId: string;
	/** The revision of the document without the local steps. */
	private version = 0;
	private socket: LiveSocket | null = null;
	/** True from `hello` to the end of the connection. */
	private live = false;
	private client: { id: string; resumeId: string } | null = null;
	/** True when the next `hello` must have the full content. */
	private full = false;
	/** The number of the last step of the batch on its way, or null. After a lost connection, its result is not known. */
	private sent: number | null = null;
	private sentAt = 0;
	/** Set while the server takes no batch: a move, a limit, or a refusal until the next change. */
	private blocked: "wait" | "change" | null = null;
	/** True after a refusal made the editor start again with the full content. The next refusal is an error. */
	private restarted = false;
	private saving: Promise<void> | null = null;
	private attempt: Attempt | null = null;
	/** The events that arrive while a save runs. The save must end first: its result is a change of the doc too. */
	private queue: DocSocketEvent[] = [];
	private fallback = false;
	private closing = false;
	/** Set when the editor must send nothing more: the page must load the doc again. */
	private stopped = false;
	/** True after the person put the cursor in the text. Before that, the others see no cursor. */
	private placed = false;
	private cursorDue = false;
	private cursorAt = 0;
	private shown = "";
	private current: LiveState = LIVE_START;
	/** True while this class changes the editor. */
	private applying = false;
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly idle = new Set<() => void>();
	private readonly comments: LiveComments;

	constructor(options: LiveDocOptions) {
		this.options = options;
		this.spaceId = options.spaceId;
		this.comments = new LiveComments({
			read: () => options.readComments(this.spaceId),
			isRefusal: options.isNoAccess,
			show: (threads, places) => {
				const open = (threads ?? []).filter((thread) => thread.state === "open");
				const shown = new Set(open.map((thread) => thread.id));
				const suggestions = new Map(
					open.flatMap(({ id, quote, suggestion }) =>
						suggestion && quote !== null ? [[id, { quote, replace: suggestion.replace }] as const] : [],
					),
				);
				this.apply(this.editor && setMarks(this.editor.state, { places, shown, suggestions }));
				if (!this.closing) options.onThreads(threads);
			},
		});
	}

	get state(): LiveState {
		return this.current;
	}

	/** True while the editor has changes that the server does not have. */
	get dirty(): boolean {
		return this.sent !== null || this.saving !== null || (this.editor !== null && this.pending.length > 0);
	}

	private get pending() {
		return this.editor ? localSteps(this.editor.state) : [];
	}

	// --- The editor -------------------------------------------------------------------------------

	/** The page loaded a revision, and the editor shows it soon. The changes of the editor before it are gone. */
	reset(revision: number): void {
		this.disconnect();
		this.editor = null;
		this.version = revision;
		this.comments.allow(false);
		this.comments.jump(revision);
		this.client = null;
		this.full = false;
		this.sent = null;
		this.attempt = null;
		this.saving = null;
		this.blocked = null;
		this.restarted = false;
		this.stopped = false;
		this.set({ error: null, ended: false, removed: "" });
	}

	/** The person closed the notice about the removed text. */
	forgetRemoved(): void {
		this.set({ removed: "" });
	}

	/** Reads the threads again after a change of the person. With a socket, the server also tells about it. */
	refreshComments(): void {
		this.comments.refresh();
	}

	/**
	 * The text of the new comment, as a range of the revision that the server has. Null when the text is gone, or when the
	 * server does not have the changes of this editor.
	 */
	async draftRange(): Promise<{ range: DocPlace; baseRevision: number; quote: string } | null> {
		// A person can type while the changes go out.
		for (let tries = 0; tries < 5 && this.dirty; tries++) await this.flush();
		if (!this.editor || this.dirty) return null;
		const { state } = this.editor;
		const range = commentDraft(state);
		return range && { range, baseRevision: this.version, quote: quoteAt(state.doc, range) };
	}

	/** The editor shows the document of the last `reset`. */
	attach(editor: LiveEditor): void {
		if (this.closing) return;
		this.editor = editor;
		if (!this.socket && !this.stopped) this.connect();
	}

	/** The view goes away. The last state stays here, so its changes still reach the server. */
	detach(): void {
		if (!this.editor) return;
		let { state } = this.editor;
		this.editor = {
			get state() {
				return state;
			},
			dispatch(tr) {
				state = state.apply(tr);
			},
		};
	}

	/** The editor changed. */
	changed(tr: Pick<Transaction, "docChanged" | "selectionSet">): void {
		// The work comes after the full event, not in the middle of it.
		if (this.applying) return;
		if (tr.selectionSet || tr.docChanged) {
			this.placed = true;
			this.cursorDue = true;
		}
		if (tr.docChanged && this.blocked === "change") {
			this.blocked = null;
			this.set({ error: null });
		}
		this.work();
		if (tr.docChanged && this.fallback && this.pending.length > 0) {
			this.later("save", SAVE_DELAY_MS, () => void this.save(), true);
		}
	}

	private apply(tr: Transaction | null): void {
		if (!tr || !this.editor) return;
		this.applying = true;
		try {
			this.editor.dispatch(tr);
		} finally {
			this.applying = false;
		}
	}

	/** Takes the steps of others. The local steps move over them, and the page gets the text that has no place now. */
	private receive(steps: Step[]): void {
		if (!this.editor || steps.length === 0) return;
		const tr = receiveSteps(this.editor.state, steps);
		const removed = removedText(this.editor.state, tr);
		// The editor asks for the images when it draws them, so it must know them before that.
		this.options.expectImages(imagesOf(tr.doc));
		this.apply(tr);
		if (removed !== "") this.set({ removed: [this.current.removed, removed].filter(Boolean).join("\n") });
	}

	// --- The connection ---------------------------------------------------------------------------

	private connect(): void {
		this.later("fallback", FALLBACK_MS, () => this.fallBack());
		this.socket = createLiveSocket<DocSocketEvent>({
			connect: (handlers) => {
				const resume = this.client
					? { resumeId: this.client.resumeId, revision: this.version, full: this.full }
					: undefined;
				return this.options.connect(docSocketPath(this.spaceId, this.options.itemId, resume), handlers);
			},
			parse: (value) => {
				const event = DocSocketEvent.safeParse(value);
				return event.success ? event.data : null;
			},
			protocol: DOC_SOCKET_PROTOCOL,
			onEvent: (event) => {
				// The server can have the change of a save with no answer. The same save must end before each event.
				if (this.saving || this.attempt) {
					this.queue.push(event);
					void this.save();
				} else this.take(event);
			},
			onLive: (live) => this.onLive(live),
			onEnd: () => this.end(),
			// This tab stays in the mode with no socket.
			onReplaced: () => this.fallBack(),
			onRestored: () => this.restored(),
		});
	}

	private disconnect(): void {
		const socket = this.socket;
		this.socket = null;
		this.live = false;
		this.fallback = false;
		this.queue = [];
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		socket?.close();
		this.apply(this.editor && keepCursors(this.editor.state, new Set()));
		this.set({ editors: [] });
	}

	/** Starts again with the full content, for example when the steps of the server do not fit. */
	private restart(): void {
		this.disconnect();
		// The same client opens the new socket. So a batch on its way arrives before the new content, or never.
		this.full = true;
		if (!this.stopped) this.connect();
	}

	private onLive(live: boolean): void {
		if (live || !this.socket) return;
		this.live = false;
		// The next `hello` has the changes of the events that wait.
		this.queue = [];
		this.unblock();
		this.apply(this.editor && keepCursors(this.editor.state, new Set()));
		this.set({ editors: [] });
		if (!this.fallback) this.later("fallback", FALLBACK_MS, () => this.fallBack());
	}

	/** With no socket, the editor saves with `docs.update` until the next `hello`. */
	private fallBack(): void {
		if (this.live || this.stopped || this.fallback) return;
		this.fallback = true;
		this.poll();
		// The server decides about the threads when no socket told the role.
		this.comments.allow(this.current.role === null || canComment(this.current.role));
		if (this.pending.length > 0) void this.save();
		this.set({});
	}

	/** The tab shows again, or the network came back. */
	wake(): void {
		this.socket?.wake();
		if (this.fallback) void this.refresh();
	}

	/** The access of the person ended. The text stays on the screen when it has changes. */
	private end(): void {
		const dirty = this.dirty;
		this.stopped = true;
		this.comments.allow(false);
		this.disconnect();
		this.set({ ended: dirty });
		if (!dirty) this.options.onEnd();
	}

	/** A restore replaced the doc. The changes of this editor are not for it. */
	private restored(): void {
		if (this.dirty) {
			this.conflict();
			return;
		}
		this.disconnect();
		this.options.onRestored();
	}

	private conflict(): void {
		this.stopped = true;
		this.disconnect();
		this.set({ save: "conflict" });
	}

	private fail(message: string): void {
		this.blocked = "change";
		this.set({ error: message });
	}

	// --- Events -----------------------------------------------------------------------------------

	private take(event: DocSocketEvent): void {
		if (!this.editor || this.stopped) return;
		switch (event.type) {
			case "hello":
				this.hello(event);
				break;
			case "steps":
				this.batch(event);
				break;
			case "ack":
				if (this.sent !== null) this.confirm(event.steps);
				this.restarted = false;
				break;
			case "refused":
				this.refused(event.code, event.message);
				break;
			case "resume":
				this.unblock();
				break;
			case "moved":
				this.spaceId = event.space_id;
				this.options.onMoved(event.space_id);
				break;
			case "role":
				this.setRole(event.role);
				this.options.onRole();
				break;
			case "comments":
				this.comments.refresh();
				break;
			case "editors": {
				this.apply(keepCursors(this.editor.state, new Set(event.editors.map((editor) => editor.client_id))));
				this.set({ editors: event.editors.filter((editor) => editor.client_id !== this.client?.id) });
				break;
			}
			case "cursor": {
				const editor = this.current.editors.find((one) => one.client_id === event.client_id);
				if (editor && event.revision === this.version) this.apply(setCursor(this.editor.state, editor, event));
				break;
			}
		}
		this.work();
		this.set({});
	}

	private hello(event: Extract<DocSocketEvent, { type: "hello" }>): void {
		if (event.restored) {
			this.restored();
			return;
		}
		this.client = { id: event.client_id, resumeId: event.resume_id };
		this.full = false;
		this.live = true;
		this.fallback = false;
		for (const name of ["fallback", "save", "poll"]) this.cancel(name);
		// A save that ended a moment ago can be newer than the content.
		if (event.content) {
			if (event.revision >= this.version) this.takeContent(contentToDoc(event.content), event.revision);
		} else for (const batch of event.batches ?? []) if (this.live) this.batch(batch);
		if (!this.live || this.stopped) return;
		// The server does not have a batch that was on its way: it is not in the changes after the last revision.
		this.sent = null;
		this.cursorDue = this.placed;
		this.setRole(event.role);
	}

	private batch(batch: DocSocketBatch): void {
		if (!this.editor || batch.base_revision < this.version) return;
		if (batch.base_revision > this.version) {
			this.restart();
			return;
		}
		if (batch.client_id !== null && batch.client_id === this.client?.id) {
			this.confirm(batch.steps.length);
			return;
		}
		try {
			const steps = batch.steps.map((step) => stepOf((this.editor as LiveEditor).state.doc, step));
			this.receive(steps);
			this.version += steps.length;
			this.comments.advance(steps);
		} catch {
			// The document of this editor is not the document of the server.
			this.restart();
		}
	}

	/** The server took the batch on its way, as `count` steps. */
	private confirm(count: number): void {
		const upTo = this.sent;
		const left = upTo === null ? 0 : this.pending.filter((entry) => entry.origin <= upTo).length;
		if (upTo === null || left !== count) {
			this.restart();
			return;
		}
		const steps = this.pending.slice(0, count).map(({ step }) => step);
		this.sent = null;
		this.version += count;
		this.apply(this.editor && confirmSteps(this.editor.state, upTo));
		// After the editor moved its places: an answer that waited has its places at the new revision.
		this.comments.advance(steps);
	}

	private refused(code: string, message: string): void {
		this.sent = null;
		if (code === "rate_limited" || code === "moving") {
			this.blocked = "wait";
			const wait = code === "moving" ? MOVE_WAIT_MS : RATE_WAIT_MS;
			this.later("unblock", wait, () => this.unblock(), true);
		} else if (code === "invalid" && !this.restarted) {
			this.restarted = true;
			this.restart();
		} else {
			this.fail(code === "invalid" ? NOT_ACCEPTED : message);
		}
	}

	/** The wait of a move or of a limit ends. */
	private unblock(): void {
		this.cancel("unblock");
		if (this.blocked !== "wait") return;
		this.blocked = null;
		this.work();
	}

	private setRole(role: DocSocketEditor["role"]): void {
		if (!canEdit(role) && this.pending.length > 0) this.fail("You can only read this doc now.");
		else if (canEdit(role) && !canEdit(this.current.role) && this.blocked === "change") {
			this.blocked = null;
			this.set({ error: null });
		}
		this.comments.allow(canComment(role));
		this.set({ role });
	}

	/**
	 * Takes the full content of a revision, with no steps from the revision of this editor. The local changes go on it
	 * as a merge of blocks. When two changes are in one block, the person decides.
	 */
	private takeContent(server: Node, revision: number): void {
		if (!this.editor) return;
		this.options.expectImages(imagesOf(server));
		if (this.sent !== null) {
			// The batch on its way can be in the content. The server then has the steps up to it.
			const before = mergeDocs(docUpTo(this.editor.state, 0), server, docUpTo(this.editor.state, this.sent), {
				markdown: false,
			});
			if (before.doc?.eq(server)) {
				const base = docUpTo(this.editor.state, this.sent);
				this.apply(confirmSteps(this.editor.state, this.sent));
				this.mergeContent(base, server, revision);
				return;
			}
		}
		this.mergeContent(docUpTo(this.editor.state, 0), server, revision);
	}

	private mergeContent(base: Node, server: Node, revision: number): void {
		if (!this.editor) return;
		const merged =
			localSteps(this.editor.state).length === 0
				? server
				: mergeDocs(base, server, this.editor.state.doc, { markdown: false }).doc;
		if (!merged) {
			this.conflict();
			return;
		}
		this.sent = null;
		this.version = revision;
		const steps = stepsBetween(base, server);
		if (steps.length > 0) this.apply(receiveSteps(this.editor.state, steps));
		// These steps are not the steps of the server, so the places of the threads come from a new read.
		this.comments.jump(revision);
		this.comments.refresh();
		// A local step can lose its place when a full block came in the place of the old one.
		const rest = stepsBetween(this.editor.state.doc, merged);
		if (rest.length === 0) return;
		const tr = this.editor.state.tr;
		for (const step of rest) tr.step(step);
		this.apply(tr.setMeta("addToHistory", false));
	}

	// --- Work -------------------------------------------------------------------------------------

	/** Sends what can go out now. */
	private work(): void {
		if (this.live && !this.saving && !this.blocked && !this.stopped && canEdit(this.current.role)) {
			this.sendSteps();
			this.sendCursor();
		}
		if (!this.dirty || this.stopped || this.blocked === "change") {
			for (const done of this.idle) done();
			this.idle.clear();
		}
		this.set({});
	}

	private send(frame: DocSocketRequest): boolean {
		return this.socket?.send(JSON.stringify(frame)) ?? false;
	}

	private sendSteps(): void {
		if (!this.editor || !this.client || this.sent !== null || this.pending.length === 0) return;
		const wait = this.sentAt + DOC_SOCKET_LIMITS.batchIntervalMs - Date.now();
		if (wait > 0 && !this.closing) {
			this.later("send", wait, () => this.work());
			return;
		}
		const { batchSteps, frameChars } = DOC_SOCKET_LIMITS;
		this.apply(shortenSteps(this.editor.state, batchSteps, frameChars - FRAME_ROOM));
		const steps = this.pending;
		const last = steps[steps.length - 1];
		if (!last) return;
		const frame: DocSocketRequest = {
			type: "steps",
			client_id: this.client.id,
			base_revision: this.version,
			steps: steps.map(({ step }) => step.toJSON() as Record<string, unknown>),
		};
		if (!this.send(frame)) return;
		this.sent = last.origin;
		this.sentAt = Date.now();
	}

	/** The cursor goes out after the changes, so its place is in the document of the server. */
	private sendCursor(): void {
		if (!this.editor || !this.cursorDue || this.pending.length > 0 || this.closing) return;
		const wait = this.cursorAt + DOC_SOCKET_LIMITS.cursorIntervalMs - Date.now();
		if (wait > 0) {
			this.later("cursor", wait, () => this.work());
			return;
		}
		const { anchor, head } = this.editor.state.selection;
		if (!this.send({ type: "cursor", revision: this.version, anchor, head })) return;
		this.cursorDue = false;
		this.cursorAt = Date.now();
	}

	// --- With no socket ---------------------------------------------------------------------------

	/** Saves with `docs.update`. The server puts the change on the changes of the others. */
	private save(): Promise<void> {
		if (this.saving) return this.saving;
		if (!this.editor || this.live || this.stopped || this.blocked === "change") return Promise.resolve();
		this.cancel("save");
		if (!this.attempt) {
			const last = this.pending[this.pending.length - 1];
			if (!last && this.sent === null) return Promise.resolve();
			// First the batch whose answer did not arrive, as it was. If the server has it, the merge changes nothing.
			const upTo = this.sent ?? (last as NonNullable<typeof last>).origin;
			const doc = docUpTo(this.editor.state, upTo);
			const clientId = this.sent === null ? null : (this.client?.id ?? null);
			this.attempt = { content: docToContent(doc), doc, baseRevision: this.version, upTo, clientId };
		}
		const attempt = this.attempt;
		const { content, baseRevision, clientId } = attempt;
		const saving = this.options.save({ spaceId: this.spaceId, content, baseRevision, clientId }).then(
			(result) => {
				if (this.saving !== saving || !this.editor) return;
				this.saving = null;
				this.attempt = null;
				this.sent = null;
				this.apply(confirmSteps(this.editor.state, attempt.upTo));
				this.version = result.revision;
				if (result.content) {
					const server = contentToDoc(result.content);
					this.options.expectImages(imagesOf(server));
					this.receive(stepsBetween(attempt.doc, server));
				}
				this.comments.jump(this.version);
				this.comments.refresh();
				this.set({ error: null });
				this.afterSave(SAVE_DELAY_MS);
			},
			(error: unknown) => {
				if (this.saving !== saving) return;
				this.saving = null;
				const kind = this.options.kindOf(error);
				if (kind === "conflict") return this.conflict();
				if (kind === "refused") {
					this.attempt = null;
					this.sent = null;
					this.fail(this.options.describe(error));
				} else this.set({ error: this.options.describe(error) });
				this.afterSave(RETRY_MS);
			},
		);
		this.saving = saving;
		this.set({});
		return saving;
	}

	private afterSave(wait: number): void {
		if (!this.attempt) for (const event of this.queue.splice(0)) this.take(event);
		if (this.attempt || (this.fallback && this.pending.length > 0)) this.later("save", wait, () => void this.save());
		this.work();
	}

	private poll(): void {
		this.later("poll", POLL_MS, () => {
			void this.refresh();
			this.poll();
		});
	}

	/** Reads the doc while no socket is open. The local changes wait for their save. */
	private async refresh(): Promise<void> {
		const revision = this.version;
		this.comments.refresh();
		try {
			const result = await this.options.read(this.spaceId);
			// A change of this editor, a save or a socket is newer than the answer.
			if (!this.editor || !this.fallback || this.dirty || this.version !== revision || result.revision <= revision)
				return;
			this.takeContent(contentToDoc(result.content), result.revision);
			this.work();
		} catch {
			// The next read tries again.
		}
	}

	/** Sends the changes now. The promise ends when the server has them, after a failure, or after `CLOSE_MS`. */
	async flush(): Promise<void> {
		if (!this.editor || this.stopped) return;
		if (!this.live && this.pending.length > 0) {
			await this.save();
			if (this.pending.length > 0 && !this.current.error) await this.save();
			return;
		}
		this.work();
		if (!this.dirty || this.blocked === "change") return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, CLOSE_MS);
			this.idle.add(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	/** Tries again after a failed save. */
	retry(): void {
		if (this.blocked === "change") this.blocked = null;
		this.set({ error: null });
		if (this.live) this.work();
		else void this.save();
	}

	/** The page closes. The last changes still go out, and then the connection closes. */
	async close(): Promise<void> {
		this.closing = true;
		this.detach();
		await this.flush();
		this.stopped = true;
		this.disconnect();
	}

	// --- The state for the page -------------------------------------------------------------------

	private set(change: Partial<LiveState>): void {
		const next = { ...this.current, ...change };
		if (change.save !== "conflict" && !(this.stopped && this.current.save === "conflict")) {
			if (next.error !== null) next.save = "error";
			else if (!this.dirty) next.save = "saved";
			else next.save = this.saving || (this.live && !this.blocked) ? "saving" : "unsaved";
		}
		next.connected = !this.fallback;
		this.current = next;
		const shown = JSON.stringify(next);
		if (shown === this.shown || this.closing) return;
		this.shown = shown;
		this.options.onState(next);
	}

	/** Runs `task` after a wait. A second call with the same name changes nothing, or starts the wait again. */
	private later(name: string, ms: number, task: () => void, again = false): void {
		if (this.timers.has(name)) {
			if (!again) return;
			this.cancel(name);
		}
		this.timers.set(
			name,
			setTimeout(() => {
				this.timers.delete(name);
				task();
			}, ms),
		);
	}

	private cancel(name: string): void {
		clearTimeout(this.timers.get(name));
		this.timers.delete(name);
	}
}
