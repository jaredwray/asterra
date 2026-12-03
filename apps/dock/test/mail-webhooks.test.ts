import { env } from "cloudflare:workers";
import { WEBHOOK_LIMITS } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import webhookMigration from "../migrations/0009_webhooks.sql?raw";
import chatWebhookMigration from "../migrations/0011_chat_webhooks.sql?raw";
import {
	type Actor,
	api,
	callTool,
	captureWebhookEvents,
	codeOf,
	consumeWebhooks,
	createActor,
	drainWebhookEvents,
	holdWebhookEvents,
	inject,
	ownKey,
	PASSWORD,
	rawMessage,
	receiveWebhooks,
	request,
	SEALED,
	SETUP_TOKEN,
	seedOrg,
	setLegacyScopes,
	webhookEventRows,
	withEnv,
} from "./helpers.ts";

// Webhooks: a URL outside Asterra gets a signed POST, with no mail content, when new mail arrives in the
// inbox of a mailbox. The rules of who can watch which mailbox are the rules of subscriptions/listen, and
// a person can also watch the mailbox of an agent that they sponsor.

const HOOK = "https://hooks.example.com/asterra";

/** An auth key that an agent sets on its endpoint. */
const KEY_OF_AGENT = "tok_live_agent_0123456789";

let owner: Actor;
let ada: Actor;
let bot: Actor;
let cy: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	cy = await createActor(owner, { kind: "human", display_name: "Cy", address: "cy@dock.test", password: PASSWORD });
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** A team mailbox with the given members. */
async function teamMailbox(memberIds: string[]): Promise<string> {
	const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
		display_name: "Support",
		address: "support@dock.test",
		member_ids: memberIds,
	});
	return team_mailbox.id;
}

/** Lets the bot create webhooks to each host. */
async function allowAnyHost(): Promise<void> {
	await ada.call("directory.update_agent_policy", { principal_id: bot.id, mode: "any" });
}

/** A delivery job, as the consumer makes one from an event. A retry has a later `attempt`. */
function deliveryJob(
	webhook: { id: string; mailbox_id: string },
	eventId = "evt_01JC0000000000000000000000",
	attempt = 1,
) {
	return {
		v: 1,
		kind: "delivery",
		webhookId: webhook.id,
		mailboxId: webhook.mailbox_id,
		eventId,
		occurredAt: Date.now(),
		attempt,
	};
}

/** The fields a test reads. A stopped subscription hides the endpoint. Failures stay on the endpoint. */
function present(subscription: {
	id: string;
	endpoint_id: string;
	mailbox_id: string;
	status: "active" | "disabled";
	disabled_reason: "access_lost" | "credential_revoked" | null;
	endpoint: {
		url: string;
		label: string;
		created_by: string;
		status: "active" | "disabled";
		disabled_reason: "failures" | "gone" | "credential_revoked" | "policy_denied" | null;
		has_auth_key: boolean;
		header_name: string | null;
		consecutive_failures: number;
		last_error: string | null;
		last_delivery_at: string | null;
		last_failure_at: string | null;
	};
	secret?: string;
}) {
	const stopped = subscription.status === "disabled";
	return {
		id: subscription.id,
		endpoint_id: subscription.endpoint_id,
		mailbox_id: subscription.mailbox_id,
		url: subscription.endpoint.url,
		label: subscription.endpoint.label,
		created_by: subscription.endpoint.created_by,
		status: stopped ? subscription.status : subscription.endpoint.status,
		disabled_reason: stopped ? subscription.disabled_reason : subscription.endpoint.disabled_reason,
		has_auth_key: subscription.endpoint.has_auth_key,
		header_name: subscription.endpoint.header_name,
		consecutive_failures: subscription.endpoint.consecutive_failures,
		last_error: subscription.endpoint.last_error,
		last_delivery_at: subscription.endpoint.last_delivery_at,
		last_failure_at: subscription.endpoint.last_failure_at,
		...(subscription.secret !== undefined ? { secret: subscription.secret } : {}),
	};
}

/** Creates an endpoint and one mail subscription. The id is the subscription id. */
async function createMail(
	caller: Actor,
	input: {
		url: string;
		mailbox_id?: string;
		label?: string;
		auth_key?: string;
		header?: { name: string; value: string };
		signature_scheme?: "standard" | "stripe";
	},
) {
	const { endpoint } = await caller.call("webhooks.create_endpoint", {
		url: input.url,
		...(input.label !== undefined ? { label: input.label } : {}),
		...(input.auth_key !== undefined ? { auth_key: input.auth_key } : {}),
		...(input.header !== undefined ? { header: input.header } : {}),
		...(input.signature_scheme !== undefined ? { signature_scheme: input.signature_scheme } : {}),
	});
	const { subscription } = await caller.call("mail.create_webhook_subscription", {
		endpoint_id: endpoint.id,
		...(input.mailbox_id !== undefined ? { mailbox_id: input.mailbox_id } : {}),
	});
	return { webhook: present({ ...subscription, secret: endpoint.secret }) };
}

async function listMail(caller: Actor, mailboxId?: string) {
	const { subscriptions } = await caller.call(
		"mail.list_webhook_subscriptions",
		mailboxId !== undefined ? { mailbox_id: mailboxId } : {},
	);
	return { webhooks: subscriptions.map((subscription) => present(subscription)) };
}

async function updateMail(
	caller: Actor,
	input: {
		webhook_id: string;
		label?: string;
		auth_key?: string | null;
		header?: { name: string; value: string } | null;
		signature_scheme?: "standard" | "stripe";
	},
) {
	const found = await env.DIRECTORY.prepare("SELECT endpoint_id FROM webhook_subscriptions WHERE id = ?")
		.bind(input.webhook_id)
		.first<{ endpoint_id: string }>();
	const { endpoint } = await caller.call("webhooks.update_endpoint", {
		endpoint_id: found?.endpoint_id ?? input.webhook_id,
		...(input.label !== undefined ? { label: input.label } : {}),
		...(input.auth_key !== undefined ? { auth_key: input.auth_key } : {}),
		...(input.header !== undefined ? { header: input.header } : {}),
		...(input.signature_scheme !== undefined ? { signature_scheme: input.signature_scheme } : {}),
	});
	return { webhook: endpoint };
}

async function deleteMail(caller: Actor, input: { webhook_id: string }) {
	return caller.call("mail.delete_webhook_subscription", { subscription_id: input.webhook_id });
}

/** An event id that differs for each `n`. */
const eventId = (n: number) => `evt_01JC00000000000000000000${String(n).padStart(2, "0")}`;

/** The webhook with this id, as the caller lists it. */
async function webhookOf(caller: Actor, id: string, mailboxId?: string) {
	const { webhooks } = await listMail(caller, mailboxId);
	return webhooks.find((webhook) => webhook.id === id);
}

/** The signature that a receiver computes, as Standard Webhooks specifies, to verify a POST. */
async function receiverSignature(secret: string, content: string): Promise<string> {
	const keyBytes = Uint8Array.from(atob(secret.slice("whsec_".length)), (char) => char.charCodeAt(0));
	const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(content)));
	return `v1,${btoa(String.fromCharCode(...mac))}`;
}

describe("creating webhooks", () => {
	it("creates a webhook whose signing secret is shown only once", async () => {
		const { webhook } = await createMail(ada, { url: HOOK });
		expect(webhook).toMatchObject({
			mailbox_id: ada.id,
			url: HOOK,
			label: "hooks.example.com",
			created_by: ada.id,
			status: "active",
			disabled_reason: null,
		});
		// whsec_ and the base64 of 32 bytes.
		expect(webhook.secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
		const { webhooks } = await listMail(ada);
		expect(webhooks.map((listed) => listed.id)).toEqual([webhook.id]);
		expect(webhooks[0]).not.toHaveProperty("secret");
	});

	// A POST to a private or local host, or to the deployment itself, must never leave the Worker.
	it("refuses a URL that is not https with a public host name", async () => {
		for (const url of [
			"http://hooks.example.com/asterra",
			"https://127.0.0.1/asterra",
			"https://0x7f.1/asterra",
			"https://[::1]/asterra",
			"https://localhost/asterra",
			"https://intranet/asterra",
			"https://printer.local/asterra",
			"https://user:secret@hooks.example.com/asterra",
			"https://hooks.example.com:8443/asterra",
			"https://hooks.example.com/asterra#part",
			"https://dock.test/hooks",
			"not a url",
		]) {
			expect(await codeOf(createMail(ada, { url })), url).toBe("invalid");
		}
	});

	it("watches the own mailbox, a team mailbox of a member, and the mailbox of an agent of its sponsor only", async () => {
		const team = await teamMailbox([ada.id]);
		expect((await createMail(ada, { mailbox_id: team, url: HOOK })).webhook.mailbox_id).toBe(team);
		expect((await createMail(ada, { mailbox_id: bot.id, url: HOOK })).webhook.mailbox_id).toBe(bot.id);
		expect(await codeOf(createMail(cy, { mailbox_id: team, url: HOOK }))).toBe("forbidden");
		// A webhook tells when mail arrives. A member that cannot read the mailbox cannot watch it.
		await owner.call("directory.add_team_mailbox_member", {
			mailbox_id: team,
			principal_id: cy.id,
			scopes: ["mail.send"],
		});
		expect(await codeOf(createMail(cy, { mailbox_id: team, url: HOOK }))).toBe("forbidden");
		// The owner can read the mail of the bot, but is not its sponsor.
		expect(await codeOf(createMail(owner, { mailbox_id: bot.id, url: HOOK }))).toBe("forbidden");
		expect(await codeOf(createMail(cy, { mailbox_id: ada.id, url: HOOK }))).toBe("forbidden");
		await allowAnyHost();
		expect(await codeOf(createMail(bot, { mailbox_id: ada.id, url: HOOK }))).toBe("forbidden");
	});

	// A webhook URL can carry data out, so an agent can use only the hosts that its sponsor allows.
	it("lets an agent use only a host that its outbound policy allows", async () => {
		expect(await codeOf(createMail(bot, { url: HOOK }))).toBe("policy_denied");
		await ada.call("directory.update_agent_policy", {
			principal_id: bot.id,
			mode: "allowlist",
			allowlist: ["ops@hooks.example.com"],
		});
		expect(await codeOf(createMail(bot, { url: HOOK }))).toBe("policy_denied");
		await ada.call("directory.update_agent_policy", {
			principal_id: bot.id,
			mode: "allowlist",
			allowlist: ["hooks.example.com"],
		});
		expect((await createMail(bot, { url: HOOK })).webhook.created_by).toBe(bot.id);
		const other = "https://other.example.org/asterra";
		expect(await codeOf(createMail(bot, { url: other }))).toBe("policy_denied");
		await allowAnyHost();
		expect((await createMail(bot, { url: other })).webhook.url).toBe(other);
	});

	it("needs a credential with the mail.webhooks scope", async () => {
		const { api_key } = await ada.call("account.create_api_key", { label: "read only", scopes: ["mail.read"] });
		const narrow = api(api_key.secret);
		expect(await codeOf(narrow("webhooks.create_endpoint", { url: HOOK }))).toBe("forbidden");
		expect(await codeOf(narrow("mail.list_webhook_subscriptions"))).toBe("forbidden");
	});

	it("limits the webhooks of each creator", async () => {
		for (let i = 0; i < WEBHOOK_LIMITS.subscriptionsPerCreator; i++) await createMail(ada, { url: `${HOOK}/${i}` });
		expect(await codeOf(createMail(ada, { url: HOOK }))).toBe("conflict");
	});

	// The other members cannot delete a webhook of a member, so a disabled one must not fill the mailbox.
	it("limits the active webhooks of each mailbox", async () => {
		const dee = await createActor(owner, {
			kind: "human",
			display_name: "Dee",
			address: "dee@dock.test",
			password: PASSWORD,
		});
		const team = await teamMailbox([ada.id, cy.id, dee.id]);
		const created = [];
		for (const member of [ada, cy]) {
			for (let i = 0; i < WEBHOOK_LIMITS.perTarget / 2; i++) {
				created.push((await createMail(member, { mailbox_id: team, url: `${HOOK}/${i}` })).webhook);
			}
		}
		expect(await codeOf(createMail(dee, { mailbox_id: team, url: HOOK }))).toBe("conflict");
		receiveWebhooks(() => new Response(null, { status: 410 }));
		await consumeWebhooks([deliveryJob(created[0] as (typeof created)[number])]);
		expect((await createMail(dee, { mailbox_id: team, url: HOOK })).webhook.mailbox_id).toBe(team);
	});

	// Parity: the MCP endpoint gives the handler the origin of the request, as REST does.
	it("lets an agent create a webhook with an MCP tool call", async () => {
		await allowAnyHost();
		const created = await callTool(bot.key, "webhooks_create_endpoint", { url: HOOK });
		expect(created.isError).toBeFalsy();
		const endpointId = (created.structuredContent as { endpoint: { id: string; secret: string } }).endpoint.id;
		expect((created.structuredContent as { endpoint: { secret: string } }).endpoint.secret).toEqual(expect.any(String));
		const result = await callTool(bot.key, "mail_create_webhook_subscription", { endpoint_id: endpointId });
		expect(result.isError).toBeFalsy();
		expect(result.structuredContent).toMatchObject({ subscription: { mailbox_id: bot.id } });
		const refused = await callTool(bot.key, "webhooks_create_endpoint", { url: "https://dock.test/hooks" });
		expect(refused.isError).toBe(true);
	});
});

describe("listing and deleting webhooks", () => {
	it("shows each caller their own webhooks, and each webhook of a managed mailbox to its managers", async () => {
		const team = await teamMailbox([ada.id, cy.id]);
		const forBot = (await createMail(ada, { mailbox_id: bot.id, url: HOOK })).webhook;
		const inTeam = (await createMail(ada, { mailbox_id: team, url: HOOK })).webhook;
		await allowAnyHost();
		const byBot = (await createMail(bot, { url: HOOK })).webhook;
		const ids = async (caller: Actor, mailboxId?: string) =>
			(await listMail(caller, mailboxId)).webhooks.map((webhook) => webhook.id).sort();

		// An agent does not see the webhook that its sponsor created for it: its URL can hold a token.
		expect(await ids(bot)).toEqual([byBot.id]);
		expect(await ids(bot, bot.id)).toEqual([byBot.id]);
		expect(await ids(ada)).toEqual([forBot.id, inTeam.id].sort());
		expect(await ids(ada, bot.id)).toEqual([forBot.id, byBot.id].sort());
		expect(await ids(owner, bot.id)).toEqual([forBot.id, byBot.id].sort());
		// The members of a team mailbox do not see the webhooks of the other members. An admin sees each one.
		expect(await ids(cy, team)).toEqual([]);
		expect(await ids(owner, team)).toEqual([inTeam.id]);
		expect(await codeOf(listMail(cy, bot.id))).toBe("forbidden");
	});

	it("lets the creator and the managers of the mailbox delete a webhook", async () => {
		const team = await teamMailbox([ada.id, cy.id]);
		const forBot = (await createMail(ada, { mailbox_id: bot.id, url: HOOK })).webhook;
		const own = (await createMail(ada, { url: HOOK })).webhook;
		const inTeam = (await createMail(ada, { mailbox_id: team, url: HOOK })).webhook;
		await allowAnyHost();
		const byBot = (await createMail(bot, { url: HOOK })).webhook;

		expect(await codeOf(deleteMail(cy, { webhook_id: forBot.id }))).toBe("not_found");
		expect(await codeOf(deleteMail(cy, { webhook_id: inTeam.id }))).toBe("not_found");
		// The webhook that the sponsor created for the agent belongs to the sponsor.
		expect(await codeOf(deleteMail(bot, { webhook_id: forBot.id }))).toBe("not_found");
		expect(await deleteMail(ada, { webhook_id: forBot.id })).toEqual({ deleted: true });
		expect(await deleteMail(owner, { webhook_id: byBot.id })).toEqual({ deleted: true });
		expect(await deleteMail(owner, { webhook_id: inTeam.id })).toEqual({ deleted: true });
		expect(await deleteMail(ada, { webhook_id: own.id })).toEqual({ deleted: true });
		expect(await codeOf(deleteMail(ada, { webhook_id: own.id }))).toBe("not_found");
	});

	// A deleted principal can see nothing, and each webhook holds a signing secret.
	it("deletes the webhooks of a principal with the principal", async () => {
		await createMail(cy, { url: HOOK });
		await owner.call("directory.delete_principal", { principal_id: cy.id });
		// An endpoint that the sponsor gave to an agent can have an event of the sponsor. It goes back to the sponsor.
		const { endpoint } = await ada.call("webhooks.create_endpoint", { url: HOOK, owner_id: bot.id });
		const own = await ada.call("mail.create_webhook_subscription", { endpoint_id: endpoint.id });
		await ada.call("mail.create_webhook_subscription", { endpoint_id: endpoint.id, mailbox_id: bot.id });
		await owner.call("directory.delete_principal", { principal_id: bot.id });
		const left = await env.DIRECTORY.prepare(
			`SELECT
				(SELECT COUNT(*) FROM webhook_endpoints WHERE created_by = ?1 OR owner_id = ?2) +
				(SELECT COUNT(*) FROM webhook_subscriptions WHERE target_id IN (?1, ?2)) AS n`,
		)
			.bind(cy.id, bot.id)
			.first("n");
		expect(left).toBe(0);
		expect((await ada.call("webhooks.list_endpoints", {})).endpoints).toEqual([
			expect.objectContaining({ id: endpoint.id, owner_id: ada.id, subscription_count: 1 }),
		]);
		expect((await listMail(ada)).webhooks.map((webhook) => webhook.id)).toEqual([own.subscription.id]);
	});
});

describe("delivery", () => {
	it("sends a signed POST without mail content when new mail arrives", async () => {
		const { webhook } = await createMail(ada, { url: HOOK });
		const events = await captureWebhookEvents(ada.id);
		await inject(
			rawMessage({ from: "Eve <eve@customer.example>", to: "ada@dock.test", subject: "Secret plans", text: "Body" }),
			"ada@dock.test",
		);
		await drainWebhookEvents(ada.id);
		expect(events).toEqual([expect.objectContaining({ kind: "event", mailboxId: ada.id })]);

		const fanOut = await consumeWebhooks(events);
		expect(fanOut.sent).toEqual([expect.objectContaining({ kind: "delivery", webhookId: webhook.id })]);
		const posts = receiveWebhooks();
		const delivered = await consumeWebhooks(fanOut.sent);
		expect(delivered.result.retryMessages).toEqual([]);

		expect(posts).toHaveLength(1);
		const post = posts[0] as (typeof posts)[number];
		expect(post.url).toBe(HOOK);
		expect(JSON.parse(post.body)).toEqual({
			type: "mail.inbox.updated",
			timestamp: expect.any(String),
			data: { webhook_id: webhook.id, mailbox_id: ada.id, uri: `asterra://mail/${ada.id}/inbox` },
		});
		expect(post.body).not.toContain("Secret plans");
		const id = post.headers.get("webhook-id") ?? "";
		const timestamp = post.headers.get("webhook-timestamp") ?? "";
		expect(Math.abs(Number(timestamp) - Date.now() / 1000)).toBeLessThan(60);
		expect(post.headers.get("webhook-signature")).toBe(
			await receiverSignature(webhook.secret ?? "", `${id}.${timestamp}.${post.body}`),
		);
		expect((await webhookOf(ada, webhook.id))?.last_delivery_at).not.toBeNull();
		// The secret that signed the POST is sealed in the directory, because the tests have ENCRYPTION_KEY.
		const stored = await env.DIRECTORY.prepare("SELECT secret FROM webhook_endpoints").first<string>("secret");
		expect(stored).toMatch(SEALED);
		expect(stored).not.toContain((webhook.secret ?? "").slice("whsec_".length));
	});

	// A receiver that verifies only the form of Stripe computes the signature from the secret as text.
	it("signs a POST in the form of Stripe for an endpoint with that scheme, and keeps the scheme until an update names a different one", async () => {
		const { webhook } = await createMail(ada, { url: HOOK, signature_scheme: "stripe" });
		const encoder = new TextEncoder();
		const stripeSignature = async (post: { headers: Headers; body: string }) => {
			const timestamp = post.headers.get("webhook-timestamp") ?? "";
			const key = await crypto.subtle.importKey(
				"raw",
				encoder.encode(webhook.secret ?? ""),
				{ name: "HMAC", hash: "SHA-256" },
				false,
				["sign"],
			);
			const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${post.body}`));
			const hex = [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
			return `t=${timestamp},v1=${hex}`;
		};
		const posts = receiveWebhooks();
		const send = async (n: number) => {
			await consumeWebhooks([deliveryJob(webhook, eventId(n))]);
			return posts[n - 1] as (typeof posts)[number];
		};

		const first = await send(1);
		expect(first.headers.get("webhook-timestamp")).toMatch(/^\d{10}$/);
		expect(first.headers.get("webhook-signature")).toBe(await stripeSignature(first));
		// The id stays, so the receiver can drop a repeat.
		expect(first.headers.get("webhook-id")).toBe(`${eventId(1)}_${webhook.id}`);

		// An update that names no scheme keeps the scheme.
		const renamed = await updateMail(ada, { webhook_id: webhook.id, label: "Renamed" });
		expect(renamed.webhook.signature_scheme).toBe("stripe");
		const second = await send(2);
		expect(second.headers.get("webhook-signature")).toBe(await stripeSignature(second));

		const standard = await updateMail(ada, { webhook_id: webhook.id, signature_scheme: "standard" });
		expect(standard.webhook.signature_scheme).toBe("standard");
		const third = await send(3);
		expect(third.headers.get("webhook-signature")).toBe(
			await receiverSignature(
				webhook.secret ?? "",
				`${third.headers.get("webhook-id")}.${third.headers.get("webhook-timestamp")}.${third.body}`,
			),
		);

		const again = await updateMail(ada, { webhook_id: webhook.id, signature_scheme: "stripe" });
		expect(again.webhook.signature_scheme).toBe("stripe");
		const fourth = await send(4);
		expect(fourth.headers.get("webhook-signature")).toBe(await stripeSignature(fourth));
	});

	it("sends no event for spam, and one event for mail that arrives together", async () => {
		await createMail(ada, { url: HOOK });
		const events = await captureWebhookEvents(ada.id);
		await inject(
			rawMessage({
				from: "bank@bank.example",
				to: "ada@dock.test",
				subject: "Verify",
				headers: [["Authentication-Results", "mx.cloudflare.net; spf=fail; dkim=fail; dmarc=fail"]],
			}),
			"ada@dock.test",
		);
		await drainWebhookEvents(ada.id);
		expect(events).toEqual([]);
		for (const subject of ["One", "Two"]) {
			await inject(rawMessage({ from: "eve@customer.example", to: "ada@dock.test", subject }), "ada@dock.test");
		}
		await drainWebhookEvents(ada.id);
		expect(events).toHaveLength(1);
	});

	// The receiver can read the inbox before the send of an event returns, so later mail cannot join it.
	it("gives mail that arrives during the queue send of an event an event of its own", async () => {
		await createMail(ada, { url: HOOK });
		const queue = await holdWebhookEvents(ada.id);
		await inject(rawMessage({ from: "eve@customer.example", to: "ada@dock.test", subject: "One" }), "ada@dock.test");
		const draining = drainWebhookEvents(ada.id);
		await vi.waitFor(() => expect(queue.started()).toBe(1), { timeout: 5000, interval: 20 });
		await inject(rawMessage({ from: "eve@customer.example", to: "ada@dock.test", subject: "Two" }), "ada@dock.test");
		queue.release();
		await draining;
		expect(queue.events).toHaveLength(1);
		expect(await webhookEventRows(ada.id)).toBe(1);
	});

	it("sends an event for mail that a mailbox sends to itself", async () => {
		await createMail(ada, { url: HOOK });
		const events = await captureWebhookEvents(ada.id);
		await ada.call("mail.send", { to: ["ada@dock.test"], text: "A note to self" });
		await drainWebhookEvents(ada.id);
		expect(events).toEqual([expect.objectContaining({ kind: "event", mailboxId: ada.id })]);
	});

	// A failure of Asterra itself must run the job again, and not lose the event.
	it("runs an event job again when the queue refuses its jobs", async () => {
		await createMail(ada, { url: HOOK });
		const event = { v: 1, kind: "event", mailboxId: ada.id, eventId: eventId(1), occurredAt: Date.now() };
		const refused = await consumeWebhooks([event], 1, { failQueue: true });
		expect(refused.result.retryMessages).toHaveLength(1);
		const accepted = await consumeWebhooks([event], 2);
		expect(accepted.result.retryMessages).toEqual([]);
		expect(accepted.sent).toHaveLength(1);
	});

	// Standard Webhooks: the id stays the same on each attempt, so a receiver can drop a repeat.
	it("retries a failed POST with a new job that keeps the webhook-id", async () => {
		const { webhook } = await createMail(ada, { url: HOOK });
		const posts = receiveWebhooks(() => new Response("down", { status: 500 }));
		const job = deliveryJob(webhook);
		const first = await consumeWebhooks([job]);
		expect(first.result.retryMessages).toEqual([]);
		expect(first.sent).toEqual([{ ...job, attempt: 2 }]);
		const second = await consumeWebhooks(first.sent);
		expect(second.sent).toEqual([{ ...job, attempt: 3 }]);
		expect(posts.map((post) => post.headers.get("webhook-id"))).toEqual([
			`${job.eventId}_${webhook.id}`,
			`${job.eventId}_${webhook.id}`,
		]);
		expect(await webhookOf(ada, webhook.id)).toMatchObject({
			status: "active",
			consecutive_failures: 0,
			last_error: "http_500",
		});
	});

	// A lost retry job must not end the attempts of its event.
	it("posts again when the queue refuses the retry job", async () => {
		const { webhook } = await createMail(ada, { url: HOOK });
		const posts = receiveWebhooks(() => new Response(null, { status: 503 }));
		const job = deliveryJob(webhook);
		const refused = await consumeWebhooks([job], 1, { failQueue: true });
		expect(refused.result.retryMessages).toHaveLength(1);
		const again = await consumeWebhooks([job], 2);
		expect(posts).toHaveLength(2);
		expect(again.sent).toEqual([{ ...job, attempt: 2 }]);
	});

	// A receiver that is down gets one chain of attempts, not one chain for each mail.
	it("joins a new event to a retry that waits", async () => {
		const { webhook } = await createMail(ada, { url: HOOK });
		let status = 503;
		const posts = receiveWebhooks(() => new Response(null, { status }));
		const first = await consumeWebhooks([deliveryJob(webhook, eventId(1))]);
		const joined = await consumeWebhooks([deliveryJob(webhook, eventId(2))]);
		expect(joined.sent).toEqual([]);
		expect(posts).toHaveLength(1);
		status = 204;
		await consumeWebhooks(first.sent);
		expect(posts).toHaveLength(2);
		await consumeWebhooks([deliveryJob(webhook, eventId(3))]);
		expect(posts).toHaveLength(3);
	});

	it("disables a webhook after its events fail in a row, and at once after 410 Gone", async () => {
		const failing = (await createMail(ada, { url: HOOK })).webhook;
		const gone = (await createMail(ada, { url: "https://gone.example.com/asterra" })).webhook;
		const posts = receiveWebhooks((post) => new Response(null, { status: post.url.includes("gone") ? 410 : 502 }));
		const lastAttempt = (n: number) => deliveryJob(failing, eventId(n), WEBHOOK_LIMITS.attempts);
		// A redelivery of the last attempt of one event counts that event one time.
		await consumeWebhooks([lastAttempt(1)]);
		await consumeWebhooks([lastAttempt(1)]);
		expect(await webhookOf(ada, failing.id)).toMatchObject({ status: "active", consecutive_failures: 1 });
		for (let n = 2; n <= WEBHOOK_LIMITS.failedEventsBeforeDisable; n++) {
			const last = await consumeWebhooks([lastAttempt(n)]);
			expect(last.sent).toEqual([]);
		}
		expect(await webhookOf(ada, failing.id)).toMatchObject({
			status: "disabled",
			disabled_reason: "failures",
			consecutive_failures: WEBHOOK_LIMITS.failedEventsBeforeDisable,
			last_error: "http_502",
		});
		await consumeWebhooks([deliveryJob(gone)]);
		expect(await webhookOf(ada, gone.id)).toMatchObject({ status: "disabled", disabled_reason: "gone" });
		const sent = posts.length;
		await consumeWebhooks([deliveryJob(failing), deliveryJob(gone)]);
		expect(posts).toHaveLength(sent);
	});
});

describe("the auth key and the custom header", () => {
	const KEY = "tok_live_0123456789";
	const HEADER = { name: "X-Api-Key", value: "header-secret-42" };

	it("sends the auth key and the custom header on each POST, and never returns them", async () => {
		const { webhook } = await createMail(ada, { url: HOOK, auth_key: KEY, header: HEADER });
		expect(webhook).toMatchObject({ has_auth_key: true, header_name: "X-Api-Key" });
		const { secret: _secret, ...shown } = webhook;
		const listed = await listMail(ada);
		for (const output of [JSON.stringify(shown), JSON.stringify(listed)]) {
			expect(output).not.toContain(KEY);
			expect(output).not.toContain(HEADER.value);
		}

		const posts = receiveWebhooks();
		await consumeWebhooks([deliveryJob(webhook)]);
		const post = posts[0] as (typeof posts)[number];
		expect(post.headers.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(post.headers.get("x-api-key")).toBe(HEADER.value);
		expect(post.headers.get("webhook-signature")).toMatch(/^v1,/);
		// The directory has the two values sealed.
		const stored = await storedSecrets();
		expect(stored?.auth_key).toMatch(SEALED);
		expect(stored?.header_value).toMatch(SEALED);
		expect(JSON.stringify(stored)).not.toContain(KEY);
		expect(JSON.stringify(stored)).not.toContain(HEADER.value);
	});

	const storedSecrets = async () =>
		await env.DIRECTORY.prepare("SELECT secret, auth_key, header_value FROM webhook_endpoints").first<{
			secret: string;
			auth_key: string | null;
			header_value: string | null;
		}>();

	// The Worker stores no signing secret, auth key or header value as plaintext.
	it("creates no endpoint and changes no auth key without ENCRYPTION_KEY", async () => {
		const { webhook } = await createMail(ada, { url: HOOK, auth_key: KEY });
		const before = await storedSecrets();
		const found = await env.DIRECTORY.prepare("SELECT endpoint_id FROM webhook_subscriptions WHERE id = ?")
			.bind(webhook.id)
			.first<string>("endpoint_id");
		const post = async (path: string, body: unknown) =>
			await withEnv({ ENCRYPTION_KEY: undefined }, path, {
				method: "POST",
				headers: { authorization: `Bearer ${ada.key}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const created = await post("/api/v1/webhooks/endpoints", { url: `${HOOK}/second` });
		expect(created.status).toBe(503);
		expect(await created.text()).toContain("ENCRYPTION_KEY");
		const changed = await post(`/api/v1/webhooks/endpoints/${found}`, { auth_key: "tok_new" });
		expect(changed.status).toBe(503);
		// A change that names no secret needs no key.
		expect((await post(`/api/v1/webhooks/endpoints/${found}`, { label: "Renamed" })).status).toBe(200);
		expect(await env.DIRECTORY.prepare("SELECT COUNT(*) AS n FROM webhook_endpoints").first<number>("n")).toBe(1);
		expect(await storedSecrets()).toEqual(before);
	});

	it("sends no POST when a sealed value does not open, and records the failure without a retry", async () => {
		const { webhook } = await createMail(ada, { url: HOOK, auth_key: KEY });
		const posts = receiveWebhooks();
		for (const [n, key] of [undefined, "a-different-encryption-key-0123456789"].entries()) {
			const attempt = await consumeWebhooks([deliveryJob(webhook, eventId(n + 1))], 1, {
				env: { ENCRYPTION_KEY: key },
			});
			expect(attempt.sent).toEqual([]);
			expect(attempt.result.retryMessages).toEqual([]);
		}
		expect(posts).toEqual([]);
		// The answer keeps its shape. The owner of the webhook sees why no POST went out.
		expect(await webhookOf(ada, webhook.id)).toMatchObject({
			status: "active",
			consecutive_failures: 2,
			last_error: "secret_unreadable",
			has_auth_key: true,
		});

		// A sealed auth key from a different place does not open as the auth key: no POST without it.
		const { secret } = (await storedSecrets()) as { secret: string };
		await env.DIRECTORY.prepare("UPDATE webhook_endpoints SET auth_key = ?").bind(secret).run();
		await consumeWebhooks([deliveryJob(webhook, eventId(3))]);
		expect(posts).toEqual([]);

		// The seal binds a value to its endpoint. The sealed auth key of a different endpoint does not open here.
		const { endpoint: other } = await ada.call("webhooks.create_endpoint", { url: `${HOOK}/other`, auth_key: KEY });
		await env.DIRECTORY.prepare(
			"UPDATE webhook_endpoints SET auth_key = (SELECT auth_key FROM webhook_endpoints WHERE id = ?1) WHERE id != ?1",
		)
			.bind(other.id)
			.run();
		await consumeWebhooks([deliveryJob(webhook, eventId(5))]);
		expect(posts).toEqual([]);
		await ada.call("webhooks.delete_endpoint", { endpoint_id: other.id });

		// With the key again, and the auth key entered again, the POST goes out.
		await updateMail(ada, { webhook_id: webhook.id, auth_key: KEY });
		await consumeWebhooks([deliveryJob(webhook, eventId(4))]);
		expect(posts).toHaveLength(1);
		expect(posts[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
	});

	// A custom header must never replace a header that Asterra sets, or split into a second header.
	it("refuses a reserved header name, a value that is not printable ASCII, and two Authorization headers", async () => {
		for (const name of ["webhook-signature", "Content-Type", "Host", "cf-connecting-ip", "X-Forwarded-For", "X Api"]) {
			const refused = createMail(ada, { url: HOOK, header: { name, value: "x" } });
			expect(await codeOf(refused), name).toBe("invalid");
		}
		const split = createMail(ada, {
			url: HOOK,
			header: { name: "X-Api-Key", value: "a\r\nX-Evil: 1" },
		});
		expect(await codeOf(split)).toBe("invalid");
		expect(await codeOf(createMail(ada, { url: HOOK, auth_key: "two words" }))).toBe("invalid");
		const both = createMail(ada, {
			url: HOOK,
			auth_key: KEY,
			header: { name: "Authorization", value: "Basic YTpi" },
		});
		expect(await codeOf(both)).toBe("invalid");
		// Without an auth key, a receiver with another scheme can get its own Authorization header.
		const basic = await createMail(ada, {
			url: HOOK,
			header: { name: "Authorization", value: "Basic YTpi" },
		});
		expect(basic.webhook.header_name).toBe("Authorization");
	});

	it("lets only the creator replace and remove the auth key and the custom header", async () => {
		const { webhook } = await createMail(ada, { url: HOOK, auth_key: KEY, header: HEADER });
		expect(await codeOf(updateMail(owner, { webhook_id: webhook.id, auth_key: "other" }))).toBe("not_found");
		const conflict = updateMail(ada, {
			webhook_id: webhook.id,
			header: { name: "Authorization", value: "Basic YTpi" },
		});
		expect(await codeOf(conflict)).toBe("invalid");

		const replaced = await updateMail(ada, {
			webhook_id: webhook.id,
			auth_key: "tok_new",
			label: "Bot",
		});
		expect(replaced.webhook).toMatchObject({ label: "Bot", has_auth_key: true, header_name: "X-Api-Key" });
		const posts = receiveWebhooks();
		await consumeWebhooks([deliveryJob(webhook, eventId(1))]);
		expect(posts[0]?.headers.get("authorization")).toBe("Bearer tok_new");
		expect(posts[0]?.headers.get("x-api-key")).toBe(HEADER.value);

		const removed = await updateMail(ada, { webhook_id: webhook.id, auth_key: null, header: null });
		expect(removed.webhook).toMatchObject({ has_auth_key: false, header_name: null });
		await consumeWebhooks([deliveryJob(webhook, eventId(2))]);
		expect(posts[1]?.headers.get("authorization")).toBeNull();
		expect(posts[1]?.headers.get("x-api-key")).toBeNull();
	});

	// Each update changes only its own fields, so two updates at the same time keep both changes.
	it("keeps both changes of two updates at the same time", async () => {
		const { webhook } = await createMail(ada, { url: HOOK, auth_key: KEY });
		await Promise.all([
			updateMail(ada, { webhook_id: webhook.id, label: "Renamed" }),
			updateMail(ada, { webhook_id: webhook.id, auth_key: "tok_rotated" }),
		]);
		expect(await webhookOf(ada, webhook.id)).toMatchObject({ label: "Renamed", has_auth_key: true });
		const posts = receiveWebhooks();
		await consumeWebhooks([deliveryJob(webhook)]);
		expect(posts[0]?.headers.get("authorization")).toBe("Bearer tok_rotated");
	});

	// The Authorization rule holds against the stored half of the pair, and a key alone needs no header.
	it("adds and keeps an auth key without a header, and refuses a key next to a stored Authorization header", async () => {
		const plain = (await createMail(ada, { url: HOOK })).webhook;
		const added = await updateMail(ada, { webhook_id: plain.id, auth_key: KEY });
		expect(added.webhook).toMatchObject({ has_auth_key: true, header_name: null });
		const renamed = await updateMail(ada, { webhook_id: plain.id, label: "Only the label" });
		expect(renamed.webhook).toMatchObject({ label: "Only the label", has_auth_key: true });

		const basic = (await createMail(ada, { url: HOOK, header: { name: "Authorization", value: "Basic YTpi" } }))
			.webhook;
		expect(await codeOf(updateMail(ada, { webhook_id: basic.id, auth_key: KEY }))).toBe("invalid");
	});

	it("refuses an update from each caller except the creator, and from a credential without the scope", async () => {
		const team = await teamMailbox([ada.id, cy.id]);
		const { webhook } = await createMail(ada, { mailbox_id: team, url: HOOK });
		// The owner and the other member can see or delete it, but not change it.
		for (const caller of [owner, cy]) {
			expect(await codeOf(updateMail(caller, { webhook_id: webhook.id, label: "x" }))).toBe("not_found");
		}
		const { api_key } = await ada.call("account.create_api_key", { label: "read only", scopes: ["mail.read"] });
		const narrow = api(api_key.secret)("webhooks.update_endpoint", {
			endpoint_id: webhook.endpoint_id,
			label: "x",
		});
		expect(await codeOf(narrow)).toBe("forbidden");
	});
});

// An endpoint has an owner: its creator, or an agent that the creator sponsors. The owner sees, changes and
// deletes it. A person who manages an agent can create a key of that agent, so the endpoints of the agent hide
// nothing from that person: the sponsor, an owner or an admin.
describe("the owner of an endpoint", () => {
	const SECRET_PATH = "https://hooks.example.com/agent-path?token=abc";

	/** The audit lines that the Worker wrote while `run` ran. */
	async function auditLines(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
		const spy = vi.spyOn(console, "log");
		try {
			await run();
			return spy.mock.calls
				.map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
				.filter((line): line is Record<string, unknown> => line?.audit === true);
		} finally {
			spy.mockRestore();
		}
	}

	/** An endpoint that the sponsor creates for the agent, with the mail event of the agent. */
	async function createForBot(url = SECRET_PATH) {
		const { endpoint } = await ada.call("webhooks.create_endpoint", { url, owner_id: bot.id });
		const { subscription } = await ada.call("mail.create_webhook_subscription", {
			endpoint_id: endpoint.id,
			mailbox_id: bot.id,
		});
		return { endpoint, subscription };
	}

	const idsOf = async (caller: Actor, principalId?: string) =>
		(
			await caller.call("webhooks.list_endpoints", principalId !== undefined ? { principal_id: principalId } : {})
		).endpoints
			.map((endpoint) => endpoint.id)
			.sort();

	// The agent has the default policy `internal-only`. The sponsor selected the URL, so the POST still goes out.
	it("lets a sponsor create an endpoint for an agent, and the agent then sees, changes and deletes it", async () => {
		const { endpoint, subscription } = await createForBot();
		expect(endpoint).toMatchObject({ created_by: ada.id, owner_id: bot.id });
		// An endpoint without owner_id belongs to the sponsor. The agent does not see it: its URL can hold a token.
		const kept = (await createMail(ada, { mailbox_id: bot.id, url: HOOK })).webhook;

		expect((await bot.call("webhooks.list_endpoints", {})).endpoints).toEqual([
			expect.objectContaining({ id: endpoint.id, url: SECRET_PATH, owner_id: bot.id, subscription_count: 1 }),
		]);
		expect((await listMail(bot)).webhooks).toEqual([
			expect.objectContaining({ id: subscription.id, mailbox_id: bot.id, url: SECRET_PATH }),
		]);
		expect((await listMail(bot, bot.id)).webhooks.map((webhook) => webhook.id)).toEqual([subscription.id]);
		// The sponsor finds the endpoint in the own list and in the list of the agent.
		expect(await idsOf(ada)).toEqual([endpoint.id, kept.endpoint_id].sort());
		expect(await idsOf(ada, bot.id)).toEqual([endpoint.id]);

		// Each POST sends the auth key and the header. The policy of the agent does not allow the host, so the agent
		// cannot use them to send text to it. The sponsor sets them.
		const update = (
			caller: Actor,
			change: { label?: string; auth_key?: string; header?: { name: string; value: string } },
		) => caller.call("webhooks.update_endpoint", { endpoint_id: endpoint.id, ...change });
		expect(await codeOf(update(bot, { auth_key: KEY_OF_AGENT }))).toBe("policy_denied");
		expect(await codeOf(update(bot, { header: { name: "X-Note", value: "text of a mail" } }))).toBe("policy_denied");
		expect((await update(bot, { label: "By the agent" })).endpoint).toMatchObject({ label: "By the agent" });
		const changed = await update(ada, { auth_key: KEY_OF_AGENT });
		expect(changed.endpoint).toMatchObject({ has_auth_key: true, owner_id: bot.id });
		// Each POST checks the access of the creator, so only the creator adds an event or selects the owner.
		const added = bot.call("mail.create_webhook_subscription", { endpoint_id: endpoint.id });
		expect(await codeOf(added)).toBe("forbidden");
		const taken = bot.call("webhooks.update_endpoint", { endpoint_id: endpoint.id, owner_id: bot.id });
		expect(await codeOf(taken)).toBe("forbidden");

		const posts = receiveWebhooks();
		await consumeWebhooks([deliveryJob({ id: subscription.id, mailbox_id: bot.id })]);
		expect(posts.map((post) => post.headers.get("authorization"))).toEqual([`Bearer ${KEY_OF_AGENT}`]);
		// With a policy that allows the host, the agent sets the header of its endpoint.
		await allowAnyHost();
		const header = await update(bot, { header: { name: "X-Receiver", value: "agent" } });
		expect(header.endpoint).toMatchObject({ header_name: "X-Receiver" });

		expect(await deleteMail(bot, { webhook_id: subscription.id })).toEqual({ deleted: true });
		expect(await bot.call("webhooks.delete_endpoint", { endpoint_id: endpoint.id })).toEqual({ deleted: true });
		expect(await idsOf(ada)).toEqual([kept.endpoint_id]);
	});

	it("accepts as the owner only the caller or an agent that the caller sponsors", async () => {
		await allowAnyHost();
		const create = (caller: Actor, ownerId: string) =>
			caller.call("webhooks.create_endpoint", { url: HOOK, owner_id: ownerId });
		expect((await create(ada, ada.id)).endpoint.owner_id).toBe(ada.id);
		// An owner reads the mail of each agent, but only the sponsor creates a webhook for it.
		expect(await codeOf(create(owner, bot.id))).toBe("forbidden");
		expect(await codeOf(create(cy, bot.id))).toBe("forbidden");
		expect(await codeOf(create(ada, cy.id))).toBe("forbidden");
		// An agent cannot put an endpoint in the list of a person.
		expect(await codeOf(create(bot, ada.id))).toBe("forbidden");
		expect(await codeOf(create(ada, "prn_01JC0000000000000000000000"))).toBe("not_found");
		// A service account has no webhooks, also not from its sponsor.
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "CI Pipeline",
			address: "ci@dock.test",
			description: "Posts build results",
			sponsor_id: ada.id,
		});
		expect(await codeOf(create(ada, service.id))).toBe("forbidden");
	});

	it("lets only the creator give an endpoint to an agent, and take it back", async () => {
		const { webhook } = await createMail(ada, { mailbox_id: bot.id, url: SECRET_PATH });
		const endpointId = webhook.endpoint_id;
		const give = (caller: Actor, ownerId: string) =>
			caller.call("webhooks.update_endpoint", { endpoint_id: endpointId, owner_id: ownerId });
		expect(await idsOf(bot)).toEqual([]);
		// An owner manages the agent, but did not create the endpoint: the URL of the sponsor can hold a token.
		expect(await codeOf(give(owner, bot.id))).toBe("not_found");
		expect(await codeOf(give(ada, cy.id))).toBe("forbidden");

		const lines = await auditLines(async () => {
			expect((await give(ada, bot.id)).endpoint).toMatchObject({ created_by: ada.id, owner_id: bot.id });
		});
		expect(lines).toEqual([
			expect.objectContaining({ op: "webhooks.update_endpoint", actor: ada.id, owner: bot.id, code: "owner" }),
		]);
		expect(await idsOf(bot)).toEqual([endpointId]);
		expect(await webhookOf(bot, webhook.id)).toMatchObject({ url: SECRET_PATH });
		// The owner now manages the agent that owns the endpoint.
		expect(await idsOf(owner, bot.id)).toEqual([endpointId]);
		expect(await codeOf(give(owner, bot.id))).toBe("forbidden");

		// The line of a take back names the agent that was the owner.
		const back = await auditLines(async () => {
			expect((await give(ada, ada.id)).endpoint.owner_id).toBe(ada.id);
		});
		expect(back).toEqual([expect.objectContaining({ actor: ada.id, owner: bot.id, code: "owner" })]);
		expect(await idsOf(bot)).toEqual([]);
		expect((await listMail(bot)).webhooks).toEqual([]);
	});

	it("lists the endpoints of an agent for the sponsor and an owner, and for no other caller", async () => {
		await allowAnyHost();
		const team = await teamMailbox([bot.id]);
		// This webhook sends the mail of a team mailbox, so no list of the mailbox of the agent shows it.
		const inTeam = (await createMail(bot, { mailbox_id: team, url: SECRET_PATH, auth_key: KEY_OF_AGENT })).webhook;
		const { endpoint: unused } = await bot.call("webhooks.create_endpoint", { url: HOOK });
		const given = await createForBot(HOOK);
		await createMail(ada, { mailbox_id: bot.id, url: HOOK });
		const listed = async (caller: Actor, principalId?: string) =>
			(
				await caller.call("webhooks.list_endpoints", principalId !== undefined ? { principal_id: principalId } : {})
			).endpoints
				.map(({ id, url, has_auth_key, subscription_count }) => ({ id, url, has_auth_key, subscription_count }))
				.sort((a, b) => a.id.localeCompare(b.id));

		const ofBot = [
			{ id: unused.id, url: HOOK, has_auth_key: false, subscription_count: 0 },
			{ id: inTeam.endpoint_id, url: SECRET_PATH, has_auth_key: true, subscription_count: 1 },
			{ id: given.endpoint.id, url: HOOK, has_auth_key: false, subscription_count: 1 },
		].sort((a, b) => a.id.localeCompare(b.id));
		expect(await listed(ada, bot.id)).toEqual(ofBot);
		expect(await listed(owner, bot.id)).toEqual(ofBot);
		expect(await listed(bot)).toEqual(ofBot);
		expect(await listed(bot, bot.id)).toEqual(ofBot);

		expect(await codeOf(listed(cy, bot.id))).toBe("forbidden");
		expect(await codeOf(listed(cy, ada.id))).toBe("forbidden");
		// An agent manages no principal, also not its sponsor.
		expect(await codeOf(listed(bot, ada.id))).toBe("forbidden");
		expect(await codeOf(listed(ada, "prn_01JC0000000000000000000000"))).toBe("not_found");

		// A credential of the sponsor without mail.webhooks does not see an endpoint with only a mail subscription.
		const keyOf = async (scopes: ("account.keys" | "chat.webhooks" | "mail.webhooks")[]) =>
			api((await ada.call("account.create_api_key", { label: scopes.join(" "), scopes })).api_key.secret);
		const chatOnly = await keyOf(["chat.webhooks", "account.keys"]);
		const narrow = await chatOnly("webhooks.list_endpoints", { principal_id: bot.id });
		expect(narrow.endpoints.map((endpoint) => endpoint.id)).toEqual([unused.id]);
		// A credential that cannot create a key of the agent opens no endpoint of the agent.
		const noKeys = await keyOf(["mail.webhooks", "chat.webhooks"]);
		expect(await codeOf(noKeys("webhooks.list_endpoints", { principal_id: bot.id }))).toBe("forbidden");
		const viaNoKeys = noKeys("webhooks.update_endpoint", { endpoint_id: unused.id, label: "No" });
		expect(await codeOf(viaNoKeys)).toBe("not_found");
		expect(await codeOf(noKeys("webhooks.delete_endpoint", { endpoint_id: unused.id }))).toBe("not_found");

		// Parity: the MCP tool has the same argument.
		const tool = await callTool(ada.key, "webhooks_list_endpoints", { principal_id: bot.id });
		expect(tool.isError).toBeFalsy();
		const viaTool = (tool.structuredContent as { endpoints: { id: string }[] }).endpoints;
		expect(viaTool.map((endpoint) => endpoint.id).sort()).toEqual(ofBot.map((endpoint) => endpoint.id));
	});

	it("lets the sponsor and an owner change and delete an endpoint of the agent, and no other caller", async () => {
		await allowAnyHost();
		const { webhook } = await createMail(bot, { url: HOOK, auth_key: KEY_OF_AGENT });
		const endpointId = webhook.endpoint_id;
		const forBot = (await createMail(ada, { mailbox_id: bot.id, url: HOOK })).webhook;

		expect(await codeOf(updateMail(cy, { webhook_id: webhook.id, auth_key: null }))).toBe("not_found");
		expect(await codeOf(cy.call("webhooks.delete_endpoint", { endpoint_id: endpointId }))).toBe("not_found");
		// The right has one direction: an agent cannot change or delete an endpoint that its sponsor owns.
		expect(await codeOf(updateMail(bot, { webhook_id: forBot.id, label: "x" }))).toBe("not_found");
		expect(await codeOf(bot.call("webhooks.delete_endpoint", { endpoint_id: forBot.endpoint_id }))).toBe("not_found");

		const lines = await auditLines(async () => {
			const changed = await updateMail(ada, { webhook_id: webhook.id, auth_key: null, label: "By the sponsor" });
			expect(changed.webhook).toMatchObject({ label: "By the sponsor", has_auth_key: false, created_by: bot.id });
			expect(changed.webhook).not.toHaveProperty("secret");
		});
		// The audit line names the person who made the change and the agent that owns the endpoint.
		expect(lines).toEqual([
			expect.objectContaining({ op: "webhooks.update_endpoint", actor: ada.id, owner: bot.id, target: endpointId }),
		]);
		expect((await updateMail(bot, { webhook_id: webhook.id, label: "By the agent" })).webhook.label).toBe(
			"By the agent",
		);
		// A person who manages the agent cannot add an event: the access of the creator decides each POST.
		const added = ada.call("mail.create_webhook_subscription", { endpoint_id: endpointId, mailbox_id: bot.id });
		expect(await codeOf(added)).toBe("forbidden");

		expect(await owner.call("webhooks.delete_endpoint", { endpoint_id: endpointId })).toEqual({ deleted: true });
		expect((await listMail(bot)).webhooks).toEqual([]);
		expect((await bot.call("webhooks.list_endpoints", {})).endpoints).toEqual([]);
	});

	it("shows an endpoint of an agent in full, in a subscription list, to a person who manages the agent", async () => {
		await allowAnyHost();
		const team = await teamMailbox([ada.id, bot.id]);
		const ofAgent = (await createMail(bot, { url: SECRET_PATH, auth_key: KEY_OF_AGENT })).webhook;
		const agentInTeam = (await createMail(bot, { mailbox_id: team, url: SECRET_PATH })).webhook;
		const personInTeam = (await createMail(ada, { mailbox_id: team, url: SECRET_PATH })).webhook;

		expect(await webhookOf(ada, ofAgent.id, bot.id)).toMatchObject({ url: SECRET_PATH, has_auth_key: true });
		// A key of the sponsor that cannot create a key of the agent gets only the origin, as before.
		const { api_key } = await ada.call("account.create_api_key", { label: "mail only", scopes: ["mail.webhooks"] });
		const narrow = await api(api_key.secret)("mail.list_webhook_subscriptions", { mailbox_id: bot.id });
		expect(narrow.subscriptions.map(present)).toEqual([
			expect.objectContaining({ id: ofAgent.id, url: "https://hooks.example.com", has_auth_key: false }),
		]);
		// The owner manages the agent, but not the member: the URL of a person can hold a token.
		expect(await webhookOf(owner, agentInTeam.id, team)).toMatchObject({ url: SECRET_PATH });
		expect(await webhookOf(owner, personInTeam.id, team)).toMatchObject({ url: "https://hooks.example.com" });
	});
});

describe("access checks before each POST", () => {
	it("stops a webhook when the API key that created it is revoked", async () => {
		await allowAnyHost();
		const { webhook } = await createMail(bot, { url: HOOK });
		const posts = receiveWebhooks();
		const { api_keys } = await ada.call("account.list_api_keys", { principal_id: bot.id });
		for (const key of api_keys) await ada.call("account.revoke_api_key", { key_id: key.id });
		await consumeWebhooks([deliveryJob(webhook)]);
		expect(posts).toEqual([]);
		expect(await webhookOf(ada, webhook.id, bot.id)).toMatchObject({
			status: "disabled",
			disabled_reason: "credential_revoked",
		});
	});

	it("stops a webhook when its creator loses access to the mailbox", async () => {
		await allowAnyHost();
		const team = await teamMailbox([cy.id, ada.id, bot.id]);
		const inTeam = (await createMail(cy, { mailbox_id: team, url: HOOK })).webhook;
		const noRead = (await createMail(ada, { mailbox_id: team, url: HOOK })).webhook;
		const forBot = (await createMail(ada, { mailbox_id: bot.id, url: HOOK })).webhook;
		// The membership decides for an agent too: the end of its membership stops its webhook.
		const ofAgent = (await createMail(bot, { mailbox_id: team, url: HOOK })).webhook;
		const posts = receiveWebhooks();
		await owner.call("directory.remove_team_mailbox_member", { mailbox_id: team, principal_id: cy.id });
		await owner.call("directory.remove_team_mailbox_member", { mailbox_id: team, principal_id: bot.id });
		// A member that stays, but can no longer read the mailbox, lost the access of a new webhook too.
		await owner.call("directory.add_team_mailbox_member", {
			mailbox_id: team,
			principal_id: ada.id,
			scopes: ["mail.send"],
		});
		await owner.call("directory.update_principal", { principal_id: bot.id, sponsor_id: cy.id });
		await consumeWebhooks([deliveryJob(inTeam), deliveryJob(noRead), deliveryJob(forBot), deliveryJob(ofAgent)]);
		expect(posts).toEqual([]);
		expect(await webhookOf(bot, ofAgent.id)).toMatchObject({ status: "disabled", disabled_reason: "access_lost" });
		expect(await webhookOf(cy, inTeam.id)).toMatchObject({ status: "disabled", disabled_reason: "access_lost" });
		expect(await webhookOf(ada, noRead.id)).toMatchObject({ status: "disabled", disabled_reason: "access_lost" });
		expect(await webhookOf(ada, forBot.id)).toMatchObject({ status: "disabled", disabled_reason: "access_lost" });
	});

	it("stops a webhook of an agent when its outbound policy no longer allows the host", async () => {
		await allowAnyHost();
		const { webhook } = await createMail(bot, { url: HOOK });
		const posts = receiveWebhooks();
		await ada.call("directory.update_agent_policy", { principal_id: bot.id, mode: "internal-only" });
		await consumeWebhooks([deliveryJob(webhook)]);
		expect(posts).toEqual([]);
		expect(await webhookOf(bot, webhook.id)).toMatchObject({ status: "disabled", disabled_reason: "policy_denied" });
	});

	// An archive can be undone: the webhook pauses and keeps its state.
	it("sends nothing while the creator is archived, and sends again after a restore", async () => {
		const { webhook } = await createMail(cy, { url: HOOK });
		const posts = receiveWebhooks();
		await owner.call("directory.archive_principal", { principal_id: cy.id });
		await consumeWebhooks([deliveryJob(webhook)]);
		expect(posts).toEqual([]);
		await owner.call("directory.restore_principal", { principal_id: cy.id });
		await consumeWebhooks([deliveryJob(webhook)]);
		expect(posts).toHaveLength(1);
		expect(await webhookOf(cy, webhook.id)).toMatchObject({ status: "active", consecutive_failures: 0 });
	});
});

describe("a fresh start", () => {
	// The webhooks refer to the principals, so a fresh start must drop them before the principals.
	it("deletes each webhook when the operator starts fresh", async () => {
		await createMail(ada, { url: HOOK });
		const chatEndpoint = await ada.call("webhooks.create_endpoint", { url: HOOK });
		await ada.call("chat.create_webhook_subscription", {
			endpoint_id: chatEndpoint.endpoint.id,
			event: "chat.message.created",
			principal_id: bot.id,
		});
		const res = await request("/auth/setup", {
			method: "POST",
			headers: { authorization: `Bearer ${SETUP_TOKEN}`, "content-type": "application/json" },
			body: JSON.stringify({
				mail_domain: "dock.test",
				display_name: "New Owner",
				address: "new@dock.test",
				password: PASSWORD,
				start_fresh: "DELETE DIRECTORY",
			}),
		});
		expect(res.status).toBe(201);
		const fresh = api(await ownKey("new@dock.test"));
		expect((await fresh("mail.list_webhook_subscriptions")).subscriptions).toEqual([]);
		expect((await fresh("chat.list_webhook_subscriptions")).subscriptions).toEqual([]);
		expect(await env.DIRECTORY.prepare("SELECT COUNT(*) AS n FROM webhook_endpoints").first("n")).toBe(0);
		const again = await fresh("webhooks.create_endpoint", { url: HOOK });
		expect(
			(
				await fresh("chat.create_webhook_subscription", {
					endpoint_id: again.endpoint.id,
					event: "chat.message.created",
				})
			).subscription.status,
		).toBe("active");
	});
});

describe("the webhook migration", () => {
	// Operations such as account.set_password need each human scope. A full key from before the new
	// scope, such as the setup key of the owner, must stay full.
	it.each(["mail", "chat"] as const)("gives %s.webhooks only to full human keys", async (domain) => {
		const scope = `${domain}.webhooks` as const;
		const { api_key: narrow } = await ada.call("account.create_api_key", { label: "narrow", scopes: ["mail.read"] });
		const withoutNewScope = `json_remove(scopes, (SELECT '$[' || key || ']' FROM json_each(scopes) WHERE value = '${scope}'))`;
		await env.DIRECTORY.prepare(`UPDATE api_keys SET scopes = ${withoutNewScope} WHERE principal_id = ?`)
			.bind(owner.id)
			.run();
		await setLegacyScopes(bot.id, ["account.read", "mail.read"]);
		const list = domain === "mail" ? "mail.list_webhook_subscriptions" : "chat.list_webhook_subscriptions";
		expect(await codeOf(owner.call(list))).toBe("forbidden");

		for (const statement of (domain === "mail" ? webhookMigration : chatWebhookMigration).split(
			"--> statement-breakpoint",
		)) {
			await env.DIRECTORY.prepare(statement).run();
		}
		expect((await owner.call("account.whoami")).scopes).toContain(scope);
		expect((await owner.call(list)).subscriptions).toEqual([]);
		// An agent and a narrow key keep their scopes.
		expect((await bot.call("account.whoami")).scopes).toEqual(["account.read", "mail.read"]);
		const stored = await env.DIRECTORY.prepare("SELECT scopes FROM api_keys WHERE id = ?")
			.bind(narrow.id)
			.first("scopes");
		expect(JSON.parse(stored as string)).toEqual(["mail.read"]);
	});
});
