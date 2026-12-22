import {
	CALENDAR_WEBHOOK_EVENTS,
	type CalendarWebhookEvent,
	CHAT_EVENT_REASONS,
	CHAT_LIMITS,
	CHAT_WEBHOOK_EVENTS,
	type ChatEventReason,
	type ChatWebhookEvent,
	type ChatWebhookFilter,
	DRIVE_WEBHOOK_EVENTS,
	type DriveWebhookEvent,
	expandTemplate,
	type MailDraftPayload,
	type MailDraftWebhookEvent,
	resources,
	WEBHOOK_EVENT_TYPE,
	WEBHOOK_LIMITS,
	WEBHOOK_LOG_LIMITS,
	WEBHOOK_TEST_EVENT_TYPE,
	type WebhookDeliveryStatus,
	type WebhookTestResult,
	webhookScope,
} from "@asterra/contracts";
import type { ChatEventContent } from "../chat/room.ts";
import {
	credentialState,
	getPrincipal,
	isTeamMailboxId,
	isTeamMailboxMember,
	type PrincipalRecord,
	teamMailboxScopes,
} from "../identity/index.ts";
import { base64ToBytes, bytesToBase64, hmacSha256, log, openSecret, openSecretOrNull } from "../platform/index.ts";
import { adoptLegacyWebhooks, unmigratedCount } from "./legacy.ts";
import { insertDelivery, type PostOutcome } from "./log.ts";
import { capturesBodies, FALLBACK_POLICY, type LogPolicy, logSettingsStatement, toLogPolicy } from "./log-settings.ts";
import {
	activeSubscriptions,
	disableEndpoint,
	disableSubscription,
	type EndpointDisabledReason,
	type EndpointRow,
	endpointSlot,
	getDelivery,
	isExpired,
	isMailDraftEvent,
	joinsWaitingRetry,
	recordDelivery,
	recordFailedAttempt,
	recordFailedEvent,
	type SubscriptionDisabledReason,
	type SubscriptionRow,
} from "./store.ts";
import { outboundHostAllowed } from "./url.ts";

/** The queue that carries webhook events, and one POST for each subscription. A suffix: see `queues.ts`. */
export const WEBHOOK_QUEUE = "webhooks";

/** The result of a delivery when a sealed value of the endpoint does not open. No POST goes out. */
const SECRET_UNREADABLE = "secret_unreadable";

/** New mail in the inbox of a mailbox. The `MailboxDO` sends it from its event outbox. Version 1. */
export interface WebhookEventJob {
	v: 1;
	kind: "event";
	mailboxId: string;
	/** The same id on each redelivery, so each POST of the event has the same `webhook-id`. */
	eventId: string;
	occurredAt: number;
}

/** One POST of one mail event to one subscription. Version 1. `webhookId` is the subscription id. */
export interface WebhookDeliveryJob {
	v: 1;
	kind: "delivery";
	webhookId: string;
	mailboxId: string;
	eventId: string;
	occurredAt: number;
	/**
	 * The POST attempt, from 1. A retry is a new job with the next attempt, so a failure of Asterra
	 * itself, which retries the same job, never uses up an attempt of the receiver.
	 */
	attempt?: number;
}

/**
 * A state change of a pending draft of an agent. The `MailboxDO` that holds the draft sends it from its
 * draft outbox. The job holds ids only: the consumer reads the payload from that mailbox before each POST.
 */
export interface MailDraftEventJob {
	v: 1;
	kind: "mail_draft_event";
	/** The mailbox that holds the draft: the mailbox that the message goes out from. */
	mailboxId: string;
	/** The agent that wrote the draft. Its subscriptions get the event. */
	agentId: string;
	eventType: MailDraftWebhookEvent;
	/** The id of the state change: the same on each redelivery. */
	eventId: string;
	occurredAt: number;
}

/** One POST of one draft event to one subscription. `mailboxId` is the target of the subscription. */
interface MailDraftDeliveryJob extends Omit<WebhookDeliveryJob, "kind"> {
	kind: "mail_draft_delivery";
	/** The mailbox that holds the draft. */
	draftMailboxId: string;
	eventType: MailDraftWebhookEvent;
}

/**
 * The facts of a chat message that a POST gives, so a receiver can decide before a read. A job from the
 * previous Worker has none of them, and its POST leaves them out.
 */
interface ChatEventFacts {
	/** The principal that wrote the message. */
	authorId?: string;
	/** The version that the message got from this change: a version of the room. */
	version?: number;
}

/** A committed chat change and the members at that time, except the actor. */
export interface ChatWebhookEventJob extends ChatEventFacts {
	v: 1;
	kind: "chat_event";
	roomId: string;
	eventId: string;
	occurredAt: number;
	subscriptionSequence: number;
	/**
	 * `reason`: why the event goes to this member, at the time of the change. A job from the previous
	 * Worker has no reason, and a job from a later Worker can have a reason that this Worker does not
	 * know (`knownReason`). Then a subscription with the filter `addressed` gets nothing.
	 */
	recipients: { id: string; membershipId: string; reason?: string }[];
	/**
	 * Absent on a job from the previous Worker. Then the event is `chat.message.created` and `eventId`
	 * is the message id.
	 */
	eventType?: ChatWebhookEvent;
	messageId?: string;
	/** The message that the message replies to, for a reply in a thread. */
	parentId?: string;
}

interface ChatWebhookDeliveryJob extends Omit<WebhookDeliveryJob, "kind">, ChatEventFacts {
	kind: "chat_delivery";
	roomId: string;
	membershipId: string;
	/** Why the event goes to the target of the subscription. See `knownReason`. */
	reason?: string;
	eventType?: ChatWebhookEvent;
	messageId?: string;
	parentId?: string;
}

/** A change in one drive. The `DriveSpaceDO` sends it from its webhook outbox. */
export interface DriveWebhookEventJob {
	v: 1;
	kind: "drive_event";
	spaceId: string;
	eventType: DriveWebhookEvent;
	eventId: string;
	itemId: string;
	occurredAt: number;
	/** The last subscription sequence before this change. A later subscription does not get the event. */
	subscriptionSequence: number;
	/** Members of a shared drive at the time of the event. Absent for a personal drive. */
	memberIds?: string[];
}

interface DriveWebhookDeliveryJob {
	v: 1;
	kind: "drive_delivery";
	webhookId: string;
	spaceId: string;
	eventType: DriveWebhookEvent;
	eventId: string;
	itemId: string;
	occurredAt: number;
	/** Members of a shared drive at the time of the event. Absent for a personal drive. */
	memberIds?: string[];
	attempt?: number;
}

/** The ids of one change of a calendar. They are no content: a receiver reads the event with its own credential. */
interface CalendarChangeFacts {
	calendarId: string;
	eventType: CalendarWebhookEvent;
	/** The id of the change: the same on each redelivery and in `calendar.list_changes`. */
	eventId: string;
	occurredAt: number;
	calendarEventId: string;
	occurrenceId: string | null;
	revision: number;
	actorId: string | null;
	/** The position after the change, for `calendar.list_changes`. */
	cursor: string;
}

/** A committed change of one calendar. The `CalendarDO` sends it from its change feed. */
export interface CalendarWebhookEventJob extends CalendarChangeFacts {
	v: 1;
	kind: "calendar_event";
}

interface CalendarWebhookDeliveryJob extends CalendarChangeFacts {
	v: 1;
	kind: "calendar_delivery";
	webhookId: string;
	attempt?: number;
}

export type WebhookJob =
	| WebhookEventJob
	| WebhookDeliveryJob
	| MailDraftEventJob
	| MailDraftDeliveryJob
	| ChatWebhookEventJob
	| ChatWebhookDeliveryJob
	| DriveWebhookEventJob
	| DriveWebhookDeliveryJob
	| CalendarWebhookEventJob
	| CalendarWebhookDeliveryJob;

type DeliveryJob =
	| WebhookDeliveryJob
	| MailDraftDeliveryJob
	| ChatWebhookDeliveryJob
	| DriveWebhookDeliveryJob
	| CalendarWebhookDeliveryJob;

/** The delay in seconds before attempt 2, 3, 4 and 5 of a POST. */
const RETRY_DELAYS_S = [10, 60, 300, 1800] as const;
/** The delay before a job runs again after a failure of Asterra itself, such as D1. */
const INTERNAL_RETRY_S = 30;
/** The time after the planned retry while a new mail event still joins it, in case the retry job runs late. */
const RETRY_GRACE_MS = 2 * WEBHOOK_LIMITS.timeoutMs + 60_000;
const SECRET_PREFIX = "whsec_";
const CHAT_EVENTS = new Set<string>(CHAT_WEBHOOK_EVENTS);
const CHAT_REASONS = new Set<unknown>(CHAT_EVENT_REASONS);

/**
 * The reason of a job, or undefined for no reason and for a reason that this Worker does not know. So a
 * job from a later Worker, after a rollback, is not a job that is not valid: it sends as a job with no reason.
 */
function knownReason(reason: string | undefined): ChatEventReason | undefined {
	return CHAT_REASONS.has(reason) ? (reason as ChatEventReason) : undefined;
}
const DRIVE_EVENTS = new Set<string>(DRIVE_WEBHOOK_EVENTS);
const CALENDAR_EVENTS = new Set<string>(CALENDAR_WEBHOOK_EVENTS);

function nullableString(value: unknown): boolean {
	return value === null || typeof value === "string";
}

/** True when a calendar job has the facts of `CalendarChangeFacts` in the right form. */
function validCalendarJob(job: Record<string, unknown>): boolean {
	const attempt = job.attempt;
	return (
		typeof job.calendarId === "string" &&
		typeof job.eventType === "string" &&
		CALENDAR_EVENTS.has(job.eventType) &&
		typeof job.calendarEventId === "string" &&
		nullableString(job.occurrenceId) &&
		typeof job.revision === "number" &&
		Number.isSafeInteger(job.revision) &&
		nullableString(job.actorId) &&
		typeof job.cursor === "string" &&
		(job.kind === "calendar_event" ||
			(typeof job.webhookId === "string" &&
				(attempt === undefined || (typeof attempt === "number" && Number.isInteger(attempt) && attempt >= 1))))
	);
}

/** True when the facts of a chat job are absent or have the right form. */
function validChatFacts(job: Record<string, unknown>): boolean {
	return (
		(job.authorId === undefined || typeof job.authorId === "string") &&
		(job.version === undefined || (typeof job.version === "number" && Number.isSafeInteger(job.version)))
	);
}

type DeliveryCheck =
	/**
	 * `chatText`: the credential of the endpoint and the credential of the subscription can read the messages
	 * of the target, so a chat POST has the text.
	 */
	| { action: "deliver"; creator: PrincipalRecord; chatText: boolean }
	| { action: "skip" }
	| { action: "disable_endpoint"; reason: EndpointDisabledReason }
	| { action: "disable_subscription"; reason: SubscriptionDisabledReason };

function isWebhookJob(body: unknown): body is WebhookJob {
	if (typeof body !== "object" || body === null) return false;
	const job = body as Record<string, unknown>;
	if (
		job.v !== 1 ||
		typeof job.eventId !== "string" ||
		typeof job.occurredAt !== "number" ||
		!Number.isFinite(job.occurredAt)
	) {
		return false;
	}
	if (job.kind === "calendar_event" || job.kind === "calendar_delivery") return validCalendarJob(job);
	if (job.kind === "drive_event" || job.kind === "drive_delivery") {
		const attempt = job.attempt;
		const validAttempt =
			job.kind === "drive_event" ||
			attempt === undefined ||
			(typeof attempt === "number" && Number.isInteger(attempt) && attempt >= 1);
		const sequenceOk =
			job.kind !== "drive_event" ||
			(typeof job.subscriptionSequence === "number" &&
				Number.isSafeInteger(job.subscriptionSequence) &&
				job.subscriptionSequence >= 0);
		return (
			sequenceOk &&
			validAttempt &&
			typeof job.spaceId === "string" &&
			typeof job.itemId === "string" &&
			typeof job.eventType === "string" &&
			DRIVE_EVENTS.has(job.eventType) &&
			(job.kind === "drive_event" || typeof job.webhookId === "string")
		);
	}
	if (job.kind === "chat_event") {
		return (
			typeof job.roomId === "string" &&
			typeof job.subscriptionSequence === "number" &&
			Number.isSafeInteger(job.subscriptionSequence) &&
			job.subscriptionSequence >= 0 &&
			(job.eventType === undefined || (typeof job.eventType === "string" && CHAT_EVENTS.has(job.eventType))) &&
			(job.messageId === undefined || typeof job.messageId === "string") &&
			validChatFacts(job) &&
			Array.isArray(job.recipients) &&
			job.recipients.length <= CHAT_LIMITS.membersPerRoom &&
			job.recipients.every(
				(recipient: unknown) =>
					typeof recipient === "object" &&
					recipient !== null &&
					"id" in recipient &&
					typeof recipient.id === "string" &&
					"membershipId" in recipient &&
					typeof recipient.membershipId === "string" &&
					recipient.membershipId.length > 0 &&
					(!("reason" in recipient) || typeof recipient.reason === "string"),
			)
		);
	}
	if (typeof job.mailboxId !== "string") return false;
	if (job.kind === "event") return true;
	const draftEvent = typeof job.eventType === "string" && isMailDraftEvent(job.eventType);
	if (job.kind === "mail_draft_event") return draftEvent && typeof job.agentId === "string";
	const attempt = job.attempt;
	const validAttempt =
		attempt === undefined || (typeof attempt === "number" && Number.isInteger(attempt) && attempt >= 1);
	return (
		typeof job.webhookId === "string" &&
		validAttempt &&
		(job.kind === "delivery" ||
			(job.kind === "mail_draft_delivery" && draftEvent && typeof job.draftMailboxId === "string") ||
			(job.kind === "chat_delivery" &&
				typeof job.roomId === "string" &&
				typeof job.membershipId === "string" &&
				job.membershipId.length > 0 &&
				(job.eventType === undefined || (typeof job.eventType === "string" && CHAT_EVENTS.has(job.eventType))) &&
				(job.messageId === undefined || typeof job.messageId === "string") &&
				(job.reason === undefined || typeof job.reason === "string") &&
				validChatFacts(job)))
	);
}

/**
 * The consumer of `soldock-webhooks`. An event job becomes one delivery job for each active subscription.
 * A delivery job checks access again and sends one signed POST. A failed POST puts a new job with the next
 * attempt on the queue, with a delay. Jobs run in parallel, so one slow receiver does not hold the others.
 */
export async function handleWebhookBatch(batch: MessageBatch<unknown>, env: Env): Promise<void> {
	const db = env.DIRECTORY;
	let pending: number | null | undefined;
	let policy = FALLBACK_POLICY;
	// The settings of the delivery log come in the same D1 batch as the count of the legacy rows: one read for each
	// queue batch, and none for each POST. A failed read of the settings never stops a delivery or starts a capture.
	try {
		const [count, settings] = await db.batch([unmigratedCount(db), logSettingsStatement(db)]);
		pending = (count?.results[0] as { n?: number } | undefined)?.n;
		policy = toLogPolicy((settings?.results[0] as Parameters<typeof toLogPolicy>[0] | undefined) ?? null, Date.now());
	} catch (error) {
		log("warn", "webhook delivery log: the settings did not read; the default applies", {
			error: error instanceof Error ? error.message : String(error),
		});
		pending = await unmigratedCount(db).first<number>("n");
	}
	if (pending) await adoptLegacyWebhooks(db);
	await Promise.all(batch.messages.map((message) => handleJob(message, env, policy)));
}

async function handleJob(message: Message<unknown>, env: Env, policy: LogPolicy): Promise<void> {
	const job = message.body;
	try {
		if (!isWebhookJob(job)) {
			log("error", "webhook job is not valid; sent to the dead-letter queue", { id: message.id });
			await env.WEBHOOKS_DLQ.send(job);
		} else if (job.kind === "chat_event") {
			await fanOutChat(env, job);
		} else if (job.kind === "drive_event") {
			await fanOutDrive(env, job);
		} else if (job.kind === "calendar_event") {
			await fanOutCalendar(env, job);
		} else if (job.kind === "event") {
			await fanOut(env, job);
		} else if (job.kind === "mail_draft_event") {
			await fanOutMailDraft(env, job);
		} else {
			await deliver(env, job, policy);
		}
		message.ack();
	} catch (error) {
		log("warn", "webhook job failed; retrying", {
			id: message.id,
			attempts: message.attempts,
			error: error instanceof Error ? error.message : String(error),
		});
		message.retry({ delaySeconds: INTERNAL_RETRY_S });
	}
}

/** Sends one delivery job for each active mail subscription of the mailbox. */
async function fanOut(env: Env, job: WebhookEventJob): Promise<void> {
	const rows = await activeSubscriptions(env.DIRECTORY, WEBHOOK_EVENT_TYPE, job.mailboxId);
	if (rows.length === 0) return;
	await env.WEBHOOKS.sendBatch(
		rows.map((row) => ({
			body: {
				v: 1,
				kind: "delivery",
				webhookId: row.id,
				mailboxId: job.mailboxId,
				eventId: job.eventId,
				occurredAt: job.occurredAt,
			} satisfies WebhookDeliveryJob,
		})),
	);
}

/**
 * Sends one delivery job for each active subscription of the draft event: the subscriptions for the mailbox
 * of the agent that wrote the draft, and the subscriptions for the team mailbox that holds it.
 */
async function fanOutMailDraft(env: Env, job: MailDraftEventJob): Promise<void> {
	const targets = new Set([job.agentId, ...(isTeamMailboxId(job.mailboxId) ? [job.mailboxId] : [])]);
	const jobs: MailDraftDeliveryJob[] = [];
	for (const target of targets) {
		for (const row of await activeSubscriptions(env.DIRECTORY, job.eventType, target)) {
			jobs.push({
				v: 1,
				kind: "mail_draft_delivery",
				webhookId: row.id,
				mailboxId: target,
				draftMailboxId: job.mailboxId,
				eventType: job.eventType,
				eventId: job.eventId,
				occurredAt: job.occurredAt,
			});
		}
	}
	for (let offset = 0; offset < jobs.length; offset += 100) {
		await env.WEBHOOKS.sendBatch(jobs.slice(offset, offset + 100).map((body) => ({ body })));
	}
}

/** A chat subscription of one recipient, as the fan-out reads it. */
interface ChatFanOutRow {
	id: string;
	target_id: string;
	chat_filter: ChatWebhookFilter;
	room_id: string | null;
	credential_kind: string;
	credential_id: string | null;
}

/**
 * The subscriptions that get one chat event, from the active subscriptions of its recipients in the
 * sequence of their creation. `reasonOf` gives the reason of a target.
 *
 * - A subscription without a room, or with the room of the event, gets the event when its filter lets it
 *   pass. `addressed` lets pass only an event whose reason is not `room`.
 * - A mention of the target must not depend on the room that a client named. So a credential that has no
 *   such subscription gets an event with the reason `mention` at its first subscription for a different
 *   room. One credential gets one POST, because each POST can start a turn of a model.
 * - One event makes at most `WEBHOOK_LIMITS.perTarget` jobs for one target.
 */
function chatReceivers(
	rows: readonly ChatFanOutRow[],
	roomId: string,
	reasonOf: (targetId: string) => ChatEventReason | undefined,
): ChatFanOutRow[] {
	const chosen: ChatFanOutRow[] = [];
	const count = new Map<string, number>();
	const elsewhere = new Map<string, ChatFanOutRow>();
	const served = new Set<string>();
	for (const row of rows) {
		const reason = reasonOf(row.target_id);
		const addressed = reason !== undefined && reason !== "room";
		const credential = `${row.target_id} ${row.credential_kind} ${row.credential_id}`;
		if (row.room_id === null || row.room_id === roomId) {
			if (row.chat_filter === "addressed" && !addressed) continue;
			chosen.push(row);
			served.add(credential);
			count.set(row.target_id, (count.get(row.target_id) ?? 0) + 1);
		} else if (reason === "mention" && !elsewhere.has(credential)) {
			elsewhere.set(credential, row);
		}
	}
	for (const [credential, row] of elsewhere) {
		const jobs = count.get(row.target_id) ?? 0;
		if (served.has(credential) || jobs >= WEBHOOK_LIMITS.perTarget) continue;
		chosen.push(row);
		count.set(row.target_id, jobs + 1);
	}
	return chosen;
}

/**
 * One page stays within the D1 bind limit and the queue batch limit. An expired subscription gets nothing.
 * `chatReceivers` selects the subscriptions: a message that is not for the target makes no delivery job
 * and no POST for a subscription with the filter `addressed`, and a mention of the target also goes to a
 * credential that has only subscriptions for other rooms.
 */
async function fanOutChat(env: Env, job: ChatWebhookEventJob): Promise<void> {
	const eventType = job.eventType ?? "chat.message.created";
	if (!CHAT_EVENTS.has(eventType)) return;
	const now = new Date().toISOString();
	for (let start = 0; start < job.recipients.length; start += 88) {
		const recipients = job.recipients.slice(start, start + 88);
		const members = new Map(recipients.map((member) => [member.id, member]));
		const { results } = await env.DIRECTORY.prepare(
			`SELECT s.id, s.target_id, s.chat_filter, s.room_id, s.credential_kind, s.credential_id
			FROM webhook_subscriptions s JOIN webhook_endpoints e ON e.id = s.endpoint_id
			WHERE s.status = 'active' AND e.status = 'active' AND s.domain = 'chat' AND s.event_type = '${eventType}'
			AND s.sequence <= ? AND (s.expires_at IS NULL OR s.expires_at > ?)
			AND s.target_id IN (${recipients.map(() => "?").join(",")}) ORDER BY s.sequence`,
		)
			.bind(job.subscriptionSequence, now, ...recipients.map((member) => member.id))
			.all<ChatFanOutRow>();
		const reasonOf = (targetId: string) => knownReason(members.get(targetId)?.reason);
		const jobs = chatReceivers(results, job.roomId, reasonOf).flatMap((row): ChatWebhookDeliveryJob[] => {
			const member = members.get(row.target_id);
			if (!member) return [];
			const reason = reasonOf(row.target_id);
			return [
				{
					v: 1,
					kind: "chat_delivery",
					webhookId: row.id,
					mailboxId: row.target_id,
					eventId: job.eventId,
					occurredAt: job.occurredAt,
					roomId: job.roomId,
					membershipId: member.membershipId,
					eventType,
					messageId: job.messageId ?? job.eventId,
					...(job.parentId === undefined ? {} : { parentId: job.parentId }),
					...(reason === undefined ? {} : { reason }),
					...(job.authorId === undefined ? {} : { authorId: job.authorId }),
					...(job.version === undefined ? {} : { version: job.version }),
				},
			];
		});
		for (let offset = 0; offset < jobs.length; offset += 100) {
			await env.WEBHOOKS.sendBatch(jobs.slice(offset, offset + 100).map((body) => ({ body })));
		}
	}
}

async function fanOutDrive(env: Env, job: DriveWebhookEventJob): Promise<void> {
	const rows = await activeSubscriptions(env.DIRECTORY, job.eventType, job.spaceId);
	const allowed = job.memberIds === undefined ? null : new Set(job.memberIds);
	const chosen = (allowed === null ? rows : rows.filter((row) => allowed.has(row.created_by))).filter(
		(row) => row.sequence <= job.subscriptionSequence,
	);
	if (chosen.length === 0) return;
	await env.WEBHOOKS.sendBatch(
		chosen.map((row) => ({
			body: {
				v: 1,
				kind: "drive_delivery",
				webhookId: row.id,
				spaceId: job.spaceId,
				eventType: job.eventType,
				eventId: job.eventId,
				itemId: job.itemId,
				occurredAt: job.occurredAt,
				...(job.memberIds !== undefined ? { memberIds: job.memberIds } : {}),
			} satisfies DriveWebhookDeliveryJob,
		})),
	);
}

/**
 * Sends one delivery job for each active subscription of the event for the calendar. A subscription from
 * after the change gets nothing: it starts from now, and `calendar.list_changes` gives the changes before it.
 */
async function fanOutCalendar(env: Env, job: CalendarWebhookEventJob): Promise<void> {
	const rows = (await activeSubscriptions(env.DIRECTORY, job.eventType, job.calendarId)).filter(
		(row) => Date.parse(row.created_at) <= job.occurredAt,
	);
	const { v: _v, kind: _kind, ...facts } = job;
	for (let offset = 0; offset < rows.length; offset += 100) {
		await env.WEBHOOKS.sendBatch(
			rows.slice(offset, offset + 100).map((row) => ({
				body: { v: 1, kind: "calendar_delivery", webhookId: row.id, ...facts } satisfies CalendarWebhookDeliveryJob,
			})),
		);
	}
}

function sameCredential(endpoint: EndpointRow, subscription: SubscriptionRow): boolean {
	return (
		endpoint.credential_kind === subscription.credential_kind && endpoint.credential_id === subscription.credential_id
	);
}

function holdsEach(held: readonly string[], needed: readonly string[]): boolean {
	return needed.every((scope) => held.includes(scope));
}

/**
 * The access of the creator now. A lost target stops that subscription. A dead credential stops the endpoint.
 */
async function checkDelivery(
	db: D1Database,
	endpoint: EndpointRow,
	subscription: SubscriptionRow,
	memberIds: string[] | undefined,
): Promise<DeliveryCheck> {
	const endpointState = await credentialState(db, {
		principalId: endpoint.created_by,
		kind: endpoint.credential_kind,
		id: endpoint.credential_id,
	});
	if (endpointState.state === "ended") return { action: "disable_endpoint", reason: "credential_revoked" };
	if (endpointState.state === "archived") return { action: "skip" };
	const subscriptionState = sameCredential(endpoint, subscription)
		? endpointState
		: await credentialState(db, {
				principalId: endpoint.created_by,
				kind: subscription.credential_kind,
				id: subscription.credential_id,
			});
	if (subscriptionState.state === "ended") return { action: "disable_subscription", reason: "credential_revoked" };
	if (subscriptionState.state === "archived") return { action: "skip" };
	const creator = endpointState.principal;
	// The endpoint credential chose the URL that gets the text. The subscription credential chose the events.
	// So each of the two must hold the scopes of a read.
	const bothHold = (scopes: readonly string[]) =>
		holdsEach(endpointState.scopes, scopes) && holdsEach(subscriptionState.scopes, scopes);
	// A person gets chat text only with credentials that can read the messages: chat.webhooks does not
	// include chat.read. For an agent, the room checks the membership, and the membership decides a read.
	let chatText = creator.kind === "agent" || bothHold(["chat.read"]);
	const target = subscription.target_id;
	// The scopes of an agent can change after it made the subscription. A delivery needs the scope that a new
	// subscription needs now: the webhook scope of the domain.
	if (creator.kind === "agent" && !creator.agent_scopes.includes(webhookScope(subscription.domain))) {
		return { action: "disable_subscription", reason: "access_lost" };
	}
	if (subscription.domain === "calendar") {
		// A calendar is for its owner only: no sponsor, delegate, owner or admin, and no free/busy access, gets
		// its changes. An agent also needs calendar.read, as a read of the event does.
		if (target !== creator.id || (creator.kind === "agent" && !creator.agent_scopes.includes("calendar.read"))) {
			return { action: "disable_subscription", reason: "access_lost" };
		}
	} else if (memberIds !== undefined) {
		if (!memberIds.includes(creator.id)) return { action: "disable_subscription", reason: "access_lost" };
	} else if (subscription.domain === "drive" && target.startsWith("drv_")) {
		// A shared drive event stores its members. The directory index can be behind, so a job with no list sends nothing.
		return { action: "skip" };
	} else if (target !== creator.id) {
		if (subscription.domain === "mail" && isTeamMailboxId(target)) {
			// The same rules as for a new subscription: mail.read, and a membership for the events of a draft.
			const scopes = await teamMailboxScopes(db, target, creator.id);
			const drafts = isMailDraftEvent(subscription.event_type);
			if (!scopes?.includes("mail.read") || (drafts && !(await isTeamMailboxMember(db, target, creator.id)))) {
				return { action: "disable_subscription", reason: "access_lost" };
			}
		} else {
			const agent = await getPrincipal(db, target);
			if (agent?.kind !== "agent" || agent.service || creator.kind !== "human" || agent.sponsor_id !== creator.id) {
				return { action: "disable_subscription", reason: "access_lost" };
			}
			if (agent.archived_at !== null) return { action: "skip" };
			// The sponsor gets the text of the rooms of its agent only with credentials that can make a token of the
			// agent, and thus read the rooms. `account.create_api_key` needs `account.keys` and each scope of the agent.
			chatText = bothHold(["account.keys", ...agent.agent_scopes]);
		}
	}
	if (!outboundHostAllowed(creator, endpoint.url)) return { action: "disable_endpoint", reason: "policy_denied" };
	return { action: "deliver", creator, chatText };
}

function targetOf(job: DeliveryJob): string {
	if (job.kind === "calendar_delivery") return job.calendarId;
	return job.kind === "drive_delivery" ? job.spaceId : job.mailboxId;
}

/**
 * Sends one event to one subscription. A subscription or an endpoint that was deleted or disabled gets
 * nothing. For mail, a new event joins a retry that already waits, so a receiver that is down gets one
 * chain of attempts.
 */
async function deliver(env: Env, job: DeliveryJob, policy: LogPolicy): Promise<void> {
	const db = env.DIRECTORY;
	const attempt = job.attempt ?? 1;
	const pair = await getDelivery(db, job.webhookId);
	if (!pair) return;
	if (pair.subscription.status !== "active" || pair.endpoint.status !== "active") return;
	if (pair.subscription.target_id !== targetOf(job)) return;
	// A retry can run after the end of the subscription.
	if (isExpired(pair.subscription, Date.now())) return;
	// The id of a subscription of MCP Events is the same after an unsubscribe and a new subscribe. A job
	// from before the new subscription must not go to it: these events have no replay.
	if (pair.endpoint.protocol === "mcp_events" && job.occurredAt < Date.parse(pair.subscription.created_at)) return;
	if (job.kind === "delivery" && attempt === 1 && joinsWaitingRetry(pair.subscription, job.eventId, Date.now())) return;
	const memberIds = job.kind === "drive_delivery" ? job.memberIds : undefined;
	const check = await checkDelivery(db, pair.endpoint, pair.subscription, memberIds);
	if (check.action === "skip") return;
	if (check.action === "disable_endpoint") {
		await disableEndpoint(db, pair.endpoint, check.reason);
		return;
	}
	if (check.action === "disable_subscription") {
		await disableSubscription(db, pair.subscription, check.reason);
		return;
	}
	let content: ChatEventContent | null = null;
	if (job.kind === "chat_delivery") {
		// The target can change its notification level while a delivery waits for a retry.
		const target = pair.subscription.target_id;
		const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(target));
		if (
			!(await principal.chatNotificationAllowed(job.roomId, knownReason(job.reason), job.occurredAt, job.membershipId))
		)
			return;
		const room = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(job.roomId));
		const messageId = job.messageId ?? job.eventId;
		const eventType = job.eventType ?? "chat.message.created";
		// The room reads the text now, in the same step as its checks, so a deleted message never goes out.
		// The job and its retry keep only ids: each attempt reads the room again.
		const delivery = await room.chatEventDelivery(target, messageId, job.membershipId, eventType);
		if (!delivery) return;
		if (check.chatText) content = delivery.content;
	}
	// The payload of a draft event stays in the mailbox that holds the draft. A change that the mailbox does
	// not have sends nothing.
	let draft: MailDraftPayload | null = null;
	if (job.kind === "mail_draft_delivery") {
		draft = await env.MAILBOX.get(env.MAILBOX.idFromName(job.draftMailboxId)).draftEventPayload(job.eventId);
		if (draft === null) return;
	}
	// The clock of this job decides, so a capture that ends during the batch stops at its end.
	const keep = capturesBodies(policy, pair.endpoint, pair.subscription, Date.now());
	const outcome = await post(env, pair.endpoint, pair.subscription, job, keep, content, draft);
	const result = outcome.result;
	const delay = RETRY_DELAYS_S[attempt - 1];
	// MCP Events: a receiver that answers 413 refuses this event for good, so a retry has no use. A retry
	// also cannot open a sealed secret that did not open.
	const refused = (pair.endpoint.protocol === "mcp_events" && result === "http_413") || result === SECRET_UNREADABLE;
	const retry =
		result !== "ok" && result !== "gone" && !refused && attempt < WEBHOOK_LIMITS.attempts && delay !== undefined;
	const status: WebhookDeliveryStatus = result === "ok" ? "delivered" : retry ? "retrying" : "failed";
	// The log row comes first. It never throws, so a log failure cannot send the POST again. Off writes no row.
	if (policy.retentionDays > 0)
		await insertDelivery(db, pair.endpoint, pair.subscription, attempt, status, outcome, keep);
	if (result === "ok") {
		await recordDelivery(db, pair.subscription);
		return;
	}
	if (result === "gone") {
		await disableEndpoint(db, pair.endpoint, "gone");
		return;
	}
	if (retry && delay !== undefined) {
		await env.WEBHOOKS.send({ ...job, attempt: attempt + 1 } satisfies DeliveryJob, { delaySeconds: delay });
		await recordFailedAttempt(
			db,
			pair.subscription,
			job.eventId,
			result,
			new Date(Date.now() + delay * 1000 + RETRY_GRACE_MS),
			job.kind === "delivery",
		);
		return;
	}
	await recordFailedEvent(db, pair.endpoint, pair.subscription, `${job.eventId}_${pair.subscription.id}`, result);
}

/** The body of a mail POST. It holds no mail content. The shape matches the previous Worker. */
export function webhookBody(row: { id: string; mailbox_id: string }, occurredAt: number): string {
	return JSON.stringify({
		type: WEBHOOK_EVENT_TYPE,
		timestamp: new Date(occurredAt).toISOString(),
		data: {
			webhook_id: row.id,
			mailbox_id: row.mailbox_id,
			uri: expandTemplate(resources["mail.inbox"].uriTemplate, { mailbox_id: row.mailbox_id }),
		},
	});
}

/**
 * The body of a POST of a draft event. It tells the outcome of one pending draft: the decision, who decided,
 * the recipients and the subject. It has no body of the mail and no attachment.
 */
function mailDraftBody(subscription: SubscriptionRow, job: MailDraftDeliveryJob, draft: MailDraftPayload): string {
	return JSON.stringify({
		type: job.eventType,
		timestamp: new Date(job.occurredAt).toISOString(),
		data: { webhook_id: subscription.id, ...draft },
	});
}

/**
 * The fields of a chat event that a POST of each form has: ids, the reason, the author, the version and,
 * when `content` is not null, the plain text of the message and its untrusted mark. The text is the text at
 * the time of the POST. A receiver reads the message for files, cards and the formatted body.
 */
function chatData(
	job: ChatWebhookDeliveryJob,
	content: ChatEventContent | null,
): Record<string, string | number | boolean> {
	const reason = knownReason(job.reason);
	return {
		room_id: job.roomId,
		message_id: job.messageId ?? job.eventId,
		// A reply in a thread: read it with chat.list_replies of the parent.
		...(job.parentId === undefined ? {} : { parent_id: job.parentId }),
		...(reason === undefined ? {} : { reason }),
		...(job.authorId === undefined ? {} : { author_id: job.authorId }),
		...(job.version === undefined ? {} : { version: job.version }),
		...(content === null ? {} : { text: content.text, untrusted: content.untrusted }),
		uri: expandTemplate(resources["chat.room"].uriTemplate, { room_id: job.roomId }),
	};
}

function chatBody(
	subscription: SubscriptionRow,
	job: ChatWebhookDeliveryJob,
	content: ChatEventContent | null,
): string {
	return JSON.stringify({
		type: job.eventType ?? "chat.message.created",
		timestamp: new Date(job.occurredAt).toISOString(),
		data: { webhook_id: subscription.id, principal_id: subscription.target_id, ...chatData(job, content) },
	});
}

/** The ids of a calendar change, as the payload of `calendar.*` events gives them. No title, time or answer. */
function calendarData(job: CalendarWebhookDeliveryJob): Record<string, string | number | null> {
	return {
		calendar_id: job.calendarId,
		event_id: job.calendarEventId,
		change_id: job.eventId,
		occurrence_id: job.occurrenceId,
		revision: job.revision,
		actor_id: job.actorId,
		cursor: job.cursor,
	};
}

function calendarBody(subscription: SubscriptionRow, job: CalendarWebhookDeliveryJob): string {
	return JSON.stringify({
		type: job.eventType,
		timestamp: new Date(job.occurredAt).toISOString(),
		data: { webhook_id: subscription.id, ...calendarData(job) },
	});
}

function driveBody(subscription: SubscriptionRow, job: DriveWebhookDeliveryJob): string {
	const itemEvent = job.eventType.startsWith("drive.item.");
	const data: Record<string, string> = {
		webhook_id: subscription.id,
		space_id: job.spaceId,
		uri: itemEvent
			? expandTemplate(resources["drive.item"].uriTemplate, { space_id: job.spaceId, item_id: job.itemId })
			: expandTemplate(resources["drive.space"].uriTemplate, { drive_id: job.spaceId }),
	};
	if (itemEvent) data.item_id = job.itemId;
	return JSON.stringify({
		type: job.eventType,
		timestamp: new Date(job.occurredAt).toISOString(),
		data,
	});
}

/**
 * The body of a POST of MCP Events. `data` has the fields of the payload schema of the event. It has
 * ids, a URI and, for Chat, the facts of `chatData`, with the message text when the receiver can read it.
 * It has no mail and no file content. A draft event has the outcome of the draft, with its recipients and its
 * subject.
 */
function eventBody(
	subscription: SubscriptionRow,
	job: DeliveryJob,
	id: string,
	content: ChatEventContent | null,
	draft: MailDraftPayload | null,
): string {
	let data: Record<string, unknown>;
	if (job.kind === "calendar_delivery") {
		data = calendarData(job);
	} else if (job.kind === "mail_draft_delivery") {
		data = { ...draft };
	} else if (job.kind === "delivery") {
		data = {
			mailbox_id: job.mailboxId,
			uri: expandTemplate(resources["mail.inbox"].uriTemplate, { mailbox_id: job.mailboxId }),
		};
	} else if (job.kind === "chat_delivery") {
		data = chatData(job, content);
	} else if (job.eventType.startsWith("drive.item.")) {
		data = {
			space_id: job.spaceId,
			item_id: job.itemId,
			uri: expandTemplate(resources["drive.item"].uriTemplate, { space_id: job.spaceId, item_id: job.itemId }),
		};
	} else {
		data = {
			space_id: job.spaceId,
			uri: expandTemplate(resources["drive.space"].uriTemplate, { drive_id: job.spaceId }),
		};
	}
	return JSON.stringify({
		eventId: id,
		name: subscription.event_type,
		timestamp: new Date(job.occurredAt).toISOString(),
		data,
		// These events have no replay.
		cursor: null,
	});
}

function bodyOf(
	endpoint: EndpointRow,
	subscription: SubscriptionRow,
	job: DeliveryJob,
	id: string,
	content: ChatEventContent | null,
	draft: MailDraftPayload | null,
): string {
	if (endpoint.protocol === "mcp_events") return eventBody(subscription, job, id, content, draft);
	if (job.kind === "delivery") return webhookBody({ id: subscription.id, mailbox_id: job.mailboxId }, job.occurredAt);
	if (job.kind === "mail_draft_delivery") {
		if (draft === null) throw new Error("a draft event has no payload");
		return mailDraftBody(subscription, job, draft);
	}
	if (job.kind === "chat_delivery") return chatBody(subscription, job, content);
	if (job.kind === "calendar_delivery") return calendarBody(subscription, job);
	return driveBody(subscription, job);
}

/**
 * The `webhook-signature` header of Standard Webhooks: `v1,` and the base64 of the HMAC-SHA256 of
 * `<id>.<timestamp>.<body>`. The key is the bytes of the base64 after `whsec_`.
 */
export async function webhookSignature(secret: string, id: string, timestamp: string, body: string): Promise<string> {
	const key = base64ToBytes(secret.slice(SECRET_PREFIX.length));
	return `v1,${bytesToBase64(await hmacSha256(key, `${id}.${timestamp}.${body}`))}`;
}

/**
 * One `v1=` value of the scheme `stripe`: the hex of the HMAC-SHA256 of `<timestamp>.<body>`. The key is the
 * full text of the secret, with `whsec_`, as Stripe uses its secret.
 */
async function stripeSignature(secret: string, timestamp: string, body: string): Promise<string> {
	const mac = await hmacSha256(new TextEncoder().encode(secret), `${timestamp}.${body}`);
	return `v1=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The plaintext of the sealed values of an endpoint. */
interface EndpointSecrets {
	secret: string;
	/** The secret that a refresh replaced, only while its signature is still necessary. */
	previousSecret: string | null;
	authKey: string | null;
	headerValue: string | null;
}

/**
 * Opens the values that a POST needs. Null when the secret, the auth key or the header value does not open:
 * a POST without one of them is not the POST that the receiver expects. A previous secret that does not
 * open only loses its signature.
 */
async function openEndpointSecrets(env: Env, endpoint: EndpointRow): Promise<EndpointSecrets | null> {
	const secret = await openSecret(env, endpointSlot("secret", endpoint.id), endpoint.secret);
	if (!secret.ok) return null;
	const authKey = await openSecretOrNull(env, endpointSlot("authKey", endpoint.id), endpoint.auth_key);
	if (endpoint.auth_key !== null && authKey === null) return null;
	const headerValue = await openSecretOrNull(env, endpointSlot("headerValue", endpoint.id), endpoint.header_value);
	if (endpoint.header_value !== null && headerValue === null) return null;
	const overlap =
		endpoint.previous_secret !== null &&
		endpoint.previous_secret_until !== null &&
		Date.parse(endpoint.previous_secret_until) > Date.now();
	const previousSecret = overlap
		? await openSecretOrNull(env, endpointSlot("secret", endpoint.id), endpoint.previous_secret)
		: null;
	return { secret: secret.value, previousSecret, authKey, headerValue };
}

/**
 * The headers of a POST. The custom header and the auth key come first, so the headers that Asterra sets
 * always win. A POST of MCP Events names its subscription. After a refresh with a new secret, it has the
 * signature of the old secret too, for a short time. `webhook-signature` has the form of the signature
 * scheme of the endpoint (`WEBHOOK_SIGNATURE_SCHEMES`). The other headers are the same for each scheme.
 */
async function postHeaders(
	endpoint: EndpointRow,
	secrets: EndpointSecrets,
	subscriptionId: string,
	id: string,
	timestamp: string,
	body: string,
): Promise<Headers> {
	const headers = new Headers();
	if (endpoint.header_name !== null && secrets.headerValue !== null) {
		headers.set(endpoint.header_name, secrets.headerValue);
	}
	if (secrets.authKey !== null) headers.set("authorization", `Bearer ${secrets.authKey}`);
	headers.set("content-type", "application/json");
	headers.set("user-agent", "Asterra-Webhooks/1");
	headers.set("webhook-id", id);
	headers.set("webhook-timestamp", timestamp);
	const signing = secrets.previousSecret === null ? [secrets.secret] : [secrets.secret, secrets.previousSecret];
	if (endpoint.signature_scheme === "stripe") {
		const signatures = await Promise.all(signing.map((secret) => stripeSignature(secret, timestamp, body)));
		headers.set("webhook-signature", [`t=${timestamp}`, ...signatures].join(","));
	} else {
		const signatures = await Promise.all(signing.map((secret) => webhookSignature(secret, id, timestamp, body)));
		headers.set("webhook-signature", signatures.join(" "));
	}
	if (endpoint.protocol === "mcp_events") headers.set("x-mcp-subscription-id", subscriptionId);
	return headers;
}

/** True for a character that the log must not show: it can hide text or change the direction of the text. */
function unsafeChar(char: string): boolean {
	const code = char.codePointAt(0) ?? 0;
	if (code < 0x20) return char !== "\t" && char !== "\n" && char !== "\r";
	// DEL, the C1 controls and the bidi controls.
	return (code >= 0x7f && code <= 0x9f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

/**
 * Reads the start of a response body: at most `maxBytes`, in at most `ms`. It never throws. `truncated` is true
 * when the body was longer. `stopped` is true when the read stopped at the time limit or with an error. The
 * stream is always cancelled at the end, so the connection does not wait for the rest.
 */
async function readStart(
	response: Response,
	maxBytes: number,
	ms: number,
): Promise<{ text: string; truncated: boolean; stopped: boolean }> {
	const reader = response.body?.getReader();
	if (!reader) return { text: "", truncated: false, stopped: false };
	const bytes = new Uint8Array(maxBytes);
	let size = 0;
	let truncated = false;
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = new Promise<"stop">((resolve) => {
		timer = setTimeout(() => resolve("stop"), ms);
	});
	try {
		for (;;) {
			const next = await Promise.race([reader.read(), stop]);
			if (next === "stop") {
				stopped = true;
				break;
			}
			if (next.done) break;
			const room = maxBytes - size;
			if (next.value.byteLength > room) {
				bytes.set(next.value.subarray(0, room), size);
				size = maxBytes;
				truncated = true;
				break;
			}
			bytes.set(next.value, size);
			size += next.value.byteLength;
		}
	} catch {
		stopped = true;
	} finally {
		clearTimeout(timer);
		reader.cancel().catch(() => {});
	}
	// An unsafe character shows as U+FFFD, so the log stays plain text.
	const text = Array.from(new TextDecoder().decode(bytes.subarray(0, size)), (char) =>
		unsafeChar(char) ? "�" : char,
	).join("");
	return { text, truncated, stopped };
}

const REDACTED = "[redacted]";
/** A value shorter than this is redacted only as a whole token, so a short key does not hide parts of words. */
const REDACT_ANYWHERE_LENGTH = 8;
/** The shortest start of a secret that is redacted at the end of a body that stopped. */
const REDACT_PREFIX_LENGTH = 4;
const encoder = new TextEncoder();

/**
 * The texts that a response body must not show, longest first, so a long value wins against a value that is a
 * part of it. They are the given values and their forms in a JSON string, where `/` can be `\/`. `signature` is
 * the `webhook-signature` header: each of its parts is a text, but not a timestamp (`t=`) or a version name.
 */
function redactionTexts(values: readonly (string | null)[], signature: string | null): string[] {
	const texts = new Set<string>();
	const add = (value: string | null | undefined) => {
		if (!value) return;
		const json = JSON.stringify(value).slice(1, -1);
		for (const form of [value, json, value.replaceAll("/", "\\/"), json.replaceAll("/", "\\/")]) texts.add(form);
	};
	for (const value of values) add(value);
	add(signature);
	for (const part of signature?.split(" ") ?? []) {
		add(part);
		for (const item of part.split(",")) {
			if (item.startsWith("t=") || /^v\d+$/.test(item)) continue;
			add(item);
			add(/^v\d+=(.+)$/.exec(item)?.[1]);
		}
	}
	return [...texts].sort((a, b) => b.length - a.length);
}

/**
 * The query string of the endpoint URL and each value in it, as sent and decoded. The log shows the URL without its
 * query string, because a receiver can put a credential there. So a receiver that echoes the URL must not show it.
 */
function queryTexts(url: string): string[] {
	const query = url.indexOf("?") === -1 ? "" : (url.slice(url.indexOf("?") + 1).split("#")[0] ?? "");
	if (query === "") return [];
	const texts = [query];
	for (const pair of query.split("&")) {
		const value = pair.slice(pair.indexOf("=") + 1);
		if (pair.indexOf("=") === -1 || value === "") continue;
		texts.push(value);
		try {
			texts.push(decodeURIComponent(value.replaceAll("+", " ")));
		} catch {
			// A value that does not decode has only the form as sent.
		}
	}
	return texts;
}

/** The start of a text: at most `maxBytes` of UTF-8, with no part of a character at the end. */
function cutToBytes(text: string, maxBytes: number): string {
	const bytes = encoder.encode(text);
	if (bytes.byteLength <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
	return new TextDecoder().decode(bytes.subarray(0, end));
}

/**
 * Replaces each secret of the endpoint in a response body with `[redacted]`, and keeps the start of the result.
 * A receiver can echo the request headers, and the log must never show a stored secret, or a part of one.
 *
 * - `text` is longer than `maxBytes` by the longest secret at least (`redactionTexts`). So a secret that starts
 *   before the cut is complete in `text`, and the log does not show its start.
 * - A value of `REDACT_ANYWHERE_LENGTH` characters or more is redacted anywhere. A shorter value is redacted
 *   only when no letter or digit is adjacent to it.
 * - `stopped`: the read stopped before the end of the body. Then the end of `text` can be the start of a secret,
 *   and it is redacted from `REDACT_PREFIX_LENGTH` characters.
 */
function redact(
	text: string,
	texts: readonly string[],
	maxBytes: number,
	stopped: boolean,
): { text: string; truncated: boolean } {
	let body = text;
	if (stopped) {
		let cut = body.length;
		for (const secret of texts) {
			for (let length = Math.min(secret.length - 1, body.length); length >= REDACT_PREFIX_LENGTH; length--) {
				if (body.endsWith(secret.slice(0, length))) {
					cut = Math.min(cut, body.length - length);
					break;
				}
			}
		}
		if (cut < body.length) body = `${body.slice(0, cut)}${REDACTED}`;
	}
	let out = "";
	// The bytes of `body` before the position `last`. The log keeps only the text before the byte `maxBytes`.
	let used = 0;
	let last = 0;
	if (texts.length > 0) {
		const pattern = new RegExp(
			texts
				.map((value) => {
					const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
					return value.length >= REDACT_ANYWHERE_LENGTH ? escaped : `(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`;
				})
				.join("|"),
			"g",
		);
		for (const match of body.matchAll(pattern)) {
			const plain = body.slice(last, match.index);
			const plainBytes = encoder.encode(plain).byteLength;
			// A match at or after the cut is not in the log.
			if (used + plainBytes >= maxBytes) break;
			out += `${plain}${REDACTED}`;
			used += plainBytes + encoder.encode(match[0]).byteLength;
			last = match.index + match[0].length;
		}
	}
	// No secret starts in the rest before the cut.
	if (used < maxBytes) out += cutToBytes(body.slice(last), maxBytes - used);
	const kept = cutToBytes(out, maxBytes);
	return { text: kept, truncated: kept !== out || encoder.encode(body).byteLength > maxBytes };
}

/**
 * Sends the signed POST. The result is `ok` for a 2xx answer, `gone` for 410, and otherwise the code of the
 * failure. The status of the answer decides the result before the body is read, so a slow or broken body cannot
 * change it. The POST never follows a redirect. `secret_unreadable`: a sealed value of the endpoint did not open,
 * and no POST went out.
 *
 * `keep` is true when a capture stores the bodies of this POST (`capturesBodies`). Then the outcome has the start
 * of the response body (`readStart`), with the secrets of the endpoint redacted. Else the body is not read: the
 * stream is cancelled at once, and the time stops at the status.
 */
async function post(
	env: Env,
	endpoint: EndpointRow,
	subscription: SubscriptionRow,
	job: DeliveryJob,
	keep: boolean,
	content: ChatEventContent | null,
	draft: MailDraftPayload | null,
): Promise<PostOutcome> {
	const id = `${job.eventId}_${subscription.id}`;
	const body = bodyOf(endpoint, subscription, job, id, content, draft);
	// The log keeps no message text: the admin that reads a capture is possibly not a member of the room.
	// It also keeps no subject of a draft: that admin possibly cannot read the mail of the agent.
	let logBody = body;
	if (content !== null) logBody = bodyOf(endpoint, subscription, job, id, { ...content, text: REDACTED }, draft);
	else if (draft !== null) logBody = bodyOf(endpoint, subscription, job, id, content, { ...draft, subject: REDACTED });
	const timestamp = String(Math.floor(Date.now() / 1000));
	const noAnswer = {
		webhookId: id,
		requestBody: logBody,
		responseStatus: null,
		responseBody: null,
		responseTruncated: false,
	};
	const secrets = await openEndpointSecrets(env, endpoint);
	if (!secrets) return { ...noAnswer, result: SECRET_UNREADABLE, durationMs: null };
	const started = Date.now();
	let headers: Headers | undefined;
	let response: Response;
	try {
		headers = await postHeaders(endpoint, secrets, subscription.id, id, timestamp, body);
		response = await fetch(endpoint.url, {
			method: "POST",
			headers,
			body,
			redirect: "manual",
			signal: AbortSignal.timeout(WEBHOOK_LIMITS.timeoutMs),
		});
	} catch (error) {
		const name = error instanceof Error ? error.name : "";
		const result = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
		return { ...noAnswer, result, durationMs: Date.now() - started };
	}
	let result: string;
	if (response.status >= 200 && response.status < 300) result = "ok";
	else if (response.status === 410) result = "gone";
	else if (response.status >= 300 && response.status < 400) result = "redirect";
	else result = `http_${response.status}`;
	if (!keep) {
		response.body?.cancel().catch(() => {});
		return { ...noAnswer, result, responseStatus: response.status, durationMs: Date.now() - started };
	}
	const texts = redactionTexts(
		[secrets.secret, secrets.previousSecret, secrets.authKey, secrets.headerValue, ...queryTexts(endpoint.url)],
		headers.get("webhook-signature"),
	);
	// The read goes beyond the limit of the log by the longest secret, so `redact` sees a secret that crosses the limit.
	const margin = Math.max(0, ...texts.map((value) => encoder.encode(value).byteLength));
	const read = await readStart(response, WEBHOOK_LOG_LIMITS.responseBytes + margin, WEBHOOK_LOG_LIMITS.responseReadMs);
	const kept = redact(read.text, texts, WEBHOOK_LOG_LIMITS.responseBytes, read.stopped);
	return {
		result,
		webhookId: id,
		requestBody: logBody,
		responseStatus: response.status,
		responseBody: kept.text,
		responseTruncated: read.truncated || read.stopped || kept.truncated,
		durationMs: Date.now() - started,
	};
}

/**
 * Sends one test POST to a webhook endpoint (`webhooks.test_endpoint`). The body has the type `webhook.test` and
 * the endpoint id. The POST has the headers and the signature of each event, and the `webhook-id` starts with
 * `msg_test_`. It never follows a redirect, and the response body is never read. A test has no subscription, so
 * it changes no delivery state, has no retry and writes no row in the delivery log.
 */
export async function sendTestPost(env: Env, endpoint: EndpointRow): Promise<WebhookTestResult> {
	const id = `msg_test_${crypto.randomUUID().replaceAll("-", "")}`;
	const body = JSON.stringify({
		type: WEBHOOK_TEST_EVENT_TYPE,
		timestamp: new Date().toISOString(),
		data: { endpoint_id: endpoint.id },
	});
	const outcome = (httpStatus: number | null, error: string | null, durationMs: number): WebhookTestResult => ({
		delivered: error === null,
		http_status: httpStatus,
		error,
		webhook_id: id,
		duration_ms: durationMs,
	});
	const secrets = await openEndpointSecrets(env, endpoint);
	if (!secrets) return outcome(null, SECRET_UNREADABLE, 0);
	const timestamp = String(Math.floor(Date.now() / 1000));
	const started = Date.now();
	let response: Response;
	try {
		response = await fetch(endpoint.url, {
			method: "POST",
			headers: await postHeaders(endpoint, secrets, endpoint.id, id, timestamp, body),
			body,
			redirect: "manual",
			signal: AbortSignal.timeout(WEBHOOK_LIMITS.timeoutMs),
		});
	} catch (error) {
		const name = error instanceof Error ? error.name : "";
		return outcome(
			null,
			name === "TimeoutError" || name === "AbortError" ? "timeout" : "network",
			Date.now() - started,
		);
	}
	response.body?.cancel().catch(() => {});
	const { status } = response;
	const error = status >= 200 && status < 300 ? null : status >= 300 && status < 400 ? "redirect" : `http_${status}`;
	return outcome(status, error, Date.now() - started);
}
