// Public surface of the collab module. Other modules import from here, never from its files.
export { driveScopes, type LiveCaller, liveCaller, type SocketCaller } from "./access.ts";
export type { CommentMention } from "./comments.ts";
export {
	ATTACHMENT_KEEP_MS,
	type AttachmentInput,
	type AttachmentRecord,
	attachmentKey,
	type CommentTarget,
	type DocEditResult,
	type DocEditWrite,
	type DocRestore,
	type DocumentAuthor,
	DocumentDO,
	type DocumentKind,
	type DocumentRefusal,
	type DocumentState,
	type DocumentWrite,
	type DocumentWriteResult,
	type DocWrite,
	type DocWriteResult,
	type RestoreWrite,
	type SuggestionAccept,
	type SuggestionAcceptResult,
} from "./document.ts";
export { DOC_SOCKET_HEADER, type DocSocketOpen } from "./sockets.ts";
export { readVersionSettings, updateVersionSettings } from "./version-settings.ts";
export type { VersionRecord } from "./versions.ts";

/** The object that holds the content of a doc or a sheet. Its name is the id of the Drive item. */
export function documentStub(env: Pick<Env, "DOCUMENT">, itemId: string) {
	return env.DOCUMENT.get(env.DOCUMENT.idFromName(itemId));
}
