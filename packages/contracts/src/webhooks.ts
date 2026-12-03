import { prefixedId, Timestamp } from "./common.ts";
import { defineOperation } from "./operation.ts";
import type { Scope } from "./scopes.ts";
import { z } from "./zod.ts";

/**
 * Limits for webhook endpoints and for the subscriptions that choose their events.
 * One event for one target sends at most `perTarget` POST requests.
 */
export const WEBHOOK_LIMITS = {
	urlChars: 2000,
	labelChars: 100,
	/** The endpoints that one principal created, active or disabled. */
	endpointsPerCreator: 20,
	/** The subscriptions of one event that one principal created, active or disabled. */
	subscriptionsPerCreator: 10,
	/** The active subscriptions of one event for one target. This limits the POST requests of one event. */
	perTarget: 20,
	/** The POST attempts of one event to one subscription. */
	attempts: 5,
	/** The deliveries in a row whose last attempt failed. Then the endpoint is disabled. */
	failedEventsBeforeDisable: 5,
	/** The time that the receiver has to answer one POST. */
	timeoutMs: 15_000,
	/** One mailbox sends at most one mail event in this time. Mail in that time gives one event. */
	eventGapMs: 5_000,
	authKeyChars: 1024,
	headerNameChars: 64,
	headerValueChars: 2048,
} as const;

/** New mail in the inbox of a mailbox. The POST has no mail content. */
export const MAIL_WEBHOOK_EVENTS = ["mail.inbox.updated"] as const;
/** A message in a joined chat. The POST has no message text. A read marker sends nothing. */
export const CHAT_WEBHOOK_EVENTS = ["chat.message.created", "chat.message.updated", "chat.message.deleted"] as const;
/**
 * The messages that a chat subscription sends. `all`: each message of a joined chat. `addressed`: only a
 * message for the target, with a reason other than `room` (`CHAT_EVENT_REASONS`).
 */
export const CHAT_WEBHOOK_FILTERS = ["all", "addressed"] as const;
export type ChatWebhookFilter = (typeof CHAT_WEBHOOK_FILTERS)[number];
/**
 * Why a chat event goes to its receiver. The first reason that is true applies.
 * - `author`: the receiver wrote the message. Only a delete by a different member has this reason,
 *   because the changes of the receiver send nothing to it.
 * - `mention`: the message mentions the receiver, or a group (`@here`, `@channel`).
 * - `dm`: the message is in a direct message.
 * - `thread_reply`: the message is a reply in a thread that the receiver follows.
 * - `room`: the receiver is a member of the room, and no other reason applies.
 */
export const CHAT_EVENT_REASONS = ["author", "mention", "dm", "thread_reply", "room"] as const;
export type ChatEventReason = (typeof CHAT_EVENT_REASONS)[number];
/** The reasons of a change that is for its receiver: each reason but `room`. The filter `addressed` sends these. */
export const CHAT_ADDRESSED_REASONS = [
	"author",
	"mention",
	"dm",
	"thread_reply",
] as const satisfies readonly ChatEventReason[];
export type ChatAddressedReason = (typeof CHAT_ADDRESSED_REASONS)[number];

/** The filter of a new chat subscription without `filter`: an agent gets only the messages for it. */
export function defaultChatWebhookFilter(targetKind: "human" | "agent"): ChatWebhookFilter {
	return targetKind === "agent" ? "addressed" : "all";
}
/**
 * A change to an item in a drive, or to the members of a shared drive. The POST has no file content.
 * A star sends nothing. Docs and sheets use `drive.item.updated`.
 */
export const DRIVE_WEBHOOK_EVENTS = [
	"drive.item.created",
	"drive.item.updated",
	"drive.item.moved",
	"drive.item.trashed",
	"drive.item.restored",
	"drive.item.deleted",
	"drive.item.shared",
	"drive.item.unshared",
	"drive.members.changed",
	"drive.deleted",
] as const;

/**
 * A committed change of one calendar. The POST has no title, time, attendee or answer: the receiver reads the
 * event with `calendar.get_event`. Each event here is a row of the change feed of the calendar
 * (`calendar.list_changes`), so MCP Events and the replay give the same changes with the same ids.
 */
export const CALENDAR_WEBHOOK_EVENTS = [
	"calendar.event.created",
	"calendar.event.updated",
	"calendar.event.deleted",
	"calendar.invitation.received",
	"calendar.invitation.updated",
	"calendar.invitation.cancelled",
	"calendar.rsvp.changed",
] as const;

export const WEBHOOK_EVENTS = [
	...MAIL_WEBHOOK_EVENTS,
	...CHAT_WEBHOOK_EVENTS,
	...DRIVE_WEBHOOK_EVENTS,
	...CALENDAR_WEBHOOK_EVENTS,
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export type ChatWebhookEvent = (typeof CHAT_WEBHOOK_EVENTS)[number];
export type DriveWebhookEvent = (typeof DRIVE_WEBHOOK_EVENTS)[number];
export type CalendarWebhookEvent = (typeof CALENDAR_WEBHOOK_EVENTS)[number];
export type WebhookDomain = "mail" | "chat" | "drive" | "calendar";

/** The product that owns an event. */
export function webhookDomain(event: WebhookEvent): WebhookDomain {
	if (event.startsWith("mail.")) return "mail";
	if (event.startsWith("chat.")) return "chat";
	if (event.startsWith("calendar.")) return "calendar";
	return "drive";
}

/** The scope that a subscription for this product needs. */
export function webhookScope(domain: WebhookDomain): Scope {
	if (domain === "mail") return "mail.webhooks";
	if (domain === "chat") return "chat.webhooks";
	if (domain === "calendar") return "calendar.webhooks";
	return "drive.webhooks";
}

const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;
const ENDPOINT_SCOPES = ["mail.webhooks", "chat.webhooks", "drive.webhooks", "calendar.webhooks"] as const;

/**
 * Header names that a webhook cannot set: Asterra sets them itself, the HTTP layer owns them, they
 * claim a client address or a different method, or Cloudflare uses them. A name that starts with one of
 * `WEBHOOK_RESERVED_HEADER_PREFIXES` is refused too.
 */
export const WEBHOOK_RESERVED_HEADERS = [
	"accept-encoding",
	"cdn-loop",
	"connection",
	"content-encoding",
	"content-length",
	"content-type",
	"expect",
	"forwarded",
	"host",
	"keep-alive",
	"te",
	"trailer",
	"transfer-encoding",
	"true-client-ip",
	"upgrade",
	"user-agent",
	"via",
	"x-client-ip",
	"x-cluster-client-ip",
	"x-http-method-override",
	"x-method-override",
	"x-real-ip",
] as const;
export const WEBHOOK_RESERVED_HEADER_PREFIXES = ["cf-", "proxy-", "sec-", "webhook-", "x-forwarded-"] as const;

/**
 * The problem with the name of a custom webhook header, or null. `withAuthKey`: the webhook also has an
 * auth key, which uses `Authorization`, so the header cannot.
 */
export function webhookHeaderNameProblem(name: string, withAuthKey: boolean): string | null {
	const lower = name.toLowerCase();
	if (
		(WEBHOOK_RESERVED_HEADERS as readonly string[]).includes(lower) ||
		WEBHOOK_RESERVED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))
	) {
		return `Asterra sets the header ${name} itself, so a webhook cannot set it.`;
	}
	if (withAuthKey && lower === "authorization") {
		return "The auth key uses the Authorization header. Use the auth key or a custom Authorization header, not both.";
	}
	return null;
}

const WebhookUrl = z
	.url({ protocol: /^https$/, error: "must be an absolute https URL, such as https://hooks.example.com/asterra" })
	.max(WEBHOOK_LIMITS.urlChars);

const WebhookAuthKey = z
	.string()
	.trim()
	.min(1)
	.max(WEBHOOK_LIMITS.authKeyChars)
	.regex(/^[\x21-\x7E]+$/, "must be printable ASCII without spaces")
	.describe("A token that your receiver checks. Asterra sends it as Authorization: Bearer <key> on each POST.");

const WebhookHeader = z
	.strictObject({
		name: z
			.string()
			.trim()
			.min(1)
			.max(WEBHOOK_LIMITS.headerNameChars)
			.regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "must be an HTTP header name, such as X-Api-Key"),
		value: z
			.string()
			.trim()
			.min(1)
			.max(WEBHOOK_LIMITS.headerValueChars)
			.regex(/^[\x20-\x7E]+$/, "must be printable ASCII"),
	})
	.superRefine((header, ctx) => {
		const problem = webhookHeaderNameProblem(header.name, false);
		if (problem) ctx.addIssue({ code: "custom", message: problem, path: ["name"] });
	})
	.describe("A custom header that Asterra sends on each POST, for example X-Api-Key for your receiver.");

/** The auth key and the custom header may not both use `Authorization`. */
export function authorizationConflict(input: {
	auth_key?: string | null | undefined;
	header?: { name: string } | null | undefined;
}): boolean {
	return Boolean(input.auth_key) && input.header?.name.toLowerCase() === "authorization";
}

/**
 * How Asterra signs each POST of an endpoint. The two schemes use the header `webhook-signature` and the
 * HMAC-SHA256 of the signing secret.
 * - `standard`: Standard Webhooks. The header is `v1,` and the base64 of the HMAC of
 *   `<webhook-id>.<webhook-timestamp>.<body>`. The key is the bytes of the base64 after `whsec_`.
 * - `stripe`: the form that Stripe uses. The header is `t=<webhook-timestamp>,v1=` and the hex of the HMAC
 *   of `<webhook-timestamp>.<body>`. The key is the full text of the secret, with `whsec_`.
 */
export const WEBHOOK_SIGNATURE_SCHEMES = ["standard", "stripe"] as const;
export type WebhookSignatureScheme = (typeof WEBHOOK_SIGNATURE_SCHEMES)[number];

const SignatureScheme = z
	.enum(WEBHOOK_SIGNATURE_SCHEMES)
	.describe(
		"How Asterra signs each POST. standard: Standard Webhooks, the default. stripe: webhook-signature is t=<timestamp>,v1=<hex>, for a receiver that verifies only that form.",
	);

const WebhookLabel = z
	.string()
	.trim()
	.max(WEBHOOK_LIMITS.labelChars)
	.refine((label) => !/[\p{Cc}]/u.test(label), "must not contain control characters");

const EndpointOwner = prefixedId("prn").describe(
	"The owner of the endpoint: an agent that you sponsor. The agent then sees, changes and deletes the endpoint. Without it, you are the owner.",
);

export const WebhookCreateInput = z
	.strictObject({
		url: WebhookUrl,
		label: WebhookLabel.optional(),
		owner_id: EndpointOwner.optional(),
		auth_key: WebhookAuthKey.optional(),
		header: WebhookHeader.optional(),
		signature_scheme: SignatureScheme.optional(),
	})
	.refine((input) => !authorizationConflict(input), {
		message: "The auth key uses the Authorization header. Use the auth key or a custom Authorization header, not both.",
		path: ["header", "name"],
	});

const EndpointDisabledReason = z.enum(["failures", "gone", "credential_revoked", "policy_denied"]);
const SubscriptionDisabledReason = z.enum(["access_lost", "credential_revoked"]);

/**
 * A webhook endpoint: a URL outside Asterra. A subscription chooses which events Asterra POSTs to it.
 * The POST holds no content. The receiver reads the resource with its own credential.
 */
export const WebhookEndpoint = z.object({
	id: z.string(),
	url: z.string(),
	label: z.string(),
	/** The person or the agent that created the endpoint. Its access is checked again before each POST. */
	created_by: z.string(),
	/**
	 * The owner: the principal that the endpoint is for. The creator, or an agent that the creator sponsors.
	 * The owner sees, changes and deletes the endpoint. The owner does not decide the events: each
	 * subscription names the target whose events it sends.
	 */
	owner_id: z.string(),
	/** `disabled`: Asterra sends nothing more. Delete the endpoint and create a new one. */
	status: z.enum(["active", "disabled"]),
	/**
	 * Why the endpoint stopped. `failures`: too many deliveries failed in a row. `gone`: the receiver
	 * answered 410. `credential_revoked`: the key or the OAuth connection that created it stopped, or its
	 * creator was deleted. `policy_denied`: the outbound policy of the agent no longer allows the host.
	 */
	disabled_reason: EndpointDisabledReason.nullable(),
	/** The deliveries in a row whose last attempt failed. A success sets it to 0. */
	consecutive_failures: z.number().int(),
	last_delivery_at: Timestamp.nullable(),
	last_failure_at: Timestamp.nullable(),
	/**
	 * Why the last attempt failed: `http_<status>`, `redirect`, `timeout` or `network`. The response body
	 * of the receiver is never stored.
	 */
	last_error: z.string().nullable(),
	/** True when Asterra sends an auth key (`Authorization: Bearer`). The key itself is never returned. */
	has_auth_key: z.boolean(),
	/** The name of the custom header that Asterra sends, or null. Its value is never returned. */
	header_name: z.string().nullable(),
	/** How Asterra signs each POST (`WEBHOOK_SIGNATURE_SCHEMES`). */
	signature_scheme: z.enum(WEBHOOK_SIGNATURE_SCHEMES),
	created_at: Timestamp,
});
export type WebhookEndpoint = z.infer<typeof WebhookEndpoint>;

/** An endpoint in a list, with the number of its subscriptions of each product, active or disabled. */
export const ListedWebhookEndpoint = WebhookEndpoint.extend({ subscription_count: z.number().int() });
export type ListedWebhookEndpoint = z.infer<typeof ListedWebhookEndpoint>;

/** A new endpoint. The signing secret is returned once. */
export const CreatedWebhookEndpoint = WebhookEndpoint.extend({ secret: z.string() });
export type CreatedWebhookEndpoint = z.infer<typeof CreatedWebhookEndpoint>;

const EndpointRef = z.object({ endpoint: WebhookEndpoint });

/** A choice to send one event for one target to one endpoint. */
const SubscriptionBase = z.object({
	id: z.string(),
	endpoint_id: z.string(),
	event: z.enum(WEBHOOK_EVENTS),
	status: z.enum(["active", "disabled"]),
	/**
	 * Why this subscription stopped. The endpoint can still send its other subscriptions.
	 * `access_lost`: the creator lost access to the target. `credential_revoked`: the credential that
	 * added the subscription ended.
	 */
	disabled_reason: SubscriptionDisabledReason.nullable(),
	created_at: Timestamp,
});

export const MailWebhookSubscription = SubscriptionBase.extend({
	event: z.enum(MAIL_WEBHOOK_EVENTS),
	mailbox_id: z.string(),
}).and(EndpointRef);
export type MailWebhookSubscription = z.infer<typeof MailWebhookSubscription>;

export const ChatWebhookSubscription = SubscriptionBase.extend({
	event: z.enum(CHAT_WEBHOOK_EVENTS),
	principal_id: prefixedId("prn"),
	/** `all`: each message of a joined chat. `addressed`: only a message for the principal. */
	filter: z.enum(CHAT_WEBHOOK_FILTERS),
}).and(EndpointRef);
export type ChatWebhookSubscription = z.infer<typeof ChatWebhookSubscription>;

export const DriveWebhookSubscription = SubscriptionBase.extend({
	event: z.enum(DRIVE_WEBHOOK_EVENTS),
	space_id: z.string(),
}).and(EndpointRef);
export type DriveWebhookSubscription = z.infer<typeof DriveWebhookSubscription>;

export const CalendarWebhookSubscription = SubscriptionBase.extend({
	event: z.enum(CALENDAR_WEBHOOK_EVENTS),
	calendar_id: z.string(),
}).and(EndpointRef);
export type CalendarWebhookSubscription = z.infer<typeof CalendarWebhookSubscription>;

const createEndpoint = defineOperation({
	name: "webhooks.create_endpoint",
	summary: "Create a webhook endpoint",
	description: [
		"Creates an endpoint. Asterra can send a signed POST to its URL.",
		"The result shows the signing secret once. Add a subscription to choose the events.",
		"You are the owner of the endpoint. A sponsor can set owner_id to create the endpoint for an agent.",
		"Then the agent is the owner: it sees, changes and deletes the endpoint. Only you can add a subscription to it.",
		"The URL must use https and a public host name.",
		"An agent can use only a host that its outbound policy allows.",
		"Set auth_key to send Authorization: Bearer. Set header to send one more header.",
		"Set signature_scheme to stripe for a receiver that verifies only a t=,v1= signature.",
		"A disabled endpoint does not start again. Delete it and create a new endpoint.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/webhooks/endpoints" },
	scopes: [],
	anyOfScopes: ENDPOINT_SCOPES,
	callers: ["human", "agent"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: true },
	input: WebhookCreateInput,
	output: z.object({ endpoint: CreatedWebhookEndpoint }),
	errors: ["policy_denied", "conflict", "not_found", "forbidden"],
});

const listEndpoints = defineOperation({
	name: "webhooks.list_endpoints",
	summary: "List your webhook endpoints, or those of an agent",
	description: [
		"Lists the endpoints that you own, and the endpoints that you created for an agent.",
		"You own an endpoint that you created, and an endpoint that your sponsor created for you (owner_id).",
		"With principal_id, lists the endpoints that an agent owns. Only its sponsor, an owner or an admin can do this, with a credential that has the account.keys scope.",
		"The owner of an endpoint does not decide its events. Each subscription names the target whose events it sends.",
		"A credential sees an endpoint with no subscription, or with a subscription it can use. The secret is not in the result.",
	].join(" "),
	http: { method: "GET", path: "/api/v1/webhooks/endpoints" },
	scopes: [],
	anyOfScopes: ENDPOINT_SCOPES,
	callers: ["human", "agent"],
	annotations: READ,
	input: z.strictObject({
		principal_id: prefixedId("prn")
			.optional()
			.describe("An agent that you manage. The result then has the endpoints that the agent owns."),
	}),
	output: z.object({ endpoints: z.array(ListedWebhookEndpoint) }),
	errors: ["not_found", "forbidden"],
});

const updateEndpoint = defineOperation({
	name: "webhooks.update_endpoint",
	summary: "Change a webhook endpoint",
	description: [
		"Changes the label, the auth key, the custom header, the signature scheme or the owner.",
		"The owner and the creator can change an endpoint. The sponsor of an agent, an owner or an admin can change an endpoint that the agent owns, with a credential that has the account.keys scope.",
		"Only the creator can set owner_id: an agent that the creator sponsors, or the creator. The new owner sees the URL and each subscription of the endpoint.",
		"auth_key replaces the auth key, and null removes it. header replaces the custom header, and null removes it.",
		"An agent sets an auth key or a header only when its outbound policy allows the host of the endpoint. Else the result is policy_denied.",
		"signature_scheme changes the signature of each later POST. The signing secret stays the same.",
		"The key and the header value are write-only.",
		"A change does not start a disabled endpoint.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/webhooks/endpoints/{endpoint_id}" },
	scopes: [],
	anyOfScopes: ENDPOINT_SCOPES,
	callers: ["human", "agent"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z
		.strictObject({
			endpoint_id: prefixedId("whe"),
			label: WebhookLabel.optional(),
			auth_key: WebhookAuthKey.nullable().optional(),
			header: WebhookHeader.nullable().optional(),
			signature_scheme: SignatureScheme.optional(),
			owner_id: prefixedId("prn")
				.optional()
				.describe("The new owner: an agent that you sponsor, or you. Only the creator of the endpoint can set it."),
		})
		.refine(
			(input) =>
				input.label !== undefined ||
				input.auth_key !== undefined ||
				input.header !== undefined ||
				input.signature_scheme !== undefined ||
				input.owner_id !== undefined,
			"send label, auth_key, header, signature_scheme or owner_id",
		),
	output: z.object({ endpoint: WebhookEndpoint }),
	errors: ["not_found", "forbidden", "invalid", "policy_denied"],
});

const deleteEndpoint = defineOperation({
	name: "webhooks.delete_endpoint",
	summary: "Delete a webhook endpoint",
	description:
		"Deletes an endpoint and its subscriptions. Asterra sends no more POST requests to its URL. The owner and the creator can delete an endpoint. The sponsor of an agent, an owner or an admin can delete an endpoint that the agent owns, with a credential that has the account.keys scope.",
	http: { method: "DELETE", path: "/api/v1/webhooks/endpoints/{endpoint_id}" },
	scopes: [],
	anyOfScopes: ENDPOINT_SCOPES,
	callers: ["human", "agent"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({ endpoint_id: prefixedId("whe") }),
	output: z.object({ deleted: z.boolean() }),
	errors: ["not_found", "forbidden"],
});

export const webhookOperations = {
	"webhooks.create_endpoint": createEndpoint,
	"webhooks.list_endpoints": listEndpoints,
	"webhooks.update_endpoint": updateEndpoint,
	"webhooks.delete_endpoint": deleteEndpoint,
} as const;
