import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Actor,
	AI_ACCOUNT_ID,
	AI_GATEWAY_ID,
	AI_GATEWAY_URL,
	AI_MODEL,
	api,
	callTool,
	codeOf,
	createActor,
	enableAi,
	fakeGateway,
	gatewayAnswer,
	inject,
	mcp,
	ORIGIN,
	PASSWORD,
	rawMessage,
	request,
	SEALED,
	seedOrg,
	withEnv,
} from "./helpers.ts";

// Admin › AI: an owner or an admin connects the AI Gateway, turns on AI, allows models and sets the budget.
// No person without the role, no agent and no service account reads or changes these settings, because
// they decide what the organization spends.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let admin: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	admin = await createActor(owner, {
		kind: "human",
		display_name: "Alan Admin",
		address: "alan@dock.test",
		org_role: "admin",
		password: PASSWORD,
	});
	await env.DIRECTORY.prepare("DELETE FROM ai_usage").run();
	await env.DIRECTORY.prepare(
		"UPDATE ai_settings SET enabled = 0, account_id = NULL, gateway_id = NULL, allowed_models = '[]', monthly_budget_micro_usd = 10000000, auto_label_enabled = 0, auto_label_model = NULL, signin_code_enabled = 0, signin_code_model = NULL, auto_label_new_mailboxes = 0, signin_code_new_mailboxes = 0, api_token = NULL",
	).run();
});

afterEach(() => {
	vi.restoreAllMocks();
});

const storedToken = async () =>
	await env.DIRECTORY.prepare("SELECT api_token FROM ai_settings WHERE id = 1").first<string | null>("api_token");

const toolNames = async (key: string) =>
	(((await mcp(key, "tools/list")).body?.result ?? { tools: [] }) as { tools: { name: string }[] }).tools.map(
		(tool) => tool.name,
	);

describe("the AI settings", () => {
	it("start off, and let owners and admins read and change them", async () => {
		expect(await owner.call("ai.get_settings")).toEqual({
			enabled: false,
			account_id: null,
			gateway_id: null,
			token_configured: true,
			token_source: "secret",
			ready: false,
			not_ready_reason: "off",
			allowed_models: [],
			monthly_budget_usd: 10,
			features: {
				mail_auto_label: { enabled: false, model: null, new_mailboxes: false },
				mail_signin_code: { enabled: false, model: null, new_mailboxes: false },
			},
			price_date: expect.any(String),
		});
		const saved = await enableAi(admin);
		expect(saved).toMatchObject({
			enabled: true,
			account_id: AI_ACCOUNT_ID,
			gateway_id: AI_GATEWAY_ID,
			ready: true,
			not_ready_reason: null,
			allowed_models: [AI_MODEL],
			features: { mail_auto_label: { enabled: true, model: AI_MODEL } },
		});
		expect(await owner.call("ai.get_settings")).toEqual(saved);
		// MCP gives the same settings as REST.
		expect((await callTool(owner.key, "ai_get_settings")).structuredContent).toEqual(saved);
	});

	it("refuse a member, an agent and a service account, and hide the tools from an agent", async () => {
		for (const name of ["ai.get_settings", "ai.get_usage"] as const) {
			expect(await codeOf(ada.call(name, {}))).toBe("forbidden");
			expect(await codeOf(bot.call(name, {}))).toBe("forbidden");
		}
		expect(await codeOf(ada.call("ai.update_settings", { enabled: false }))).toBe("forbidden");
		expect(await codeOf(ada.call("ai.test_connection", {}))).toBe("forbidden");
		expect(await codeOf(bot.call("ai.update_settings", { enabled: false }))).toBe("forbidden");
		expect(await codeOf(bot.call("ai.test_connection", {}))).toBe("forbidden");
		expect((await toolNames(bot.key)).filter((name) => name.startsWith("ai_"))).toEqual([]);
		expect((await toolNames(owner.key)).filter((name) => name.startsWith("ai_")).sort()).toEqual([
			"ai_get_settings",
			"ai_get_usage",
			"ai_test_connection",
			"ai_update_settings",
		]);

		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "CI Pipeline",
			address: "ci@dock.test",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: service.id, label: "ci" });
		expect(await codeOf(api(api_key.secret)("ai.get_settings", {}))).toBe("forbidden");
	});

	it("follow the scopes of the key of an admin: directory.read reads, directory.write changes", async () => {
		const { api_key: reader } = await admin.call("account.create_api_key", {
			principal_id: admin.id,
			label: "read only",
			scopes: ["directory.read"],
		});
		expect((await api(reader.secret)("ai.get_settings", {})).enabled).toBe(false);
		expect(await codeOf(api(reader.secret)("ai.update_settings", { enabled: false }))).toBe("forbidden");
		expect(await codeOf(api(reader.secret)("ai.test_connection", {}))).toBe("forbidden");
		const { api_key: mailOnly } = await admin.call("account.create_api_key", {
			principal_id: admin.id,
			label: "mail only",
			scopes: ["mail.read"],
		});
		expect(await codeOf(api(mailOnly.secret)("ai.get_settings", {}))).toBe("forbidden");
	});

	it("change only the named settings", async () => {
		await enableAi(owner);
		const changed = await owner.call("ai.update_settings", { monthly_budget_usd: 25.5 });
		expect(changed).toMatchObject({ enabled: true, monthly_budget_usd: 25.5, allowed_models: [AI_MODEL] });
		const off = await owner.call("ai.update_settings", { features: { mail_auto_label: { enabled: false } } });
		expect(off.features.mail_auto_label).toEqual({ enabled: false, model: AI_MODEL, new_mailboxes: false });
		expect(off.monthly_budget_usd).toBe(25.5);
	});

	it("keep both changes when two admins save at the same time", async () => {
		await enableAi(owner);
		const [budget, feature] = await Promise.all([
			owner.call("ai.update_settings", { monthly_budget_usd: 42 }),
			admin.call("ai.update_settings", { features: { mail_auto_label: { enabled: false } } }),
		]);
		expect(budget.monthly_budget_usd).toBe(42);
		expect(feature.features.mail_auto_label.enabled).toBe(false);
		const settings = await owner.call("ai.get_settings", {});
		expect(settings.monthly_budget_usd).toBe(42);
		expect(settings.features.mail_auto_label.enabled).toBe(false);
	});

	it("refuse settings that cannot work", async () => {
		// On without a gateway, or without a model.
		expect(await codeOf(owner.call("ai.update_settings", { enabled: true }))).toBe("invalid");
		expect(
			await codeOf(
				owner.call("ai.update_settings", { enabled: true, account_id: AI_ACCOUNT_ID, gateway_id: AI_GATEWAY_ID }),
			),
		).toBe("invalid");
		// A feature with a model that is not allowed, or with no model.
		for (const feature of ["mail_auto_label", "mail_signin_code"] as const) {
			expect(
				await codeOf(
					owner.call("ai.update_settings", {
						allowed_models: [AI_MODEL],
						features: { [feature]: { enabled: true, model: "@cf/meta/llama-3.1-8b-instruct-fast" } },
					}),
				),
			).toBe("invalid");
			expect(await codeOf(owner.call("ai.update_settings", { features: { [feature]: { enabled: true } } }))).toBe(
				"invalid",
			);
		}
		// The contract refuses a model outside the catalog and an id that could change the URL.
		const res = await owner.call("ai.update_settings", { gateway_id: "a/../../b" }).catch((error: unknown) => error);
		expect(res).toMatchObject({ code: "invalid" });
		// A refused change saves nothing.
		expect((await owner.call("ai.get_settings")).enabled).toBe(false);
	});

	it("tell whether the token secret exists, and never return it", async () => {
		const settings = await enableAi(owner);
		expect(JSON.stringify(settings)).not.toContain("test-ai-gateway-token");
		const res = await withEnv({ AI_GATEWAY_TOKEN: undefined }, "/api/v1/ai/settings", {
			headers: { authorization: `Bearer ${owner.key}`, origin: ORIGIN },
		});
		expect(await res.json()).toMatchObject({
			token_configured: false,
			token_source: null,
			ready: false,
			not_ready_reason: "no_token",
		});
	});

	it("keep an API token from Admin, use it before the Worker secret, and never return it", async () => {
		const token = "settings-token_0123456789-abcdef";
		// Each line that the Worker writes in this test: no line may hold the token.
		const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
		const lines = () => spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(" ")));
		await enableAi(owner);

		// Saved through MCP: the answer says where the token comes from, never the token.
		const viaMcp = await callTool(owner.key, "ai_update_settings", { api_token: token });
		expect(viaMcp.structuredContent).toMatchObject({ token_configured: true, token_source: "settings", ready: true });
		expect(JSON.stringify(viaMcp)).not.toContain(token);
		expect(JSON.stringify(await owner.call("ai.get_settings"))).not.toContain(token);
		expect(JSON.stringify(await callTool(owner.key, "ai_get_settings"))).not.toContain(token);
		// The tests have ENCRYPTION_KEY, so the token is sealed in the database.
		expect(await storedToken()).toMatch(SEALED);
		expect(await storedToken()).not.toContain(token);
		// A later change that does not name the token keeps it.
		expect(await owner.call("ai.update_settings", { monthly_budget_usd: 20 })).toMatchObject({
			token_source: "settings",
		});

		// The token of the settings wins over the Worker secret, and works without it.
		const calls = fakeGateway(() => gatewayAnswer("OK"));
		await owner.call("ai.test_connection", {});
		expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${token}`);
		expect(calls[0]?.headers.get("cf-aig-authorization")).toBe(`Bearer ${token}`);
		const res = await withEnv({ AI_GATEWAY_TOKEN: undefined }, "/api/v1/ai/settings", {
			headers: { authorization: `Bearer ${owner.key}`, origin: ORIGIN },
		});
		expect(await res.json()).toMatchObject({ token_configured: true, token_source: "settings", ready: true });

		// A value that could break a header is refused, and the error does not repeat it.
		const bad = `${token} x`;
		const refused = await request("/api/v1/ai/settings", {
			method: "POST",
			headers: { authorization: `Bearer ${owner.key}`, origin: ORIGIN, "content-type": "application/json" },
			body: JSON.stringify({ api_token: bad }),
		});
		expect(refused.status).toBe(400);
		expect(await refused.text()).not.toContain(token);
		const refusedMcp = await callTool(owner.key, "ai_update_settings", { api_token: bad });
		expect(refusedMcp.isError).toBe(true);
		expect(JSON.stringify(refusedMcp)).not.toContain(token);

		// Null removes it: the Worker secret is in use again. A second removal changes nothing.
		expect(await owner.call("ai.update_settings", { api_token: null })).toMatchObject({ token_source: "secret" });
		await owner.call("ai.update_settings", { api_token: null });

		const written = lines();
		expect(written.filter((line) => line.includes(token))).toEqual([]);
		const targets = written
			.filter((line) => line.startsWith("{") && line.includes('"audit":true'))
			.map((line) => (JSON.parse(line) as { target?: string }).target);
		expect(targets.filter((target) => target === "api_token_set")).toHaveLength(1);
		expect(targets.filter((target) => target === "api_token_removed")).toHaveLength(1);
	});
});

describe("the defaults for new mailboxes", () => {
	const features = async (caller: Actor, mailboxId?: string) => {
		const input = mailboxId ? { mailbox_id: mailboxId } : {};
		const [labels, codes] = await Promise.all([
			caller.call("mail.get_auto_labels", input),
			caller.call("mail.get_signin_codes", input),
		]);
		return { autoLabel: labels.enabled, signinCode: codes.enabled, labels: labels.labels };
	};

	it("turn on the features in a new mailbox of a person and a new team mailbox, and in no other mailbox", async () => {
		// Ada's mailbox exists before the change, so it keeps its settings.
		expect(await features(ada)).toMatchObject({ autoLabel: false, signinCode: false });
		await enableAi(owner, {
			features: {
				mail_auto_label: { enabled: true, model: AI_MODEL, new_mailboxes: true },
				mail_signin_code: { enabled: true, model: AI_MODEL, new_mailboxes: true },
			},
		});
		expect((await owner.call("ai.get_settings")).features).toEqual({
			mail_auto_label: { enabled: true, model: AI_MODEL, new_mailboxes: true },
			mail_signin_code: { enabled: true, model: AI_MODEL, new_mailboxes: true },
		});

		const grace = await createActor(owner, {
			kind: "human",
			display_name: "Grace Hopper",
			address: "grace@dock.test",
			password: PASSWORD,
		});
		const fresh = await features(grace);
		expect(fresh).toMatchObject({ autoLabel: true, signinCode: true });
		// The same labels as when a person turns on auto labels: each built-in label is on.
		expect(fresh.labels.length).toBeGreaterThan(0);
		expect(fresh.labels.every((label) => label.kind === "builtin" && label.enabled)).toBe(true);

		const { team_mailbox: support } = await owner.call("directory.create_team_mailbox", {
			display_name: "Support",
			address: "support@dock.test",
			member_ids: [owner.id],
		});
		expect(await features(owner, support.id)).toMatchObject({ autoLabel: true, signinCode: true });

		// An agent starts with each feature off: only a person turns on a feature that reads its mail.
		const agent = await createActor(owner, {
			kind: "agent",
			display_name: "Triage Bot",
			address: "triage@dock.test",
			sponsor_id: ada.id,
		});
		expect(await features(agent)).toMatchObject({ autoLabel: false, signinCode: false });
		expect(await features(ada)).toMatchObject({ autoLabel: false, signinCode: false });

		// A person can turn a default off.
		await grace.call("mail.update_signin_codes", { enabled: false });
		expect(await features(grace)).toMatchObject({ autoLabel: true, signinCode: false });
	});

	it("apply as they were when the mailbox was created, not at its first use", async () => {
		await enableAi(owner, {
			features: { mail_auto_label: { enabled: true, model: AI_MODEL, new_mailboxes: true } },
		});
		const grace = await createActor(owner, {
			kind: "human",
			display_name: "Grace Hopper",
			address: "grace@dock.test",
			password: PASSWORD,
		});
		const { team_mailbox: support } = await owner.call("directory.create_team_mailbox", {
			display_name: "Support",
			address: "support@dock.test",
			member_ids: [owner.id],
		});
		await owner.call("ai.update_settings", { features: { mail_auto_label: { new_mailboxes: false } } });
		// Neither mailbox was used before the change.
		expect(await features(grace)).toMatchObject({ autoLabel: true, signinCode: false });
		expect(await features(owner, support.id)).toMatchObject({ autoLabel: true, signinCode: false });
	});

	it("give nothing to an archived person whose mailbox did not start at the create", async () => {
		await enableAi(owner, {
			features: { mail_auto_label: { enabled: true, model: AI_MODEL, new_mailboxes: true } },
		});
		// The start after the create fails, so the mailbox starts at its first use.
		const start = vi.spyOn(env.MAILBOX, "get").mockImplementationOnce(() => {
			throw new Error("mailbox unavailable");
		});
		const grace = await createActor(owner, {
			kind: "human",
			display_name: "Grace Hopper",
			address: "grace@dock.test",
			password: PASSWORD,
		});
		expect(start).toHaveBeenCalled();
		start.mockRestore();
		await owner.call("directory.archive_principal", { principal_id: grace.id });
		// Mail still arrives for an archived person, and it starts the mailbox.
		await inject(rawMessage({ from: "a@example.com", to: "grace@dock.test", subject: "Hello" }), "grace@dock.test");
		await owner.call("directory.restore_principal", { principal_id: grace.id });
		expect(await features(grace)).toMatchObject({ autoLabel: false, signinCode: false });
	});

	it("start off, and change no mailbox while they are off", async () => {
		const grace = await createActor(owner, {
			kind: "human",
			display_name: "Grace Hopper",
			address: "grace@dock.test",
			password: PASSWORD,
		});
		expect(await features(grace)).toMatchObject({ autoLabel: false, signinCode: false });
	});
});

describe("the API token and ENCRYPTION_KEY", () => {
	const TOKEN = "settings-token_0123456789-abcdef";
	const OTHER_KEY = "a-different-encryption-key-0123456789";

	/** A call through the Worker with these bindings in place of the bindings of the tests. */
	async function withBindings(bindings: Parameters<typeof withEnv>[0], path: string, body?: unknown) {
		return await withEnv(bindings, path, {
			method: body === undefined ? "GET" : "POST",
			headers: { authorization: `Bearer ${owner.key}`, origin: ORIGIN, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	}

	it("acts as without a token of the settings when the sealed token does not open, and keeps the row", async () => {
		await enableAi(owner);
		await owner.call("ai.update_settings", { api_token: TOKEN });
		const sealed = await storedToken();

		// The answer keeps its shape. The Worker secret applies, or the AI has no token.
		const fallback = await withBindings({ ENCRYPTION_KEY: OTHER_KEY }, "/api/v1/ai/settings");
		expect(await fallback.json()).toMatchObject({ token_configured: true, token_source: "secret", ready: true });
		const none = await withBindings({ ENCRYPTION_KEY: undefined, AI_GATEWAY_TOKEN: undefined }, "/api/v1/ai/settings");
		expect(await none.json()).toMatchObject({
			token_configured: false,
			token_source: null,
			ready: false,
			not_ready_reason: "no_token",
		});
		// The gateway never gets the sealed text as a token.
		const calls = fakeGateway(() => gatewayAnswer("OK"));
		await withBindings({ ENCRYPTION_KEY: OTHER_KEY }, "/api/v1/ai/test", {});
		expect(calls[0]?.headers.get("authorization")).toBe("Bearer test-ai-gateway-token");

		// A change of a different setting does not remove the token that does not open now.
		const changed = await withBindings({ ENCRYPTION_KEY: OTHER_KEY }, "/api/v1/ai/settings", {
			monthly_budget_usd: 20,
		});
		expect(changed.status).toBe(200);
		expect(await storedToken()).toBe(sealed);
		expect(await owner.call("ai.get_settings")).toMatchObject({ token_source: "settings", monthly_budget_usd: 20 });

		// An admin removes the token that does not open. The removal writes its audit line.
		const spy = vi.spyOn(console, "log");
		const removed = await withBindings({ ENCRYPTION_KEY: OTHER_KEY }, "/api/v1/ai/settings", { api_token: null });
		expect(removed.status).toBe(200);
		expect(await storedToken()).toBeNull();
		const targets = spy.mock.calls
			.map((args) => args.map(String).join(" "))
			.filter((line) => line.startsWith("{") && line.includes('"audit":true'))
			.map((line) => (JSON.parse(line) as { target?: string }).target);
		expect(targets).toContain("api_token_removed");
	});

	it("saves no token without ENCRYPTION_KEY, or with one that is too short, and still saves the other settings", async () => {
		await enableAi(owner);
		for (const key of [undefined, "too-short"]) {
			const bindings = { ENCRYPTION_KEY: key };
			const res = await withBindings(bindings, "/api/v1/ai/settings", { api_token: TOKEN, monthly_budget_usd: 20 });
			expect(res.status).toBe(503);
			const text = await res.text();
			expect(text).toContain("ENCRYPTION_KEY");
			expect(text).not.toContain("too-short");
			// The refusal changes nothing: no token and no other value of the same request.
			expect(await storedToken()).toBeNull();
			expect(await owner.call("ai.get_settings")).not.toMatchObject({ monthly_budget_usd: 20 });
			// A change without a token needs no key.
			const other = await withBindings(bindings, "/api/v1/ai/settings", { monthly_budget_usd: 30 });
			expect(other.status).toBe(200);
			await owner.call("ai.update_settings", { monthly_budget_usd: 10 });
		}
	});
});

describe("the connection test", () => {
	it("sends one request to the gateway with the token, the metadata and the Workers AI model", async () => {
		await enableAi(owner);
		const calls = fakeGateway(() => gatewayAnswer("OK", { prompt_tokens: 30, completion_tokens: 1 }));
		const result = await owner.call("ai.test_connection", {});
		expect(result).toMatchObject({ ok: true, status: 200, model: AI_MODEL, reason: null, detail: null });
		expect(calls).toHaveLength(1);
		const [call] = calls;
		expect(call?.url).toBe(AI_GATEWAY_URL);
		expect(call?.headers.get("authorization")).toBe("Bearer test-ai-gateway-token");
		expect(call?.headers.get("cf-aig-authorization")).toBe("Bearer test-ai-gateway-token");
		expect(JSON.parse(call?.headers.get("cf-aig-metadata") ?? "{}")).toEqual({
			feature: "connection_test",
			resource: owner.id,
		});
		expect(call?.body).toMatchObject({ model: `workers-ai/${AI_MODEL}`, temperature: 0 });
		// The call is in the ledger, for the person who tested.
		const usage = await owner.call("ai.get_usage", {});
		expect(usage.by_feature).toEqual([{ feature: "connection_test", cost_usd: expect.any(Number), requests: 1 }]);
		expect(usage.top_resources[0]).toMatchObject({ resource_id: owner.id, kind: "personal", requests: 1 });
	});

	it("works while AI is off, and reports a refusal of the gateway with its status", async () => {
		await owner.call("ai.update_settings", {
			account_id: AI_ACCOUNT_ID,
			gateway_id: AI_GATEWAY_ID,
			allowed_models: [AI_MODEL],
		});
		fakeGateway(() => new Response("Authentication error: the token is not valid", { status: 401 }));
		const result = await owner.call("ai.test_connection", {});
		expect(result).toMatchObject({ ok: false, status: 401, reason: "http", detail: expect.stringContaining("token") });
		const usage = await owner.call("ai.get_usage", {});
		expect(usage).toMatchObject({ requests: 1, failures: 1, cost_usd: 0 });
	});

	it("reports a request that did not reach the gateway, and counts it as a failed request", async () => {
		await enableAi(owner);
		fakeGateway(() => {
			throw new TypeError("Network connection lost.");
		});
		const result = await owner.call("ai.test_connection", {});
		expect(result).toMatchObject({ ok: false, status: null, reason: "http", model: AI_MODEL });
		expect(await owner.call("ai.get_usage", {})).toMatchObject({ requests: 1, failures: 1, cost_usd: 0 });
	});

	it("keeps the test of a reasoning model small, and accepts its answer with no text", async () => {
		await enableAi(owner);
		// A reasoning model can use the tokens of a small answer to reason: the content is null then.
		const calls = fakeGateway(() => gatewayAnswer(null));
		const result = await owner.call("ai.test_connection", { model: "@cf/openai/gpt-oss-120b" });
		expect(result).toMatchObject({ ok: true, status: 200 });
		// The test does not stop at the budget, so it does not get the 1,200 tokens of a feature call.
		expect(calls.map((call) => call.body.max_tokens)).toEqual([64]);
		// Other JSON with status 200 is not an answer, so it proves nothing: an error, or a message with no content.
		for (const body of [{ error: "the model is not available" }, { choices: [{ message: {} }] }]) {
			vi.restoreAllMocks();
			fakeGateway(() => Response.json(body));
			expect(await owner.call("ai.test_connection", { model: "@cf/openai/gpt-oss-120b" })).toMatchObject({
				ok: false,
				reason: "bad_response",
			});
		}
		// Only a reasoning model can answer with no text.
		vi.restoreAllMocks();
		fakeGateway(() => gatewayAnswer(null));
		expect(await owner.call("ai.test_connection", {})).toMatchObject({ ok: false, reason: "bad_response" });
	});

	it("sends nothing without a gateway or without the token", async () => {
		const calls = fakeGateway();
		expect(await owner.call("ai.test_connection", {})).toMatchObject({ ok: false, reason: "no_gateway", status: null });
		await owner.call("ai.update_settings", { account_id: AI_ACCOUNT_ID, gateway_id: AI_GATEWAY_ID });
		const res = await withEnv({ AI_GATEWAY_TOKEN: undefined }, "/api/v1/ai/test", {
			method: "POST",
			headers: { authorization: `Bearer ${owner.key}`, origin: ORIGIN, "content-type": "application/json" },
			body: "{}",
		});
		expect(await res.json()).toMatchObject({ ok: false, reason: "no_token" });
		expect(calls).toHaveLength(0);
	});
});
