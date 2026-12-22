import {
	type ChatWebhookFilter,
	defaultChatWebhookFilter,
	WEBHOOK_LIMITS,
	type WebhookDomain,
	type WebhookEndpoint,
	type WebhookEvent,
	webhookDomain,
	webhookScope,
} from "@asterra/contracts";
import {
	type CallContext,
	canManageCredentialsOf,
	canReadAgentMailboxes,
	credentialBinding,
	getPrincipal,
	getPrincipals,
	isTeamMailboxId,
	isTeamMailboxMember,
	teamMailboxFor,
} from "../identity/index.ts";
import { audit, newId, OperationError } from "../platform/index.ts";
import { holdsKeyScope, managesAgent, opensEndpoint } from "./endpoints.ts";
import { adoptLegacyWebhooks } from "./legacy.ts";
import {
	deleteLegacyRow,
	type EndpointRow,
	getEndpoint,
	getSubscription,
	isMailDraftEvent,
	previousSecretExpiry,
	type SubscriptionRow,
	subscriptionColumns,
	targetLoadSql,
	toEndpoint,
} from "./store.ts";
import { outboundHostAllowed } from "./url.ts";

export interface SubscriptionView {
	id: string;
	endpoint_id: string;
	event: WebhookEvent;
	target_id: string;
	status: SubscriptionRow["status"];
	disabled_reason: SubscriptionRow["disabled_reason"];
	created_at: string;
	/** Chat only. Mail, Drive and Calendar leave it out of their results. */
	chat_filter: ChatWebhookFilter;
	endpoint: WebhookEndpoint;
}

function toView(row: SubscriptionRow, endpoint: WebhookEndpoint): SubscriptionView {
	return {
		id: row.id,
		endpoint_id: row.endpoint_id,
		event: row.event_type,
		target_id: row.target_id,
		status: row.status,
		disabled_reason: row.disabled_reason,
		created_at: row.created_at,
		chat_filter: row.chat_filter,
		endpoint,
	};
}

/** The SQL for an endpoint that the principal `?2` created or owns. */
const OWN_OR_CREATED = "(e.created_by = ?2 OR e.owner_id = ?2)";

/** Columns of the endpoint that a list may return. Secrets stay out of this query. */
const ENDPOINT_LIST_COLUMNS = `e.id AS ep_id, e.created_by AS ep_created_by,
	COALESCE(e.owner_id, e.created_by) AS ep_owner_id, e.url AS ep_url, e.label AS ep_label,
	e.status AS ep_status, e.disabled_reason AS ep_disabled_reason,
	e.consecutive_failures AS ep_consecutive_failures, e.last_delivery_at AS ep_last_delivery_at,
	e.last_failure_at AS ep_last_failure_at, e.last_error AS ep_last_error,
	e.auth_key IS NOT NULL AS ep_has_auth_key, e.header_name AS ep_header_name,
	e.signature_scheme AS ep_signature_scheme, e.created_at AS ep_created_at,
	e.previous_secret IS NOT NULL AS ep_has_previous_secret, e.previous_secret_until AS ep_previous_secret_until`;

interface ListedEndpoint {
	ep_id: string;
	ep_created_by: string;
	ep_owner_id: string;
	ep_url: string;
	ep_label: string;
	ep_status: EndpointRow["status"];
	ep_disabled_reason: EndpointRow["disabled_reason"];
	ep_consecutive_failures: number;
	ep_last_delivery_at: string | null;
	ep_last_failure_at: string | null;
	ep_last_error: string | null;
	ep_has_auth_key: number | boolean;
	ep_header_name: string | null;
	ep_signature_scheme: EndpointRow["signature_scheme"];
	ep_created_at: string;
	ep_has_previous_secret: number | boolean;
	ep_previous_secret_until: string | null;
}

/**
 * The owners, from the list, whose endpoints the caller sees in full: the caller, and each agent that the
 * caller manages. Such a person can also list the endpoints of that agent (`webhooks.list_endpoints`).
 */
async function fullViewOwners(call: CallContext, ownerIds: readonly string[]): Promise<Set<string>> {
	const others = ownerIds.filter((id) => id !== call.caller.id);
	// An agent manages no agent, and a credential without `account.keys` opens no endpoint of a managed agent.
	const manager = call.caller.kind === "human" && holdsKeyScope(call);
	const owners = manager ? await getPrincipals(call.env.DIRECTORY, others) : [];
	const managed = owners.filter((owner) => owner.kind === "agent" && canManageCredentialsOf(call.caller, owner));
	return new Set([call.caller.id, ...managed.map((owner) => owner.id)]);
}

/**
 * The endpoint a viewer may see. `full` has the owners whose endpoints the viewer sees in full. The creator
 * of an endpoint also sees it in full. The URL path and the delivery history of each other endpoint stay hidden.
 */
function listedEndpoint(row: ListedEndpoint, full: ReadonlySet<string>, callerId: string): WebhookEndpoint {
	const own = row.ep_created_by === callerId || full.has(row.ep_owner_id);
	return {
		id: row.ep_id,
		url: own ? row.ep_url : new URL(row.ep_url).origin,
		label: row.ep_label,
		created_by: row.ep_created_by,
		owner_id: row.ep_owner_id,
		status: row.ep_status,
		disabled_reason: row.ep_disabled_reason,
		consecutive_failures: own ? row.ep_consecutive_failures : 0,
		last_delivery_at: own ? row.ep_last_delivery_at : null,
		last_failure_at: own ? row.ep_last_failure_at : null,
		last_error: own ? row.ep_last_error : null,
		has_auth_key: own ? Boolean(row.ep_has_auth_key) : false,
		header_name: own ? row.ep_header_name : null,
		// The default, as for the auth key and the header: how a receiver verifies is not for each viewer.
		signature_scheme: own ? row.ep_signature_scheme : "standard",
		previous_secret_expires_at: own
			? previousSecretExpiry(Boolean(row.ep_has_previous_secret), row.ep_previous_secret_until, Date.now())
			: null,
		created_at: row.ep_created_at,
		// A hidden endpoint does not confirm the secret. The value of the secret is not in this query.
		signing_secret_set: own,
	};
}

/**
 * The target the caller can subscribe to. Mail: own mailbox, a team mailbox, or a sponsored agent.
 * Chat: self or a sponsored agent. Drive: own drive, a shared drive the caller belongs to, or the
 * drive of a sponsored agent. Calendar: own calendar only.
 */
export async function creatableTarget(
	call: CallContext,
	targetId: string | undefined,
	event: WebhookEvent,
): Promise<string> {
	const { caller } = call;
	const domain = webhookDomain(event);
	if (targetId === undefined || targetId === caller.id) return caller.id;
	// A calendar is for its owner only. The sponsor of an agent gets no access to its calendar.
	if (domain === "calendar") throw new OperationError("forbidden", "You can subscribe only for your own calendar.");
	if (domain === "drive" && targetId.startsWith("drv_")) {
		const space = call.env.DRIVE_SPACE.get(call.env.DRIVE_SPACE.idFromName(targetId));
		if (!(await space.hasMember(caller.id))) {
			throw new OperationError("not_found", "No shared drive has that id, or you are not a member.");
		}
		return targetId;
	}
	if (isTeamMailboxId(targetId) && domain === "mail") {
		// A webhook tells when mail arrives, so the caller needs mail.read, as a read of the inbox does.
		const { id } = await teamMailboxFor(call.env.DIRECTORY, targetId, caller.id, ["mail.read"]);
		// The event of a draft has the recipients and the subject of mail that nobody sent. It is for the members.
		if (isMailDraftEvent(event) && !(await isTeamMailboxMember(call.env.DIRECTORY, id, caller.id))) {
			throw new OperationError(
				"forbidden",
				"Only a member of this team mailbox can subscribe to the events of its pending drafts. An owner or an admin can add you.",
			);
		}
		return id;
	}
	const target = await getPrincipal(call.env.DIRECTORY, targetId);
	if (!target) throw new OperationError("not_found", "No principal has that id.");
	// The sponsor of a service account gets no right from that role: a service account has no webhooks.
	if (target.kind === "agent" && !target.service && caller.kind === "human" && target.sponsor_id === caller.id) {
		return target.id;
	}
	throw new OperationError(
		"forbidden",
		domain === "chat"
			? "You can subscribe only for yourself or an agent that you sponsor."
			: domain === "drive"
				? "You can subscribe only for your own drive, a shared drive that you belong to, or the drive of an agent that you sponsor."
				: "You can subscribe only for your own mailbox, a team mailbox that you belong to, or the mailbox of an agent that you sponsor.",
	);
}

/** True when the target is an agent that the caller manages. A team mailbox and a shared drive are not agents. */
async function managesAgentTarget(call: CallContext, targetId: string): Promise<boolean> {
	if (isTeamMailboxId(targetId) || targetId.startsWith("drv_")) return false;
	return managesAgent(call, targetId);
}

/** `all` when the caller manages the target. `own` when the caller may see only their subscriptions. */
async function visibleSubscriptions(
	call: CallContext,
	targetId: string,
	domain: WebhookDomain,
): Promise<"all" | "own"> {
	const { caller } = call;
	if (targetId === caller.id) return "own";
	// A calendar subscription is for the calendar of its creator only. A sponsor, an owner and an admin see
	// nothing of the calendar of a different principal, and the answer does not tell if the id exists.
	if (domain === "calendar") {
		throw new OperationError("forbidden", "You can see only the subscriptions of your own calendar.");
	}
	if (domain === "drive" && targetId.startsWith("drv_")) {
		if (canReadAgentMailboxes(caller)) return "all";
		const member = await call.env.DIRECTORY.prepare(
			`SELECT role FROM shared_drive_members m JOIN shared_drives d ON d.id = m.drive_id
			WHERE m.drive_id = ? AND m.principal_id = ? AND d.deleted_at IS NULL`,
		)
			.bind(targetId, caller.id)
			.first<{ role: string }>();
		if (!member) throw new OperationError("not_found", "No shared drive has that id, or you are not a member.");
		return member.role === "manager" ? "all" : "own";
	}
	if (isTeamMailboxId(targetId)) {
		if (canReadAgentMailboxes(caller)) return "all";
		await teamMailboxFor(call.env.DIRECTORY, targetId, caller.id);
		return "own";
	}
	if (await managesAgentTarget(call, targetId)) return "all";
	const exists = await getPrincipal(call.env.DIRECTORY, targetId);
	if (!exists) throw new OperationError("not_found", "No target has that id.");
	throw new OperationError(
		"forbidden",
		"You can see your own subscriptions and the subscriptions of the agents that you manage.",
	);
}

async function managesSubscriptionsOf(call: CallContext, targetId: string, domain: WebhookDomain): Promise<boolean> {
	// Only the creator of a calendar subscription can delete it.
	if (domain === "calendar") return false;
	if (domain === "drive" && targetId.startsWith("drv_")) {
		if (canReadAgentMailboxes(call.caller)) return true;
		const member = await call.env.DIRECTORY.prepare(
			"SELECT role FROM shared_drive_members WHERE drive_id = ? AND principal_id = ?",
		)
			.bind(targetId, call.caller.id)
			.first<{ role: string }>();
		return member?.role === "manager";
	}
	if (isTeamMailboxId(targetId)) return canReadAgentMailboxes(call.caller);
	return managesAgentTarget(call, targetId);
}

function auditSubscription(call: CallContext, op: string, row: Pick<SubscriptionRow, "id" | "target_id">): void {
	audit({
		op,
		actor: call.caller.id,
		actorKind: call.caller.kind,
		credential: call.caller.credential,
		target: row.id,
		...(row.target_id === call.caller.id ? {} : { mailbox: row.target_id }),
		result: "ok",
		requestId: call.requestId,
	});
}

export function createSubscriptionHandlers(
	domain: WebhookDomain,
	beforeCreate?: (call: CallContext, targetId: string) => Promise<void>,
) {
	return {
		async create(
			call: CallContext,
			input: { endpoint_id: string; event: WebhookEvent; mailbox_id?: string; filter?: ChatWebhookFilter | undefined },
		): Promise<{ subscription: SubscriptionView }> {
			await adoptLegacyWebhooks(call.env.DIRECTORY);
			if (webhookDomain(input.event) !== domain) {
				throw new OperationError("invalid", "That event does not belong to this product.");
			}
			const endpoint = await getEndpoint(call.env.DIRECTORY, input.endpoint_id);
			if (endpoint?.protocol !== "webhook" || !(await opensEndpoint(call, endpoint))) {
				throw new OperationError("not_found", "No endpoint has that id.");
			}
			// Each POST checks the access and the credential of the creator. So an owner that did not create the
			// endpoint, and a person who manages that owner, cannot add an event to it.
			if (endpoint.created_by !== call.caller.id) {
				throw new OperationError(
					"forbidden",
					"Only the creator of an endpoint can add a subscription to it. Ask the creator, or create an endpoint.",
				);
			}
			if (endpoint.status !== "active") {
				throw new OperationError("conflict", "The endpoint is disabled. Create a new endpoint.");
			}
			const targetId = await creatableTarget(call, input.mailbox_id, input.event);
			if (!outboundHostAllowed(call.caller.principal, endpoint.url)) {
				throw new OperationError(
					"policy_denied",
					`The outbound policy of this agent (${call.caller.principal.outbound_mode ?? "internal-only"}) does not allow a webhook to ${new URL(endpoint.url).hostname}. Ask its sponsor to add the host to the allowlist.`,
				);
			}
			await beforeCreate?.(call, targetId);
			// A chat target is the caller, or an agent that the caller sponsors. The other products have no filter.
			const filter =
				domain === "chat"
					? (input.filter ??
						defaultChatWebhookFilter(targetId === call.caller.id ? call.caller.principal.kind : "agent"))
					: "all";
			const binding = credentialBinding(call.caller);
			const id = newId("whk");
			const createdAt = new Date().toISOString();
			const inserted = await call.env.DIRECTORY.prepare(
				`INSERT INTO webhook_subscriptions (
					id, endpoint_id, domain, event_type, target_id, credential_kind, credential_id, created_at, chat_filter,
					chat_filter_explicit)
				SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?12, ?13
				WHERE (SELECT COUNT(*) FROM webhook_subscriptions s
					JOIN webhook_endpoints e ON e.id = s.endpoint_id
					WHERE e.created_by = ?9 AND e.protocol = 'webhook' AND s.domain = ?3 AND s.event_type = ?4) < ?10
				AND ${targetLoadSql({ event: "?4", target: "?5", now: "?8" })} < ?11
				ON CONFLICT (endpoint_id, event_type, target_id) DO NOTHING
				RETURNING id`,
			)
				.bind(
					id,
					endpoint.id,
					domain,
					input.event,
					targetId,
					binding.kind,
					binding.id,
					createdAt,
					call.caller.id,
					WEBHOOK_LIMITS.subscriptionsPerCreator,
					WEBHOOK_LIMITS.perTarget,
					filter,
					domain === "chat" && input.filter !== undefined ? 1 : 0,
				)
				.first<{ id: string }>();
			if (!inserted) {
				const existing = await call.env.DIRECTORY.prepare(
					"SELECT id FROM webhook_subscriptions WHERE endpoint_id = ? AND event_type = ? AND target_id = ?",
				)
					.bind(endpoint.id, input.event, targetId)
					.first();
				if (existing) throw new OperationError("conflict", "The endpoint already has this subscription.");
				throw new OperationError(
					"conflict",
					`You can have at most ${WEBHOOK_LIMITS.subscriptionsPerCreator} subscriptions of one event. A target can have at most ${WEBHOOK_LIMITS.perTarget} active subscriptions of one event. Delete a subscription first.`,
				);
			}
			const row = await getSubscription(call.env.DIRECTORY, id);
			if (!row) throw new OperationError("internal", "The subscription was not stored.");
			auditSubscription(call, `${domain}.create_webhook_subscription`, row);
			return { subscription: toView(row, toEndpoint(endpoint)) };
		},

		async list(call: CallContext, input: { mailbox_id?: string }): Promise<{ subscriptions: SubscriptionView[] }> {
			await adoptLegacyWebhooks(call.env.DIRECTORY);
			const db = call.env.DIRECTORY;
			const columns = `${subscriptionColumns("s")}, ${ENDPOINT_LIST_COLUMNS}`;
			let statement: D1PreparedStatement;
			// Without the product scope, webhooks.read shows only the endpoints that the caller owns.
			// A different product scope does not open the full list of this product, and the call does not
			// learn if another target exists.
			if (!call.caller.scopes.has(webhookScope(domain))) {
				const target = input.mailbox_id === undefined ? "" : "AND s.target_id = ?3";
				statement = db
					.prepare(
						`SELECT ${columns} FROM webhook_subscriptions s
						JOIN webhook_endpoints e ON e.id = s.endpoint_id
						WHERE s.domain = ?1 AND COALESCE(e.owner_id, e.created_by) = ?2 AND e.protocol = 'webhook' ${target}
						ORDER BY s.created_at DESC`,
					)
					.bind(domain, call.caller.id, ...(input.mailbox_id === undefined ? [] : [input.mailbox_id]));
			} else if (input.mailbox_id === undefined) {
				statement = db
					.prepare(
						`SELECT ${columns} FROM webhook_subscriptions s
						JOIN webhook_endpoints e ON e.id = s.endpoint_id
						WHERE s.domain = ?1 AND ${OWN_OR_CREATED} AND e.protocol = 'webhook' ORDER BY s.created_at DESC`,
					)
					.bind(domain, call.caller.id);
			} else if ((await visibleSubscriptions(call, input.mailbox_id, domain)) === "all") {
				statement = db
					.prepare(
						`SELECT ${columns} FROM webhook_subscriptions s
						JOIN webhook_endpoints e ON e.id = s.endpoint_id
						WHERE s.domain = ? AND s.target_id = ? AND e.protocol = 'webhook' ORDER BY s.created_at DESC`,
					)
					.bind(domain, input.mailbox_id);
			} else {
				statement = db
					.prepare(
						`SELECT ${columns} FROM webhook_subscriptions s
						JOIN webhook_endpoints e ON e.id = s.endpoint_id
						WHERE s.domain = ?1 AND s.target_id = ?3 AND ${OWN_OR_CREATED} AND e.protocol = 'webhook'
						ORDER BY s.created_at DESC`,
					)
					.bind(domain, call.caller.id, input.mailbox_id);
			}
			const { results } = await statement.all<SubscriptionRow & ListedEndpoint>();
			const full = await fullViewOwners(
				call,
				results.map((row) => row.ep_owner_id),
			);
			return {
				subscriptions: results.map((row) => toView(row, listedEndpoint(row, full, call.caller.id))),
			};
		},

		async delete(call: CallContext, input: { subscription_id: string }): Promise<{ deleted: true }> {
			await adoptLegacyWebhooks(call.env.DIRECTORY);
			const row = await getSubscription(call.env.DIRECTORY, input.subscription_id);
			const endpoint = row ? await getEndpoint(call.env.DIRECTORY, row.endpoint_id) : null;
			// The owner of the endpoint gets each POST of the subscription, so the owner can stop it.
			const mine = endpoint?.created_by === call.caller.id || endpoint?.owner_id === call.caller.id;
			const manager = row !== null && (await managesSubscriptionsOf(call, row.target_id, domain));
			if (!row || row.domain !== domain || (!mine && !manager)) {
				throw new OperationError("not_found", "No subscription has that id.");
			}
			await call.env.DIRECTORY.prepare("DELETE FROM webhook_subscriptions WHERE id = ?").bind(row.id).run();
			await deleteLegacyRow(call.env.DIRECTORY, row.id);
			auditSubscription(call, `${domain}.delete_webhook_subscription`, row);
			return { deleted: true };
		},
	};
}
