import { NOTIFICATION_KIND_REGISTRY, type Notification, type NotificationKind } from "@asterra/contracts";
import type { ActivityRecord } from "../identity/index.ts";

// The server half of the kind registry. `NOTIFICATION_KIND_REGISTRY` of @asterra/contracts says which product
// sends a kind, which scope a credential needs, and what its item holds. This file says how the server builds
// the payload of a kind from its row in `chat_activity`, and how it checks that the item is still live.

/**
 * How the feed checks that an item is still live before it shows the item:
 * - `room_message`: the caller is still a member of the room, and the message exists.
 * - `member_request`, `share_request`, `mail_draft`: the request or the draft still waits for a decision that
 *   the caller can give.
 * - `comment`: the caller can read the threads of the doc, and the comment exists. The check has a third answer: the
 *   feed keeps an item of a doc in the trash or in a move, and does not show it.
 * - `always`: the item stays until its history limit.
 */
export type Liveness = "room_message" | "member_request" | "share_request" | "mail_draft" | "comment" | "always";

/** The doc of a live item of the kind `document_comment`, in the drive that holds it now. */
export type CommentDocument = Extract<Notification, { kind: "document_comment" }>["document"];

/** A row of the feed that is live. */
export type LiveRecord = ActivityRecord & { document?: CommentDocument };

type PayloadOf<K extends NotificationKind> = Omit<
	Extract<Notification, { kind: K }>,
	"id" | "kind" | "source" | "needs_decision" | "actor" | "preview" | "untrusted" | "created_at" | "read_at"
>;

interface ServerKind<K extends NotificationKind> {
	live: Liveness;
	/** The fields of the kind. Null when the row lacks a field of the kind: the feed then drops the item. */
	payload(record: LiveRecord): PayloadOf<K> | null;
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function messageOf(record: ActivityRecord) {
	return {
		room_id: record.room_id,
		room_name: record.room_name,
		message_id: record.message_id,
		parent_id: record.parent_id,
		seq: record.seq,
		parent_seq: record.parent_seq,
	};
}

const chatMessage = { live: "room_message", payload: messageOf } as const;

export const SERVER_KINDS: { [K in NotificationKind]: ServerKind<K> } = {
	mention: chatMessage,
	reply: chatMessage,
	reaction: {
		live: "room_message",
		payload: (record) => (record.emoji === null ? null : { ...messageOf(record), emoji: record.emoji }),
	},
	reminder: chatMessage,
	card_action: chatMessage,
	member_request: {
		live: "member_request",
		// The row keeps the id of the request in `message_id`.
		payload: (record) =>
			record.subject === null
				? null
				: {
						request_id: record.message_id,
						subject: record.subject,
						room_id: record.room_id,
						room_name: record.room_name,
					},
	},
	share_request: {
		live: "share_request",
		payload: (record) =>
			record.subject === null || record.item === null
				? null
				: { request_id: record.message_id, subject: record.subject, item: record.item },
	},
	calendar_reminder: {
		live: "always",
		payload: (record) =>
			record.event === null
				? null
				: {
						event: {
							event_id: record.event.event_id,
							occurrence_id: record.event.occurrence_id,
							title: record.event.title,
							start: iso(record.event.start_at),
							minutes: record.event.minutes,
						},
					},
	},
	mail_approval: {
		live: "mail_draft",
		payload: (record) => (record.draft === null ? null : { draft: record.draft }),
	},
	document_comment: {
		live: "comment",
		payload: ({ comment, document }) =>
			comment === null || document === undefined
				? null
				: { document, thread_id: comment.thread_id, comment_id: comment.comment_id, reason: comment.reason },
	},
};

/** The notification of a row, or null when the row lacks a field of its kind. */
export function toNotification(record: LiveRecord): Notification | null {
	const server = SERVER_KINDS[record.kind] as ServerKind<NotificationKind>;
	const payload = server.payload(record);
	if (payload === null) return null;
	const entry = NOTIFICATION_KIND_REGISTRY[record.kind];
	return {
		id: record.id,
		kind: record.kind,
		source: entry.source,
		needs_decision: entry.needsDecision,
		actor: record.actor,
		preview: record.preview,
		untrusted: record.untrusted,
		created_at: iso(record.created_at),
		read_at: record.read_at === null ? null : iso(record.read_at),
		...payload,
	} as Notification;
}
