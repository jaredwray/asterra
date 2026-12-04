import {
	type ChatFollowedThread,
	type ChatMessage,
	type ChatRoom,
	NOTIFICATION_LIMITS,
	type Notification,
} from "@asterra/contracts";
import { plural } from "../../lib/format.ts";

// The pure rules of the home page of Chat: the page without an open room. They have no DOM and no network,
// so apps/web/test checks them.

/** The most threads that the home page shows. The Threads view has each thread. */
export const HOME_THREADS = 4;
/** The most rows of the two lists of conversations together. */
export const HOME_ROOMS = 8;
/** The most items of the feed that the home page shows. The Notifications page has each item. */
export const HOME_ACTIVITY = 4;
/** The most drafts that the home page shows. The Drafts view has each draft. */
export const HOME_DRAFTS = 3;

/** The first word of a display name: "Nadia" for "Nadia Rahman". */
export function firstName(displayName: string): string {
	return displayName.trim().split(/\s+/)[0] ?? "";
}

/** The greeting of the page for the hour of `now`, on the clock of the device. */
export function greeting(displayName: string, now: Date): string {
	const hour = now.getHours();
	const part = hour >= 5 && hour < 12 ? "Good morning" : hour >= 12 && hour < 18 ? "Good afternoon" : "Good evening";
	const name = firstName(displayName);
	return name ? `${part}, ${name}` : part;
}

/** The rooms of the home page. */
export interface HomeRooms {
	/** The rooms and the direct messages of the person, without the archived ones. */
	joined: number;
	/** Each room with new messages, the most urgent first. */
	unread: ChatRoom[];
	/** The rooms without new messages, the newest message first. */
	recent: ChatRoom[];
}

function isDirect(room: Pick<ChatRoom, "kind">): boolean {
	return room.kind === "dm" || room.kind === "group_dm";
}

/** The time of the newest message of a room. A room without a message has the time of its start. */
function lastActive(room: Pick<ChatRoom, "last_message_at" | "created_at">): number {
	return Date.parse(room.last_message_at ?? room.created_at) || 0;
}

/** The order of two rooms with the newest message first. A room without a message comes after each room with one. */
function byNewest(a: ChatRoom, b: ChatRoom): number {
	const withMessage = Number(b.last_message_at !== null) - Number(a.last_message_at !== null);
	return withMessage || lastActive(b) - lastActive(a);
}

/**
 * The rooms of the home page, from the list of the sidebar. The page shows no archived room, and no room
 * that the person did not join.
 *
 * - `unread`: a room with a mention of the person comes first, then a direct message, then each other room.
 *   In each group, the newest message is first.
 * - `recent`: the rooms that the person read, the newest message first.
 */
export function homeRooms(rooms: readonly ChatRoom[]): HomeRooms {
	const joined = rooms.filter((room) => room.archived_at === null && room.role !== null);
	const rank = (room: ChatRoom) => (room.mention_count > 0 ? 0 : isDirect(room) ? 1 : 2);
	return {
		joined: joined.length,
		unread: joined.filter((room) => room.unread).sort((a, b) => rank(a) - rank(b) || byNewest(a, b)),
		recent: joined.filter((room) => !room.unread).sort(byNewest),
	};
}

/**
 * The rows that the two lists show: at most `HOME_ROOMS` together. The unread rooms come first. The recent
 * rooms get the rows that stay. `moreUnread` is the number of unread rooms without a row.
 */
export function shownRooms(
	lists: Pick<HomeRooms, "unread" | "recent">,
	expanded: boolean,
	max: number = HOME_ROOMS,
): { unread: ChatRoom[]; recent: ChatRoom[]; moreUnread: number } {
	const unread = expanded ? lists.unread : lists.unread.slice(0, max);
	return {
		unread,
		recent: lists.recent.slice(0, Math.max(0, max - unread.length)),
		moreUnread: lists.unread.length - unread.length,
	};
}

/** A count that the server stops at 100: "100 or more" for 100. */
function capped(count: number, one: string, many: string = `${one}s`): string {
	return count >= 100 ? `100 or more ${many}` : plural(count, one, many);
}

/** The new messages of a room as text, for a screen reader: "2 mentions of you, 6 unread messages". */
export function unreadText(room: Pick<ChatRoom, "unread_count" | "mention_count">): string {
	const messages = capped(room.unread_count, "unread message");
	return room.mention_count > 0 ? `${capped(room.mention_count, "mention", "mentions")} of you, ${messages}` : messages;
}

/** The line below the greeting: what waits for the person. */
export function summaryLine(counts: { unreadRooms: number; unreadThreads: number }): string {
	const parts: string[] = [];
	if (counts.unreadRooms > 0) parts.push(`new messages in ${plural(counts.unreadRooms, "conversation")}`);
	if (counts.unreadThreads > 0) parts.push(`new replies in ${capped(counts.unreadThreads, "thread")}`);
	return parts.length === 0 ? "You are up to date." : `You have ${parts.join(" and ")}.`;
}

/** How far a time is from today, in days of the calendar of the device. */
export type TimeBucket = "today" | "yesterday" | "week" | "older";

function dayStart(date: Date): number {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** The bucket of a time: today, yesterday, one of the 5 days before that, or older. A future time is `today`. */
export function timeBucket(iso: string, now: Date): TimeBucket {
	const then = new Date(iso);
	if (Number.isNaN(then.getTime())) return "older";
	// A day with a change of the clock has 23 or 25 hours, so the result is rounded.
	const days = Math.round((dayStart(now) - dayStart(then)) / 86_400_000);
	if (days <= 0) return "today";
	if (days === 1) return "yesterday";
	return days <= 6 ? "week" : "older";
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const yearFormat = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });

/** A short time for a row: the time for today, "Yesterday", the day of the week, or the date. */
export function whenLabel(iso: string, now: Date = new Date()): string {
	const then = new Date(iso);
	switch (timeBucket(iso, now)) {
		case "today":
			return timeFormat.format(then);
		case "yesterday":
			return "Yesterday";
		case "week":
			return weekdayFormat.format(then);
		default:
			if (Number.isNaN(then.getTime())) return "";
			return then.getFullYear() === now.getFullYear() ? dayFormat.format(then) : yearFormat.format(then);
	}
}

/** The most characters of the text of a message in a row. The CSS cuts the line that does not fit. */
const SNIPPET_CHARS = 200;

/** The text of a message as one short line. A message without text names its files or its call. */
export function snippet(message: Pick<ChatMessage, "text" | "deleted" | "files" | "call">): string {
	if (message.deleted) return "This message was deleted.";
	const text = message.text.replace(/\s+/g, " ").trim();
	if (text !== "") return text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS).trimEnd()}…` : text;
	if (message.files.length > 0) return plural(message.files.length, "file");
	if (message.call) return "A call";
	return "A message without text";
}

/**
 * Who wrote the newest message of a row: "You" for the person, the first name in a room, and nothing for
 * the other member of a direct message, whose name is the title of the row. Nothing for a deleted message.
 */
export function snippetAuthor(
	message: Pick<ChatMessage, "author" | "deleted">,
	room: Pick<ChatRoom, "kind">,
	ownId: string,
): string | null {
	if (message.deleted) return null;
	if (message.author.principal_id === ownId) return "You";
	if (room.kind === "dm") return null;
	return firstName(message.author.display_name) || null;
}

/** The key of a followed thread: the room and the first message. */
export function threadKey(thread: Pick<ChatFollowedThread, "room" | "message_id">): string {
	return `${thread.room.id}/${thread.message_id}`;
}

/**
 * The threads of the home page: each thread one time, the threads with new replies first, and at most
 * `max`. Each group keeps the order of the list: the newest reply first. `more` is true when the person
 * follows more threads than the page shows.
 */
export function homeThreads(
	threads: readonly ChatFollowedThread[],
	hasNextPage: boolean,
	max: number = HOME_THREADS,
): { shown: ChatFollowedThread[]; more: boolean } {
	const seen = new Set<string>();
	const unique = threads.filter((thread) => {
		const key = threadKey(thread);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	const ordered = [
		...unique.filter((thread) => thread.unread_count > 0),
		...unique.filter((t) => t.unread_count === 0),
	];
	return { shown: ordered.slice(0, max), more: hasNextPage || ordered.length > max };
}

/**
 * The seq of the reply that a thread opens at: the oldest loaded reply after the read marker of the person,
 * or else the newest reply. Null when no reply stays: then the link has no reply.
 */
export function threadTarget(
	replies: readonly Pick<ChatMessage, "seq" | "deleted">[],
	lastReadSeq: number,
): number | null {
	const kept = replies.filter((reply) => !reply.deleted).sort((a, b) => a.seq - b.seq);
	const firstNew = kept.find((reply) => reply.seq > lastReadSeq);
	return (firstNew ?? kept[kept.length - 1])?.seq ?? null;
}

/**
 * The people who replied last, as a text for a screen reader: "Replies from Chidi", "Replies from Chidi and
 * you", "Replies from Chidi, Mei-Ling and Rafael". Empty when the list has no person.
 */
export function repliers(authors: readonly { principal_id: string; display_name: string }[], ownId: string): string {
	const names = authors.map((author) => (author.principal_id === ownId ? "you" : firstName(author.display_name)));
	if (names.length === 0) return "";
	if (names.length === 1) return `Replies from ${names[0]}`;
	return `Replies from ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The kinds of the feed that the home page shows: each is about one message of Chat. */
export const HOME_ACTIVITY_KINDS = ["mention", "reaction", "reminder", "card_action"] as const;

/** An item of the feed that the home page shows: it is about one message of Chat. */
export type HomeActivity = Extract<Notification, { kind: (typeof HOME_ACTIVITY_KINDS)[number] }>;

function isHomeActivity(item: Notification): item is HomeActivity {
	return (HOME_ACTIVITY_KINDS as readonly string[]).includes(item.kind);
}

/** One page of `notifications.list`. */
export interface FeedPage {
	items: Notification[];
	next_cursor: string | null;
}

/**
 * The newest `max` items of one kind of the feed, or all of them when the kind has fewer. `notifications.list`
 * removes the items of a deleted message from a page, so a short page with a cursor reads on. A read after the
 * first asks for a full page (`refill`), so a feed with many such items costs few reads: the feed keeps at most
 * some hundred items. Each read deletes the items that it removed, and the cursor moves on, so the reads end.
 * `stop` ends the reads early, for example when a newer read starts.
 */
export async function newestOfKind(
	list: (input: { kind: HomeActivity["kind"]; limit: number; cursor?: string }) => Promise<FeedPage>,
	kind: HomeActivity["kind"],
	max: number = HOME_ACTIVITY,
	stop: () => boolean = () => false,
	refill: number = NOTIFICATION_LIMITS.pageSize,
): Promise<Notification[]> {
	const found: Notification[] = [];
	let cursor: string | null = null;
	do {
		const page: FeedPage = await list({ kind, ...(cursor === null ? { limit: max } : { limit: refill, cursor }) });
		if (stop()) break;
		found.push(...page.items);
		cursor = page.next_cursor;
	} while (found.length < max && cursor !== null);
	return found.slice(0, max);
}

/**
 * The newest items of the feed for the home page, at most `max`, in the order of the feed (the newest first,
 * then the higher id). The page shows the mentions, the reactions, the reminders and the card clicks. A reply
 * in a followed thread shows as a thread of the page, and an item that needs a decision has its buttons on the
 * Notifications page. The items can come from more than one read, for example one read for each kind.
 */
export function homeActivity(items: readonly Notification[], max: number = HOME_ACTIVITY): HomeActivity[] {
	const seen = new Set<string>();
	return items
		.filter(isHomeActivity)
		.filter((item) => !seen.has(item.id) && seen.add(item.id))
		.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
		.slice(0, max);
}
