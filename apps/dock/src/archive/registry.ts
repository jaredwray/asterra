import type { BackupKind, BackupRestoreMode } from "@asterra/contracts";
import { encodeCursor, decodeCursor as readCursor } from "../platform/index.ts";

// The registry of the objects of a backup: each kind, the Durable Object that holds it, the R2 prefixes of its blobs
// and how a restore puts it back: `user` with `asterra restore` in a live instance, `instance` only with the rebuild
// of a lost instance (`asterra restore --instance`). Each Durable Object class of wrangler.jsonc is a kind here or is in
// `EXCLUDED_CLASSES`. A test checks it, so a new class cannot be left out of the backups silently.

export interface KindInfo {
	/** The class of the Durable Object, or null for the D1 directory. */
	className: string | null;
	restore: BackupRestoreMode;
	/** The R2 key prefixes of the blobs of one object. */
	blobPrefixes(id: string): string[];
}

export const KINDS: Readonly<Record<BackupKind, KindInfo>> = {
	directory: { className: null, restore: "instance", blobPrefixes: () => ["chat/emoji/", "feedback/"] },
	mailbox: { className: "MailboxDO", restore: "user", blobPrefixes: (id) => [`mail/raw/${id}/`, `mail/drafts/${id}/`] },
	drive: { className: "DriveSpaceDO", restore: "user", blobPrefixes: (id) => [`drive/${id}/`] },
	document: { className: "DocumentDO", restore: "user", blobPrefixes: (id) => [`document/${id}/`] },
	calendar: { className: "CalendarDO", restore: "user", blobPrefixes: () => [] },
	principal: { className: "PrincipalDO", restore: "instance", blobPrefixes: () => [] },
	chat_room: { className: "ChatRoomDO", restore: "user", blobPrefixes: (id) => [`chat/${id}/`] },
};

/** The Durable Object classes that a backup leaves out, with the reason. */
export const EXCLUDED_CLASSES: Readonly<Record<string, string>> = {
	MeetingDO: "the live state of a call: a meeting ends with its call",
	ChatSearchDO: "the search index of Chat: it is made again from the rooms",
};

const ID = "[A-Za-z0-9_]+";
const BLOB_PREFIX = new RegExp(
	`^(?:mail/raw/${ID}/|mail/drafts/${ID}/|drive/${ID}/|document/${ID}/|chat/emoji/|chat/${ID}/|feedback/)`,
);

/** True when a kind of the registry owns blobs under this prefix (a list) or this key (a read or a write). */
export function isBackupBlobKey(key: string, whole: "prefix" | "key"): boolean {
	const match = BLOB_PREFIX.exec(key);
	if (!match || key.includes("..")) return false;
	return whole === "key" ? key.length > match[0].length : true;
}

/**
 * The object of a restore that owns a blob key: a mailbox, a drive, a document or a room. Null for a key of a kind
 * that a restore in a live instance does not put back (the custom emoji and the feedback of the directory).
 */
export function restoreTargetOfBlobKey(
	key: string,
): { kind: "mailbox" | "drive" | "document" | "chat_room"; id: string } | null {
	const match = new RegExp(`^(mail/raw|mail/drafts|drive|document|chat)/(${ID})/.`).exec(key);
	if (!match || key.includes("..")) return null;
	const id = match[2] as string;
	if (match[1] === "chat") return id === "emoji" ? null : { kind: "chat_room", id };
	const kind = match[1] === "drive" ? "drive" : match[1] === "document" ? "document" : "mailbox";
	return { kind, id };
}

/** The stages of `backups.list_objects`, in order. */
export const STAGES = ["directory", "principals", "team_mailboxes", "shared_drives", "chat_rooms"] as const;

export function encodeListCursor(stage: number, after: string): string {
	return encodeCursor([stage, after]);
}

export function decodeListCursor(cursor: string): [number, string] | null {
	return readCursor<[number, string]>(cursor, ["number", "string"]);
}
