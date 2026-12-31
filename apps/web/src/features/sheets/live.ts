import {
	DOC_SOCKET_LIMITS,
	type DocSocketEditor,
	docSocketPath,
	SHEET_SOCKET_PROTOCOL,
	SheetSocketEvent,
	type SheetSocketRequest,
} from "@asterra/contracts";
import { type Connection, createLiveSocket, type LiveSocket, type SocketHandlers } from "../chat/socket.ts";

// The connection of the Sheets editor. The changes of this page go through the operations. The socket tells when others
// changed the sheet or its comments, who has it open, and which cell each of them selected. It uses no DOM and no React.

/** The time with no socket after which the page tells it, and reads the sheet at intervals. */
export const FALLBACK_MS = 4000;

/** The selected cell of a different person or agent. */
export interface RemoteCell {
	clientId: string;
	principalId: string;
	name: string;
	tabId: string;
	cell: string;
}

export interface SheetLiveState {
	/** Who has the sheet open, without this client. Empty with no socket. */
	editors: DocSocketEditor[];
	cells: RemoteCell[];
	/** False when no socket opened for `FALLBACK_MS`. */
	connected: boolean;
	/** What the socket told that the person can do. Null before its first answer, and when `connected` is false. */
	role: DocSocketEditor["role"] | null;
}

export const LIVE_START: SheetLiveState = { editors: [], cells: [], connected: true, role: null };

export interface SheetLiveOptions {
	spaceId: string;
	itemId: string;
	connect(path: string, handlers: SocketHandlers): Connection;
	onState(state: SheetLiveState): void;
	/** The sheet has this revision now. */
	onRevision(revision: number): void;
	/** A comment thread changed, or can have changed while no socket was open. */
	onComments(): void;
	/** The sheet is in a different drive now. */
	onMoved(spaceId: string): void;
	/** What the person can do now: after each new connection, and after each change of it. */
	onRole(role: DocSocketEditor["role"]): void;
	/** The person has no access now. */
	onEnd(): void;
}

type Place = Omit<SheetSocketRequest, "type">;

export class SheetLive {
	private readonly options: SheetLiveOptions;
	private readonly socket: LiveSocket;
	private spaceId: string;
	private client: { id: string; resumeId: string } | null = null;
	private editors: DocSocketEditor[] = [];
	private readonly places = new Map<string, Place>();
	private connected = true;
	private role: DocSocketEditor["role"] | null = null;
	private fallback: ReturnType<typeof setTimeout> | undefined;
	/** The selected cell of this page, and the wait before it goes out. */
	private selected: Place | null = null;
	private sentAt = 0;
	private sending: ReturnType<typeof setTimeout> | undefined;
	private closed = false;

	constructor(options: SheetLiveOptions) {
		this.options = options;
		this.spaceId = options.spaceId;
		this.waitForSocket();
		this.socket = createLiveSocket<SheetSocketEvent>({
			// The server closes the lost socket of the same client, so the others do not see this person two times.
			connect: (handlers) => {
				const resume = this.client ? { resumeId: this.client.resumeId, revision: 0 } : undefined;
				return options.connect(docSocketPath(this.spaceId, options.itemId, resume), handlers);
			},
			parse: (value) => {
				const event = SheetSocketEvent.safeParse(value);
				return event.success ? event.data : null;
			},
			protocol: SHEET_SOCKET_PROTOCOL,
			onEvent: (event) => this.take(event),
			onLive: (live) => this.onLive(live),
			onEnd: options.onEnd,
		});
	}

	/** The person selected a cell. */
	select(tabId: string, cell: string): void {
		this.selected = { tab_id: tabId, cell };
		this.sendSoon();
	}

	/** The tab shows again, or the network came back. */
	wake(): void {
		this.socket.wake();
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.fallback);
		clearTimeout(this.sending);
		this.socket.close();
	}

	private take(event: SheetSocketEvent): void {
		switch (event.type) {
			case "hello":
				this.client = { id: event.client_id, resumeId: event.resume_id };
				this.options.onRevision(event.revision);
				// The role can change while no socket is open.
				this.takeRole(event.role);
				this.options.onComments();
				this.sendSoon();
				break;
			case "revision":
				this.options.onRevision(event.revision);
				break;
			case "moved":
				this.spaceId = event.space_id;
				this.options.onMoved(event.space_id);
				break;
			case "role":
				this.takeRole(event.role);
				break;
			case "comments":
				this.options.onComments();
				break;
			case "editors": {
				this.editors = event.editors.filter((editor) => editor.client_id !== this.client?.id);
				const open = new Set(this.editors.map((editor) => editor.client_id));
				for (const id of this.places.keys()) if (!open.has(id)) this.places.delete(id);
				this.show();
				break;
			}
			case "cursor":
				this.places.set(event.client_id, { tab_id: event.tab_id, cell: event.cell });
				this.show();
				break;
		}
	}

	private takeRole(role: DocSocketEditor["role"]): void {
		this.role = role;
		this.show();
		this.options.onRole(role);
	}

	private onLive(live: boolean): void {
		if (this.closed) return;
		clearTimeout(this.fallback);
		if (live) {
			this.connected = true;
		} else {
			this.editors = [];
			this.places.clear();
			this.waitForSocket();
		}
		this.show();
	}

	private waitForSocket(): void {
		if (!this.connected) return;
		this.fallback = setTimeout(() => {
			this.connected = false;
			this.role = null;
			this.show();
		}, FALLBACK_MS);
	}

	/** Sends the selected cell. The server takes one cursor in each interval. */
	private sendSoon(): void {
		if (this.sending !== undefined) return;
		const due = Math.max(0, this.sentAt + DOC_SOCKET_LIMITS.cursorIntervalMs - Date.now());
		this.sending = setTimeout(() => {
			this.sending = undefined;
			const request = this.selected && ({ type: "cursor", ...this.selected } satisfies SheetSocketRequest);
			// With no socket, the next `hello` sends it.
			if (request && this.socket.send(JSON.stringify(request))) this.sentAt = Date.now();
		}, due);
	}

	private show(): void {
		const cells = this.editors.flatMap((editor): RemoteCell[] => {
			const place = this.places.get(editor.client_id);
			// A viewer selects a cell too, and the server does not send it. An editor can become a viewer.
			if (!place || editor.role !== "editor") return [];
			const { client_id: clientId, principal_id: principalId, display_name: name } = editor;
			return [{ clientId, principalId, name, tabId: place.tab_id, cell: place.cell }];
		});
		this.options.onState({ editors: this.editors, cells, connected: this.connected, role: this.role });
	}
}
