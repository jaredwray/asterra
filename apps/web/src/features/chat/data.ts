import {
	ApiError,
	CHAT_LIMITS,
	type ChatMember,
	type ChatMessage,
	type ChatRoom,
	chatSocketPath,
	DIRECTORY_LIMITS,
	type DirectoryEntry,
	type InputOf,
} from "@asterra/contracts";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { currentAccount, onAccountChange } from "../../lib/account.ts";
import { api, errorMessage } from "../../lib/api.ts";
import { onPrincipalConnection, onPrincipalEvent, principalSocketLive } from "../../lib/principalSocket.ts";
import { uploadFile } from "../../lib/upload.ts";
import { savedAt } from "../../offline/saved.ts";
import { useReloadWhenBack } from "../../offline/useReloadWhenBack.ts";
import { type Attachments, createAttachments } from "./attachments.ts";
import { inRoomList } from "./model.ts";
import { createOutbox, type Outbox, postContent } from "./outbox.ts";
import { loadSaved, putSaved, removeSaved } from "./outboxStore.ts";
import { createRoomPager, type PagerState, type RoomPager } from "./pager.ts";
import { createRoomCache } from "./roomCache.ts";
import { forgetChangesUpTo, type RoomChange, withChangesSince, withRoom, withStarred } from "./roomList.ts";
import { fromSaved, savedChanges, toSaved } from "./saved.ts";
import { type Connection, createRoomSocket, type RoomSocket, type SocketHandlers } from "./socket.ts";
import { createRoomSync } from "./sync.ts";

/**
 * The time between two reads of the room list while the events socket is not connected. A read is one
 * call to the object of the person, not a call to each room.
 */
const POLL_MS = 4000;
/**
 * The time between two reads of the room list while the events socket is connected. The socket sends
 * each change, so this read is a net for a change that the socket lost.
 */
const LIVE_POLL_MS = 60_000;

function subscribeVisibility(callback: () => void): () => void {
	document.addEventListener("visibilitychange", callback);
	return () => document.removeEventListener("visibilitychange", callback);
}

/** The wait after the last key before the `@` list asks the server, in ms. */
export const MENTION_SEARCH_MS = 150;
/**
 * The principals that one ask of the `@` list reads at most. The server sorts by kind and name, so the
 * page must be large enough that the ranking of the list (a match at the start first) finds its best 8.
 */
const MENTION_SEARCH_LIMIT = 100;
/** The longest wait for an answer of the `@` list, after which the list stops to wait (`pending`), in ms. */
const MENTION_WAIT_MAX_MS = 3_000;

/** The input of `directory.list_principals` for a typed mention: one page, without the archived principals. */
function mentionSearchInput(query: string): InputOf<"directory.list_principals"> {
	const page = { active_only: "true", limit: MENTION_SEARCH_LIMIT } as const;
	// The order of the best match needs a query. "@" alone gets the first page in the order of the names.
	return query === "" ? page : { ...page, query: query.slice(0, DIRECTORY_LIMITS.queryChars), order: "match" };
}

/**
 * The principals for a typed mention, from the server: `directory.list_principals` with the query,
 * `active_only` and the order of the best match first, `MENTION_SEARCH_MS` after the last change of the
 * query, so one ask reads at most `MENTION_SEARCH_LIMIT` principals and the page needs no directory. An
 * empty query ("@" alone) asks for the first page of the list, in the order of the names. The
 * answer of an older query never replaces a newer one. The last answer stays while the next one loads:
 * the caller ranks it with the current query, so the list does not flash. `pending` is true until the
 * answer of the current query comes, its ask fails, or `MENTION_WAIT_MAX_MS` passes (the last answer then
 * stays). Null (no typed mention) gives an empty list.
 */
export function useMentionSearch(query: string | null): { found: readonly DirectoryEntry[]; pending: boolean } {
	const [state, setState] = useState<{ found: readonly DirectoryEntry[]; answered: string | null }>({
		found: [],
		answered: null,
	});
	const asked = useRef(0);
	useEffect(() => {
		const ask = ++asked.current;
		if (query === null) {
			setState({ found: [], answered: null });
			return;
		}
		const stopWaiting = () => {
			if (ask === asked.current) setState((current) => ({ ...current, answered: query }));
		};
		const giveUp = setTimeout(stopWaiting, MENTION_SEARCH_MS + MENTION_WAIT_MAX_MS);
		const timer = setTimeout(() => {
			api.call("directory.list_principals", mentionSearchInput(query)).then((page) => {
				if (ask === asked.current) setState({ found: page.principals, answered: query });
			}, stopWaiting);
		}, MENTION_SEARCH_MS);
		return () => {
			clearTimeout(timer);
			clearTimeout(giveUp);
		};
	}, [query]);
	return { found: state.found, pending: query !== null && state.answered !== query };
}

/** True while the tab shows. A room in a hidden tab is not read. */
export function usePageVisible(): boolean {
	return useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "visible");
}

export interface RoomsState {
	status: "loading" | "ready" | "error";
	rooms: ChatRoom[];
	error: string | null;
	/** The number of lists that arrived. An open room reads it to get its changes after each list. */
	tick: number;
}

/**
 * The rooms and the direct messages of the person, newest message first. This first layer shows the
 * first 100 rooms, and each room with a star of the first 100 of the starred view.
 *
 * - When the person has more rooms than the first page, the list also reads the starred view. So a
 *   room with a star and an old message stays in the sidebar.
 * - The events socket of the person sends each change of a room at once. After each connect
 *   (`hello`), the list comes again, for the changes from the time without a socket.
 * - While the socket is not connected, the list comes again each few seconds while the tab shows,
 *   and when the tab gets the focus. While it is connected, the list comes again each minute.
 * - When the server closes the socket for a sign-out, the next read of the list gets the refusal,
 *   and the app shows the sign-in page.
 * - `refresh()` gets the list at once, after a change that this tab made.
 */
export function useRooms() {
	const [state, setState] = useState<RoomsState>({ status: "loading", rooms: [], error: null, tick: 0 });
	/**
	 * Goes up with each `chat.threads` event, and after each read of the room list (a connect, a poll, a
	 * focus). The Threads view and its count in the sidebar read the threads again when it changes.
	 */
	const [threadsTick, setThreadsTick] = useState(0);
	const started = useRef(0);
	const applied = useRef(0);
	/** True while the events socket is connected. Then the list polls each minute only. */
	const live = useRef(principalSocketLive());
	/** The time of the start of the last read of the list. */
	const lastRead = useRef(0);
	/** The number of the last event, and the last change of each room from the socket. */
	const events = useRef(0);
	const changes = useRef(new Map<string, RoomChange>());

	const refresh = useCallback(async () => {
		const request = ++started.current;
		const since = events.current;
		lastRead.current = Date.now();
		try {
			const result = await api.call("chat.list_rooms", { limit: CHAT_LIMITS.pageSize });
			// Without a next page, the first page has each room, also each room with a star.
			const page =
				result.next_cursor === null
					? result.rooms
					: withStarred(
							result.rooms,
							(await api.call("chat.list_rooms", { view: "starred", limit: CHAT_LIMITS.pageSize })).rooms,
						);
			// An answer applies when it is newer than the one that shows. On a slow connection, the next
			// poll starts before an answer arrives, and that answer must still show.
			if (request < applied.current) return;
			applied.current = request;
			// An event that came during the read is newer than the room in the answer.
			const rooms = withChangesSince(page, changes.current, since);
			forgetChangesUpTo(changes.current, since);
			setState((current) => ({ status: "ready", rooms, error: null, tick: current.tick + 1 }));
			setThreadsTick((current) => current + 1);
		} catch (caught) {
			// A list that shows stays as it is. The next poll tries again.
			setState((current) =>
				current.status === "ready"
					? current
					: { status: "error", rooms: [], error: errorMessage(caught), tick: current.tick },
			);
		}
	}, []);

	useEffect(() => {
		void refresh();
		let stopped = false;
		const disconnect = onPrincipalConnection((next) => {
			live.current = next;
			if (!next) pollIfVisible();
		});
		const unsubscribe = onPrincipalEvent((event) => {
			if (event.type === "hello") {
				void refresh();
				return;
			}
			// The followed threads of a room changed: the Threads view and its count read them again.
			if (event.type === "chat.threads") {
				setThreadsTick((current) => current + 1);
				return;
			}
			// A change for the principal: the list of rooms has it with its `chat.room` event.
			if (event.type !== "chat.room" && event.type !== "chat.room_removed") return;
			const roomId = event.type === "chat.room" ? event.room.id : event.room_id;
			const room = event.type === "chat.room" ? event.room : null;
			const at = ++events.current;
			changes.current.set(roomId, { at, room });
			setState((current) =>
				current.status === "ready"
					? { ...current, rooms: withRoom(current.rooms, roomId, room), tick: current.tick + 1 }
					: current,
			);
		});
		function pollIfVisible() {
			if (stopped || document.visibilityState !== "visible") return;
			if (live.current && Date.now() - lastRead.current < LIVE_POLL_MS) return;
			void refresh();
		}
		const timer = window.setInterval(pollIfVisible, POLL_MS);
		window.addEventListener("focus", pollIfVisible);
		window.addEventListener("online", pollIfVisible);
		document.addEventListener("visibilitychange", pollIfVisible);
		return () => {
			stopped = true;
			disconnect();
			unsubscribe();
			window.clearInterval(timer);
			window.removeEventListener("focus", pollIfVisible);
			window.removeEventListener("online", pollIfVisible);
			document.removeEventListener("visibilitychange", pollIfVisible);
		};
	}, [refresh]);

	return { ...state, refresh, threadsTick };
}

/**
 * The messages of the socket of one room, for a view of a thread outside the room (the Threads view): each
 * new, changed or deleted message and reply, and a catch-up after each connect. Null opens no socket. A new
 * room closes the socket of the old one.
 */
export function useRoomWatch(roomId: string | null) {
	const watchers = useRef(new Set<(event: MessageWatch) => void>());
	const watch = useCallback((listener: (event: MessageWatch) => void) => {
		watchers.current.add(listener);
		return () => {
			watchers.current.delete(listener);
		};
	}, []);
	useEffect(() => {
		if (roomId === null) return;
		const socket = createRoomSocket({
			connect: (handlers) => connectRoom(roomId, handlers),
			onEvent(event) {
				if (event.type === "hello") {
					for (const watcher of watchers.current) watcher({ type: "catch-up" });
				} else if (event.type === "message" || event.type === "reply") {
					for (const watcher of watchers.current) watcher({ type: "message", message: event.message });
				}
			},
			// The view of the thread reads its changes with the next catch-up of the Threads view.
			onEnd: () => {},
			// A catch-up after a version does not show what a restore removed: the view loads its thread again.
			onRestored: () => {
				for (const watcher of watchers.current) watcher({ type: "reset" });
			},
		});
		const wake = () => {
			if (document.visibilityState === "visible") socket.wake();
		};
		document.addEventListener("visibilitychange", wake);
		window.addEventListener("online", wake);
		return () => {
			document.removeEventListener("visibilitychange", wake);
			window.removeEventListener("online", wake);
			socket.close();
		};
	}, [roomId]);
	return watch;
}

/** One WebSocket connection to the socket of a room. The session cookie authenticates it. */
function connectRoom(roomId: string, handlers: SocketHandlers): Connection {
	const url = new URL(chatSocketPath(roomId), window.location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	const socket = new WebSocket(url);
	socket.onmessage = (event) => handlers.message(event.data);
	// A connection that fails also closes, so the close is the only end.
	socket.onclose = (event) => handlers.close(event.code);
	return {
		send: (data) => socket.send(data),
		close: () => socket.close(1000),
	};
}

/**
 * The outbox of each room that this page sent messages to, by person and room. An outbox stays while
 * the page stays, so a message goes out also after the person opens a different room. A different
 * person on the same page gets a different outbox.
 */
const outboxes = new Map<string, Outbox>();

function outboxOf(ownId: string, roomId: string): Outbox {
	const name = `${ownId}/${roomId}`;
	let outbox = outboxes.get(name);
	if (!outbox) {
		outbox = createOutbox({
			post: async (message) =>
				(
					await api.call("chat.post_message", {
						room_id: roomId,
						...postContent(message),
						idempotency_key: message.key,
					})
				).message,
			describe: errorMessage,
			active: () => currentAccount() === ownId,
			discardFiles: (files) => {
				// The files stay in the drive when the call fails. The person can delete them there.
				api.call("drive.trash_items", { item_ids: files.map((file) => file.item_id) }).catch(() => {});
			},
		});
		outboxes.set(name, outbox);
		keepSaved(outbox, ownId, roomId);
		// The messages from before a reload must go first. The outbox waits for them.
		if (!restored.has(ownId)) {
			outbox.pause();
			void restoreOutboxes(ownId);
		}
	}
	return outbox;
}

/** Writes each change of the messages that wait to the store of the browser, so they stay after a reload. */
function keepSaved(outbox: Outbox, ownId: string, roomId: string): void {
	let before = outbox.getState().pending;
	outbox.subscribe(() => {
		const after = outbox.getState().pending;
		// A stop removes the messages from the page. `forgetOthers` removes them from the store.
		if (currentAccount() !== ownId) return;
		const changes = savedChanges(before, after);
		before = after;
		for (const message of changes.put) void putSaved(toSaved(message, ownId, roomId));
		for (const key of changes.remove) void removeSaved(key);
	});
}

/**
 * The longest time that the outboxes wait for the store of the browser. After it, they send, and the
 * saved messages go into the lines when the read ends.
 */
const RESTORE_WAIT_MS = 2000;

/** The read of the saved messages of each person of this page. It runs one time for each person. */
const restores = new Map<string, Promise<void>>();
/** The people whose saved messages are in the outboxes. */
const restored = new Set<string>();
/** The number of changes of the person of the page. A read from before a change must not continue. */
let accountChanges = 0;

/**
 * Puts the messages of the person that waited before a reload of the page into the outbox of each
 * room. Each one goes out again with its key, also for a room that the person does not open.
 *
 * Until the read ends, each outbox of the person starts no call. So a message that the person sends
 * in that time goes out after the messages from before the reload.
 */
export function restoreOutboxes(ownId: string): Promise<void> {
	let restore = restores.get(ownId);
	if (!restore) {
		restore = (async () => {
			const started = accountChanges;
			// The person signed out during the read. A sign-out removes the saved messages, so the records
			// of this read must not go out, also when the same person signed in again.
			const current = () => accountChanges === started && currentAccount() === ownId;
			const add = (records: Awaited<ReturnType<typeof loadSaved>>) => {
				const byRoom = new Map<string, typeof records>();
				for (const record of records) byRoom.set(record.roomId, [...(byRoom.get(record.roomId) ?? []), record]);
				for (const [roomId, saved] of byRoom) outboxOf(ownId, roomId).restore(fromSaved(saved, Date.now()));
			};
			const loading = loadSaved(ownId);
			const wait = new Promise<null>((resolve) => setTimeout(() => resolve(null), RESTORE_WAIT_MS));
			const records = await Promise.race([loading, wait]);
			if (!current()) return;
			restored.add(ownId);
			if (records) {
				add(records);
			} else {
				// The store is slow. The outboxes send now, and the saved messages go into the lines when
				// the read ends: a message from before the reload must not stay out of the page.
				void loading.then((late) => {
					if (current()) add(late);
				});
			}
			for (const [name, outbox] of outboxes) if (name.startsWith(`${ownId}/`)) outbox.resume();
		})();
		restores.set(ownId, restore);
	}
	return restore;
}

// The page sends each call with the session of its person. After a sign-out, or a sign-in as a
// different person, a message that waits must not go out: it would be a message of the new person.
/**
 * The files of a new message, for the box of a room or of a thread. Each file uploads to the folder
 * Chat/<room name> of the own drive (`uploadFile` with `roomId`). A file that the person removes before the
 * send goes to the trash of Drive.
 */
export function newAttachments(roomId: string): Attachments {
	return createAttachments({
		upload: (file, onProgress, signal) => uploadFile(file, { roomId, onProgress: (sent) => onProgress(sent), signal }),
		discard: (item) => {
			// The file stays in the drive when the call fails. The person can delete it there.
			api.call("drive.trash_items", { item_ids: [item.id] }).catch(() => {});
		},
		describe: errorMessage,
	});
}

/**
 * The files of the box of each room that this page showed, by person and room. They stay while the page
 * stays, so a file still uploads, and stays in the box, after the person opens a different room. A
 * reload loses them, as a reload loses an upload that runs.
 */
const roomAttachments = new Map<string, Attachments>();

export function attachmentsOf(ownId: string, roomId: string): Attachments {
	const name = `${ownId}/${roomId}`;
	let attachments = roomAttachments.get(name);
	if (!attachments) {
		attachments = newAttachments(roomId);
		roomAttachments.set(name, attachments);
	}
	return attachments;
}

/** The state of the files of a box. */
export function useAttachments(attachments: Attachments) {
	return useSyncExternalStore(attachments.subscribe, attachments.getState);
}

onAccountChange(() => {
	accountChanges += 1;
	roomCache.clear();
	for (const outbox of outboxes.values()) outbox.stop();
	outboxes.clear();
	// An upload of the person from before must not continue with the session of a different person.
	for (const attachments of roomAttachments.values()) attachments.stop();
	roomAttachments.clear();
	restores.clear();
	restored.clear();
});

/**
 * The messages of one room that wait for the server, with the calls to send, to send again and to
 * remove one. `onSent` gets each stored message after its send, while the room shows.
 */
export function useOutbox(roomId: string, ownId: string, onSent: (message: ChatMessage) => void) {
	const outbox = useMemo(() => outboxOf(ownId, roomId), [ownId, roomId]);
	const state = useSyncExternalStore(outbox.subscribe, outbox.getState);
	const sent = useRef(onSent);
	sent.current = onSent;
	useEffect(() => {
		outbox.attach({ deliver: (message) => sent.current(message) });
		return () => outbox.attach(null);
	}, [outbox]);
	return {
		state,
		getState: outbox.getState,
		send: outbox.send,
		retry: outbox.retry,
		discard: outbox.discard,
		settle: outbox.settle,
		pause: outbox.pause,
		resume: outbox.resume,
	};
}

/**
 * The state of one open room. `messages` is a part of the history of the room, oldest first, without
 * a gap (`history.ts`). `hasOlder` and `hasNewer` tell that the room has messages before the first
 * message, and after the last message, of the list. With `hasNewer`, the list is not live. `paging` is
 * the direction of the page read that runs.
 */
export interface RoomState extends PagerState {
	status: "loading" | "ready" | "error";
	/** The room as the room itself gave it, at the time of the load. */
	room: ChatRoom | null;
	/** The members of the room. The suggestions of a mention show them first. */
	members: ChatMember[];
	/** Principals permitted to post when `posting_policy` is `allowlist`. */
	postAllowedIds: string[];
	/** Number of pinned messages in the room. */
	pinCount: number;
	/**
	 * True after the load of this view. Before it, a room that the page showed before has its last
	 * list from the cache: the list can be behind the room, and it gets no changes.
	 */
	fresh: boolean;
	/** True when the page has the messages of the room: a member, or a person who reads a public room. */
	readable: boolean;
	error: string | null;
	/** The time that offline mode saved the room and its messages, or null for a load from the server. */
	savedAt: number | null;
}

const ROOM_LOADING: RoomState = {
	status: "loading",
	room: null,
	members: [],
	postAllowedIds: [],
	pinCount: 0,
	messages: [],
	hasOlder: false,
	hasNewer: false,
	paging: null,
	fresh: false,
	readable: false,
	error: null,
	savedAt: null,
};

/**
 * The last list of each room that this page showed. A room that opens again shows it at once, and the
 * load of the room replaces it.
 */
const roomCache = createRoomCache();

/**
 * One open room: the room and its messages. Use one hook for each room (a `key` on the component).
 *
 * A member has a socket to the room, which brings each new, changed and deleted message at once.
 * `onRoomChanged` runs when the socket tells that the name, the topic or the members changed, or that
 * the person is not a member now. `onChanges` gets each new, changed and deleted message from the
 * socket and from a sync, also a message that the list does not take.
 *
 * `listed` is the version of the room in the room list, with the `tick` of that list. After each list,
 * the hook gets the changes when the room is ahead of the page. So the page is also current while the
 * socket is not connected.
 *
 * The list has 300 messages at most (`history.ts`). `loadOlder` and `loadNewer` move it through the
 * history of the room, and `toLatest` puts it at the newest messages again. While the list is not at
 * the newest messages (`hasNewer`), a new message does not go into it. `pager.ts` has the page reads.
 *
 * A room that the page showed before starts with its last list (`roomCache.ts`), with `fresh: false`.
 * The load of the room then replaces it.
 */
/** The newest messages of a room, or null when the room does not give them to the person. */
async function readFirstPage(roomId: string) {
	try {
		return await api.call("chat.list_messages", { room_id: roomId });
	} catch (caught) {
		if (caught instanceof ApiError && caught.code === "forbidden") return null;
		throw caught;
	}
}

/** How often a person who reads a public room without a membership gets its new messages. No socket tells them. */
const VISITOR_SYNC_MS = 15_000;

export function useRoom(
	roomId: string,
	listed: { version: number | null; tick: number },
	onRoomChanged: () => void,
	onChanges: (messages: readonly ChatMessage[]) => void,
) {
	// The person of the page when the room opens. The cache gives and takes a list only for that person.
	const owner = useRef(currentAccount()).current;
	const [state, setState] = useState<RoomState>(() => {
		const cached = owner === null ? null : roomCache.get(owner, roomId);
		// The cache keeps the lists of members only.
		return cached ? { ...ROOM_LOADING, status: "ready", ...cached, readable: true } : ROOM_LOADING;
	});
	const alive = useRef(true);
	const loads = useRef(0);
	/** The number of reads of the members. Only the last read applies. A load of the room counts as a read. */
	const memberReads = useRef(0);
	/** The mark of the last load of this view that gave the messages of the room. The cache keeps it with the list. */
	const loadMark = useRef(0);
	const shown = useRef(state);
	shown.current = state;
	const roomChanged = useRef(onRoomChanged);
	roomChanged.current = onRoomChanged;
	const incoming = useRef(onChanges);
	incoming.current = onChanges;

	const { sync, pager } = useMemo(() => {
		// The sync gives its changes to the pager, and the pager starts and rewinds the sync.
		const pages: { pager: RoomPager | null } = { pager: null };
		const sync = createRoomSync(
			(changedAfter) => api.call("chat.list_messages", { room_id: roomId, changed_after: changedAfter }),
			(changes) => {
				// A reply that is not in the room list comes from the socket too. The sync keeps its version,
				// and the room list leaves it out.
				const listed = changes.filter(inRoomList);
				if (listed.length === 0) return;
				// Each change goes to the view first: the list can drop a change outside its part of the
				// history, and the view still needs to know of a message that the room stored.
				incoming.current(listed);
				pages.pager?.apply(listed);
			},
		);
		const pager = createRoomPager({
			read: (range) => api.call("chat.list_messages", { room_id: roomId, ...range }),
			sync,
			state: () => shown.current,
			update: (change) =>
				setState((current) => {
					const next = change(current);
					return next === current ? current : { ...current, ...next };
				}),
			alive: () => alive.current,
		});
		pages.pager = pager;
		return { sync, pager };
	}, [roomId]);

	const load = useCallback(async () => {
		// Two loads can run at the same time, for example after a reload. Only the last one applies, so
		// an older answer never replaces newer messages or moves the version of the sync back.
		const request = ++loads.current;
		memberReads.current += 1;
		const current = () => alive.current && request === loads.current;
		// The answer of the server decides if the room keeps its list in the cache. This runs also when
		// the page left the room before the answer: a room that does not load, and a room that the person
		// is not a member of now, must not show an old list the next time. A list from a load that
		// started after this one stays: the answer of that load is the newer fact.
		const started = roomCache.mark();
		const forget = () => {
			if (owner !== null && currentAccount() === owner) roomCache.remove(owner, roomId, started);
		};
		try {
			const roomAnswer = await api.call("chat.get_room", { room_id: roomId });
			const { room, members, post_allowed_ids, pin_count } = roomAnswer;
			if (room.role === null) forget();
			// Each person reads a public room without a membership. The room gives no socket to such a reader.
			const page = room.role === null && room.kind !== "public" ? null : await readFirstPage(roomId);
			if (!current()) return;
			loadMark.current = started;
			// The load replaces the list. The pager starts the sync at the version of the list.
			setState({
				status: "ready",
				room,
				members,
				postAllowedIds: post_allowed_ids ?? [],
				pinCount: pin_count ?? 0,
				...pager.replace(page),
				fresh: true,
				readable: page !== null,
				error: null,
				savedAt: (page ? savedAt(page) : null) ?? savedAt(roomAnswer),
			});
			// A sync can show newer messages during a load. The load then puts an older list on the page.
			// One read after each load gets the changes after that list at once, in each order of the answers.
			if (page) void sync.run();
		} catch (caught) {
			forget();
			if (current()) setState({ ...ROOM_LOADING, status: "error", error: errorMessage(caught) });
		}
	}, [roomId, sync, pager, owner]);

	useEffect(() => {
		alive.current = true;
		void load();
		return () => {
			alive.current = false;
			sync.stop();
		};
	}, [load, sync]);

	// The newest messages of a room of a member go into the cache, for the next time that the room
	// opens. A list that is not at the newest messages is not the list to show then.
	useEffect(() => {
		const { status, fresh, room, messages, hasOlder, hasNewer } = state;
		if (owner === null || currentAccount() !== owner) return;
		if (status !== "ready" || !fresh || !room || room.role === null || hasNewer) return;
		roomCache.put(owner, roomId, { room, messages, hasOlder }, loadMark.current);
	}, [state, owner, roomId]);

	// The views of a thread watch the messages of the socket. A new connect and a new room list tell
	// them to read what they missed.
	const watchers = useRef(new Set<(event: MessageWatch) => void>());
	const watchMessages = useCallback((listener: (event: MessageWatch) => void) => {
		watchers.current.add(listener);
		return () => {
			watchers.current.delete(listener);
		};
	}, []);

	// Each room list is a new chance to sync: `tick` changes also when the version is the same, so a
	// sync that failed runs again.
	const { version: listedVersion, tick } = listed;
	useEffect(() => {
		if (tick > 0 && listedVersion !== null) void sync.notice(listedVersion);
		// The view of a thread reads its changes too: without a socket, after a socket that stopped, or after a
		// catch-up that failed, the room list is its next chance.
		// The version of this room goes with it, so a list after a change of a different room reads nothing.
		// A room that is not in the list gives null, so its thread reads at most one time in a period.
		if (tick > 0) {
			for (const watcher of watchers.current) watcher({ type: "catch-up", roomVersion: listedVersion });
		}
	}, [tick, listedVersion, sync]);

	/** Gets the members again after the socket told that they changed. */
	const loadMembers = useCallback(async () => {
		const request = ++memberReads.current;
		try {
			const { room, members, post_allowed_ids, pin_count } = await api.call("chat.get_room", { room_id: roomId });
			if (!alive.current || request !== memberReads.current) return;
			setState((current) =>
				current.status === "ready"
					? {
							...current,
							room,
							members,
							postAllowedIds: post_allowed_ids ?? [],
							pinCount: pin_count ?? 0,
						}
					: current,
			);
		} catch {
			// The members are only for the suggestions of a mention. The next load of the room gets them.
		}
	}, [roomId]);

	// The socket opens after the load, for a member only: the room gives its messages to its members.
	const [typists, setTypists] = useState<ReadonlyMap<string, number>>(new Map());
	const roomSocket = useRef<RoomSocket | null>(null);
	useEffect(() => {
		if (typists.size === 0) return;
		const earliest = Math.min(...typists.values());
		const timer = setTimeout(
			() => {
				setTypists((current) => new Map([...current].filter(([, end]) => end > Date.now())));
			},
			Math.max(0, earliest - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [typists]);
	const member = state.status === "ready" && state.room !== null && state.room.role !== null;
	// A person who reads a public room without a membership gets no socket: the page reads the changes at times.
	const visitor = state.status === "ready" && state.room !== null && state.room.role === null && state.readable;
	useEffect(() => {
		if (!visitor) return;
		// The room can stop being public, and the person can join in a different tab. Then the page loads the room
		// again: a room that the person cannot read now shows its error, and none of the earlier messages.
		async function poll() {
			try {
				const { room } = await api.call("chat.get_room", { room_id: roomId });
				if (room.role === null && room.kind === "public") {
					void sync.run();
					return;
				}
			} catch (caught) {
				if (!(caught instanceof ApiError) || (caught.code !== "not_found" && caught.code !== "forbidden")) return;
			}
			void load();
		}
		const timer = setInterval(() => {
			if (document.visibilityState === "visible") void poll();
		}, VISITOR_SYNC_MS);
		return () => clearInterval(timer);
	}, [visitor, sync, load, roomId]);
	useEffect(() => {
		if (!member) return;
		/** The number of `hello` events. The load of the room has the members of the first connect. */
		let connects = 0;
		const socket = createRoomSocket({
			connect: (handlers) => connectRoom(roomId, handlers),
			onEvent(event) {
				// `hello` has the version of the room: the sync gets what changed while no socket was open.
				// After a reconnect, the members can be different too.
				if (event.type === "hello") {
					void sync.notice(event.version);
					if (connects++ > 0) void loadMembers();
					for (const watcher of watchers.current) watcher({ type: "catch-up" });
				} else if (event.type === "typing") {
					const end = Math.min(Date.parse(event.expires_at), Date.now() + CHAT_LIMITS.typingLifetimeMs);
					if (end > Date.now()) setTypists((current) => new Map(current).set(event.principal_id, end));
				} else if (event.type === "message" || event.type === "reply") {
					sync.push(event.message);
					for (const watcher of watchers.current) watcher({ type: "message", message: event.message });
				} else {
					roomChanged.current();
					void loadMembers();
				}
			},
			onEnd: () => roomChanged.current(),
			// The changes after the version of the page do not show what a restore removed: load the whole room.
			onRestored: () => {
				void load();
				roomChanged.current();
				for (const watcher of watchers.current) watcher({ type: "reset" });
			},
		});
		roomSocket.current = socket;
		socket.show(document.visibilityState === "visible");
		const wake = () => {
			const visible = document.visibilityState === "visible";
			socket.show(visible);
			if (visible) socket.wake();
		};
		document.addEventListener("visibilitychange", wake);
		window.addEventListener("online", wake);
		return () => {
			document.removeEventListener("visibilitychange", wake);
			window.removeEventListener("online", wake);
			roomSocket.current = null;
			socket.close();
			setTypists(new Map());
		};
	}, [member, roomId, sync, loadMembers, load]);

	const loadOlder = useCallback(() => pager.readPage("older"), [pager]);
	const loadNewer = useCallback(() => pager.readPage("newer"), [pager]);

	/**
	 * Puts a message that an operation returned into the list. The socket brings the same message. The
	 * list takes it one time, and a read runs only when the page did not get a change before it.
	 */
	const apply = useCallback((message: ChatMessage) => sync.push(message), [sync]);
	// A saved room of offline mode loads again when the server answers again.
	useReloadWhenBack(state.savedAt !== null, () => void load());

	return {
		...state,
		reload: load,
		sync: sync.run,
		loadOlder,
		loadNewer,
		toLatest: pager.toLatest,
		toMessage: pager.toMessage,
		cancelReads: pager.cancel,
		follow: pager.follow,
		apply,
		loadMembers,
		watchMessages,
		typists,
		typing: () => roomSocket.current?.typing(),
	};
}

/**
 * What a view of a thread gets from the room: a message of the socket, a time to read the changes that
 * it missed (a new connect of the socket, or a new room list), or a reset after a restore from a backup.
 */
export type MessageWatch =
	| { type: "message"; message: ChatMessage }
	/** `roomVersion`: the listed version of the room, null when the list does not have it, absent after a connect. */
	| { type: "catch-up"; roomVersion?: number | null | undefined }
	/** A restore replaced the room. The changes after a version do not show what it removed: load the thread again. */
	| { type: "reset" };
