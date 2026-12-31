import type { OperationName } from "@asterra/contracts";
import { isViewQuery } from "../features/mail/views.ts";
import type { RecordMeta } from "./store.ts";

// The fixed list of the read operations whose answers offline mode saves (`apps/client/README.md` › The saved
// data). An operation that is not in the list goes to the server only. Each rule tells which inputs it saves, the
// group of the answer (a mailbox, a room, a calendar or a drive), and what a refusal of the server deletes.

type Input = Record<string, unknown>;
type Answer = Record<string, unknown>;

/** What a saved list of groups tells: the groups that the person can still read. */
export interface GroupList {
	family: RecordMeta["family"];
	ids: string[];
}

export interface SavedRule {
	family: RecordMeta["family"];
	/** True when the app saves the answer of this input. The default is true. */
	when?(input: Input): boolean;
	/** The id of the group inside the family, or null. */
	group?(input: Input, answer?: Answer): string | null;
	/** The thread of the answer, for `mail.get_thread` and `mail.get_message`. */
	ref?(input: Input, answer: Answer): string | null;
	/** The fingerprint of a saved thread. The read-ahead compares it with the fingerprint of the summary. */
	tag?(input: Input, answer: Answer): string;
	/**
	 * True for an operation that a page reads again and again (a poll). The app does not write an answer that is
	 * equal to the last answer that it wrote a short time before.
	 */
	polled?: true;
	/** Removes each field that is a credential. The page still gets the answer with no change. */
	strip?(answer: Answer): Answer;
	/** What `forbidden` and `not_found` delete. The default: `forbidden` deletes the group, `not_found` the record. */
	refused?(code: "forbidden" | "not_found"): "record" | "group";
	/** A new answer of a list of groups: the app deletes the saved data of each group that left the list. */
	groups?(input: Input, answer: Answer): GroupList | null;
	/** The saved calendar: one record for each calendar, with the entries of the ranges that the app read. */
	calendar?: true;
	/**
	 * The records of a different operation in the same group that a new answer makes wrong. `refs` names them by
	 * their `ref`. A null `refs` names each record of the kind.
	 */
	stale?(before: Answer | null, answer: Answer): { kind: string; refs: string[] | null } | null;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

type Versioned = { id: string; parent_id: string | null; version: number };

/**
 * The saved replies that a new page of a room makes wrong. A new, changed or deleted reply changes the version of
 * its first message. So each new or changed message names its first message. With no saved page, each reply goes.
 */
function staleReplies(before: Answer | null, answer: Answer): { kind: string; refs: string[] | null } {
	const kind = "chat.list_replies";
	const old = before?.messages;
	if (!Array.isArray(old)) return { kind, refs: null };
	const versions = new Map((old as Versioned[]).map((message) => [message.id, message.version]));
	const messages = Array.isArray(answer.messages) ? (answer.messages as Versioned[]) : [];
	const refs = messages
		.filter((message) => versions.get(message.id) !== message.version)
		.map((message) => message.parent_id ?? message.id);
	return { kind, refs };
}
/** The mailbox of an input: "own" for the own mailbox, which the page reads with no `mailbox_id`. */
export const mailboxKey = (input: Input): string => text(input.mailbox_id) ?? "own";
/** The calendar of an input: "own" for the own calendar. */
export const calendarKey = (input: Input): string => text(input.calendar_id) ?? "own";
const spaceKey = (input: Input): string => text(input.space_id) ?? "own";
const never = (field: string) => (input: Input) => input[field] === undefined;
const byGroup = () => "group" as const;
const byRecord = () => "record" as const;

/**
 * The fingerprint of a thread: its id, the count of its messages, its labels and its snooze. A summary and a thread
 * give the same value. The id is in the text, so two threads never have the same tag in the meta rows.
 */
export function threadFingerprint(
	id: string,
	count: number,
	labelIds: readonly string[],
	snoozedUntil: unknown,
): string {
	return JSON.stringify([id, count, [...labelIds].sort(), snoozedUntil ?? null]);
}

/**
 * The server gives some fields of a principal only to an admin or a manager (`directory` handlers). The role can
 * end, so the store does not keep these fields.
 */
function withoutRoleFields(answer: Answer): Answer {
	const principals = (answer.principals as Answer[] | undefined) ?? [];
	return {
		...answer,
		principals: principals.map((principal) => ({
			...principal,
			description: null,
			created_by: null,
			mail_approval: null,
			suggestion_accept: null,
		})),
	};
}

export const SAVED_OPERATIONS: Partial<Record<OperationName, SavedRule>> = {
	"mail.list_mailboxes": {
		family: "mail",
		groups: (_, answer) => ({
			family: "mail",
			// A mailbox with no `mail.read` (for example a member who can only send) keeps no saved data.
			ids: [
				"own",
				...((answer.mailboxes as { id: string; scopes?: string[] }[] | undefined) ?? [])
					.filter((mailbox) => mailbox.scopes?.includes("mail.read") ?? true)
					.map((mailbox) => mailbox.id),
			],
		}),
	},
	"mail.get_profile": { family: "mail", group: mailboxKey, polled: true },
	"mail.list_labels": { family: "mail", group: mailboxKey },
	"mail.get_inbox_splits": { family: "mail", group: mailboxKey },
	"mail.list_threads": {
		family: "mail",
		// A view of the page, or a tab of the split inbox. A search is not saved.
		when: (input) => input.split !== undefined || input.query === undefined || isViewQuery(String(input.query)),
		group: mailboxKey,
		// A sign-in code is a credential: the store keeps no code.
		strip: (answer) => ({
			...answer,
			threads: ((answer.threads as Answer[] | undefined) ?? []).map((thread) => ({ ...thread, signin_code: null })),
		}),
	},
	"mail.get_thread": {
		family: "mail",
		group: mailboxKey,
		ref: (input) => text(input.thread_id),
		tag: (input, answer) =>
			threadFingerprint(
				String(input.thread_id),
				(answer.messages as unknown[] | undefined)?.length ?? 0,
				(answer.label_ids as string[] | undefined) ?? [],
				answer.snoozed_until,
			),
	},
	"mail.get_message": { family: "mail", group: mailboxKey, ref: (_, answer) => text(answer.thread_id) },
	"chat.list_rooms": {
		family: "chat",
		polled: true,
		when: (input) => input.query === undefined && input.view !== "public",
		// Only a whole list of the joined view proves the rooms of the person. The read-ahead reads each page.
		groups: (input, answer) =>
			(input.view === undefined || input.view === "joined") && input.cursor === undefined && answer.next_cursor === null
				? { family: "chat", ids: ((answer.rooms as { id: string }[] | undefined) ?? []).map((room) => room.id) }
				: null,
	},
	"chat.get_room": { family: "chat", group: (input) => text(input.room_id), refused: byGroup },
	"chat.list_messages": {
		family: "chat",
		// The newest messages of a room. A page of older messages and a read of the changes are not saved.
		when: (input) =>
			never("before")(input) && never("after")(input) && never("changed_after")(input) && never("limit")(input),
		group: (input) => text(input.room_id),
		refused: byGroup,
		stale: staleReplies,
	},
	"chat.list_replies": {
		family: "chat",
		when: (input) => never("before")(input) && never("after")(input) && never("changed_after")(input),
		group: (input) => text(input.room_id),
		// The first message of the thread: a change of it deletes these replies (`dataSync.ts`).
		ref: (input) => text(input.message_id),
	},
	"chat.list_custom_emoji": { family: "chat" },
	"calendar.list_events": { family: "calendar", group: calendarKey, calendar: true },
	"calendar.list_shared_calendars": {
		family: "calendar",
		groups: (input, answer) =>
			input.cursor === undefined && answer.next_cursor === null
				? {
						family: "calendar",
						ids: [
							"own",
							...((answer.calendars as { calendar_id: string }[] | undefined) ?? []).map((item) => item.calendar_id),
						],
					}
				: null,
	},
	"calendar.get_event": { family: "calendar", group: calendarKey },
	"drive.list_items": {
		family: "drive",
		when: (input) => input.query === undefined && input.view !== "search",
		group: spaceKey,
		refused: byRecord,
	},
	"drive.get_item": { family: "drive", group: spaceKey, refused: byRecord },
	"drive.get_about": { family: "drive", refused: byRecord },
	"drive.list_shared_drives": { family: "drive", refused: byRecord },
	// A version can have text that somebody deleted, so no device keeps one.
	"docs.get": { family: "drive", when: never("version_id"), group: spaceKey, refused: byRecord },
	"sheets.get": { family: "drive", when: never("version_id"), group: spaceKey, refused: byRecord },
	"directory.get_principals": { family: "people", strip: withoutRoleFields },
	"directory.list_principals": { family: "people", when: never("query"), strip: withoutRoleFields },
};
