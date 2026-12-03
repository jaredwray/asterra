import {
	CALENDAR_WEBHOOK_EVENTS,
	CHAT_WEBHOOK_EVENTS,
	type ChatWebhookFilter,
	DRIVE_WEBHOOK_EVENTS,
	type ListedWebhookEndpoint,
	MAIL_WEBHOOK_EVENTS,
	type Principal,
	WEBHOOK_LIMITS,
	type WebhookDomain,
	type WebhookEndpoint,
	type WebhookEvent,
	type WebhookTestResult,
} from "@asterra/contracts";

export type { WebhookDomain };

/** The events that the check boxes offer for one product. */
export function eventsOf(domain: WebhookDomain): readonly WebhookEvent[] {
	if (domain === "mail") return MAIL_WEBHOOK_EVENTS;
	if (domain === "chat") return CHAT_WEBHOOK_EVENTS;
	if (domain === "calendar") return CALENDAR_WEBHOOK_EVENTS;
	return DRIVE_WEBHOOK_EVENTS;
}

/** Only a shared drive sends these events. Your drive and the drive of an agent have no members. */
const SHARED_DRIVE_EVENTS: readonly WebhookEvent[] = ["drive.members.changed", "drive.deleted"];

/** The events that one target can send. The id of a shared drive starts with `drv_`. */
export function eventsFor(domain: WebhookDomain, targetId: string): readonly WebhookEvent[] {
	const events = eventsOf(domain);
	if (domain !== "drive" || targetId.startsWith("drv_")) return events;
	return events.filter((event) => !SHARED_DRIVE_EVENTS.includes(event));
}

/** The name of an event next to its check box. */
export const EVENT_LABELS: Record<WebhookEvent, string> = {
	"mail.inbox.updated": "New mail in the inbox",
	"mail.draft.pending": "Mail of an agent waits for an approval",
	"mail.draft.approved": "A person approved the mail of an agent",
	"mail.draft.rejected": "A person rejected the mail of an agent",
	"mail.draft.expired": "The mail of an agent got no decision in time",
	"mail.draft.canceled": "An agent canceled its mail that waited",
	"chat.message.created": "A new message",
	"chat.message.updated": "An edited message",
	"chat.message.deleted": "A deleted message",
	"drive.item.created": "A new item",
	"drive.item.updated": "A changed item",
	"drive.item.moved": "A moved item",
	"drive.item.trashed": "An item moved to the trash",
	"drive.item.restored": "An item restored from the trash",
	"drive.item.deleted": "A deleted item",
	"drive.item.shared": "A new share",
	"drive.item.unshared": "A removed share",
	"drive.members.changed": "A change to the members",
	"drive.deleted": "A deleted shared drive",
	"calendar.event.created": "A new event",
	"calendar.event.updated": "A changed event",
	"calendar.event.deleted": "A deleted event",
	"calendar.invitation.received": "A new invitation",
	"calendar.invitation.updated": "A changed invitation",
	"calendar.invitation.cancelled": "A cancelled invitation",
	"calendar.rsvp.changed": "A changed answer",
};

const ENDPOINT_STOP: Record<NonNullable<WebhookEndpoint["disabled_reason"]>, string> = {
	failures: "too many deliveries failed",
	gone: "the receiver answered 410 Gone",
	credential_revoked: "the API token or the connection that created the endpoint stopped",
	policy_denied: "the outbound policy of the agent no longer allows the host",
};

const SUBSCRIPTION_STOP = {
	access_lost: "its creator lost access to the target",
	credential_revoked: "the API token or the connection that added the subscription stopped",
} as const;

/**
 * Why a subscription sends nothing, or null when it is active.
 * A stopped subscription keeps its own reason. The endpoint reason applies only when the subscription is active.
 */
export function stoppedText(
	subscription: { status: "active" | "disabled"; disabled_reason: keyof typeof SUBSCRIPTION_STOP | null },
	endpoint: Pick<WebhookEndpoint, "status" | "disabled_reason">,
): string | null {
	if (subscription.status === "disabled") {
		return subscription.disabled_reason === null
			? "this subscription stopped"
			: SUBSCRIPTION_STOP[subscription.disabled_reason];
	}
	if (endpoint.status === "disabled") {
		return endpoint.disabled_reason === null ? "the endpoint stopped" : ENDPOINT_STOP[endpoint.disabled_reason];
	}
	return null;
}

/**
 * What a test POST (`webhooks.test_endpoint`) shows to the person, and what to examine next. Asterra cannot see if
 * the receiver verified the signature: a receiver that refuses a bad signature answers 401 or 403.
 */
export function testResultText(result: Pick<WebhookTestResult, "delivered" | "http_status" | "error">): string {
	if (result.delivered) return `The receiver answered HTTP ${result.http_status}. The test POST arrived.`;
	const status = result.http_status;
	if (status === 401 || status === 403) {
		return `The receiver answered HTTP ${status}. Make sure that it has the current signing secret and the auth key.`;
	}
	if (result.error === "redirect") {
		return `The receiver answered HTTP ${status}, a redirect. Asterra does not follow a redirect: use the final URL.`;
	}
	if (status !== null) return `The receiver answered HTTP ${status}. Look in the logs of the receiver.`;
	if (result.error === "timeout") return `The receiver did not answer in ${WEBHOOK_LIMITS.timeoutMs / 1000} seconds.`;
	if (result.error === "secret_unreadable") {
		return "Asterra cannot open the stored secrets of this webhook. Delete the webhook and create it again.";
	}
	return "Asterra could not connect to the URL. Make sure that the host name is correct and that the receiver runs.";
}

/** The name of a product above its events. */
export const DOMAIN_LABELS: Record<WebhookDomain, string> = {
	mail: "Mail",
	chat: "Chat",
	drive: "Drive",
	calendar: "Calendar",
};

/** The products in the sequence that a list of events uses. */
export const WEBHOOK_DOMAINS: readonly WebhookDomain[] = ["mail", "chat", "drive", "calendar"];

/**
 * The products whose events a sponsor can get for an agent. A calendar subscription is for the calendar of its
 * creator only (`calendar.create_webhook_subscription`), so the page of an agent does not offer Calendar.
 */
export const AGENT_WEBHOOK_DOMAINS: readonly WebhookDomain[] = ["mail", "chat", "drive"];

/** A subscription of one product, with the id of its target in one field. */
export interface ListedSubscription {
	id: string;
	domain: WebhookDomain;
	event: WebhookEvent;
	targetId: string;
	status: "active" | "disabled";
	disabledReason: keyof typeof SUBSCRIPTION_STOP | null;
	/** Chat only. `addressed`: the subscription sends only the messages for its target. */
	filter?: ChatWebhookFilter;
	endpoint: WebhookEndpoint;
}

/** One event of one target. A check box selects it. */
export interface EventChoice {
	event: WebhookEvent;
	targetId: string;
	/** Chat only. Without it, the event sends each message. */
	filter?: ChatWebhookFilter;
}

/** The names of the two filters of a chat event, in the menu and in the list of a webhook. */
export const CHAT_FILTER_LABELS: Record<ChatWebhookFilter, string> = {
	all: "Each message",
	addressed: "Direct messages, mentions and followed threads",
};

/**
 * The name of the check box that sets each event of a product. The chat events are changes to the
 * messages of the menu, so the name does not say "all chat events". Mail has one event and no such check box.
 */
export const ALL_EVENTS_LABELS: Record<WebhookDomain, string> = {
	mail: "All mail events",
	chat: "All three changes",
	drive: "All drive events",
	calendar: "All calendar events",
};

/**
 * The text under the menu of the chat messages. It tells which messages each chat check box sends for
 * the filter. The rules are the reasons of `chat.create_webhook_subscription`: an edit uses the message
 * after the edit, and a delete uses the message before the delete.
 */
export function chatFilterHint(filter: ChatWebhookFilter, agent: boolean): string {
	if (filter === "all") {
		return agent
			? "Each message in the rooms and direct messages of the agent sends a POST."
			: "Each message in your rooms and direct messages sends a POST.";
	}
	const own = agent ? "a message of the agent" : "your message";
	return [
		"Only these messages send a POST.",
		"An edit counts when the message is one of these after the edit.",
		`A delete counts when the message was one of these before the delete, or when a different member deletes ${own}.`,
	].join(" ");
}

/**
 * The key of a check box. An event name, a target id and a filter have no space. A chat event that
 * sends only the messages for its target has the filter in its key. So a different filter is a
 * different choice, and a save deletes the subscription and adds it again.
 */
export function choiceKey(event: WebhookEvent, targetId: string, filter?: ChatWebhookFilter): string {
	return filter === "addressed" ? `${targetId} ${event} addressed` : `${targetId} ${event}`;
}

/** The filter of an event of a target in a set of keys, or null when the set does not have the event. */
export function chosenFilter(
	keys: ReadonlySet<string>,
	event: WebhookEvent,
	targetId: string,
): ChatWebhookFilter | null {
	if (keys.has(choiceKey(event, targetId, "addressed"))) return "addressed";
	return keys.has(choiceKey(event, targetId)) ? "all" : null;
}

/**
 * The filter of the chat events of one target in a set of keys: `addressed` when each of them has it.
 * Null when the set has no chat event of the target.
 */
export function chatFilterOf(keys: ReadonlySet<string>, targetId: string): ChatWebhookFilter | null {
	const filters = CHAT_WEBHOOK_EVENTS.map((event) => chosenFilter(keys, event, targetId)).filter(
		(filter) => filter !== null,
	);
	if (filters.length === 0) return null;
	return filters.every((filter) => filter === "addressed") ? "addressed" : "all";
}

/**
 * The filter of the menu of one target (`event` is null), or the filter that a chat event gets when a
 * person sets its check box.
 * - A saved event that the person sets again keeps its saved filter, so the save sends no call for it.
 *   This is not so after the person chose a filter in the menu (`choice`), if the person can add an event.
 *   A person who cannot add an event cannot replace a subscription, so the saved filter always stays.
 * - Else the filter is the one of the set chat events, then the choice of the person in the menu, then
 *   the filter of the saved chat events, then `fallback`.
 */
export function filterForChoice(
	state: { selected: ReadonlySet<string>; saved: ReadonlySet<string>; canAdd: boolean },
	event: WebhookEvent | null,
	targetId: string,
	choice: ChatWebhookFilter | undefined,
	fallback: ChatWebhookFilter,
): ChatWebhookFilter {
	const restores = event !== null && (!state.canAdd || choice === undefined);
	const kept = restores ? chosenFilter(state.saved, event, targetId) : null;
	return kept ?? chatFilterOf(state.selected, targetId) ?? choice ?? chatFilterOf(state.saved, targetId) ?? fallback;
}

/** The set of keys with each chat event of one target at the filter. Each other key stays. */
export function withChatFilter(keys: ReadonlySet<string>, targetId: string, filter: ChatWebhookFilter): Set<string> {
	const next = new Set(keys);
	for (const event of CHAT_WEBHOOK_EVENTS) {
		if (chosenFilter(keys, event, targetId) === null) continue;
		next.delete(choiceKey(event, targetId, "all"));
		next.delete(choiceKey(event, targetId, "addressed"));
		next.add(choiceKey(event, targetId, filter));
	}
	return next;
}

/** The subscriptions to delete and the events to add, so that an endpoint sends only the selected events. */
export function planChanges<T extends EventChoice>(
	current: readonly T[],
	selected: ReadonlySet<string>,
): { remove: T[]; add: EventChoice[] } {
	const existing = new Set(current.map((row) => choiceKey(row.event, row.targetId, row.filter)));
	const add: EventChoice[] = [];
	for (const key of selected) {
		if (existing.has(key)) continue;
		const [targetId = "", event = "", filter] = key.split(" ");
		add.push({
			targetId,
			event: event as WebhookEvent,
			...(filter === "addressed" ? { filter: "addressed" as const } : {}),
		});
	}
	return { remove: current.filter((row) => !selected.has(choiceKey(row.event, row.targetId, row.filter))), add };
}

/** The events that one endpoint sends for one target of one product. */
export interface TargetEvents {
	domain: WebhookDomain;
	targetId: string;
	events: WebhookEvent[];
	/** The number of these events that stopped, and each reason one time. */
	stoppedCount: number;
	stopped: string[];
	/** Chat only: the number of these events that send only the messages for the target. */
	addressedCount: number;
}

/** The subscriptions of one endpoint, as one entry for each product and target. Mail is first, then Chat and Drive. */
export function groupByTarget(subscriptions: readonly ListedSubscription[]): TargetEvents[] {
	const groups: TargetEvents[] = [];
	for (const domain of WEBHOOK_DOMAINS) {
		const byTarget = new Map<string, TargetEvents>();
		for (const row of subscriptions) {
			if (row.domain !== domain) continue;
			let group = byTarget.get(row.targetId);
			if (!group) {
				group = { domain, targetId: row.targetId, events: [], stoppedCount: 0, stopped: [], addressedCount: 0 };
				byTarget.set(row.targetId, group);
			}
			group.events.push(row.event);
			if (row.filter === "addressed") group.addressedCount += 1;
			if (row.status === "disabled") {
				group.stoppedCount += 1;
				const reason = stoppedText({ status: row.status, disabled_reason: row.disabledReason }, row.endpoint);
				if (reason && !group.stopped.includes(reason)) group.stopped.push(reason);
			}
		}
		groups.push(...byTarget.values());
	}
	return groups;
}

/**
 * A short text for the selected events of one target: "All events" when the target can send no more,
 * the names of a few events, or their number.
 */
export function eventSummary(domain: WebhookDomain, targetId: string, events: readonly WebhookEvent[]): string {
	const all = eventsFor(domain, targetId);
	const chosen = eventsOf(domain).filter((event) => events.includes(event));
	if (all.length > 1 && all.every((event) => chosen.includes(event))) return "All events";
	if (chosen.length <= 3) return chosen.map((event) => EVENT_LABELS[event]).join(", ");
	return `${chosen.length} events`;
}

/**
 * Changes the subscriptions of one endpoint to the selected events, with the calls of the caller.
 * The deletes run first, because a delete makes room under the limits. A call that fails does not
 * stop the calls that follow it. The result has the subscriptions after the calls, and each error.
 */
export async function applyPlan<T extends EventChoice & { id: string }>(
	current: readonly T[],
	selected: ReadonlySet<string>,
	calls: { remove: (row: T) => Promise<void>; add: (choice: EventChoice) => Promise<T> },
): Promise<{ subscriptions: T[]; errors: unknown[] }> {
	const plan = planChanges(current, selected);
	let subscriptions = [...current];
	const errors: unknown[] = [];
	for (const row of plan.remove) {
		try {
			await calls.remove(row);
			subscriptions = subscriptions.filter((candidate) => candidate.id !== row.id);
		} catch (caught) {
			errors.push(caught);
		}
	}
	for (const choice of plan.add) {
		try {
			subscriptions.push(await calls.add(choice));
		} catch (caught) {
			errors.push(caught);
		}
	}
	return { subscriptions, errors };
}

/**
 * The text after the events of a chat line that tells which messages they send, or null when each event
 * sends each message.
 */
export function filterSummary(group: Pick<TargetEvents, "events" | "addressedCount">): string | null {
	if (group.addressedCount === 0) return null;
	if (group.addressedCount === group.events.length) return `${CHAT_FILTER_LABELS.addressed} only`;
	return `${group.addressedCount} of ${group.events.length}: ${CHAT_FILTER_LABELS.addressed.toLowerCase()} only`;
}

/** One webhook in the list of a target, with the subscriptions of that target. */
export interface WebhookRow {
	endpoint: WebhookEndpoint;
	subscriptions: ListedSubscription[];
	/** The subscriptions of the webhook for a different target. 0 when the person cannot know the number. */
	otherCount: number;
}

/**
 * The rows of the webhook list of one target.
 * - One row for each webhook that has an event of the target.
 * - With `agentId`: one more row for each other webhook that the agent owns, also one with no event.
 * - One more row for each webhook of the person that has no event at all, so the person can delete it.
 *
 * `endpoints` has the webhooks that the person listed: the webhooks of the person, and those of the agent.
 * A webhook that the person created for a different agent is not in the rows.
 */
export function webhookRows(
	subscriptions: readonly ListedSubscription[],
	endpoints: readonly ListedWebhookEndpoint[],
	ids: { viewerId: string; agentId?: string | undefined },
): WebhookRow[] {
	const counts = new Map(endpoints.map((endpoint) => [endpoint.id, endpoint.subscription_count]));
	const rows = new Map<string, WebhookRow>();
	for (const subscription of subscriptions) {
		const { endpoint } = subscription;
		const row = rows.get(endpoint.id);
		if (row) row.subscriptions.push(subscription);
		else rows.set(endpoint.id, { endpoint, subscriptions: [subscription], otherCount: 0 });
	}
	for (const row of rows.values()) {
		row.otherCount = Math.max(0, (counts.get(row.endpoint.id) ?? 0) - row.subscriptions.length);
	}
	for (const endpoint of endpoints) {
		if (rows.has(endpoint.id)) continue;
		const ofAgent = ids.agentId !== undefined && endpoint.owner_id === ids.agentId;
		const unused = endpoint.owner_id === ids.viewerId && endpoint.subscription_count === 0;
		if (ofAgent || unused)
			rows.set(endpoint.id, { endpoint, subscriptions: [], otherCount: endpoint.subscription_count });
	}
	return [...rows.values()];
}

/** The data of a principal that the webhook list uses: the name, and who manages an agent. */
export type WebhookPrincipal = Pick<Principal, "id" | "display_name" | "kind" | "sponsor_id">;

/**
 * True when the person sees the webhook in full and can delete it: the creator, the owner, or a person who
 * manages the agent that owns it. The server has the same rule (`opensEndpoint`).
 */
export function managesWebhook(
	endpoint: Pick<WebhookEndpoint, "owner_id" | "created_by">,
	viewer: Pick<Principal, "id" | "org_role">,
	principals: ReadonlyMap<string, WebhookPrincipal>,
): boolean {
	if (endpoint.created_by === viewer.id || endpoint.owner_id === viewer.id) return true;
	const owner = principals.get(endpoint.owner_id);
	if (!owner || owner.kind === "human") return false;
	const admin = viewer.org_role === "owner" || viewer.org_role === "admin";
	// Only an owner or an admin manages a service account.
	return admin || (owner.kind === "agent" && owner.sponsor_id === viewer.id);
}

/** The name of the owner or the creator of a webhook, for the person who reads the list. */
export function principalText(principalId: string, viewerId: string, names: ReadonlyMap<string, string>): string {
	if (principalId === viewerId) return "You";
	return names.get(principalId) ?? "A different member";
}

/** The line that tells whose webhook this is. The creator shows only when the creator is not the owner. */
export function ownerLine(
	endpoint: Pick<WebhookEndpoint, "owner_id" | "created_by">,
	viewerId: string,
	names: ReadonlyMap<string, string>,
): string {
	const owner = `Owner: ${principalText(endpoint.owner_id, viewerId, names)}`;
	if (endpoint.created_by === endpoint.owner_id) return owner;
	return `${owner} · Creator: ${principalText(endpoint.created_by, viewerId, names)}`;
}

/** The text for the events of a webhook that are not events of the target of the list, or null. */
export function otherEventsText(count: number): string | null {
	if (count <= 0) return null;
	return count === 1 ? "Also sends 1 event of a different target." : `Also sends ${count} events of different targets.`;
}
