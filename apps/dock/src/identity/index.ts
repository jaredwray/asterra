// Public surface of the identity module. Other modules import from here, never from its files.
export {
	activityRecorder,
	auditOk,
	type CredentialBinding,
	type CredentialCheck,
	type CredentialRef,
	canManageAgent,
	canManageCredentialsOf,
	canReadAgentMailboxes,
	checkCredentialScopes,
	checkCredentials,
	credentialBinding,
	credentialRef,
	credentialState,
	holdsForResource,
	isAdmin,
	type MissingScope,
	missingScopes,
	recordServiceChange,
	recordServiceMemberships,
	recordSocketOpen,
	refusedOutcome,
} from "./access.ts";
export { type AuthContext, authenticate, type CallContext, isSameOrigin } from "./auth.ts";
export type {
	ActivityActor,
	ActivityCommentRef,
	ActivityEventRef,
	ActivityInsert,
	ActivityItemRef,
	ActivityRecord,
	DraftRecord,
	ReminderRecord,
	SavedRef,
	ScheduledRecord,
	SectionRecord,
} from "./chat-personal.ts";
export { deciderOf } from "./decider.ts";
export { mountEventsSocket, openEventsSocket } from "./events-socket.ts";
export {
	type DueNotice,
	dueExpiryNotices,
	isNoticeDue,
	markExpiryNotice,
	type NoticeRecipient,
	noticeRecipients,
	recordExpiryNotice,
} from "./expiry-notice.ts";
export { assertFullCredential, identityHandlers } from "./handlers.ts";
export {
	type AutoCcPerson,
	addApprovedRecipients,
	autoCcPeople,
	NO_APPROVAL,
	type SenderApprovalRecord,
	senderApproval,
} from "./mail-approval.ts";
export { aliasesOfMailboxes, fromAddressOf, listMailboxAliases } from "./mailbox-aliases.ts";
export {
	delegatedMailboxesOf,
	delegatedMailboxFor,
	listMailboxDelegates,
	type MailboxDelegateRecord,
	removeMailboxDelegate,
	setMailboxDelegate,
} from "./mailbox-delegates.ts";
export { socketEndpoint } from "./notifications.ts";
export { mountOAuthRoutes, protectedResourceMetadataUrl } from "./oauth-routes.ts";
export { chatPresenceHandlers } from "./presence.ts";
export {
	type CalendarReminderInput,
	type ChatAddressedEntry,
	type ChatAddressedQuery,
	type ChatAddressedState,
	type ChatRoomEntry,
	type ChatRoomQuery,
	type ChatRoomRef,
	type ChatRoomState,
	type ChatRoomView,
	type ChatThreadEntry,
	type ChatThreadQuery,
	type ChatThreadState,
	PrincipalDO,
	THREADS_PER_ROOM,
	UNREAD_COUNT_MAX,
} from "./principal.ts";
export { authorizeSetup, mountAuthRoutes } from "./routes.ts";
export { assertService, readServices } from "./services.ts";
export { renewSessions, SESSION_COOKIE } from "./sessions.ts";
export {
	addressTag,
	allowOutboundAddresses,
	domainOf,
	getPrincipal,
	getPrincipals,
	listPrincipals,
	mailDomains,
	mentionCandidates,
	normalizeAddress,
	type OutboundMode,
	type PrincipalRecord,
	type PrincipalStateRow,
	principalStateRow,
	scopeCeiling,
	unknownPrincipalIds,
} from "./store.ts";
export { assertAcceptsSuggestions, readCommentSettings, updateCommentSettings } from "./suggestions.ts";
export {
	agentMailboxes,
	agentMailboxFor,
	getMailbox,
	isTeamMailboxId,
	isTeamMailboxMember,
	type MailboxRecord,
	type MemberMailboxRecord,
	mailboxOwnerKind,
	resolveMailboxAddress,
	teamMailboxesOf,
	teamMailboxFor,
	teamMailboxScopes,
} from "./team-mailboxes.ts";
export { type UndeleteResult, undeleteDeletedPrincipal } from "./undelete.ts";
export { mountWellKnown } from "./well-known.ts";
