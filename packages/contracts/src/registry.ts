import type { z } from "zod";
import { aiOperations } from "./ai.ts";
import { backupOperations } from "./backups.ts";
import { calendarOperations } from "./calendar.ts";
import { chatOperations } from "./chat.ts";
import { chatExtraOperations } from "./chat-extras.ts";
import { chatNotificationOperations } from "./chat-notifications.ts";
import { commentsOperations } from "./comments.ts";
import { directoryOperations } from "./directory.ts";
import { docsOperations } from "./docs.ts";
import { domainOperations } from "./domains.ts";
import { driveOperations } from "./drive.ts";
import { feedbackOperations } from "./feedback.ts";
import { mailOperations } from "./mail.ts";
import { mailboxAliasOperations } from "./mailbox-aliases.ts";
import { mailboxDelegateOperations } from "./mailbox-delegates.ts";
import { meetOperations } from "./meet.ts";
import { notificationOperations } from "./notifications.ts";
import { oauthOperations } from "./oauth.ts";
import type { Operation } from "./operation.ts";
import { passkeyOperations } from "./passkeys.ts";
import { sheetsOperations } from "./sheets.ts";
import { teamMailboxOperations } from "./team-mailboxes.ts";
import { versionsOperations } from "./versions.ts";
import { webhookOperations } from "./webhooks.ts";

/** Every operation, by name. Adapters and the client are generated from this registry. */
export const operations = {
	...mailOperations,
	...mailboxDelegateOperations,
	...directoryOperations,
	...passkeyOperations,
	...domainOperations,
	...teamMailboxOperations,
	...mailboxAliasOperations,
	...driveOperations,
	...docsOperations,
	...sheetsOperations,
	...chatOperations,
	...chatExtraOperations,
	...chatNotificationOperations,
	...oauthOperations,
	...webhookOperations,
	...aiOperations,
	...calendarOperations,
	...feedbackOperations,
	...meetOperations,
	...notificationOperations,
	...backupOperations,
	...versionsOperations,
	...commentsOperations,
} as const;

export type Operations = typeof operations;
export type OperationName = keyof Operations;
export type InputOf<N extends OperationName> = z.input<Operations[N]["input"]>;
export type OutputOf<N extends OperationName> = z.output<Operations[N]["output"]>;

export const operationList: readonly Operation[] = Object.values(operations);
