// Public surface of the platform module. Other modules import from here, never from its files.
export {
	type BackupRecord,
	BackupRefusal,
	type BackupRpcRefusal,
	type BackupTables,
	backupRpc,
	beginDirectoryRestore,
	type CommitStatement,
	commitDirectoryRestore,
	committedDirectorySnapshot,
	DIRECTORY_EXPORT_LIMITS,
	type DirectoryCommitResult,
	type DirectoryRebuildState,
	type DirectoryRestoreRules,
	d1Reader,
	directoryRebuildState,
	directoryRestoreRows,
	durableObjectReader,
	EXPORT_TABLES,
	type ExportInput,
	type ExportPage,
	exportDirectoryPage,
	exportDurableObject,
	exportPage,
	isRebuildStep,
	type RestoreResult,
	type RestoreStep,
	reapDirectoryExports,
	rebuildHold,
	restoreDurableObject,
	restoreStep,
	SKIP_IDEMPOTENCY,
	SKIP_OUTBOX,
	type SqlReader,
	schemaItems,
	stagingName,
	storedSchemaVersion,
	type TableRule,
} from "./backup/index.ts";
export {
	base64ToBytes,
	base64UrlEncode,
	base64UrlToBytes,
	bytesToBase64,
	hmacSha256,
	randomToken,
	sameSecret,
	sha256Hex,
	sha256StreamHex,
} from "./crypto/crypto.ts";
export {
	ENCRYPTION_KEY_MIN_LENGTH,
	type OpenedSecret,
	type OpenFailure,
	openSecret,
	openSecretOrNull,
	requireEncryptionKey,
	type SealEnv,
	type SecretSlot,
	sealOptionalSecret,
	sealSecret,
} from "./crypto/seal.ts";
export {
	EventCallbackError,
	type EventCallbackReason,
	type EventDefinition,
	type EventSubscribeInput,
	type EventSubscriptionRef,
	type EventSubscriptions,
} from "./events/subscriptions.ts";
export { MAX_REQUEST_BYTES, readBodyText } from "./http/body.ts";
export { clientNetwork } from "./http/client-network.ts";
export { decodeCursor, encodeCursor } from "./http/cursor.ts";
export {
	type ByteRange,
	contentDisposition,
	DOWNLOAD_CSP,
	type DownloadSource,
	downloadResponse,
	parseRange,
} from "./http/download.ts";
export { PROBLEM_CONTENT_TYPE, type ProblemDetails, problemResponse } from "./http/problem.ts";
export {
	checkPublicHost,
	FetchRefused,
	hostNameProblem,
	isPublicV4,
	isPublicV6,
	type PublicFetchResult,
	publicFetch,
} from "./http/public-fetch.ts";
export { REQUEST_ID_HEADER, type RequestIdVariables, requestId } from "./http/request-id.ts";
export { newId } from "./ids/ids.ts";
export { audit, log } from "./log/log.ts";
export { type ImageInfo, readImageInfo } from "./media/image.ts";
export { INLINE_TYPES, SNIFF_BYTES, sniffType } from "./media/sniff.ts";
export { OperationError } from "./operations/errors.ts";
export {
	type AnyHandler,
	CALLER_NAMES,
	type Caller,
	type HandlerMap,
	type InvokeOutcome,
	invokeOperation,
} from "./operations/invoke.ts";
export { requireService, serviceDisabled } from "./operations/services.ts";
export type { ChangeFacts, ResourceWatcher, Watch, WatcherMap, WatchListener } from "./resources/watch.ts";
