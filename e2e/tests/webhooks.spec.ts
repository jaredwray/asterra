import type { BrowserContext } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { type Agent, createAgent, deleteAgents } from "../support/agents.ts";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

// These tests use the page of one agent. A parallel run would add events to the wrong webhook.
test.describe.configure({ mode: "serial" });

interface Subscription {
	event: string;
	endpoint_id: string;
	/** The messages that a chat subscription sends. */
	filter?: string;
}

/** The filter of each chat subscription of one endpoint, from the REST API. */
async function chatFiltersOf(context: BrowserContext, endpointId: string) {
	const response = await context.request.get("/api/v1/chat/webhook-subscriptions");
	expect(response.ok(), "list of chat subscriptions").toBe(true);
	const { subscriptions } = (await response.json()) as { subscriptions: Subscription[] };
	return subscriptions
		.filter((subscription) => subscription.endpoint_id === endpointId)
		.map((subscription) => `${subscription.event} ${subscription.filter}`)
		.sort();
}

/** The endpoint with this label, from the REST API. */
async function endpointOf(context: BrowserContext, label: string) {
	const response = await context.request.get("/api/v1/webhooks/endpoints");
	const { endpoints } = (await response.json()) as {
		endpoints: { id: string; label: string; signature_scheme: string }[];
	};
	const endpoint = endpoints.find((candidate) => candidate.label === label);
	expect(endpoint, `endpoint ${label}`).toBeDefined();
	return endpoint;
}

async function endpointId(context: BrowserContext, label: string): Promise<string> {
	return (await endpointOf(context, label))?.id ?? "";
}

test("a sponsor sends the events of an agent to a webhook, and an admin can only clear them", async ({ browser }) => {
	const sponsor = await signIn(browser, "chidi");
	const label = unique("Agent hook");
	const created = await sponsor.request.post("/api/v1/webhooks/endpoints", {
		headers: { origin: BASE_URL, "content-type": "application/json" },
		data: { url: "https://hooks.example.com/agent", label },
	});
	expect(created.ok(), `endpoint: ${await created.text()}`).toBe(true);
	const page = await sponsor.newPage();
	await page.goto("/admin/members");
	await page.getByRole("link", { name: /^Research Agent/ }).click();

	// An endpoint with no events stays in the list. Edit events adds the first events.
	const pending = page.getByRole("row").filter({ hasText: label });
	await pending.getByRole("button", { name: `Edit events of ${label}` }).click();
	const add = page.getByRole("dialog", { name: `Events of ${label}` });
	// An agent starts with only the messages for it, so a busy room does not send a POST for each message.
	const addressed = "Direct messages, mentions and followed threads";
	await expect(add.getByRole("combobox", { name: "Messages" })).toContainText(addressed);
	// The hint under the menu tells what each check box sends for the choice. An edit and a delete have their own rule.
	await expect(add.getByRole("combobox", { name: "Messages" })).toHaveAccessibleDescription(
		"Only these messages send a POST. An edit counts when the message is one of these after the edit. A delete counts when the message was one of these before the delete, or when a different member deletes a message of the agent.",
	);
	await add.getByRole("group", { name: "Send a POST for" }).getByLabel("An edited message").check();
	await add.getByLabel("A new item").check();
	await add.getByRole("button", { name: "Save" }).click();
	const row = page.getByRole("row").filter({ hasText: label });
	await expect(row).toContainText(`An edited message (${addressed} only)`);
	await expect(row).toContainText("A new item");
	const id = await endpointId(sponsor, label);
	expect(await chatFiltersOf(sponsor, id)).toEqual(["chat.message.updated addressed"]);

	// A different filter replaces the saved subscription, and a new event gets the filter of the menu.
	await row.getByRole("button", { name: `Edit events of ${label}` }).click();
	const edit = page.getByRole("dialog", { name: `Events of ${label}` });
	await edit.getByRole("combobox", { name: "Messages" }).click();
	await page.getByRole("option", { name: "Each message" }).click();
	await expect(edit.getByRole("combobox", { name: "Messages" })).toHaveAccessibleDescription(
		"Each message in the rooms and direct messages of the agent sends a POST.",
	);
	await edit.getByLabel("A new message").check();
	await edit.getByRole("button", { name: "Save" }).click();
	await expect(row).toContainText("A new message, An edited message");
	await expect(row).not.toContainText(addressed);
	expect(await chatFiltersOf(sponsor, id)).toEqual(["chat.message.created all", "chat.message.updated all"]);

	// An admin who is not the sponsor sees the same webhook. The admin can clear an event, but cannot set one.
	const admin = await signIn(browser, "tomasz");
	const adminPage = await admin.newPage();
	await adminPage.goto("/admin/members");
	await adminPage.getByRole("link", { name: /^Research Agent/ }).click();
	const adminRow = adminPage.getByRole("row").filter({ hasText: label });
	await adminRow.getByRole("button", { name: `Edit events of ${label}` }).click();
	const events = adminPage.getByRole("dialog", { name: `Events of ${label}` });
	await expect(events.getByLabel("A new item")).toBeChecked();
	await expect(events.getByLabel("A moved item")).toBeDisabled();
	// A different filter adds a subscription, and the admin cannot add one.
	await expect(events.getByRole("combobox", { name: "Messages" })).toBeDisabled();
	await events.getByLabel("A new item").uncheck();
	await events.getByRole("button", { name: "Save" }).click();
	await expect(adminRow).toContainText("An edited message");
	await expect(adminRow).not.toContainText("A new item");

	await sponsor.request.delete(`/api/v1/webhooks/endpoints/${id}`, { headers: { origin: BASE_URL } });
	await sponsor.close();
	await admin.close();
});

test("add webhook always creates a new webhook, even when the sponsor has a webhook for a different target", async ({
	browser,
}) => {
	const sponsor = await signIn(browser, "chidi");
	const label = unique("Calendar hook");
	const created = await sponsor.request.post("/api/v1/webhooks/endpoints", {
		headers: { origin: BASE_URL, "content-type": "application/json" },
		data: { url: "https://hooks.example.com/calendar", label },
	});
	expect(created.ok(), `endpoint: ${await created.text()}`).toBe(true);
	const { endpoint } = (await created.json()) as { endpoint: { id: string } };
	// An event of the calendar of the sponsor keeps the endpoint off the agent list.
	const subscribed = await sponsor.request.post("/api/v1/calendar/webhook-subscriptions", {
		headers: { origin: BASE_URL, "content-type": "application/json" },
		data: { endpoint_id: endpoint.id, event: "calendar.event.created" },
	});
	expect(subscribed.ok(), `subscription: ${await subscribed.text()}`).toBe(true);
	const page = await sponsor.newPage();
	await page.goto("/admin/members");
	await page.getByRole("link", { name: /^Research Agent/ }).click();
	await expect(page.getByRole("row").filter({ hasText: label })).toHaveCount(0);

	await page.getByRole("button", { name: "Add webhook" }).click();
	const add = page.getByRole("dialog", { name: "Add a webhook for Research Agent" });
	await expect(add.getByLabel("Receiver URL")).toBeFocused();
	await expect(add.getByRole("combobox", { name: "Webhook" })).toHaveCount(0);
	await expect(add).not.toContainText(label);
	await add.getByRole("button", { name: "Cancel" }).click();

	await sponsor.request.delete(`/api/v1/webhooks/endpoints/${endpoint.id}`, { headers: { origin: BASE_URL } });
	await sponsor.close();
});

test("a sponsor creates a webhook on the agent page, and Settings does not list it", async ({ browser }) => {
	const sponsor = await signIn(browser, "chidi");
	const page = await sponsor.newPage();
	const label = unique("Card hook");
	await page.goto("/admin/members");
	await page.getByRole("link", { name: /^Research Agent/ }).click();

	await page.getByRole("button", { name: "Add webhook" }).click();
	const add = page.getByRole("dialog", { name: "Add a webhook for Research Agent" });
	await add.getByLabel("Receiver URL").fill("https://hooks.example.com/card");
	await add.getByLabel("Label (optional)").fill(label);
	// The default is Standard Webhooks. This receiver verifies only the signature form of Stripe.
	await add.getByRole("combobox", { name: "Signature" }).click();
	await page.getByRole("option", { name: /^Stripe style/ }).click();
	await add.getByLabel("An edited message").check();
	await add.getByRole("button", { name: "Add webhook" }).click();
	await page.getByRole("dialog", { name: "Copy the signing secret" }).getByRole("button", { name: "Done" }).click();

	const row = page.getByRole("row").filter({ hasText: label });
	await expect(row).toContainText("An edited message");
	expect((await endpointOf(sponsor, label))?.signature_scheme).toBe("stripe");
	const id = await endpointId(sponsor, label);
	expect(await chatFiltersOf(sponsor, id)).toEqual(["chat.message.updated addressed"]);

	const sections = [
		["/settings/account", "Account"],
		["/settings/notifications", "Notifications"],
		["/settings/security", "Security"],
		["/settings/api-keys", "API tokens"],
	] as const;
	for (const [path, title] of sections) {
		await page.goto(path);
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		await expect(page.getByRole("heading", { name: "Webhooks" })).toHaveCount(0);
		await expect(page.getByText(label)).toHaveCount(0);
	}

	await page.goto("/admin/members");
	await page.getByRole("link", { name: /^Research Agent/ }).click();
	await page
		.getByRole("row")
		.filter({ hasText: label })
		.getByRole("button", { name: `Delete webhook ${label}` })
		.click();
	await page
		.getByRole("dialog", { name: "Delete this webhook?" })
		.getByRole("button", { name: "Delete webhook" })
		.click();
	await expect(page.getByRole("row").filter({ hasText: label })).toHaveCount(0);
	const listed = await sponsor.request.get("/api/v1/webhooks/endpoints");
	const { endpoints } = (await listed.json()) as { endpoints: { id: string }[] };
	expect(endpoints.some((endpoint) => endpoint.id === id)).toBe(false);
	await sponsor.close();
});

test("a save that fails in part stays open, and a second save sends only the remaining event", async ({ browser }) => {
	const sponsor = await signIn(browser, "chidi");
	const label = unique("Flaky agent hook");
	const created = await sponsor.request.post("/api/v1/webhooks/endpoints", {
		headers: { origin: BASE_URL, "content-type": "application/json" },
		data: { url: "https://hooks.example.com/flaky-agent", label },
	});
	expect(created.ok(), `endpoint: ${await created.text()}`).toBe(true);
	const page = await sponsor.newPage();
	// The server refuses the next chat subscription. The other calls go to the server.
	let refuse = true;
	let chatCreates = 0;
	await page.route("**/api/v1/chat/webhook-subscriptions", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		chatCreates += 1;
		if (!refuse) return route.continue();
		refuse = false;
		await route.fulfill({
			status: 409,
			contentType: "application/problem+json",
			body: JSON.stringify({ title: "Conflict", detail: "A test refused this event.", code: "conflict" }),
		});
	});
	await page.goto("/admin/members");
	await page.getByRole("link", { name: /^Research Agent/ }).click();

	const pending = page.getByRole("row").filter({ hasText: label });
	await pending.getByRole("button", { name: `Edit events of ${label}` }).click();
	const add = page.getByRole("dialog", { name: `Events of ${label}` });
	await add.getByRole("group", { name: "Send a POST for" }).getByLabel("An edited message").check();
	await add.getByLabel("A new item").check();
	await add.getByRole("button", { name: "Save" }).click();
	await expect(add.getByRole("alert")).toContainText("Asterra did not save each event. A test refused this event.");
	expect(chatCreates).toBe(1);

	await add.getByRole("button", { name: "Save" }).click();
	await expect(add).toHaveCount(0);
	expect(chatCreates).toBe(2);
	const row = page.getByRole("row").filter({ hasText: label });
	await expect(row).toContainText("An edited message");
	await expect(row).toContainText("A new item");
	const id = await endpointId(sponsor, label);
	expect(await chatFiltersOf(sponsor, id)).toEqual(["chat.message.updated addressed"]);

	await sponsor.request.delete(`/api/v1/webhooks/endpoints/${id}`, { headers: { origin: BASE_URL } });
	await sponsor.close();
});

test("a new webhook shows its secret when an event fails", async ({ browser }) => {
	const sponsor = await signIn(browser, "chidi");
	const page = await sponsor.newPage();
	const label = unique("Secret hook");
	let refuse = true;
	await page.route("**/api/v1/chat/webhook-subscriptions", async (route) => {
		if (route.request().method() !== "POST" || !refuse) return route.continue();
		refuse = false;
		await route.fulfill({
			status: 409,
			contentType: "application/problem+json",
			body: JSON.stringify({ title: "Conflict", detail: "A test refused this event.", code: "conflict" }),
		});
	});
	await page.goto("/admin/members");
	await page.getByRole("link", { name: /^Research Agent/ }).click();

	await page.getByRole("button", { name: "Add webhook" }).click();
	const add = page.getByRole("dialog", { name: "Add a webhook for Research Agent" });
	await add.getByLabel("Receiver URL").fill("https://hooks.example.com/secret");
	await add.getByLabel("Label (optional)").fill(label);
	await add.getByRole("group", { name: "Send a POST for" }).getByLabel("An edited message").check();
	await add.getByLabel("A new item").check();
	await add.getByRole("button", { name: "Add webhook" }).click();

	const secret = page.getByRole("dialog", { name: "Copy the signing secret" });
	await expect(secret.getByLabel(/Signing secret/)).toHaveValue(/^whsec_/);
	await expect(secret.getByRole("alert")).toContainText(
		"Asterra created the webhook, but did not add each event. A test refused this event.",
	);
	await secret.getByRole("button", { name: "Done" }).click();

	const row = page.getByRole("row").filter({ hasText: label });
	await expect(row).toContainText("A new item");
	await expect(row).not.toContainText("An edited message");
	const id = await endpointId(sponsor, label);
	await sponsor.request.delete(`/api/v1/webhooks/endpoints/${id}`, { headers: { origin: BASE_URL } });
	await sponsor.close();
});

test("an endpoint with no events stays on the agent page until the sponsor deletes it", async ({ browser }) => {
	const sponsor = await signIn(browser, "chidi");
	const page = await sponsor.newPage();
	const label = unique("Empty hook");
	await page.goto("/admin/members");
	await page.getByRole("link", { name: /^Research Agent/ }).click();

	await page.getByRole("button", { name: "Add webhook" }).click();
	const add = page.getByRole("dialog", { name: "Add a webhook for Research Agent" });
	await add.getByLabel("Receiver URL").fill("https://hooks.example.com/empty");
	await add.getByLabel("Label (optional)").fill(label);
	await add.getByRole("button", { name: "Add webhook" }).click();
	await page.getByRole("dialog", { name: "Copy the signing secret" }).getByRole("button", { name: "Done" }).click();

	const row = page.getByRole("row").filter({ hasText: label });
	await expect(row).toContainText("No events");
	await row.getByRole("button", { name: `Delete webhook ${label}` }).click();
	await page
		.getByRole("dialog", { name: "Delete this webhook?" })
		.getByRole("button", { name: "Delete webhook" })
		.click();
	await expect(page.getByRole("row").filter({ hasText: label })).toHaveCount(0);
	const listed = await sponsor.request.get("/api/v1/webhooks/endpoints");
	const { endpoints } = (await listed.json()) as { endpoints: { label: string }[] };
	expect(endpoints.some((endpoint) => endpoint.label === label)).toBe(false);
	await sponsor.close();
});

/** The labels of the endpoints that the agent lists with its own key. */
async function labelsOf(agent: Agent): Promise<string[]> {
	const response = await agent.get("/api/v1/webhooks/endpoints");
	expect(response.ok(), `endpoints of the agent: ${await response.text()}`).toBe(true);
	const { endpoints } = (await response.json()) as { endpoints: { label: string }[] };
	return endpoints.map((endpoint) => endpoint.label).sort();
}

test("a webhook from the agent page belongs to the agent, and the sponsor gives an older webhook to the agent", async ({
	browser,
	request,
}) => {
	const sponsor = await signIn(browser, "tomasz");
	const name = unique("Hook Agent");
	const agent = await createAgent(sponsor, request, name);
	try {
		// A webhook with no owner in the request belongs to the sponsor. The agent does not see it.
		const older = unique("Older hook");
		const headers = { origin: BASE_URL, "content-type": "application/json" };
		const created = await sponsor.request.post("/api/v1/webhooks/endpoints", {
			headers,
			data: { url: "https://hooks.example.com/older", label: older },
		});
		expect(created.ok(), `endpoint: ${await created.text()}`).toBe(true);
		const { endpoint } = (await created.json()) as { endpoint: { id: string } };
		const subscribed = await sponsor.request.post("/api/v1/mail/webhook-subscriptions", {
			headers,
			data: { endpoint_id: endpoint.id, mailbox_id: agent.id },
		});
		expect(subscribed.ok(), `subscription: ${await subscribed.text()}`).toBe(true);

		const page = await sponsor.newPage();
		await page.goto("/admin/members");
		await page.getByRole("link", { name: new RegExp(`^${name}`) }).click();
		const label = unique("Owned hook");
		await page.getByRole("button", { name: "Add webhook" }).click();
		const add = page.getByRole("dialog", { name: `Add a webhook for ${name}` });
		// The dialog tells whose webhook this is, and whose events it gets.
		await expect(add).toContainText(`${name} is the owner of the new webhook`);
		await expect(add).toContainText(`The webhook gets only the events of ${name} that you select.`);
		await add.getByLabel("Receiver URL").fill("https://hooks.example.com/owned");
		await add.getByLabel("Label (optional)").fill(label);
		await add.getByLabel("New mail in the inbox").check();
		await add.getByRole("button", { name: "Add webhook" }).click();
		await page.getByRole("dialog", { name: "Copy the signing secret" }).getByRole("button", { name: "Done" }).click();

		const ownedRow = page.getByRole("row").filter({ hasText: label });
		await expect(ownedRow).toContainText(`Owner: ${name} · Creator: You`);
		const olderRow = page.getByRole("row").filter({ hasText: older });
		await expect(olderRow).toContainText("Owner: You");
		await expect(olderRow).not.toContainText("Creator:");
		expect(await labelsOf(agent)).toEqual([label]);

		await olderRow.getByRole("button", { name: `Give webhook ${older} to ${name}` }).click();
		const give = page.getByRole("dialog", { name: `Give this webhook to ${name}?` });
		await give.getByRole("button", { name: "Give webhook" }).click();
		await expect(olderRow).toContainText(`Owner: ${name} · Creator: You`);
		await expect(olderRow.getByRole("button", { name: `Give webhook ${older} to ${name}` })).toHaveCount(0);
		expect(await labelsOf(agent)).toEqual([label, older].sort());
		// The agent also sees the events of its webhooks.
		const events = await agent.get("/api/v1/mail/webhook-subscriptions");
		const { subscriptions } = (await events.json()) as { subscriptions: { endpoint: { label: string } }[] };
		expect(subscriptions.map((subscription) => subscription.endpoint.label).sort()).toEqual([label, older].sort());
	} finally {
		// The webhooks of the agent go with the agent.
		await deleteAgents(sponsor, [agent.id]);
		await sponsor.close();
	}
});

// The signing secret shows once. The creator can make a new one, and a test POST shows the answer of the receiver.
test("the creator makes a new signing secret and sends a test POST from the agent page", async ({ browser }) => {
	const sponsor = await signIn(browser, "chidi");
	const label = unique("Rotate hook");
	const created = await sponsor.request.post("/api/v1/webhooks/endpoints", {
		headers: { origin: BASE_URL, "content-type": "application/json" },
		data: { url: "https://hooks.example.com/rotate", label },
	});
	expect(created.ok(), `endpoint: ${await created.text()}`).toBe(true);
	const { endpoint } = (await created.json()) as { endpoint: { id: string; secret: string } };
	const page = await sponsor.newPage();
	await page.goto("/admin/members");
	await page.getByRole("link", { name: /^Research Agent/ }).click();

	const row = page.getByRole("row").filter({ hasText: label });
	await row.getByRole("button", { name: `New signing secret for ${label}` }).click();
	await page
		.getByRole("dialog", { name: "Make a new signing secret?" })
		.getByRole("button", { name: "Make new secret" })
		.click();
	const secret = page.getByRole("dialog", { name: "Copy the new signing secret" });
	const shown = await secret.getByLabel(`Signing secret of “${label}”`).inputValue();
	expect(shown).toMatch(/^whsec_/);
	expect(shown).not.toBe(endpoint.secret);
	await expect(secret).toContainText("The old secret also signs each POST until");

	// The answer depends on the network of the test machine. Each answer of the receiver has one of these texts.
	// A refused call (for example rate_limited) shows its error message instead, and fails this check.
	await secret.getByRole("button", { name: "Send a test POST" }).click();
	await expect(secret.getByRole("status")).toHaveText(
		/^(The receiver answered HTTP \d{3}\.|The receiver did not answer in|Asterra could not connect to the URL\.)/,
		{ timeout: 30_000 },
	);
	await secret.getByRole("button", { name: "Done" }).click();
	await expect(row).toContainText("The old signing secret also signs until");

	await sponsor.request.delete(`/api/v1/webhooks/endpoints/${endpoint.id}`, { headers: { origin: BASE_URL } });
	await sponsor.close();
});
