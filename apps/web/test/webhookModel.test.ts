import type { ListedWebhookEndpoint, WebhookEndpoint } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import {
	applyPlan,
	chatFilterOf,
	choiceKey,
	eventSummary,
	eventsFor,
	eventsOf,
	filterForChoice,
	filterSummary,
	groupByTarget,
	type ListedSubscription,
	managesWebhook,
	ownerLine,
	planChanges,
	stoppedText,
	testResultText,
	type WebhookPrincipal,
	webhookRows,
	withChatFilter,
} from "../src/features/settings/webhookModel.ts";

const endpoint = (status: WebhookEndpoint["status"], reason: WebhookEndpoint["disabled_reason"]): WebhookEndpoint =>
	({ status, disabled_reason: reason }) as WebhookEndpoint;

describe("webhook subscription text", () => {
	// A lost mailbox must not look like a dead URL. The other subscriptions of that endpoint still send.
	it("keeps the subscription reason when the endpoint is also stopped", () => {
		expect(stoppedText({ status: "disabled", disabled_reason: "access_lost" }, endpoint("disabled", "failures"))).toBe(
			"its creator lost access to the target",
		);
	});

	it("uses the endpoint reason while the subscription is active", () => {
		expect(stoppedText({ status: "active", disabled_reason: null }, endpoint("disabled", "gone"))).toBe(
			"the receiver answered 410 Gone",
		);
		expect(stoppedText({ status: "active", disabled_reason: null }, endpoint("active", null))).toBeNull();
	});

	it("offers only the events of the product", () => {
		expect(eventsOf("mail")).toEqual([
			"mail.inbox.updated",
			"mail.draft.pending",
			"mail.draft.approved",
			"mail.draft.rejected",
			"mail.draft.expired",
			"mail.draft.canceled",
		]);
		expect(eventsOf("chat")).toEqual(["chat.message.created", "chat.message.updated", "chat.message.deleted"]);
		expect(eventsOf("drive")).toContain("drive.item.created");
		expect(eventsOf("drive")).not.toContain("mail.inbox.updated");
	});
});

const subscription = (
	id: string,
	event: ListedSubscription["event"],
	targetId: string,
	stopped: ListedSubscription["disabledReason"] = null,
): ListedSubscription => ({
	id,
	domain: event.startsWith("mail.") ? "mail" : event.startsWith("chat.") ? "chat" : "drive",
	event,
	targetId,
	status: stopped ? "disabled" : "active",
	disabledReason: stopped,
	endpoint: endpoint("active", null),
});

describe("webhook event check boxes", () => {
	// A second create of a saved event gives "The endpoint already has this subscription".
	it("adds and deletes only the difference between the saved events and the set check boxes", () => {
		const saved = [
			subscription("whk_1", "drive.item.created", "prn_me"),
			subscription("whk_2", "drive.item.moved", "prn_me"),
		];
		const plan = planChanges(
			saved,
			new Set([choiceKey("drive.item.created", "prn_me"), choiceKey("drive.item.deleted", "prn_me")]),
		);
		expect(plan.remove.map((row) => row.id)).toEqual(["whk_2"]);
		expect(plan.add).toEqual([{ event: "drive.item.deleted", targetId: "prn_me" }]);
	});

	it("keeps the same event of two targets as two check boxes", () => {
		const saved = [subscription("whk_1", "mail.inbox.updated", "prn_me")];
		const plan = planChanges(saved, new Set([choiceKey("mail.inbox.updated", "tmb_support")]));
		expect(plan.remove.map((row) => row.id)).toEqual(["whk_1"]);
		expect(plan.add).toEqual([{ event: "mail.inbox.updated", targetId: "tmb_support" }]);
	});

	it("names a few events, and counts many events", () => {
		expect(eventSummary("chat", "prn_me", ["chat.message.deleted", "chat.message.created"])).toBe(
			"A new message, A deleted message",
		);
		expect(eventSummary("chat", "prn_me", eventsOf("chat"))).toBe("All events");
		expect(eventSummary("drive", "drv_plans", eventsOf("drive").slice(0, 4))).toBe("4 events");
		// Mail has one event. Its name says more than "All events".
		expect(eventSummary("mail", "prn_me", ["mail.inbox.updated"])).toBe("New mail in the inbox");
	});

	// Your drive has no members and no delete, so a subscription to those events never sends.
	it("offers the member events and the drive delete only for a shared drive", () => {
		expect(eventsFor("drive", "drv_plans")).toEqual(eventsOf("drive"));
		expect(eventsFor("drive", "prn_me")).toEqual(eventsOf("drive").slice(0, 8));
		expect(eventSummary("drive", "prn_me", eventsOf("drive").slice(0, 8))).toBe("All events");
		expect(eventSummary("drive", "drv_plans", eventsOf("drive").slice(0, 8))).toBe("8 events");
	});

	// The dialog stays open after a failed call. A second save must send only the calls that remain.
	it("continues after a call that fails, and returns the subscriptions after the calls", async () => {
		const saved = [
			subscription("whk_1", "chat.message.created", "prn_me"),
			subscription("whk_2", "chat.message.updated", "prn_me"),
		];
		const selected = new Set([choiceKey("chat.message.deleted", "prn_me"), choiceKey("mail.inbox.updated", "prn_me")]);
		const calls: string[] = [];
		const applied = await applyPlan(saved, selected, {
			remove: async (row) => {
				calls.push(`remove ${row.id}`);
				if (row.id === "whk_1") throw new Error("no delete");
			},
			add: async (choice) => {
				calls.push(`add ${choice.event}`);
				if (choice.event === "mail.inbox.updated") throw new Error("limit");
				return subscription("whk_3", choice.event, choice.targetId);
			},
		});
		// The deletes run first, because a delete makes room under the limits.
		expect(calls).toEqual(["remove whk_1", "remove whk_2", "add chat.message.deleted", "add mail.inbox.updated"]);
		expect(applied.subscriptions.map((row) => row.id)).toEqual(["whk_1", "whk_3"]);
		expect(applied.errors).toHaveLength(2);
		const again = planChanges(applied.subscriptions, selected);
		expect(again.remove.map((row) => row.id)).toEqual(["whk_1"]);
		expect(again.add).toEqual([{ event: "mail.inbox.updated", targetId: "prn_me" }]);
	});

	it("makes one line for each product and target, and counts the stopped events of that line", () => {
		const groups = groupByTarget([
			subscription("whk_1", "drive.item.created", "drv_plans", "access_lost"),
			subscription("whk_2", "mail.inbox.updated", "prn_me"),
			subscription("whk_3", "drive.item.moved", "drv_plans", "access_lost"),
			subscription("whk_4", "drive.item.created", "prn_me"),
		]);
		expect(groups.map((group) => [group.domain, group.targetId, group.events.length, group.stoppedCount])).toEqual([
			["mail", "prn_me", 1, 0],
			["drive", "drv_plans", 2, 2],
			["drive", "prn_me", 1, 0],
		]);
		expect(groups[1]?.stopped).toEqual(["its creator lost access to the target"]);
	});

	// A subscription has no update operation. Without the filter in the key, a save after a change of the
	// menu only would send no call, and the webhook would keep its old filter.
	it("replaces a chat subscription when only its filter changed", () => {
		const saved = [
			{ ...subscription("whk_1", "chat.message.created", "prn_bot"), filter: "all" as const },
			{ ...subscription("whk_2", "chat.message.deleted", "prn_bot"), filter: "addressed" as const },
		];
		const selected = new Set([
			choiceKey("chat.message.created", "prn_bot", "addressed"),
			choiceKey("chat.message.deleted", "prn_bot", "addressed"),
		]);
		const plan = planChanges(saved, selected);
		expect(plan.remove.map((row) => row.id)).toEqual(["whk_1"]);
		expect(plan.add).toEqual([{ event: "chat.message.created", targetId: "prn_bot", filter: "addressed" }]);
	});

	it("changes the filter of the set chat events of one target only", () => {
		const selected = new Set([
			choiceKey("chat.message.created", "prn_bot"),
			choiceKey("chat.message.updated", "prn_bot"),
			choiceKey("chat.message.created", "prn_me"),
			choiceKey("mail.inbox.updated", "prn_bot"),
		]);
		expect(chatFilterOf(selected, "prn_bot")).toBe("all");
		// A target with no set chat event has no filter yet: the menu then shows the default.
		expect(chatFilterOf(selected, "prn_other")).toBeNull();
		const next = withChatFilter(selected, "prn_bot", "addressed");
		expect([...next].sort()).toEqual(
			[
				choiceKey("chat.message.created", "prn_bot", "addressed"),
				choiceKey("chat.message.updated", "prn_bot", "addressed"),
				choiceKey("chat.message.created", "prn_me"),
				choiceKey("mail.inbox.updated", "prn_bot"),
			].sort(),
		);
		expect(chatFilterOf(next, "prn_bot")).toBe("addressed");
		expect(chatFilterOf(next, "prn_me")).toBe("all");
	});

	// An agent has the default `addressed`. Without the saved filter, a clear and a set of a saved event
	// of an agent would replace an `all` subscription. An admin can delete it, but cannot create the new one.
	it("keeps the saved filter of a chat event that a person clears and sets again", () => {
		const created = choiceKey("chat.message.created", "prn_bot");
		const cleared = { selected: new Set<string>(), saved: new Set([created]), canAdd: true };
		const filterOf = (
			state: typeof cleared,
			event: "chat.message.created" | "chat.message.deleted" | null,
			choice?: "all" | "addressed",
		) => filterForChoice(state, event, "prn_bot", choice, "addressed");
		expect(filterOf(cleared, "chat.message.created")).toBe("all");
		// The menu shows the saved filter too, so a new event of the target gets it.
		expect(filterOf(cleared, null)).toBe("all");
		// After a choice in the menu, the person replaces the subscription on purpose.
		expect(filterOf(cleared, "chat.message.created", "addressed")).toBe("addressed");
		// A person who cannot add cannot replace a subscription, with or without a choice.
		expect(filterOf({ ...cleared, canAdd: false }, "chat.message.created", "addressed")).toBe("all");

		// A webhook with the two filters on one target, which only the API makes: each event keeps its own.
		const mixed = {
			selected: new Set([created]),
			saved: new Set([created, choiceKey("chat.message.deleted", "prn_bot", "addressed")]),
			canAdd: true,
		};
		expect(filterOf(mixed, "chat.message.deleted")).toBe("addressed");
		// A target with no saved chat event has the default of its kind.
		expect(filterForChoice(cleared, null, "prn_new", undefined, "addressed")).toBe("addressed");
	});

	// The names of the events are the same for the two filters, so the list must tell them apart.
	it("tells in the list which chat events send only the messages for the target", () => {
		const row = (id: string, event: ListedSubscription["event"], filter: "all" | "addressed") => ({
			...subscription(id, event, "prn_bot"),
			filter,
		});
		const [every] = groupByTarget([row("whk_1", "chat.message.created", "all")]);
		const [addressed] = groupByTarget([
			row("whk_1", "chat.message.created", "addressed"),
			row("whk_2", "chat.message.updated", "addressed"),
		]);
		const [mixed] = groupByTarget([
			row("whk_1", "chat.message.created", "addressed"),
			row("whk_2", "chat.message.updated", "all"),
		]);
		expect([every, addressed, mixed].map((group) => group && filterSummary(group))).toEqual([
			null,
			"Direct messages, mentions and followed threads only",
			"1 of 2: direct messages, mentions and followed threads only",
		]);
	});
});

describe("the webhook list of an agent", () => {
	const ME = "prn_me";
	const AGENT = "prn_agent";
	const listed = (id: string, ownerId: string, createdBy: string, count: number): ListedWebhookEndpoint =>
		({ id, owner_id: ownerId, created_by: createdBy, subscription_count: count }) as ListedWebhookEndpoint;
	const event = (endpoint: WebhookEndpoint, id: string): ListedSubscription => ({
		id,
		domain: "mail",
		event: "mail.inbox.updated",
		targetId: AGENT,
		status: "active",
		disabledReason: null,
		endpoint,
	});

	// A sponsor must not see, on the page of one agent, a webhook that is for a different target.
	it("has each webhook with an event of the agent, each webhook of the agent, and the unused webhooks of the person", () => {
		const withEvent = listed("whe_event", AGENT, ME, 3);
		const endpoints = [
			withEvent,
			// The agent watches a shared mailbox: no event of the agent, but the webhook belongs to the agent.
			listed("whe_team", AGENT, AGENT, 2),
			listed("whe_unused", ME, ME, 0),
			// These two are for a different target: the calendar of the person, and a different agent.
			listed("whe_calendar", ME, ME, 1),
			listed("whe_other_agent", "prn_other", ME, 0),
		];
		const foreign = { id: "whe_foreign", owner_id: "prn_cy", created_by: "prn_cy" } as WebhookEndpoint;
		const rows = webhookRows([event(withEvent, "whk_1"), event(foreign, "whk_2")], endpoints, {
			viewerId: ME,
			agentId: AGENT,
		});
		expect(rows.map((row) => [row.endpoint.id, row.subscriptions.length, row.otherCount])).toEqual([
			["whe_event", 1, 2],
			// The person cannot know the other events of the webhook of a different person.
			["whe_foreign", 1, 0],
			["whe_team", 0, 2],
			["whe_unused", 0, 0],
		]);
		// A shared mailbox or a shared drive has no owner of webhooks: only the unused webhooks of the person follow.
		const forDrive = webhookRows([], endpoints, { viewerId: ME });
		expect(forDrive.map((row) => row.endpoint.id)).toEqual(["whe_unused"]);
	});

	// The buttons of a row must agree with the server, or a person gets a button that fails.
	it("lets the creator, the owner and a manager of the owner agent manage a webhook", () => {
		const principals = new Map<string, WebhookPrincipal>([
			[AGENT, { id: AGENT, display_name: "Research Agent", kind: "agent", sponsor_id: ME }],
			["prn_cy", { id: "prn_cy", display_name: "Cy", kind: "human", sponsor_id: null }],
		]);
		const member = { id: ME, org_role: "member" } as const;
		const ofAgent = { owner_id: AGENT, created_by: AGENT };
		const ofPerson = { owner_id: "prn_cy", created_by: "prn_cy" };
		expect(managesWebhook(ofAgent, member, principals)).toBe(true);
		expect(managesWebhook(ofAgent, { id: "prn_dee", org_role: "member" }, principals)).toBe(false);
		expect(managesWebhook(ofAgent, { id: "prn_dee", org_role: "admin" }, principals)).toBe(true);
		// An admin does not manage the webhook of a person: its URL can hold a token.
		expect(managesWebhook(ofPerson, { id: "prn_dee", org_role: "owner" }, principals)).toBe(false);
		expect(
			managesWebhook({ owner_id: AGENT, created_by: "prn_cy" }, { id: "prn_cy", org_role: "member" }, principals),
		).toBe(true);
	});

	it("names the owner, and the creator only when the creator is not the owner", () => {
		const names = new Map([[AGENT, "Research Agent"]]);
		expect(ownerLine({ owner_id: AGENT, created_by: ME }, ME, names)).toBe("Owner: Research Agent · Creator: You");
		expect(ownerLine({ owner_id: ME, created_by: ME }, ME, names)).toBe("Owner: You");
		expect(ownerLine({ owner_id: "prn_cy", created_by: "prn_cy" }, ME, names)).toBe("Owner: A different member");
	});
});

// The answer to a test POST tells the person what to examine next. A receiver that refuses a bad signature answers 401 or 403.
describe("testResultText", () => {
	it.each([
		[{ delivered: true, http_status: 204, error: null }, "The receiver answered HTTP 204. The test POST arrived."],
		[
			{ delivered: false, http_status: 401, error: "http_401" },
			"The receiver answered HTTP 401. Make sure that it has the current signing secret and the auth key.",
		],
		[
			{ delivered: false, http_status: 403, error: "http_403" },
			"The receiver answered HTTP 403. Make sure that it has the current signing secret and the auth key.",
		],
		[
			{ delivered: false, http_status: 301, error: "redirect" },
			"The receiver answered HTTP 301, a redirect. Asterra does not follow a redirect: use the final URL.",
		],
		[
			{ delivered: false, http_status: 500, error: "http_500" },
			"The receiver answered HTTP 500. Look in the logs of the receiver.",
		],
		[{ delivered: false, http_status: null, error: "timeout" }, "The receiver did not answer in 15 seconds."],
		[
			{ delivered: false, http_status: null, error: "secret_unreadable" },
			"Asterra cannot open the stored secrets of this webhook. Delete the webhook and create it again.",
		],
		[
			{ delivered: false, http_status: null, error: "network" },
			"Asterra could not connect to the URL. Make sure that the host name is correct and that the receiver runs.",
		],
	] as const)("%o", (result, text) => {
		expect(testResultText(result)).toBe(text);
	});
});
