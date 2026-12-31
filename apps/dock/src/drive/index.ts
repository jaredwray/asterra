// Public surface of the drive module. Other modules import from here, never from its files.
export {
	accept,
	acceptSuggestion,
	actorOf,
	auditOk,
	editDoc,
	idempotencyOf,
	listEditors,
	type OpenSpace,
	openSpace,
	readDocument,
	readVersion,
	readVersionImage,
	restoreDoc,
	spaceOf,
	spaceStub,
	toOneItem,
	writeDoc,
	writeDocument,
} from "./access.ts";
export { contentOf, driveHandlers } from "./handlers.ts";
export { openPublicItem, PUBLIC_HEADERS, publicItemNotFound } from "./public.ts";
export { filesForMessage, roomFile } from "./rooms.ts";
export { liveShareRequestIds } from "./share-requests.ts";
export { confirmedSharedDrivesOf, type SharedItemEntry, sharedItemsOfPrincipal } from "./shared-items.ts";
export { type CommentDoc, DriveSpaceDO, type FileSnapshot, type ItemRecord, isSharedDriveId } from "./space.ts";
export { mountDriveTransfer, versionResponse } from "./transfer.ts";
export { driveWatchers } from "./watch.ts";
export { enableDriveEvents } from "./webhooks.ts";
