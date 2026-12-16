import { ApiError, type ChatBody, type ChatFile, type ChatMessage } from "@asterra/contracts";
import { reportOpenWork } from "../../lib/openWork.ts";

// The messages of one room that the person sent and that the server does not have yet. It has no DOM
// and no network of its own, so apps/web/test checks it.

/** The waits before a new attempt of a send that can succeed later. After the last one, the message is `failed`. */
/** The most message keys that an outbox keeps. A row needs its key only while the list shows it. */
const MAX_KEYS = 200;

export const RETRY_WAITS_MS = [1000, 2000, 4000];

/** A message that waits for the server. */
export interface PendingMessage {
	/**
	 * The idempotency key of the send, so a second attempt never makes a second message. It is also
	 * the key of the row, from the send to the stored message.
	 */
	key: string;
	/** The plain text of the message. Without a body (a message from before the box had formats), the Markdown that the person typed. */
	text: string;
	/** The body of the message. A message from before the box had formats has none. */
	body?: ChatBody;
	/**
	 * The files of the message, in order. They are in the drive of the person before the message goes to
	 * the outbox, so the post has only their ids. A message without files has none.
	 */
	files?: readonly ChatFile[];
	/** The time of the send on the device. */
	created_at: string;
	/** `waiting`: a message before it is in the line. `sending`: the call runs, or waits for a new attempt. */
	state: "waiting" | "sending" | "failed";
	/** Why the send failed, for the person. Null while it did not fail. */
	error: string | null;
	/**
	 * True for a failed message with an attempt whose answer did not arrive: the network failed, or
	 * the server had a failure. The server can have the message. False when the server refused each
	 * attempt: it does not have the message.
	 */
	uncertain: boolean;
}

/**
 * The content of the post of a message: its body, or for a message from before the box had formats
 * (no body), its text as the Markdown that the person typed. Never both: the server takes one form. A
 * message with files has their ids, in order, and can have no text.
 */
export function postContent(message: Pick<PendingMessage, "text" | "body" | "files">): {
	body?: ChatBody;
	markdown?: string;
	file_ids?: string[];
} {
	const ids = (message.files ?? []).map((file) => file.item_id);
	const content = message.body
		? { body: message.body }
		: message.text !== "" || ids.length === 0
			? { markdown: message.text }
			: {};
	return ids.length > 0 ? { ...content, file_ids: ids } : content;
}

/** The list that shows the room of an outbox. */
export interface OutboxView {
	/** Takes a stored message after its send. */
	deliver(message: ChatMessage): void;
}

export interface OutboxState {
	/** The messages that wait, in the order of the sends. */
	pending: readonly PendingMessage[];
	/**
	 * The key of each message that this outbox sent, by the id of the message. The row of a stored
	 * message keeps the key of its send with it, so the row stays the same row. A message of a
	 * different client of the person is not in it, also when it has a key that this outbox used.
	 */
	keys: ReadonlyMap<string, string>;
	/** The key of the message whose call runs now, or null. */
	sendingKey: string | null;
}

export interface OutboxOptions {
	/** Posts the message with the idempotency key, and returns the stored message. */
	post(message: Pick<PendingMessage, "text" | "body" | "files" | "key">): Promise<ChatMessage>;
	/** The text of a failure for the person. */
	describe(error: unknown): string;
	/**
	 * True while the person of this outbox is the person of the page. The page sends each call with
	 * the session of its person, so an outbox of a different person must not send.
	 */
	active(): boolean;
	/**
	 * Puts the files of a message that the person removed in the trash of Drive. The outbox calls it only
	 * for a message that the server surely does not have (`uncertain` is false): the files of a message
	 * that the room can have stay.
	 */
	discardFiles?(files: readonly ChatFile[]): void;
}

export interface Outbox {
	getState(): OutboxState;
	/** Calls `listener` after each change of the state. Returns a function that removes the listener. */
	subscribe(listener: () => void): () => void;
	/** The list that shows the room now. Null while no list shows it. */
	attach(view: OutboxView | null): void;
	/** Adds a message to the end of the line. `files` are in the drive of the person already. */
	send(text: string, body?: ChatBody, files?: readonly ChatFile[]): void;
	/**
	 * Puts the messages from before a reload of the page at the start of the line, in their order.
	 * They are older than each message that the person sent after the reload. A message that the
	 * outbox has is not added a second time.
	 */
	restore(messages: readonly PendingMessage[]): void;
	/**
	 * Starts no new call until `resume`. The page reads the messages from before a reload from the
	 * store of the browser, which takes a moment. A message that the person sends in that time must
	 * go out after them.
	 */
	pause(): void;
	/** Starts the calls again after `pause`. */
	resume(): void;
	/** Sends a failed message again, with the same key. */
	retry(key: string): void;
	/**
	 * Removes a message that failed or that waits. A message whose call runs stays. The files of a message
	 * that the server surely does not have go to the trash (`discardFiles`).
	 */
	discard(key: string): void;
	/**
	 * Records that the server has a failed message as the message `id`: the room has a message with
	 * the key of the send, and the answers of the send did not arrive. The message goes out of the line.
	 */
	settle(key: string, id: string): void;
	/** Stops each send and removes each message, for example when the person of the page changes. */
	stop(): void;
}

/**
 * True when a later attempt can succeed: the network failed, the server had a failure, or the room
 * refused the message because of its rate limit. Each other refusal is final, for example a person
 * that is not a member of the room now.
 */
function canSucceedLater(error: unknown): boolean {
	if (error instanceof ApiError) return error.code === "rate_limited" || error.status >= 500;
	return true;
}

/**
 * Sends the messages of one room, one at a time, in the order of the sends. So the room has them in
 * the order in which the person wrote them.
 *
 * - A message shows at once, as `pending`. The call for it starts when the call before it ends.
 * - Each attempt of one message has the same idempotency key. So a lost answer never makes a second message.
 * - A failure that can go away gets new attempts, after the waits of `RETRY_WAITS_MS`. Then the
 *   message is `failed`, and the next message goes. The person sends a failed message again, or removes it.
 * - A final refusal makes the message `failed` at once.
 * - An outbox sends only while its person is the person of the page.
 */
export function createOutbox(options: OutboxOptions): Outbox {
	let state: OutboxState = { pending: [], keys: new Map(), sendingKey: null };
	const listeners = new Set<() => void>();
	let view: OutboxView | null = null;
	let stopped = false;
	let paused = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	// A message in a send is open work: the window does not load a new build by itself.
	let endSend: (() => void) | null = null;

	function change(next: Partial<OutboxState>): void {
		state = { ...state, ...next };
		if (state.sendingKey !== null) endSend ??= reportOpenWork("outbox_send");
		else {
			endSend?.();
			endSend = null;
		}
		for (const listener of listeners) listener();
	}

	function update(key: string, changes: Partial<PendingMessage>): readonly PendingMessage[] {
		return state.pending.map((message) => (message.key === key ? { ...message, ...changes } : message));
	}

	/** The keys with one more message. The oldest keys go when the map is full. */
	function withKey(id: string, key: string): ReadonlyMap<string, string> {
		const keys = new Map(state.keys).set(id, key);
		for (const old of keys.keys()) {
			if (keys.size <= MAX_KEYS) break;
			keys.delete(old);
		}
		return keys;
	}

	function stop(): void {
		stopped = true;
		clearTimeout(timer);
		change({ pending: [], sendingKey: null });
	}

	/** `lost` is true when the answer of an earlier attempt of this send did not arrive. */
	function attempt(message: PendingMessage, attempts: number, lost: boolean): void {
		if (stopped) return;
		if (!options.active()) {
			stop();
			return;
		}
		options.post(message).then(
			(stored) => {
				// An outbox that stopped shows nothing. The server has the message, and the next load of the room gets it.
				if (stopped) return;
				change({
					pending: state.pending.filter((entry) => entry.key !== message.key),
					keys: withKey(stored.id, message.key),
					sendingKey: null,
				});
				view?.deliver(stored);
				pump();
			},
			(error: unknown) => {
				if (stopped) return;
				// A refusal is an answer: that attempt stored nothing. The rate limit is a refusal too.
				const refused = error instanceof ApiError && error.status < 500;
				const uncertain = lost || !refused;
				const wait = canSucceedLater(error) ? RETRY_WAITS_MS[attempts] : undefined;
				if (wait !== undefined) {
					timer = setTimeout(() => attempt(message, attempts + 1, uncertain), wait);
					return;
				}
				change({
					pending: update(message.key, { state: "failed", error: options.describe(error), uncertain }),
					sendingKey: null,
				});
				pump();
			},
		);
	}

	/** Starts the call of the first message that waits, when no call runs. */
	function pump(): void {
		if (stopped || paused || state.sendingKey !== null) return;
		const next = state.pending.find((message) => message.state === "waiting");
		if (!next) return;
		change({ pending: update(next.key, { state: "sending" }), sendingKey: next.key });
		attempt(next, 0, next.uncertain);
	}

	return {
		getState: () => state,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		attach(next) {
			view = next;
		},
		send(text, body, files) {
			if (stopped) return;
			const message: PendingMessage = {
				key: crypto.randomUUID(),
				text,
				...(body ? { body } : {}),
				...(files && files.length > 0 ? { files } : {}),
				created_at: new Date().toISOString(),
				state: "waiting",
				error: null,
				uncertain: false,
			};
			change({ pending: [...state.pending, message] });
			pump();
		},
		restore(messages) {
			if (stopped) return;
			const known = new Set(state.pending.map((message) => message.key));
			const added = messages.filter((message) => !known.has(message.key));
			if (added.length === 0) return;
			change({ pending: [...added, ...state.pending] });
			pump();
		},
		pause() {
			paused = true;
		},
		resume() {
			paused = false;
			pump();
		},
		retry(key) {
			if (!state.pending.some((message) => message.key === key && message.state === "failed")) return;
			change({ pending: update(key, { state: "waiting", error: null }) });
			pump();
		},
		discard(key) {
			if (key === state.sendingKey) return;
			const removed = state.pending.find((message) => message.key === key);
			if (!removed) return;
			change({ pending: state.pending.filter((message) => message.key !== key) });
			if (!removed.uncertain && removed.files && removed.files.length > 0) options.discardFiles?.(removed.files);
		},
		settle(key, id) {
			if (!state.pending.some((message) => message.key === key && message.state === "failed")) return;
			change({ pending: state.pending.filter((message) => message.key !== key), keys: withKey(id, key) });
		},
		stop,
	};
}
