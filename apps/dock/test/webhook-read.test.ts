import { env } from "cloudflare:workers";
import { ALL_SCOPES, type InputOf, type OperationName } from "@asterra/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import migration from "../migrations/0053_webhook_read_scope.sql?raw";
import { type Actor, api, callTool, codeOf, createActor, mcp, seedOrg, setLegacyScopes } from "./helpers.ts";

// webhooks.read lists the endpoints that the caller owns. It does not list another principal, and it
// does not return a signing secret. A write still needs a product webhook scope.

const HOOK = "https://hooks.example.com/asterra";
const AUTH_KEY = "tok_read_scope_auth_key_value";
const HEADER_VALUE = "header-read-scope-secret";

let owner: Actor;
let ada: Actor;
let bot: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
});

const toolNames = (body: Record<string, unknown> | null) =>
	((body?.result ?? { tools: [] }) as { tools: { name: string }[] }).tools.map((tool) => tool.name);

/** The response has no signing secret, no auth key and no header value. */
function assertNoSecret(value: unknown, secret: string): void {
	const text = JSON.stringify(value);
	expect(text).not.toContain(secret);
	expect(text).not.toContain(AUTH_KEY);
	expect(text).not.toContain(HEADER_VALUE);
	expect(text).not.toContain("whsec_");
	const keys = new Set<string>();
	const walk = (node: unknown): void => {
		if (!node || typeof node !== "object") return;
		for (const [key, child] of Object.entries(node)) {
			keys.add(key);
			walk(child);
		}
	};
	walk(value);
	expect(keys.has("secret")).toBe(false);
}

async function scopesOf(id: string): Promise<unknown> {
	const text = await env.DIRECTORY.prepare("SELECT agent_scopes FROM principals WHERE id = ?")
		.bind(id)
		.first<string>("agent_scopes");
	return text === null ? null : JSON.parse(text);
}

describe("webhooks.read", () => {
	// The migration gives the read scope to each agent and to each full human key. A service account and a
	// narrow key stay without it. A second run does not add the scope again. Text that is not a list does not change.
	it("gives webhooks.read to each agent, once, and not to a service account", async () => {
		const narrow = await createActor(owner, {
			kind: "agent",
			display_name: "Narrow",
			address: "narrow@dock.test",
			sponsor_id: ada.id,
		});
		const empty = await createActor(owner, {
			kind: "agent",
			display_name: "Empty",
			address: "empty@dock.test",
			sponsor_id: ada.id,
		});
		const broken = await createActor(owner, {
			kind: "agent",
			display_name: "Broken",
			address: "broken@dock.test",
			sponsor_id: ada.id,
		});
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "CI",
			address: "ci-hooks@dock.test",
		});
		await setLegacyScopes(narrow.id, ["account.read", "webhooks.read"]);
		await setLegacyScopes(empty.id, []);
		await setLegacyScopes(bot.id, ["account.read"]);
		await setLegacyScopes(service.id, ["account.read", "mail.read"]);
		await env.DIRECTORY.prepare("UPDATE principals SET agent_scopes = 'not json' WHERE id = ?").bind(broken.id).run();
		const { api_key: full } = await ada.call("account.create_api_key", { label: "full", scopes: [...ALL_SCOPES] });
		const { api_key: almost } = await ada.call("account.create_api_key", {
			label: "almost",
			scopes: ALL_SCOPES.filter((scope) => scope !== "webhooks.read" && scope !== "mail.share"),
		});
		const { api_key: narrowKey } = await ada.call("account.create_api_key", {
			label: "narrow",
			scopes: ["mail.read"],
		});
		await env.DIRECTORY.prepare(
			`UPDATE api_keys SET scopes = (
				SELECT json_group_array(value) FROM json_each(scopes) WHERE value != 'webhooks.read'
			) WHERE id = ?`,
		)
			.bind(full.id)
			.run();
		const statements = migration.split("--> statement-breakpoint");
		for (const statement of statements) await env.DIRECTORY.prepare(statement).run();
		for (const statement of statements) await env.DIRECTORY.prepare(statement).run();
		const keyScopes = async (id: string) =>
			JSON.parse(
				(await env.DIRECTORY.prepare("SELECT scopes FROM api_keys WHERE id = ?").bind(id).first<string>("scopes")) ??
					"null",
			) as string[];
		const fullScopes = await keyScopes(full.id);
		expect(fullScopes.filter((scope) => scope === "webhooks.read")).toEqual(["webhooks.read"]);
		expect(await keyScopes(almost.id)).not.toContain("webhooks.read");
		expect(await keyScopes(narrowKey.id)).toEqual(["mail.read"]);
		expect(await scopesOf(bot.id)).toEqual(["account.read", "webhooks.read"]);
		expect(await scopesOf(empty.id)).toEqual(["webhooks.read"]);
		expect(await scopesOf(narrow.id)).toEqual(["account.read", "webhooks.read"]);
		expect(await scopesOf(service.id)).toEqual(["account.read", "mail.read"]);
		expect(
			await env.DIRECTORY.prepare("SELECT agent_scopes FROM principals WHERE id = ?")
				.bind(broken.id)
				.first<string>("agent_scopes"),
		).toBe("not json");
	});

	// chat.webhooks does not open the mail list. A key with neither scope cannot list.
	it("keeps a product list closed unless the caller holds that product scope or webhooks.read", async () => {
		const { endpoint } = await ada.call("webhooks.create_endpoint", { url: `${HOOK}/bot`, owner_id: bot.id });
		await ada.call("mail.create_webhook_subscription", {
			endpoint_id: endpoint.id,
			event: "mail.inbox.updated",
			mailbox_id: bot.id,
		});
		const { api_key: mixedKey } = await ada.call("account.create_api_key", {
			label: "mixed",
			scopes: ["chat.webhooks", "webhooks.read"],
		});
		const mixed = api(mixedKey.secret);
		expect((await mixed("mail.list_webhook_subscriptions")).subscriptions).toEqual([]);
		expect((await mixed("mail.list_webhook_subscriptions", { mailbox_id: bot.id })).subscriptions).toEqual([]);
		const { api_key: plain } = await ada.call("account.create_api_key", { label: "plain", scopes: ["mail.read"] });
		const plainCall = api(plain.secret);
		expect(await codeOf(plainCall("mail.list_webhook_subscriptions"))).toBe("forbidden");
		expect(await codeOf(plainCall("webhooks.list_endpoints"))).toBe("forbidden");
	});

	// principal_id keeps the product filter. webhooks.read does not show a mail-only endpoint of an agent
	// to a key that can use only chat.
	it("hides another product when a key lists the endpoints of an agent", async () => {
		const mailOnly = await ada.call("webhooks.create_endpoint", {
			url: `${HOOK}/mail-only`,
			label: "Mail",
			owner_id: bot.id,
		});
		await ada.call("mail.create_webhook_subscription", {
			endpoint_id: mailOnly.endpoint.id,
			event: "mail.inbox.updated",
			mailbox_id: bot.id,
		});
		const chatOne = await ada.call("webhooks.create_endpoint", {
			url: `${HOOK}/chat-only`,
			label: "Chat",
			owner_id: bot.id,
		});
		await ada.call("chat.create_webhook_subscription", {
			endpoint_id: chatOne.endpoint.id,
			event: "chat.message.created",
			principal_id: bot.id,
		});
		const { api_key } = await ada.call("account.create_api_key", {
			label: "one product",
			scopes: ["account.keys", "webhooks.read", "chat.webhooks"],
		});
		const caller = api(api_key.secret);
		const listed = await caller("webhooks.list_endpoints", { principal_id: bot.id });
		const ids = listed.endpoints.map((row) => row.id);
		expect(ids).toContain(chatOne.endpoint.id);
		expect(ids).not.toContain(mailOnly.endpoint.id);
		expect(JSON.stringify(listed)).not.toContain(`${HOOK}/mail-only`);
		expect(JSON.stringify(listed)).not.toContain(mailOnly.endpoint.secret);
	});

	it("lets the owner list its endpoints and subscriptions, and hides every secret and every write", async () => {
		const other = await createActor(owner, {
			kind: "agent",
			display_name: "Other",
			address: "other-hooks@dock.test",
			sponsor_id: ada.id,
		});
		const { endpoint } = await ada.call("webhooks.create_endpoint", {
			url: `${HOOK}/bot`,
			label: "Bot",
			owner_id: bot.id,
			auth_key: AUTH_KEY,
			header: { name: "X-Api-Key", value: HEADER_VALUE },
		});
		const secret = endpoint.secret;
		const mail = await ada.call("mail.create_webhook_subscription", {
			endpoint_id: endpoint.id,
			event: "mail.inbox.updated",
			mailbox_id: bot.id,
		});
		const chat = await ada.call("chat.create_webhook_subscription", {
			endpoint_id: endpoint.id,
			event: "chat.message.created",
			principal_id: bot.id,
		});
		const drive = await ada.call("drive.create_webhook_subscription", {
			endpoint_id: endpoint.id,
			event: "drive.item.created",
			space_id: bot.id,
		});
		const { endpoint: adaEndpoint } = await ada.call("webhooks.create_endpoint", { url: `${HOOK}/ada`, label: "Ada" });
		const { endpoint: otherEndpoint } = await ada.call("webhooks.create_endpoint", {
			url: `${HOOK}/other`,
			label: "Other",
			owner_id: other.id,
		});
		const otherMail = await ada.call("mail.create_webhook_subscription", {
			endpoint_id: otherEndpoint.id,
			event: "mail.inbox.updated",
			mailbox_id: other.id,
		});
		// A product webhook scope still creates an endpoint. webhooks.read is not required.
		const { api_key: writerKey } = await ada.call("account.create_api_key", {
			label: "mail hooks",
			scopes: ["mail.webhooks"],
		});
		const created = await api(writerKey.secret)("webhooks.create_endpoint", { url: `${HOOK}/write`, label: "Write" });
		expect(created.endpoint.secret.startsWith("whsec_")).toBe(true);

		await setLegacyScopes(bot.id, ["account.read", "webhooks.read"]);
		const listed = await bot.call("webhooks.list_endpoints");
		expect(listed.endpoints.map((row) => row.id)).toEqual([endpoint.id]);
		expect(listed.endpoints[0]).toMatchObject({
			id: endpoint.id,
			url: `${HOOK}/bot`,
			owner_id: bot.id,
			created_by: ada.id,
			status: "active",
			disabled_reason: null,
			signing_secret_set: true,
			has_auth_key: true,
			header_name: "X-Api-Key",
			subscription_count: 3,
			subscriptions_by_product: { mail: 1, chat: 1, drive: 1, calendar: 0 },
			events: ["mail.inbox.updated", "chat.message.created", "drive.item.created"],
		});
		expect(listed.endpoints[0]?.last_error).toBeNull();
		assertNoSecret(listed, secret);

		const mailList = await bot.call("mail.list_webhook_subscriptions");
		const chatList = await bot.call("chat.list_webhook_subscriptions");
		const driveList = await bot.call("drive.list_webhook_subscriptions");
		const calendarList = await bot.call("calendar.list_webhook_subscriptions");
		expect(mailList.subscriptions.map((row) => row.id)).toEqual([mail.subscription.id]);
		expect(chatList.subscriptions.map((row) => row.id)).toEqual([chat.subscription.id]);
		expect(driveList.subscriptions.map((row) => row.id)).toEqual([drive.subscription.id]);
		expect(calendarList.subscriptions).toEqual([]);
		expect(mailList.subscriptions[0]?.endpoint.signing_secret_set).toBe(true);
		assertNoSecret([mailList, chatList, driveList, calendarList], secret);

		// A target of a different principal gives an empty list, or a refusal. The call does not show that principal.
		expect(await codeOf(bot.call("webhooks.list_endpoints", { principal_id: other.id }))).toBe("forbidden");
		expect((await bot.call("mail.list_webhook_subscriptions", { mailbox_id: other.id })).subscriptions).toEqual([]);
		expect((await bot.call("chat.list_webhook_subscriptions", { principal_id: other.id })).subscriptions).toEqual([]);
		expect(mailList.subscriptions.map((row) => row.id)).not.toContain(otherMail.subscription.id);

		// The sponsor still sees an endpoint that it created for an agent. The read scope of the sponsor does not.
		const sponsor = (await ada.call("webhooks.list_endpoints")).endpoints.map((row) => row.id);
		expect(sponsor).toEqual(
			expect.arrayContaining([endpoint.id, adaEndpoint.id, otherEndpoint.id, created.endpoint.id]),
		);
		const { api_key } = await ada.call("account.create_api_key", { label: "read only", scopes: ["webhooks.read"] });
		const reader = api(api_key.secret);
		const own = await reader("webhooks.list_endpoints");
		// Newest first: the write-scope endpoint, then the endpoint that Ada owns. Not an endpoint of an agent.
		expect(own.endpoints.map((row) => row.id)).toEqual([created.endpoint.id, adaEndpoint.id]);
		assertNoSecret(own, adaEndpoint.secret);
		assertNoSecret(own, created.endpoint.secret);

		const denied = async <N extends OperationName>(name: N, input: InputOf<N>) => {
			expect(await codeOf(bot.call(name, input))).toBe("forbidden");
		};
		await denied("webhooks.create_endpoint", { url: `${HOOK}/no` });
		await denied("webhooks.update_endpoint", { endpoint_id: endpoint.id, label: "No" });
		await denied("webhooks.delete_endpoint", { endpoint_id: endpoint.id });
		await denied("webhooks.rotate_secret", { endpoint_id: endpoint.id });
		await denied("webhooks.test_endpoint", { endpoint_id: endpoint.id });
		await denied("mail.create_webhook_subscription", { endpoint_id: endpoint.id, mailbox_id: bot.id });
		await denied("mail.delete_webhook_subscription", { subscription_id: mail.subscription.id });
		await denied("chat.create_webhook_subscription", {
			endpoint_id: endpoint.id,
			event: "chat.message.created",
			principal_id: bot.id,
		});
		await denied("chat.delete_webhook_subscription", { subscription_id: chat.subscription.id });
		await denied("drive.create_webhook_subscription", {
			endpoint_id: endpoint.id,
			event: "drive.item.created",
			space_id: bot.id,
		});
		await denied("drive.delete_webhook_subscription", { subscription_id: drive.subscription.id });
		await denied("calendar.create_webhook_subscription", { endpoint_id: endpoint.id, event: "calendar.event.created" });
		await denied("calendar.delete_webhook_subscription", { subscription_id: "whk_01JC0000000000000000000000" });

		const whoami = await bot.call("account.whoami");
		expect(whoami.scopes).toContain("webhooks.read");
		expect(whoami.scopes).not.toContain("mail.webhooks");
		expect(whoami.missing_scopes.find((row) => row.scope === "webhooks.read")).toBeUndefined();
		expect(whoami.missing_scopes.find((row) => row.scope === "mail.webhooks")?.operations).toEqual([
			"mail.create_webhook_subscription",
			"mail.delete_webhook_subscription",
			"webhooks.create_endpoint",
			"webhooks.update_endpoint",
			"webhooks.delete_endpoint",
			"webhooks.rotate_secret",
			"webhooks.test_endpoint",
		]);

		const tools = toolNames((await mcp(bot.key, "tools/list")).body);
		for (const name of [
			"webhooks_list_endpoints",
			"mail_list_webhook_subscriptions",
			"chat_list_webhook_subscriptions",
			"drive_list_webhook_subscriptions",
			"calendar_list_webhook_subscriptions",
		]) {
			expect(tools).toContain(name);
		}
		for (const name of [
			"webhooks_create_endpoint",
			"webhooks_update_endpoint",
			"webhooks_delete_endpoint",
			"webhooks_rotate_secret",
			"webhooks_test_endpoint",
			"mail_create_webhook_subscription",
			"mail_delete_webhook_subscription",
		]) {
			expect(tools).not.toContain(name);
		}
		const tool = await callTool(bot.key, "webhooks_list_endpoints");
		expect(tool.isError).toBeUndefined();
		assertNoSecret(tool.structuredContent, secret);
		expect(tool.structuredContent?.endpoints).toMatchObject([{ id: endpoint.id, signing_secret_set: true }]);
	});
});
