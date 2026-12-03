import {
	type ChatBody,
	type ChatFile,
	type ChatLinkPreview,
	type ChatMessage,
	type ChatRoom,
	chatLinkImagePath,
	DRIVE_LIMITS,
} from "@asterra/contracts";
import { sameInBox, textToBody } from "./composerSchema.ts";
import type { OutboxState, PendingMessage } from "./outbox.ts";

// The pure rules of the Chat page. They have no DOM and no network, so apps/web/test checks them.

/**
 * True for a message of the room list: a message of the room, or a reply that its author also sent to the
 * room. The socket and `changed_after` of a thread view bring replies too. The room list leaves them out.
 */
export function inRoomList(message: Pick<ChatMessage, "parent_id" | "also_in_room">): boolean {
	return message.parent_id === null || message.also_in_room;
}

/** The name that a room shows: its name, the name of the other member for a DM, or peer names for a group DM. */
export function roomTitle(
	room: Pick<ChatRoom, "kind" | "name" | "peer"> & { peers?: ChatRoom["peers"] | undefined },
): string {
	if (room.kind === "dm") return room.peer?.display_name ?? "Direct message";
	if (room.kind === "group_dm") {
		if (room.name) return room.name;
		const names = (room.peers ?? []).map((p) => p.display_name);
		if (names.length === 0) return "Group direct message";
		if (names.length <= 3) return names.join(", ");
		return `${names.slice(0, 3).join(", ")} +${names.length - 3}`;
	}
	return room.name ?? "Room";
}

/** One row of the message list: a stored message, or a message that waits for the server. */
export interface ChatRow {
	/** The key of the row. A message keeps it from its send to its stored form, so the row stays the same. */
	key: string;
	message: ChatMessage;
	/** The state of the send, for a message that the server does not have yet. */
	pending: PendingMessage | null;
}

/**
 * The key of the send of a stored message, for a message of `own` that has one. A different author can
 * use the same value as a key, so the key of a message of a different author is not a key of this page.
 */
function sendKeyOf(message: ChatMessage, own: ChatMessage["author"]): string | null {
	return message.author.principal_id === own.principal_id ? message.idempotency_key : null;
}

/**
 * The send of each stored message that the outbox still has, by the id of the message. The room
 * stores each message with the key of its send (`idempotency_key`), so the pair is certain: the
 * socket, or a read, can bring the stored message before the answer of its send, and also when
 * each answer of the send got lost.
 */
function storedOf(
	messages: readonly ChatMessage[],
	outbox: OutboxState,
	own: ChatMessage["author"],
): Map<string, PendingMessage> {
	const sends = new Map(outbox.pending.map((pending) => [pending.key, pending]));
	const stored = new Map<string, PendingMessage>();
	for (const message of messages) {
		const key = sendKeyOf(message, own);
		const pending = key === null ? undefined : sends.get(key);
		if (pending) stored.set(message.id, pending);
	}
	return stored;
}

/**
 * The rows of the list: the stored messages, then the messages that wait, in the order of the sends.
 *
 * - A stored message that this outbox sent has the key of its send as its row key (`outbox.keys`), so
 *   the row of a send stays the same row when the stored message comes. Each other message has its
 *   id. A row key never changes when a page of messages comes.
 * - A message that waits shows as a message of `own`, after the last stored message.
 * - A send whose stored message the list has shows as that stored message, at the position that the
 *   room gave it, with the key of the send. So the message shows one time, and it does not move when
 *   the answer of the send arrives.
 * - A stored message shows with its change that waits for the server (`changes`).
 */
export function chatRows(
	messages: readonly ChatMessage[],
	outbox: OutboxState,
	own: ChatMessage["author"],
	roomId: string,
	changes: ReadonlyMap<string, LocalChange> = NO_CHANGES,
): ChatRow[] {
	const stored = storedOf(messages, outbox, own);
	const rows: ChatRow[] = withLocalChanges(messages, changes).map((message) => ({
		key: stored.get(message.id)?.key ?? outbox.keys.get(message.id) ?? message.id,
		message,
		pending: null,
	}));
	const shown = new Set([...stored.values()].map((pending) => pending.key));
	let seq = messages[messages.length - 1]?.seq ?? 0;
	for (const pending of outbox.pending) {
		if (shown.has(pending.key)) continue;
		seq += 1;
		rows.push({
			key: pending.key,
			message: {
				id: pending.key,
				room_id: roomId,
				seq,
				author: own,
				text: pending.text,
				...(pending.body ? { body: pending.body } : {}),
				created_at: pending.created_at,
				edited_at: null,
				deleted: false,
				version: 0,
				idempotency_key: pending.key,
				reactions: [],
				mentions: [],
				group_mentions: [],
				parent_id: null,
				also_in_room: false,
				thread: null,
				files: [...(pending.files ?? [])],
				link_previews: [],
				pinned: false,
				untrusted: false,
				forwarded: null,
				cards: [],
				call: null,
			},
			pending,
		});
	}
	return rows;
}

/**
 * The failed sends whose message the room has: a message of `own` in `messages` has the key of the
 * send. The answers of such a send got lost, and the server stored the message. Give each pair to
 * `settle` of the outbox: the send did not fail, and "Try again" and "Delete" must not show for a
 * message that the room has. `messages` can be messages that the list does not show, for example a
 * message from the socket while the list is at older messages.
 */
export function storedSends(
	messages: readonly ChatMessage[],
	outbox: OutboxState,
	own: ChatMessage["author"],
): { key: string; id: string }[] {
	return [...storedOf(messages, outbox, own)]
		.filter(([, pending]) => pending.state === "failed")
		.map(([id, pending]) => ({ key: pending.key, id }));
}

/**
 * The line below a list that is not at the newest messages, about the messages of the person that
 * the list does not show: the messages that wait for the server, and `sent`, the number of messages
 * that the room stored since the list left the newest messages. Without the line, the person sees
 * nothing of a send, and can send the message a second time. Null when the list hides no such message.
 *
 * A send can fail without an answer of the server. The room possibly has that message: the page
 * settles the send when the room tells of it, but a message that the room stored before the list
 * loaded does not come in a sync. So the line does not tell that the message was not sent. "Try
 * again" on the row is safe: the send keeps its key, and the room stores it one time.
 */
export function unseenSendsNote(outbox: OutboxState, sent: number): string | null {
	const failed = outbox.pending.filter((pending) => pending.state === "failed");
	if (failed.some((pending) => !pending.uncertain)) {
		return "A message was not sent. Go to the newest messages to send it again.";
	}
	if (failed.length > 0) {
		return "The page got no answer for a message. Go to the newest messages to see if the room has it.";
	}
	if (outbox.pending.length > 0) return "Your new messages wait. They show after the newest messages.";
	if (sent > 0) return "The room has your new messages. They show after the newest messages.";
	return null;
}

/**
 * A change of a stored message that the page shows before the answer of the server: a new text, or
 * a delete. `at` is the time of the edit on the device. `files` is the new list of the files, when the
 * person changed the files in this edit or in an edit that this one replaced. `bodySet` is true when the
 * person changed the text in this edit or in an edit that this one replaced. The call sends only these
 * parts, so an edit of one part keeps the other part as the server has it.
 */
export type LocalChange =
	| { kind: "edit"; body: ChatBody; text: string; at: string; files?: readonly ChatFile[]; bodySet?: boolean }
	| { kind: "delete" };

const NO_CHANGES: ReadonlyMap<string, LocalChange> = new Map();

/**
 * The messages as the person sees them: each message with its change that waits for the server. So
 * an edit and a delete show at once.
 *
 * - An edit shows the new text, with the edited mark, and the files that the edit kept.
 * - A delete shows the message as deleted, without its text, its files and its link previews.
 * - A message that the room deleted stays deleted: an edit of it shows nothing.
 *
 * Without a change, the result is the same list, so a list that did not change makes no new rows.
 */
export function withLocalChanges(
	messages: readonly ChatMessage[],
	changes: ReadonlyMap<string, LocalChange>,
): readonly ChatMessage[] {
	if (changes.size === 0) return messages;
	return messages.map((message) => {
		const change = changes.get(message.id);
		if (!change || message.deleted) return message;
		if (change.kind === "delete") return { ...message, text: "", deleted: true, files: [], link_previews: [] };
		// The server makes the Markdown of the new body. Until its answer, the message has none.
		const { markdown: _old, ...rest } = message;
		const files = change.files ? { files: [...change.files] } : {};
		return { ...rest, body: change.body, text: change.text, edited_at: change.at, ...files };
	});
}

/**
 * What the person saw of the open room.
 *
 * - `seenSeq` is the seq of the last message that the person saw.
 * - `newAfter` is the seq of the message before the "New messages" line, or null without a line.
 * - `lineSeen` is true after the person looked at the room while the line showed. The line then
 *   stays, and it moves when the next message comes while the person does not look.
 */
export interface Reading {
	seenSeq: number;
	newAfter: number | null;
	lineSeen: boolean;
}

/** The reading of a room that opens, from the read marker of the person in that room. */
export function startReading(lastReadSeq: number): Reading {
	return { seenSeq: lastReadSeq, newAfter: null, lineSeen: false };
}

/**
 * The reading after a change of the list, or of `looking`. The person looks when the tab shows and
 * the list is at the end of the newest messages.
 *
 * - While the person looks, each message of the list is seen.
 * - When a message of a different author comes while the person does not look, the line goes
 *   after the last message that the person saw. A line that the person did not see yet stays where
 *   it is: it marks the first message that is new.
 *
 * Without a change, the result is the same object.
 */
export function nextReading(
	reading: Reading,
	messages: readonly ChatMessage[],
	ownId: string,
	looking: boolean,
): Reading {
	if (looking) {
		const seenSeq = Math.max(reading.seenSeq, messages[messages.length - 1]?.seq ?? 0);
		const lineSeen = reading.newAfter !== null;
		if (seenSeq === reading.seenSeq && lineSeen === reading.lineSeen) return reading;
		return { ...reading, seenSeq, lineSeen };
	}
	if (reading.newAfter !== null && !reading.lineSeen) return reading;
	if (newMessages(messages, reading, ownId) === 0) return reading;
	return { ...reading, newAfter: reading.seenSeq, lineSeen: false };
}

/** The number of messages of the list, of a different author, that the person did not see. */
export function newMessages(messages: readonly ChatMessage[], reading: Reading, ownId: string): number {
	return messages.filter((message) => message.seq > reading.seenSeq && message.author.principal_id !== ownId).length;
}

/**
 * True when the "New messages" line goes before a message: the message is the first one after
 * `newAfter`. When the message is the first one of the list, and the room has older messages, the
 * list does not know that, and shows no line.
 */
export function startsNew(
	previous: ChatMessage | undefined,
	message: ChatMessage,
	newAfter: number | null,
	hasOlder: boolean,
): boolean {
	if (newAfter === null || message.seq <= newAfter) return false;
	return previous ? previous.seq <= newAfter : !hasOlder;
}

const GROUP_MS = 5 * 60 * 1000;

/**
 * True when a message is the first message of its day in the list. The day is the day of the device.
 * The list then shows the date above the message. The day uses the same format as the date label, so
 * the two always agree, also after the time zone of the device changes.
 */
export function startsDay(previous: ChatMessage | undefined, message: ChatMessage): boolean {
	if (!previous) return true;
	return dayLabel(previous.created_at) !== dayLabel(message.created_at);
}

/**
 * True when a message shows its avatar, its author and its time. A message from the same author, on
 * the same day and less than five minutes after the message before it, continues the group of that
 * message.
 */
export function startsGroup(previous: ChatMessage | undefined, message: ChatMessage): boolean {
	if (!previous || startsDay(previous, message)) return true;
	if (previous.author.principal_id !== message.author.principal_id) return true;
	return Date.parse(message.created_at) - Date.parse(previous.created_at) > GROUP_MS;
}

// The formats keep the time zone of the device when the page loads, as the formats of lib/format.ts do.
const dayFormat = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "long", day: "numeric" });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** The date between the messages of two days, for example "October 31, 2026". */
export function dayLabel(iso: string): string {
	return dayFormat.format(new Date(iso));
}

/** The time next to the author of a message. The date is above the first message of the day. */
export function timeLabel(iso: string): string {
	return timeFormat.format(new Date(iso));
}

/** The text in the empty box for a new message: "Message #room", or "Message" and the name of the other member. */
export function draftPlaceholder(
	room: Pick<ChatRoom, "kind" | "name" | "peer"> & { peers?: ChatRoom["peers"] },
): string {
	return `Message ${room.kind === "dm" || room.kind === "group_dm" ? "" : "#"}${roomTitle(room)}`;
}

/**
 * The rooms of the sidebar: the rooms and the direct messages with a star, then the other rooms with a
 * name, then the other direct messages (including group DMs). A room is in one part only. Each part keeps the order of the list.
 * The sidebar does not show an archived room. `shown` has each room that the sidebar can show, also the
 * rooms of the custom sections. Search and the quick switcher still find an archived room.
 */
export function sidebarRooms(
	rooms: readonly ChatRoom[],
	sectionedIds: ReadonlySet<string> = new Set(),
): {
	shown: ChatRoom[];
	starred: ChatRoom[];
	named: ChatRoom[];
	direct: ChatRoom[];
} {
	const shown = rooms.filter((room) => room.archived_at === null);
	const others = shown.filter((room) => !room.starred && !sectionedIds.has(room.id));
	return {
		shown,
		starred: shown.filter((room) => room.starred),
		named: others.filter((room) => room.kind !== "dm" && room.kind !== "group_dm"),
		direct: others.filter((room) => room.kind === "dm" || room.kind === "group_dm"),
	};
}

/**
 * The box of a picture of `size` pixels in a message: as large as the picture, and at most `max`. The
 * picture keeps its shape. The list gives the box before the picture loads, so a row keeps its height.
 */
function fitBox(
	size: { width: number; height: number },
	max: { width: number; height: number },
): { width: number; height: number } | null {
	if (!(size.width > 0 && size.height > 0)) return null;
	const scale = Math.min(1, max.width / size.width, max.height / size.height);
	return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
}

/**
 * The link of a link preview, when it is an http or https address. Null for each other address, so a
 * preview never gets a link that runs a script. The server fetches only https links, so null is a
 * second layer.
 */
function safeLinkPreviewHref(url: string): string | null {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
	} catch {
		return null;
	}
}

/** True when two lists name the same files in the same order. */
/**
 * The fields of the call of a queued edit: each part that the person changed (`bodySet`, `files`) and that
 * differs from the message that the room has now (`server`). Null when no part differs: the call is not
 * needed. A part that the person did not change stays as the room has it: a file-only edit keeps the
 * mentions of the stored body, and a text-only edit keeps a file that a different device added.
 */
export function editCallFields(
	change: Extract<LocalChange, { kind: "edit" }>,
	server: ChatMessage | undefined,
): { body?: ChatBody; file_ids?: string[] } | null {
	const serverBody = server && (server.body ?? textToBody(server.text));
	const sendBody = change.bodySet === true && !(serverBody && sameInBox(serverBody, change.body));
	const files = change.files;
	const sendFiles = files !== undefined && !(server && sameFileIds(files, server.files));
	if (!sendBody && !sendFiles) return null;
	return {
		...(sendBody ? { body: change.body } : {}),
		...(sendFiles && files ? { file_ids: files.map((file) => file.item_id) } : {}),
	};
}

export function sameFileIds(a: readonly Pick<ChatFile, "item_id">[], b: readonly Pick<ChatFile, "item_id">[]): boolean {
	return a.length === b.length && a.every((file, index) => file.item_id === b[index]?.item_id);
}

/** The largest box of a picture or a video in a message, in CSS pixels. */
const MEDIA_BOX = { width: 360, height: 280 };
/** The box of a picture without a small picture. The picture fits in it, so the row does not move. */
const PICTURE_BOX = { width: 360, height: 240 };
/** The box of a video without a small picture: the shape of most videos. */
const VIDEO_BOX = { width: 360, height: 203 };

/**
 * How a message shows a file: a picture, a video, or a chip with a download link. `preview` is true when
 * the picture is the small picture of the file. `box` is the size of the element before it loads.
 */
export type FileDisplay =
	| { as: "chip" }
	| { as: "image" | "video"; preview: boolean; box: { width: number; height: number } };

/**
 * The display of a file of a message. A picture or a video with a small picture gets a box of its shape.
 * A picture without one loads the file itself, so a picture over `DRIVE_LIMITS.fileBytes` shows as a chip,
 * and a smaller one gets a fixed box. A video loads only its metadata until it plays.
 */
export function fileDisplay(file: Pick<ChatFile, "kind" | "size" | "preview">): FileDisplay {
	if (file.kind === "file") return { as: "chip" };
	const box = file.preview ? fitBox(file.preview, MEDIA_BOX) : null;
	if (box) return { as: file.kind, preview: true, box };
	if (file.kind === "image" && file.size > DRIVE_LIMITS.fileBytes) return { as: "chip" };
	return { as: file.kind, preview: false, box: file.kind === "image" ? PICTURE_BOX : VIDEO_BOX };
}

/** The `rel` of the link of a link preview: the page of the link gets no access to this page. */
const LINK_PREVIEW_REL = "noopener noreferrer nofollow";
/** The largest box of the picture of a link preview. */
const LINK_IMAGE_BOX = { width: 96, height: 96 };

/** The data of the card of one link preview. Each text is plain text. */
export interface LinkPreviewCard {
	url: string;
	/** The link of the title, or null for an address that is not http or https. */
	href: string | null;
	rel: string;
	title: string;
	site: string | null;
	description: string | null;
	/** The picture that the server stored, never the address of the picture on the site. */
	image: { src: string; width: number; height: number } | null;
	/** True when the reader can remove the preview: only the author, and only for a stored message. */
	removable: boolean;
}

/** The cards of the link previews of a message, for the reader `ownId`. */
export function linkPreviewCards(
	message: Pick<ChatMessage, "id" | "room_id" | "author" | "link_previews">,
	reader: { ownId: string; pending: boolean },
): LinkPreviewCard[] {
	const removable = !reader.pending && message.author.principal_id === reader.ownId;
	return message.link_previews.map((preview: ChatLinkPreview) => {
		const box = preview.image ? fitBox(preview.image, LINK_IMAGE_BOX) : null;
		return {
			url: preview.url,
			href: safeLinkPreviewHref(preview.url),
			rel: LINK_PREVIEW_REL,
			title: preview.title ?? preview.url,
			site: preview.site_name,
			description: preview.description,
			image: box && { src: chatLinkImagePath(message.room_id, message.id, preview.url), ...box },
			removable,
		};
	});
}
