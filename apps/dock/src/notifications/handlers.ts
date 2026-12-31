import {
	type ChatActivityItem,
	type ChatActivityKind,
	DECISION_KINDS,
	markableNotificationKinds,
	NOTIFICATION_KIND_REGISTRY,
	NOTIFICATION_LIMITS,
	type NotificationKind,
	type OperationName,
	visibleNotificationKinds,
} from "@asterra/contracts";
import type { ActivityRecord, CallContext } from "../identity/index.ts";
import { decodeCursor, encodeCursor, type HandlerMap, OperationError } from "../platform/index.ts";
import { type CheckedRows, type FeedRef, splitLive } from "./live.ts";
import { toNotification } from "./registry.ts";

export type NotificationOperation = Extract<
	OperationName,
	"notifications.list" | "notifications.mark_read" | "chat.list_activity" | "chat.mark_activity_read"
>;

const CHAT_PAGE = 50;

function principalStub(env: Pick<Env, "PRINCIPAL">, principalId: string) {
	return env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalId));
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function readCursor(cursor: string | undefined): { createdAt: number; id: string } | null {
	if (cursor === undefined) return null;
	const decoded = decodeCursor<[number, string]>(cursor, ["number", "string"]);
	if (decoded === null) throw new OperationError("invalid", "The cursor is not valid.");
	return { createdAt: decoded[0], id: decoded[1] };
}

/** The item of chat.list_activity: the output of the operation before notifications.list, field for field. */
function toActivityItem(record: ActivityRecord & { kind: ChatActivityKind }): ChatActivityItem {
	return {
		id: record.id,
		kind: record.kind,
		room_id: record.room_id,
		room_name: record.room_name,
		message_id: record.message_id,
		seq: record.seq,
		parent_id: record.parent_id,
		parent_seq: record.parent_seq,
		actor: record.actor,
		preview: record.preview,
		emoji: record.emoji,
		untrusted: record.untrusted,
		subject: record.subject,
		item: record.item,
		draft: record.draft,
		event:
			record.event === null
				? null
				: {
						event_id: record.event.event_id,
						occurrence_id: record.event.occurrence_id,
						title: record.event.title,
						start: iso(record.event.start_at),
						minutes: record.event.minutes,
					},
		read_at: record.read_at === null ? null : iso(record.read_at),
		created_at: iso(record.created_at),
	};
}

/** The kinds of the services that are on. A kind of a service that is off keeps its items, but no call shows them. */
function kindsOfServices(call: CallContext, kinds: readonly NotificationKind[]): NotificationKind[] {
	return kinds.filter((kind) => call.caller.services.has(NOTIFICATION_KIND_REGISTRY[kind].source));
}

/** True when the caller sees the reminders of the calendar in the activity of Chat. */
function seesCalendar(call: CallContext): boolean {
	return call.caller.scopes.has("calendar.read") && call.caller.services.has("calendar");
}

/**
 * The items that the counts depend on, after their check: the decision items of the visible kinds, and the unread items
 * about comments. An item about a comment that does not show now becomes read here, so no count has it.
 */
async function checkCounted(call: CallContext, visible: readonly NotificationKind[]): Promise<CheckedRows<FeedRef>> {
	const principal = principalStub(call.env, call.caller.id);
	const decisionKinds = visible.filter((kind) => DECISION_KINDS.includes(kind));
	const [decisions, comments] = await Promise.all([
		decisionKinds.length > 0 ? principal.notificationRefs(decisionKinds) : [],
		visible.includes("document_comment") ? principal.unreadCommentItems() : [],
	]);
	const checked = await splitLive<FeedRef>(call, [...decisions, ...comments]);
	if (checked.hiddenIds.length > 0) await principal.hideNotifications(checked.hiddenIds);
	return checked;
}

export const notificationHandlers: Pick<HandlerMap<CallContext>, NotificationOperation> = {
	async "notifications.list"(call, input) {
		const limit = input.limit ?? NOTIFICATION_LIMITS.defaultPage;
		const after = readCursor(input.cursor);
		// The credential sees a kind only with the read scope of its product. The counts have the same kinds.
		const visible = kindsOfServices(call, visibleNotificationKinds(call.caller.scopes));
		const kinds = visible.filter(
			(kind) =>
				(input.source === undefined || NOTIFICATION_KIND_REGISTRY[kind].source === input.source) &&
				(input.kind === undefined || kind === input.kind) &&
				(input.filter !== "decisions" || NOTIFICATION_KIND_REGISTRY[kind].needsDecision),
		);
		const principal = principalStub(call.env, call.caller.id);
		// The due work fires the reminders of Chat and sends the due scheduled messages, which the alarm also does.
		// Only a credential that sees Chat starts it.
		if (call.caller.scopes.has("chat.read") && call.caller.services.has("chat"))
			await principal.processDuePersonalWork();

		// An item of a decision stays only while its request or draft waits. Each such item is checked first, so
		// the filter `decisions` and `decision_count` have only the items that still wait. An unread item about a comment
		// is checked first too, so `unread_count` has only the items that the feed shows.
		const counted = await checkCounted(call, visible);
		const stale = [...counted.staleIds];

		const rows = (await principal.listNotifications({ kinds, unread: input.filter === "unread", after, limit })).items;
		const shown = rows.slice(0, limit);
		const last = shown[shown.length - 1];
		// Most of these items of the page were checked above. The other items are checked now, also an item that came
		// after the first check.
		const checkedIds = new Set([...counted.live.map((ref) => ref.id), ...counted.staleIds, ...counted.hiddenIds]);
		const checked = await splitLive(
			call,
			shown.filter((row) => !checkedIds.has(row.id)),
		);
		const live = new Map([...checked.live, ...counted.live].map((row) => [row.id, row.document]));
		stale.push(...checked.staleIds);
		if (checked.hiddenIds.length > 0) await principal.hideNotifications(checked.hiddenIds);
		const items = [];
		for (const row of shown) {
			if (!live.has(row.id)) continue;
			const document = live.get(row.id);
			const notification = toNotification(document ? { ...row, document } : row);
			if (notification) items.push(notification);
			else stale.push(row.id);
		}
		const counts =
			stale.length > 0
				? await principal.deleteNotifications(stale, visible)
				: await principal.notificationCounts(visible);
		return {
			items,
			unread_count: counts.unread,
			decision_count: counts.decisions,
			next_cursor: rows.length > limit && last ? encodeCursor([last.created_at, last.id]) : null,
		};
	},

	async "notifications.mark_read"(call, input) {
		const visible = kindsOfServices(call, visibleNotificationKinds(call.caller.scopes));
		const markable = kindsOfServices(call, markableNotificationKinds(call.caller.scopes));
		// The counts of the answer have only the items that notifications.list counts.
		const { staleIds } = await checkCounted(call, visible);
		const principal = principalStub(call.env, call.caller.id);
		if (staleIds.length > 0) await principal.deleteNotifications(staleIds, visible);
		const marked = await principal.markNotificationsRead(input.notification_id, markable, visible);
		if (!marked.found) {
			throw new OperationError("not_found", "No notification has that id, or the credential cannot mark it.");
		}
		return { unread_count: marked.unread, decision_count: marked.decisions };
	},

	// The operations before notifications.list. They read and mark the same store, with their own rules: the
	// scope chat.read shows each kind but `calendar_reminder`, which needs calendar.read.
	async "chat.list_activity"(call, input) {
		const limit = input.limit ?? CHAT_PAGE;
		const after = readCursor(input.cursor);
		const calendar = seesCalendar(call);
		const principal = principalStub(call.env, call.caller.id);
		await principal.processDuePersonalWork();
		const listed = await principal.listChatActivity({ filter: input.filter ?? "all", after, limit, calendar });
		const shown = listed.items.slice(0, limit);
		const last = shown[shown.length - 1];
		// Each item of the page is checked: the room and the message, or the request or the draft.
		const { live, staleIds } = await splitLive(call, shown);
		const unreadCount =
			staleIds.length > 0 ? await principal.deleteChatActivities(staleIds, calendar) : listed.unreadCount;
		return {
			// The object returns only the kinds of `CHAT_ACTIVITY_KINDS` here.
			items: live.map((row) => toActivityItem(row as typeof row & { kind: ChatActivityKind })),
			unread_count: unreadCount,
			next_cursor: listed.items.length > limit && last ? encodeCursor([last.created_at, last.id]) : null,
		};
	},

	async "chat.mark_activity_read"(call, input) {
		const unread = await principalStub(call.env, call.caller.id).markChatActivityRead(
			input.activity_id,
			seesCalendar(call),
		);
		return { unread_count: unread };
	},
};
