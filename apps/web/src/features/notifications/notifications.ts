import { canonicalTimeZone, type InputOf, type Notification, zonedDate } from "@asterra/contracts";
import { calendarPath, chatPath, type NotificationFilter, threadPath } from "../../routes.ts";

// The rules and the texts of the Activity page. It has no DOM and no network, so apps/web/test checks it.

/** The filters in the order of the page, with their labels. */
export const FILTER_LABELS: Readonly<Record<NotificationFilter, string>> = {
	all: "All",
	unread: "Unread",
	decisions: "Needs your decision",
	chat: "Chat",
	mail: "Mail",
	drive: "Drive",
	calendar: "Calendar",
};

/**
 * The input of notifications.list for a filter of the page. `limit` is the size of the page, for a load again of
 * the items that the page shows.
 */
export function listInput(
	filter: NotificationFilter,
	cursor?: string | null,
	limit?: number,
): InputOf<"notifications.list"> {
	const page = { ...(cursor ? { cursor } : {}), ...(limit === undefined ? {} : { limit }) };
	switch (filter) {
		case "all":
		case "unread":
		case "decisions":
			return { filter, ...page };
		default:
			return { source: filter, ...page };
	}
}

/** True when an item still shows in the filter after a change: a read item leaves the filter Unread. */
export function showsIn(filter: NotificationFilter, item: Pick<Notification, "read_at">): boolean {
	return filter !== "unread" || item.read_at === null;
}

/** The text of the list when it has no item. */
export function emptyText(filter: NotificationFilter): string {
	switch (filter) {
		case "all":
			return "You have no notifications.";
		case "unread":
			return "You read all your notifications.";
		case "decisions":
			return "Nothing waits for your decision.";
		default:
			return `You have no notifications from ${FILTER_LABELS[filter]}.`;
	}
}

/** The count in a badge: 99+ above 99. */
export function badgeLabel(count: number): string {
	return count > 99 ? "99+" : String(count);
}

/** The accessible text of the badge of the rail. */
export function unreadText(count: number): string {
	return count === 1 ? "1 unread notification" : `${count} unread notifications`;
}

function startTime(start: string): string {
	return new Date(start).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/** What the actor did, after the name of the actor. */
export function describe(item: Notification): string {
	switch (item.kind) {
		case "mention":
			return "mentioned you";
		case "reply":
			return "replied in a thread you follow";
		case "reaction":
			return "reacted to your message";
		case "reminder":
			return "reminder is due";
		case "card_action":
			return "clicked a card button";
		case "member_request":
			return "asks to add";
		case "share_request":
			return "asks to share";
		case "calendar_reminder":
			return `event starts at ${startTime(item.event.start)}`;
		case "mail_approval":
			return "asks for your approval to send mail";
		case "mail_assignment":
		case "chat_assignment":
			return item.assignment.state === "open"
				? `assigned you a ${item.assignment.kind} job`
				: `closed the ${item.assignment.kind} job: ${item.assignment.state}`;
	}
}

function browserZone(): string {
	return canonicalTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? "UTC";
}

/**
 * The page that an item opens: the message in Chat, or the week of the event in Calendar. Null for an item of a
 * decision: it has its buttons, and the person can have no access to its room or its item.
 */
export function targetOf(
	item: Notification,
	zone: string = browserZone(),
	selfId: string | null = null,
): string | null {
	switch (item.kind) {
		case "calendar_reminder":
			return calendarPath("week", zonedDate(Date.parse(item.event.start), zone));
		case "member_request":
		case "share_request":
		case "mail_approval":
			return null;
		case "mail_assignment":
			// The own mailbox of the person has no id in the paths of Mail.
			return threadPath(
				{ kind: "system", view: "all" },
				item.assignment.source_thread_id,
				item.assignment.source_owner_id === selfId ? null : item.assignment.source_owner_id,
			);
		case "chat_assignment":
			// The item has the id of the first message of the thread, not its seq, so it opens the room.
			return chatPath(item.assignment.source_owner_id);
		default:
			return item.parent_seq === null
				? chatPath(item.room_id, item.seq)
				: chatPath(item.room_id, item.parent_seq, item.seq);
	}
}
