import {
	DOC_SOCKET_CLOSE,
	DOC_SOCKET_LIMITS,
	DOC_SOCKET_PROTOCOL,
	type DocContent,
	type DocSocketBatch,
	type DocSocketEditor,
	type DocSocketEvent,
	DocSocketRequest,
	SHEET_SOCKET_PROTOCOL,
	type SheetSocketEvent,
	SheetSocketRequest,
} from "@asterra/contracts";
import { type CredentialRef, checkCredentialScopes, readServices } from "../identity/index.ts";
import { log } from "../platform/index.ts";
import { driveScopes, liveCaller, type SocketCaller } from "./access.ts";
import { type BatchRefusal, invalid } from "./batch.ts";
import type { LogClient } from "./log.ts";

// The sockets of a doc or a sheet: who has it open, what each one can do, and the order of the frames. The object can
// sleep while its sockets wait, so all that a socket needs is in its attachment. A comment that says "doc" is for the
// two kinds. The socket of a sheet takes no change: it tells the revision, and the selected cell of each client.

/** The header of the request that opens a socket: `DocSocketOpen` as JSON, from the Worker. */
export const DOC_SOCKET_HEADER = "x-asterra-doc-socket";

/** The longest life of a socket. The client then opens a new one, and the Worker authenticates it again. */
const SOCKET_MAX_MS = 60 * 60 * 1000;
/** The longest time without a check of the access. */
const SOCKET_RECHECK_MS = 60 * 1000;
/** The drives that a search for a moved doc asks. */
const MOVED_HOPS = 5;
/** The times that an open or a check starts again because the access changed while it ran. */
const CHECK_ROUNDS = 5;

/** Who opens a socket. The Worker authenticated the caller, and the drive let it read the doc. */
export interface DocSocketOpen {
	kind: "doc" | "sheet";
	spaceId: string;
	itemId: string;
	caller: SocketCaller;
	credential: CredentialRef;
	requestId: string;
	resume: { id: string; revision: number; full: boolean } | null;
}

/** The attachment of a socket. */
export interface SocketState {
	kind: DocSocketOpen["kind"];
	spaceId: string;
	itemId: string;
	caller: SocketCaller;
	credential: CredentialRef;
	requestId: string;
	clientId: string;
	/** The revision of the first `hello` of the client. */
	firstRevision: number;
	role: DocSocketEditor["role"];
	/** True while the doc moves to a different drive. */
	moving: boolean;
	openedAt: number;
	checkedAt: number;
	cursor: Cursor | null;
	/** The selected cell, for a sheet. */
	cell: SheetCell | null;
}

type SheetCell = Pick<SheetSocketRequest, "tab_id" | "cell">;

export interface Cursor {
	revision: number;
	anchor: number;
	head: number;
}

/** What the sockets need from the object of the doc. Each call completes at once. */
export interface SocketDoc {
	revision(): number;
	/** The revision of a sheet. It does not read the content. */
	sheetRevision(): number;
	content(): DocContent;
	/** The batches after a revision, or null when the log does not have them all or they are too long. */
	batchesSince(revision: number): DocSocketBatch[] | null;
	/** The place of a cursor in the newest doc, or null when the object does not know it. */
	moveCursor(cursor: Cursor): Cursor | null;
	client(resumeId: string): LogClient | null;
	putClient(client: LogClient): void;
	/** True when a restore from a backup replaced the doc after a revision. */
	restoredAfter(revision: number): boolean;
	/** The resume ids of all other clients stop. */
	keepClients(clientIds: string[]): void;
	/** A principal lost its access: its resume ids stop. */
	dropClients(principalId: string): void;
	/** Takes a batch of a client and publishes it, or returns the refusal. */
	take(
		socket: WebSocket,
		state: SocketState,
		baseRevision: number,
		steps: Record<string, unknown>[],
	): BatchRefusal | null;
}

interface Frame {
	text: string;
	/**
	 * The sockets that were open when the frame came. A socket that opens while the frame waits has its change in the
	 * content of `hello`, and must not get the text that a waiting change deleted.
	 */
	to: ReadonlySet<WebSocket>;
	/** False for a frame that a viewer must not get. */
	viewers: boolean;
}

function principalTag(principalId: string): string {
	return `p:${principalId}`;
}

function clientTag(clientId: string): string {
	return `c:${clientId}`;
}

function randomId(bytes: number): string {
	return [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function refusal(status: number, code: string, message: string): Response {
	return Response.json({ error: { code, message } }, { status });
}

const NO_DOC = "No item has that id, or you have no access to it.";

export class DocSockets {
	private readonly ctx: DurableObjectState;
	private readonly env: Env;
	private readonly doc: SocketDoc;
	/** The frames that wait for a check of the access. They go out in the order of the doc. */
	private queue: Frame[] = [];
	private waiting = false;
	/** The number of the last change of the access that this object knows of. */
	private changes = 0;
	private checking: Promise<void> | undefined;
	/** The opens that wait for the drive. */
	private opening = 0;
	/** The batches that a client can send now, and the time of its last cursor. */
	private readonly rates = new Map<string, { batches: number; at: number; cursorAt: number }>();

	constructor(ctx: DurableObjectState, env: Env, doc: SocketDoc) {
		this.ctx = ctx;
		this.env = env;
		this.doc = doc;
	}

	/** The open sockets with their state. */
	private open(tag?: string): { socket: WebSocket; state: SocketState }[] {
		const open: { socket: WebSocket; state: SocketState }[] = [];
		for (const socket of this.ctx.getWebSockets(tag)) {
			if (socket.readyState !== WebSocket.OPEN) continue;
			const state = socket.deserializeAttachment() as SocketState | null;
			if (state) open.push({ socket, state });
		}
		return open;
	}

	/** True when a socket is open. */
	any(): boolean {
		return this.open().length > 0;
	}

	// --- Open -------------------------------------------------------------------------------------

	async accept(open: DocSocketOpen): Promise<Response> {
		this.opening++;
		try {
			return await this.openSocket(open);
		} finally {
			this.opening--;
		}
	}

	private async openSocket(open: DocSocketOpen): Promise<Response> {
		const { spaceId, itemId, caller } = open;
		const principalId = caller.actor.principal_id;
		let access: Awaited<ReturnType<DocSockets["ask"]>> | undefined;
		for (let round = 0; round < CHECK_ROUNDS; round++) {
			// The drive stores that the doc is open before it reads the role. So a later change of the access starts a
			// check here, and this open sees it.
			const changes = this.changes;
			const answer = await this.ask(spaceId, itemId, [caller], true);
			if (changes !== this.changes) continue;
			access = answer;
			break;
		}
		if (!access) return refusal(409, "conflict", "The access to the doc changes now. Try again.");
		const role = access.place === "here" ? access.roles[0] : null;
		if (access.place === "here" && !role) this.doc.dropClients(principalId);
		if (access.place !== "here" || !role) return refusal(404, "not_found", NO_DOC);

		// No wait from here: the revision of `hello` is the revision of the next frame.
		const now = Date.now();
		const sheet = open.kind === "sheet";
		const revision = sheet ? this.doc.sheetRevision() : this.doc.revision();
		const known = open.resume ? this.doc.client(open.resume.id) : null;
		const client: LogClient =
			known?.principalId === principalId
				? { ...known, spaceId, itemId }
				: {
						resumeId: randomId(24),
						clientId: randomId(8),
						principalId,
						spaceId,
						itemId,
						firstRevision: revision,
					};
		// A socket of the same client is one that the client lost. A batch that it still holds must not arrive later.
		for (const { socket } of this.open(clientTag(client.clientId))) {
			this.end(socket, DOC_SOCKET_CLOSE.replaced, "The client opened a new socket.");
		}
		const mine = this.open(principalTag(principalId)).sort((a, b) => a.state.openedAt - b.state.openedAt);
		for (const { socket } of mine.slice(0, Math.max(0, mine.length + 1 - DOC_SOCKET_LIMITS.socketsPerPrincipal))) {
			this.end(socket, DOC_SOCKET_CLOSE.replaced, "You opened the doc too many times.");
		}
		if (this.open().length >= DOC_SOCKET_LIMITS.sockets) {
			return refusal(409, "conflict", "Too many people have it open. Use the operations.");
		}
		this.doc.putClient(client);

		const { 0: remote, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server, [principalTag(principalId), clientTag(client.clientId)]);
		const state: SocketState = {
			kind: open.kind,
			spaceId,
			itemId,
			caller,
			credential: open.credential,
			requestId: open.requestId,
			clientId: client.clientId,
			firstRevision: client.firstRevision,
			role,
			moving: access.moving,
			openedAt: now,
			checkedAt: now,
			cursor: null,
			cell: null,
		};
		server.serializeAttachment(state);
		// The runtime answers a ping by itself, so a client can test its connection and the object stays asleep.
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		if (sheet) this.sendSheet(server, client, revision, role);
		else this.sendDoc(server, client, revision, role, open.resume);
		this.announce();
		for (const { socket, state: other } of this.open()) {
			if (socket === server) continue;
			const cursor = other.cursor ? this.doc.moveCursor(other.cursor) : null;
			if (cursor) this.send(server, { type: "cursor", client_id: other.clientId, ...cursor });
			if (other.cell) this.send(server, { type: "cursor", client_id: other.clientId, ...other.cell });
		}
		return new Response(null, { status: 101, webSocket: remote });
	}

	private sendSheet(socket: WebSocket, client: LogClient, revision: number, role: SocketState["role"]): void {
		const { clientId: client_id, resumeId: resume_id } = client;
		this.send(socket, { type: "hello", protocol: SHEET_SOCKET_PROTOCOL, revision, role, client_id, resume_id });
	}

	private sendDoc(
		socket: WebSocket,
		client: LogClient,
		revision: number,
		role: SocketState["role"],
		resume: DocSocketOpen["resume"],
	): void {
		// The log has deleted text. A client gets no change from before its first `hello`.
		const from = client.resumeId === resume?.id && !resume.full ? resume.revision : -1;
		const batches = from >= client.firstRevision ? this.doc.batchesSince(from) : null;
		this.send(socket, {
			type: "hello",
			protocol: DOC_SOCKET_PROTOCOL,
			revision,
			role,
			client_id: client.clientId,
			resume_id: client.resumeId,
			content: batches === null ? this.doc.content() : null,
			batches,
			restored: resume !== null && this.doc.restoredAfter(resume.revision),
		});
	}

	// --- Frames from a client ---------------------------------------------------------------------

	async message(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		let state = this.stateOf(socket);
		if (!state) return;
		if (Date.now() - state.openedAt >= SOCKET_MAX_MS) {
			this.end(socket, DOC_SOCKET_CLOSE.reconnect, "The socket reached its longest life. Open a new socket.");
			return;
		}
		if (this.isOld(state)) {
			await this.recheck();
			state = this.stateOf(socket);
			if (!state) return;
		}
		// No wait from here, so the frames of a client keep their order.
		if (typeof message !== "string") return this.refuse(socket, invalid("A frame must be text."));
		if (message.length > DOC_SOCKET_LIMITS.frameChars) {
			return this.refuse(socket, { code: "payload_too_large", message: "The change is too large." });
		}
		let json: unknown;
		try {
			json = JSON.parse(message);
		} catch {
			return this.refuse(socket, invalid("The frame is not JSON."));
		}
		if (state.kind === "sheet") {
			const cell = SheetSocketRequest.safeParse(json);
			if (!cell.success) return this.refuse(socket, invalid("The server does not know this frame."));
			return this.takeCell(socket, state, cell.data);
		}
		const frame = DocSocketRequest.safeParse(json);
		if (!frame.success) return this.refuse(socket, invalid("The server does not know this frame."));
		if (frame.data.type === "cursor") return this.takeCursor(socket, state, frame.data);

		const { client_id, base_revision, steps } = frame.data;
		if (client_id !== state.clientId)
			return this.refuse(socket, invalid("The client id is not the id of this socket."));
		if (!this.takeBatchToken(client_id)) {
			return this.refuse(socket, { code: "rate_limited", message: "Too many changes in a short time." });
		}
		if (state.role !== "editor") {
			return this.refuse(socket, { code: "forbidden", message: "You cannot change this doc." });
		}
		if (state.moving) {
			return this.refuse(socket, { code: "moving", message: "The doc moves to a different drive." });
		}
		const refused = this.doc.take(socket, state, base_revision, steps);
		if (refused) this.refuse(socket, refused);
	}

	private rate(clientId: string) {
		const known = this.rates.get(clientId);
		if (known) return known;
		const rate = { batches: DOC_SOCKET_LIMITS.batchBurst as number, at: Date.now(), cursorAt: 0 };
		this.rates.set(clientId, rate);
		return rate;
	}

	private takeBatchToken(clientId: string): boolean {
		const rate = this.rate(clientId);
		const now = Date.now();
		rate.batches = Math.min(
			DOC_SOCKET_LIMITS.batchBurst,
			rate.batches + (now - rate.at) / DOC_SOCKET_LIMITS.batchIntervalMs,
		);
		rate.at = now;
		if (rate.batches < 1) return false;
		rate.batches -= 1;
		return true;
	}

	/** True when a client can show its cursor to the others now. */
	private takeCursorToken(state: SocketState): boolean {
		if (state.role !== "editor") return false;
		const rate = this.rate(state.clientId);
		const now = Date.now();
		// The clock of a client is not exact, so the limit has some room.
		if (now - rate.cursorAt < DOC_SOCKET_LIMITS.cursorIntervalMs * 0.8) return false;
		rate.cursorAt = now;
		return true;
	}

	private takeCell(socket: WebSocket, state: SocketState, { tab_id, cell }: SheetCell): void {
		if (!this.takeCursorToken(state)) return;
		socket.serializeAttachment({ ...state, cell: { tab_id, cell } } satisfies SocketState);
		this.publish({ type: "cursor", client_id: state.clientId, tab_id, cell }, { except: socket });
	}

	private takeCursor(socket: WebSocket, state: SocketState, frame: Cursor): void {
		if (!this.takeCursorToken(state)) return;
		const { revision, anchor, head } = frame;
		const cursor = this.doc.moveCursor({ revision, anchor, head });
		if (!cursor) return;
		socket.serializeAttachment({ ...state, cursor } satisfies SocketState);
		this.publish({ type: "cursor", client_id: state.clientId, ...cursor }, { except: socket });
	}

	private refuse(socket: WebSocket, { code, message }: BatchRefusal): void {
		this.publish({ type: "refused", code, message }, { to: socket });
	}

	closed(socket: WebSocket, code: number, reason: string): void {
		const state = socket.deserializeAttachment() as SocketState | null;
		// Completes the close handshake. The runtime can reply by itself, and a closed socket throws.
		this.end(socket, code, reason);
		if (state && !this.open(clientTag(state.clientId)).length) this.rates.delete(state.clientId);
		this.announce();
	}

	// --- Frames to the clients --------------------------------------------------------------------

	/**
	 * Sends a frame to each socket that is open now, or to one. The frames arrive in the order of the calls. A viewer
	 * gets no frame about the comments.
	 */
	publish(event: DocSocketEvent | SheetSocketEvent, target: { to?: WebSocket; except?: WebSocket } = {}): void {
		const to = new Set(target.to ? [target.to] : this.ctx.getWebSockets());
		if (target.except) to.delete(target.except);
		this.queue.push({ text: JSON.stringify(event), to, viewers: event.type !== "comments" });
		if (!this.waiting) this.drain();
	}

	/** Sends the frames that wait. A socket whose check is old gets no frame before a new check. */
	private drain(): void {
		while (this.queue.length > 0) {
			const sockets = this.open();
			const now = Date.now();
			for (const { socket, state } of sockets) {
				if (now - state.openedAt < SOCKET_MAX_MS) continue;
				this.end(socket, DOC_SOCKET_CLOSE.reconnect, "The socket reached its longest life. Open a new socket.");
			}
			if (sockets.some(({ socket, state }) => socket.readyState === WebSocket.OPEN && this.isOld(state))) {
				this.waiting = true;
				this.ctx.waitUntil(
					this.recheck().finally(() => {
						this.waiting = false;
						this.drain();
					}),
				);
				return;
			}
			const frame = this.queue.shift() as Frame;
			for (const { socket, state } of sockets) {
				if (frame.to.has(socket) && (frame.viewers || state.role !== "viewer")) this.send(socket, frame.text);
			}
		}
	}

	private send(socket: WebSocket, event: DocSocketEvent | SheetSocketEvent | string): void {
		try {
			socket.send(typeof event === "string" ? event : JSON.stringify(event));
		} catch {
			// The socket closed between the list and the send.
		}
	}

	private end(socket: WebSocket, code: number, reason: string): void {
		try {
			socket.close(code, reason);
		} catch {
			// Closed already, or the code is one that only the runtime can send.
		}
	}

	/** Closes each socket, because the doc is deleted. */
	endAll(): void {
		this.queue = [];
		for (const { socket } of this.open()) this.end(socket, DOC_SOCKET_CLOSE.ended, "The doc is deleted.");
	}

	/** Drops the frames that wait. A restore replaced the doc, and it closes the sockets. */
	reset(): void {
		this.queue = [];
		this.rates.clear();
	}

	// --- Who has the doc open ---------------------------------------------------------------------

	private list(): DocSocketEditor[] {
		return this.open()
			.sort((a, b) => a.state.openedAt - b.state.openedAt)
			.map(({ state }) => ({ ...state.caller.actor, client_id: state.clientId, role: state.role }));
	}

	private announce(): void {
		if (this.any()) this.publish({ type: "editors", editors: this.list() });
	}

	/** Who has the doc open now, after a check of each socket whose last check is old. */
	async editors(): Promise<DocSocketEditor[]> {
		if (this.open().some(({ state }) => this.isOld(state))) await this.recheck();
		return this.list();
	}

	// --- Access -----------------------------------------------------------------------------------

	private stateOf(socket: WebSocket): SocketState | null {
		if (socket.readyState !== WebSocket.OPEN) return null;
		return socket.deserializeAttachment() as SocketState | null;
	}

	private isOld(state: SocketState): boolean {
		return Date.now() - state.checkedAt >= SOCKET_RECHECK_MS;
	}

	private ask(spaceId: string, itemId: string, callers: SocketCaller[], open: boolean) {
		return this.env.DRIVE_SPACE.get(this.env.DRIVE_SPACE.idFromName(spaceId)).liveAccess({
			spaceId,
			itemId,
			callers: callers.map((caller) => liveCaller(caller, spaceId, itemId)),
			open,
		});
	}

	/** Closes the sockets of a client of this principal. Its editor saves with an operation now. */
	endClient(clientId: string, principalId: string): void {
		for (const { socket, state } of this.open(clientTag(clientId))) {
			if (state.caller.actor.principal_id !== principalId) continue;
			this.end(socket, DOC_SOCKET_CLOSE.reconnect, "The client saved with an operation.");
		}
	}

	/** From the drive: the access to the doc changed. Returns false when no socket is open now, and none opens. */
	async accessChanged(): Promise<boolean> {
		this.changes++;
		const open = this.open();
		// No check finds that a client with no socket lost its access, so it starts again with the content of that time.
		this.doc.keepClients(open.map(({ state }) => state.clientId));
		// The last check is not good now. When the new one fails, the socket closes.
		for (const { socket, state } of open) {
			socket.serializeAttachment({ ...state, checkedAt: 0 } satisfies SocketState);
		}
		if (open.length > 0) await this.recheck();
		return this.any() || this.opening > 0;
	}

	/** The frames and the calls that wait for a check share one check. */
	private recheck(): Promise<void> {
		this.checking ??= this.checkAll().finally(() => {
			this.checking = undefined;
		});
		return this.checking;
	}

	private async checkAll(): Promise<void> {
		let ended = 0;
		for (let round = 0; round < CHECK_ROUNDS; round++) {
			const changes = this.changes;
			ended += await this.checkOnce();
			if (changes === this.changes) break;
		}
		// A socket that has no new check now gets no frame. Its client opens a new one, which the Worker checks.
		for (const { socket, state } of this.open()) {
			if (!this.isOld(state)) continue;
			this.end(socket, DOC_SOCKET_CLOSE.reconnect, "The access check failed. Open a new socket.");
			ended++;
		}
		if (ended > 0) {
			log("info", "doc sockets closed: the access changed", { sockets: ended });
			this.announce();
		}
	}

	/**
	 * Asks the drive for the role of each socket, and the directory for each credential. Returns the count of the
	 * sockets that it closed. The new state of each socket is stored with no wait after the answers.
	 */
	private async checkOnce(): Promise<number> {
		const { changes } = this;
		const open = this.open();
		if (open.length === 0) return 0;
		// All sockets have the same drive, but for a doc that moved a moment ago.
		const spaces = [...new Set(open.map(({ state }) => state.spaceId))];
		const itemId = (open[0] as (typeof open)[number]).state.itemId;
		let credentials: Awaited<ReturnType<typeof checkCredentialScopes>>;
		let services: Awaited<ReturnType<typeof readServices>>;
		try {
			[credentials, services] = await Promise.all([
				checkCredentialScopes(
					this.env.DIRECTORY,
					open.map(({ state }) => state.credential),
				),
				readServices(this.env.DIRECTORY),
			]);
		} catch (error) {
			log("warn", "doc socket credential check failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return 0;
		}
		// Drive has the docs and the sheets. An open document does not stay open for changes after an admin turns it off.
		if (!services.has("drive")) {
			for (const { socket } of open) this.end(socket, DOC_SOCKET_CLOSE.ended, "Drive is off for this organization.");
			return open.length;
		}
		const callers = open.map(({ state }, index): SocketCaller => {
			const scopes = credentials[index]?.scopes;
			return scopes ? { ...state.caller, scopes: driveScopes(scopes) } : state.caller;
		});
		let ended = 0;
		let roles = false;
		for (const spaceId of spaces) {
			const group = open
				.map((entry, index) => ({ socket: entry.socket, index, caller: callers[index] as SocketCaller }))
				.filter(({ index }) => open[index]?.state.spaceId === spaceId);
			let target = spaceId;
			let access: Awaited<ReturnType<DocSockets["ask"]>>;
			try {
				access = await this.ask(
					spaceId,
					itemId,
					group.map((entry) => entry.caller),
					true,
				);
				for (let hop = 0; access.place === "moved" && hop < MOVED_HOPS; hop++) {
					target = access.target;
					access = await this.ask(
						target,
						itemId,
						group.map((entry) => entry.caller),
						false,
					);
				}
			} catch (error) {
				log("warn", "doc socket access check failed", {
					error: error instanceof Error ? error.message : String(error),
				});
				continue;
			}
			// An answer from before the last change of the access is not a check.
			const checkedAt = changes === this.changes ? Date.now() : 0;
			for (const [place, { socket, index, caller }] of group.entries()) {
				const state = this.stateOf(socket);
				if (!state) continue;
				const check = credentials[index]?.check ?? "ended";
				const role = access.place === "here" ? (access.roles[place] ?? null) : null;
				if (check === "ended" || role === null) {
					ended++;
					if (role === null) this.doc.dropClients(caller.actor.principal_id);
					this.end(
						socket,
						DOC_SOCKET_CLOSE.ended,
						check === "ended" ? "The credential stopped." : "You have no access to the doc now.",
					);
					continue;
				}
				if (check === "renew") {
					ended++;
					this.end(socket, DOC_SOCKET_CLOSE.reconnect, "Authenticate again: open a new socket.");
					continue;
				}
				if (target !== spaceId) {
					ended++;
					this.send(socket, { type: "moved", space_id: target });
					this.end(socket, DOC_SOCKET_CLOSE.reconnect, "The doc moved to a different drive.");
					continue;
				}
				const moving = access.place === "here" && access.moving;
				socket.serializeAttachment({ ...state, caller, role, moving, checkedAt } satisfies SocketState);
				if (role !== state.role) {
					roles = true;
					this.send(socket, { type: "role", role });
				}
				if (state.moving && !moving) this.send(socket, { type: "resume" });
			}
		}
		if (roles && ended === 0) this.announce();
		return ended;
	}
}
