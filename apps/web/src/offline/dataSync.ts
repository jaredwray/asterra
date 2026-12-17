import {
	ApiError,
	addDays,
	CALENDAR_LIMITS,
	CHAT_LIMITS,
	type ChatMessage,
	type ChatRoom,
	type Mailbox,
	type OutputOf,
	type ThreadSummary,
	zonedDate,
	zonedDayStart,
} from "@asterra/contracts";
import { browserZone } from "../features/calendar/model.ts";
import { catchUp } from "../features/calendar/sync.ts";
import { inRoomList } from "../features/chat/model.ts";
import { MAIL_PAGE_SIZE } from "../features/mail/data.ts";
import { api } from "../lib/api.ts";
import { trimWindow } from "./calendarRecord.ts";
import { OFFLINE_LIMITS } from "./limits.ts";
import { type Call, type SavedData, type SyncState, savedAt, savedData } from "./saved.ts";
import { threadFingerprint } from "./savedOperations.ts";

// The read-ahead of offline mode (`apps/client/README.md` › The saved data › Sync). It reads data that the person
// did not open, so the app has it with no network. Each read goes through the wrapper of the typed client, with the
// inputs of the pages, so the wrapper saves each answer under the name that the page reads.
//
// - Mail has no change feed. A mailbox is read again only when the version of `mail.get_profile` changes, at most
//   one time in `syncIntervalMs`.
// - Chat reads the changes of the newest rooms with `changed_after`.
// - Calendar reads `calendar.list_changes`, and reads the window again after a change.

const DAY_MS = 24 * 60 * 60 * 1000;
/** The thread reads that run at the same time. */
const THREAD_READS = 4;
/** The most pages of one list. A loop stops there if a cursor never ends. */
const MAX_PAGES = 50;

type Limits = Record<keyof typeof OFFLINE_LIMITS, number>;
type ChatPage = OutputOf<"chat.list_messages">;

/**
 * The end of a run: the store closed (offline mode went off, or the session ended), or the wrapper gave a saved
 * answer because the server does not answer.
 */
class Stopped extends Error {}

/** Runs one part of the read-ahead. A refusal of the server ends only this part. Each other error ends the run. */
async function part(work: () => Promise<void>): Promise<void> {
	try {
		await work();
	} catch (error) {
		if (!(error instanceof ApiError)) throw error;
	}
}

/**
 * Applies the changes of a room to its saved newest messages. A change of a saved message replaces it, and a new
 * message after the last saved message goes at the end. A change of an older message that the page does not hold
 * changes nothing. A deleted message arrives with `deleted: true` and no text, so its text leaves the store. The
 * page keeps the newest `limit` messages.
 */
export function mergeRoomChanges(
	page: ChatPage,
	changes: readonly ChatMessage[],
	version: number,
	limit: number,
): ChatPage {
	const byId = new Map(page.messages.map((message) => [message.id, message]));
	const lastSeq = page.messages.at(-1)?.seq ?? 0;
	for (const change of changes) {
		if (!inRoomList(change)) continue;
		if (byId.has(change.id) || change.seq > lastSeq) byId.set(change.id, change);
	}
	const messages = [...byId.values()].sort((a, b) => a.seq - b.seq);
	const cut = messages.length > limit;
	return { messages: cut ? messages.slice(-limit) : messages, version, has_more: page.has_more || cut };
}

export function createDataSync(deps: {
	call: Call;
	saved: Pick<
		SavedData,
		| "isOpen"
		| "read"
		| "modify"
		| "modifyCalendar"
		| "calendar"
		| "keepGroups"
		| "deleteKind"
		| "pruneThreads"
		| "enforceLimits"
		| "readState"
		| "writeState"
		| "savedTags"
		| "tagOf"
		| "settled"
	>;
	now(): number;
	zone(): string;
	limits?: Limits;
}) {
	const limits = deps.limits ?? OFFLINE_LIMITS;
	const { saved } = deps;
	/**
	 * The read-ahead reads the server only. While the server does not answer, the wrapper gives saved answers: a run
	 * must not use one, for example to record a new version of a mailbox with no read of its inbox.
	 */
	const call = (async (...args: Parameters<Call>) => {
		const answer = await deps.call(...args);
		if (savedAt(answer) !== null) throw new Stopped();
		return answer;
	}) as Call;

	function alive(): void {
		if (!saved.isOpen()) throw new Stopped();
	}

	async function syncMail(state: SyncState): Promise<void> {
		const { mailboxes } = await call("mail.list_mailboxes");
		const kinds: readonly Mailbox["kind"][] = ["personal", "team", "delegated"];
		// A membership or a grant with no `mail.read` (for example only `mail.send`) cannot read the mailbox.
		const chosen = mailboxes
			.filter((mailbox) => kinds.includes(mailbox.kind) && mailbox.scopes.includes("mail.read"))
			.sort((a, b) => Number(b.kind === "personal") - Number(a.kind === "personal"))
			.slice(0, limits.mailboxes);
		for (const mailbox of chosen) {
			alive();
			// The page reads the own mailbox with no `mailbox_id`.
			const key = mailbox.kind === "personal" ? "own" : mailbox.id;
			const input: { mailbox_id?: string } = mailbox.kind === "personal" ? {} : { mailbox_id: mailbox.id };
			await part(() => syncMailbox(state, key, input));
		}
	}

	async function syncMailbox(state: SyncState, key: string, input: { mailbox_id?: string }): Promise<void> {
		const runStart = deps.now();
		const before = state.mail[key];
		if (before && runStart - before.at < limits.syncIntervalMs) return;
		const profile = await call("mail.get_profile", input);
		const firstPage = { ...input, query: "in:inbox", limit: MAIL_PAGE_SIZE };
		const hasFirst = (await saved.read("mail.list_threads", firstPage)) !== null;
		if (before && before.version === profile.version && before.complete && hasFirst) return;

		await call("mail.list_labels", input);
		const { splits } = await call("mail.get_inbox_splits", input);
		for (const split of splits) {
			alive();
			await call("mail.list_threads", { ...input, split: split.id, limit: MAIL_PAGE_SIZE });
		}

		// The inbox, page by page, as the page reads it: until the limit of threads, or of days.
		const cutoff = runStart - limits.mailDays * DAY_MS;
		const threads: ThreadSummary[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < MAX_PAGES; page++) {
			alive();
			const result: OutputOf<"mail.list_threads"> = await call("mail.list_threads", {
				...firstPage,
				...(cursor ? { cursor } : {}),
			});
			let stop = false;
			for (const thread of result.threads) {
				if (Date.parse(thread.last_message_at) < cutoff || threads.length >= limits.mailThreadsPerMailbox) {
					stop = true;
					break;
				}
				threads.push(thread);
			}
			cursor = result.next_cursor;
			if (stop || cursor === null || threads.length >= limits.mailThreadsPerMailbox) break;
		}

		// The threads, newest first, that are not saved or that changed.
		const inputs = threads.map((thread) => ({ ...input, thread_id: thread.id }));
		const [have, want] = await Promise.all([
			saved.savedTags(inputs),
			Promise.all(
				threads.map((thread) =>
					saved.tagOf(threadFingerprint(thread.id, thread.message_count, thread.label_ids, thread.snoozed_until)),
				),
			),
		]);
		const stale = inputs.filter((_, index) => have[index] === null || have[index] !== want[index]);
		const complete = stale.length <= limits.mailThreadReadsPerRun;
		const reads = stale.slice(0, limits.mailThreadReadsPerRun);
		for (let index = 0; index < reads.length; index += THREAD_READS) {
			alive();
			await Promise.all(reads.slice(index, index + THREAD_READS).map((thread) => call("mail.get_thread", thread)));
		}
		await saved.settled();
		alive();
		await saved.pruneThreads(key, runStart);
		state.mail[key] = { version: profile.version, at: runStart, complete };
	}

	async function syncChat(): Promise<void> {
		const rooms: ChatRoom[] = [];
		let cursor: string | null = null;
		let pages = 0;
		for (let page = 0; page < MAX_PAGES; page++) {
			pages += 1;
			alive();
			const result: OutputOf<"chat.list_rooms"> = await call("chat.list_rooms", {
				limit: CHAT_LIMITS.pageSize,
				...(cursor ? { cursor } : {}),
			});
			rooms.push(...result.rooms);
			cursor = result.next_cursor;
			if (cursor === null) break;
		}
		// With more than one page, the room list of the page also reads the starred view.
		if (pages > 1) await call("chat.list_rooms", { view: "starred", limit: CHAT_LIMITS.pageSize });
		// The whole list of the joined view: each room that left it loses its saved data.
		if (cursor === null)
			await saved.keepGroups(
				"chat",
				rooms.map((room) => room.id),
			);
		for (const room of rooms.slice(0, limits.chatRooms)) {
			alive();
			await syncRoom(room);
		}
	}

	async function syncRoom(room: ChatRoom): Promise<void> {
		const input = { room_id: room.id };
		const before = (await saved.read("chat.list_messages", input))?.answer as ChatPage | undefined;
		if (!before) {
			await call("chat.get_room", input);
			const first = await call("chat.list_messages", input);
			const oldest = first.messages[0];
			const roomLimit = limits.chatMessagesPerRoom - first.messages.length;
			if (first.has_more && oldest && roomLimit > 0) {
				const older = await call("chat.list_messages", {
					room_id: room.id,
					before: oldest.seq,
					limit: Math.min(roomLimit, CHAT_LIMITS.pageSize),
				});
				await saved.settled();
				await saved.modify<ChatPage>("chat.list_messages", input, (current) =>
					current
						? {
								...current,
								messages: [...older.messages.filter((message) => message.seq < oldest.seq), ...current.messages],
								has_more: older.has_more,
							}
						: null,
				);
			}
			return;
		}
		if (room.version <= before.version) return;
		const changes: ChatMessage[] = [];
		let version = before.version;
		for (let page = 0; page < MAX_PAGES; page++) {
			alive();
			const result = await call("chat.list_messages", { room_id: room.id, changed_after: version });
			changes.push(...result.messages);
			const last = result.messages.at(-1);
			const more = result.has_more && last !== undefined;
			version = more && last ? last.version : result.version;
			if (!more) break;
		}
		// The messages of the saved page that have no thread.
		const noThread = new Set<string>();
		await saved.modify<ChatPage>("chat.list_messages", input, (current) => {
			if (!current) return null;
			for (const message of current.messages) if (message.thread === null) noThread.add(message.id);
			return mergeRoomChanges(current, changes, version, limits.chatMessagesPerRoom);
		});
		await call("chat.get_room", input);
		// A change can change the saved replies: the next open of the thread saves them again. The feed holds no
		// reply that is only in its thread, but a new or deleted reply changes the version of its first message. Only
		// a change of a message with no thread before and after it keeps the saved replies.
		const keepsReplies = (message: ChatMessage) =>
			message.parent_id === null && !message.deleted && message.thread === null && noThread.has(message.id);
		if (!changes.every(keepsReplies)) {
			await saved.deleteKind("chat", room.id, "chat.list_replies");
		}
	}

	async function syncCalendar(state: SyncState): Promise<void> {
		const zone = deps.zone();
		// Midnights in the zone of the page, as the pages of Calendar read. The window holds each whole week at its
		// two ends, with either first day of the week.
		const today = zonedDate(deps.now(), zone);
		const min = zonedDayStart(addDays(today, -7 * limits.calendarWeeksBack - 6), zone);
		const max = zonedDayStart(addDays(today, 7 * limits.calendarWeeksAhead + 7), zone);
		const before = state.calendar;
		let reload =
			before === null ||
			before.zone !== zone ||
			before.min !== min ||
			before.max !== max ||
			(await saved.calendar("own")) === null;
		let cursor = before?.cursor ?? null;
		if (!reload && cursor !== null) {
			const result = await catchUp(cursor, (from) => call("calendar.list_changes", { cursor: from }));
			reload = result.reload;
			cursor = result.cursor;
		}
		if (reload) {
			// The cursor of now first, then the window: a change during the read is after the cursor.
			const head = (await call("calendar.list_changes", {})).cursor;
			let page: string | null = null;
			let whole = false;
			for (let index = 0; index < MAX_PAGES; index++) {
				alive();
				const result: OutputOf<"calendar.list_events"> = await call("calendar.list_events", {
					time_min: new Date(min).toISOString(),
					time_max: new Date(max).toISOString(),
					time_zone: zone,
					limit: CALENDAR_LIMITS.pageSize,
					...(page ? { cursor: page } : {}),
				});
				page = result.next_cursor;
				if (page === null) {
					whole = true;
					break;
				}
			}
			// The wrapper saves a range only with its last page. A chain with no end saves nothing, so the state
			// stays, and the next run reads the window again.
			cursor = whole ? head : null;
			if (whole) {
				await saved.settled();
				alive();
				await saved.modifyCalendar("own", (record) => (record ? trimWindow(record, min, max) : null));
			}
		}
		if (cursor !== null) state.calendar = { cursor, min, max, zone };
		// The calendars that people share with the person: a calendar that left the list loses its saved data.
		await call("calendar.list_shared_calendars", { limit: CALENDAR_LIMITS.sharedPageSize });
	}

	let running: Promise<void> | null = null;

	async function run(): Promise<void> {
		if (!saved.isOpen()) return;
		const removed = await saved.enforceLimits(limits);
		const state: SyncState = (await saved.readState()) ?? { v: 1, mail: {}, calendar: null };
		// The limits can remove a saved thread that a saved list names. Each mailbox then reads its threads again.
		if (removed.has("mail")) for (const entry of Object.values(state.mail)) entry.complete = false;
		try {
			// A refusal of the server in one family (for example `forbidden`) does not stop the other families.
			await part(() => syncMail(state));
			await part(syncChat);
			await part(() => syncCalendar(state));
		} catch {
			// No network or a closed store: the run ends, and the next run tries again.
		} finally {
			await saved.settled();
			if (saved.isOpen()) await saved.writeState(state);
		}
	}

	return {
		/** Runs the read-ahead one time. A call during a run waits for that run. */
		run(): Promise<void> {
			running ??= run().finally(() => {
				running = null;
			});
			return running;
		},
	};
}

let cached: ReturnType<typeof createDataSync> | null = null;

/** The read-ahead of this page. */
export function dataSync(): ReturnType<typeof createDataSync> {
	cached ??= createDataSync({ call: api.call, saved: savedData(), now: () => Date.now(), zone: browserZone });
	return cached;
}
