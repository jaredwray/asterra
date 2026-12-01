import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Actor,
	AI_MODEL,
	captureAutoLabelJobs,
	codeOf,
	consumeAutoLabels,
	enableAi,
	fakeGateway,
	type GatewayCall,
	gatewayAnswer,
	inject,
	rawMessage,
	seedOrg,
} from "./helpers.ts";

// Sign-in codes from delivery to the list: the rules store a sure code in the transaction of the message, and
// the rest goes through the queue to the model behind AI Gateway. The model can only pick a candidate of the
// rules, so the stored code is always text of the message.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let jobs: unknown[];

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	await env.DIRECTORY.prepare("DELETE FROM ai_usage").run();
	await enableAi(owner, {
		features: {
			mail_auto_label: { enabled: false, model: AI_MODEL },
			mail_signin_code: { enabled: true, model: AI_MODEL },
		},
	});
	await ada.call("mail.update_signin_codes", { enabled: true });
	jobs = await captureAutoLabelJobs(ada.id);
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** Waits until the sign-in code outbox of Ada has no due message. */
async function drainSigninCodes(): Promise<void> {
	const stub = env.MAILBOX.get(env.MAILBOX.idFromName(ada.id));
	await vi.waitFor(
		async () => {
			await runDurableObjectAlarm(stub);
			const due = await runInDurableObject(
				stub,
				(_instance, state) =>
					state.storage.sql
						.exec<{ n: number }>("SELECT COUNT(*) AS n FROM signin_code_outbox WHERE next_attempt_at <= ?", Date.now())
						.one().n,
			);
			if (due > 0) throw new Error(`${due} sign-in code jobs are due`);
		},
		{ timeout: 5000, interval: 20 },
	);
}

/** Delivers one message to Ada and returns the jobs that went to the queue for it. */
async function deliver(input: {
	subject: string;
	text: string;
	headers?: [string, string][];
	receivedAt?: Date;
}): Promise<unknown[]> {
	const before = jobs.length;
	await inject(
		rawMessage({ from: "Acme <no-reply@acme.example>", to: "ada@dock.test", ...input }),
		"ada@dock.test",
		input.receivedAt ? { receivedAt: input.receivedAt } : {},
	);
	await drainSigninCodes();
	return jobs.slice(before);
}

async function threadOf(subject: string, caller: Actor = ada) {
	const { threads } = await caller.call("mail.list_threads", { query: `subject:"${subject}" in:anywhere` });
	const thread = threads[0];
	if (!thread) throw new Error(`no thread for ${subject}`);
	return thread;
}

const AMBIGUOUS = "Your access code is 4410 for order 99231.";

describe("the rule stage", () => {
	it("shows a sure code in the list at delivery, with no AI call, for 30 minutes", async () => {
		const calls = fakeGateway();
		const before = Date.now();
		const sent = await deliver({ subject: "Sign in to Acme", text: "Your verification code is 482913." });
		expect(sent).toEqual([]);
		expect(calls).toHaveLength(0);
		const thread = await threadOf("Sign in to Acme");
		const message = (await ada.call("mail.get_thread", { thread_id: thread.id })).messages[0];
		expect(thread.signin_code).toEqual({ code: "482913", message_id: message?.id, expires_at: expect.any(String) });
		const expires = Date.parse(thread.signin_code?.expires_at ?? "");
		expect(expires).toBeGreaterThanOrEqual(before + 30 * 60_000 - 1000);
		expect(thread.untrusted).toBe(true);

		// Copy and archive is the ordinary archive: a person and an agent use the same operation.
		await ada.call("mail.modify_threads", { thread_ids: [thread.id], remove_label_ids: ["INBOX", "UNREAD"] });
		const { threads: inbox } = await ada.call("mail.list_threads", {});
		expect(inbox.map((item) => item.id)).not.toContain(thread.id);
	});

	it("shows no code for a message older than the life of a code", async () => {
		const sent = await deliver({
			subject: "Old code",
			text: "Your verification code is 482913.",
			receivedAt: new Date(Date.now() - 31 * 60_000),
		});
		expect(sent).toEqual([]);
		expect((await threadOf("Old code")).signin_code).toBeNull();
	});

	it("never examines spam", async () => {
		const sent = await deliver({
			subject: "Spoofed code",
			text: AMBIGUOUS,
			headers: [["Authentication-Results", "mx.cloudflare.net; dmarc=fail"]],
		});
		expect(sent).toEqual([]);
		expect((await threadOf("Spoofed code")).signin_code).toBeNull();
	});

	it("does nothing while the mailbox setting or the feature of the organization is off", async () => {
		await ada.call("mail.update_signin_codes", { enabled: false });
		expect(await deliver({ subject: "Off in the mailbox", text: "Your verification code is 112233." })).toEqual([]);
		expect((await threadOf("Off in the mailbox")).signin_code).toBeNull();

		await ada.call("mail.update_signin_codes", { enabled: true });
		await enableAi(owner, { features: { mail_signin_code: { enabled: false } } });
		expect(await deliver({ subject: "Off in the org", text: AMBIGUOUS })).toEqual([]);
		expect((await threadOf("Off in the org")).signin_code).toBeNull();
		const settings = await ada.call("mail.get_signin_codes", {});
		expect(settings).toMatchObject({ enabled: true, available: false, unavailable_reason: "feature_off" });
	});

	it("hides each code at once when the mailbox turns the setting off", async () => {
		await deliver({ subject: "Hide me", text: "Your verification code is 482913." });
		expect((await threadOf("Hide me")).signin_code).not.toBeNull();
		await ada.call("mail.update_signin_codes", { enabled: false });
		expect((await threadOf("Hide me")).signin_code).toBeNull();
	});
});

describe("the model stage", () => {
	it("sends ids on the queue, offers only the candidates, and stores the pick", async () => {
		const sent = await deliver({ subject: "Acme order", text: AMBIGUOUS });
		const thread = await threadOf("Acme order");
		const messageId = (await ada.call("mail.get_thread", { thread_id: thread.id })).messages[0]?.id;
		expect(sent).toEqual([{ v: 1, kind: "signin_code", mailboxId: ada.id, messageId }]);
		expect(thread.signin_code).toBeNull();

		const calls = fakeGateway(() => gatewayAnswer('{"code":"k1"}'));
		const result = await consumeAutoLabels(sent);
		expect(result.explicitAcks).toHaveLength(1);
		const call = calls[0] as GatewayCall;
		const [system, user] = call.body.messages;
		expect(system?.content).toContain("You find the sign-in code in one email.");
		expect(user?.content).toContain("CANDIDATES\nk1: 4410\nk2: 99231");
		const nonce = /EMAIL ([0-9a-f]{16})\n/.exec(user?.content ?? "")?.[1] as string;
		expect(user?.content).toContain(`END EMAIL ${nonce}`);
		expect(call.body.response_format).toMatchObject({
			json_schema: { schema: { properties: { code: { enum: ["k1", "k2", "none"] } } } },
		});
		expect(JSON.parse(call.headers.get("cf-aig-metadata") ?? "{}")).toEqual({
			feature: "mail.signin_code",
			resource: ada.id,
		});

		expect((await threadOf("Acme order")).signin_code?.code).toBe("4410");
		const usage = await owner.call("ai.get_usage", {});
		expect(usage.by_feature).toEqual([expect.objectContaining({ feature: "mail.signin_code", requests: 1 })]);
	});

	it.each([
		["a key that the prompt did not offer", '{"code":"k9"}'],
		["a code in place of a key", '{"code":"99231"}'],
		["none", '{"code":"none"}'],
		["prose", "The code is 4410."],
	])("stores no code for %s", async (_name, content) => {
		const sent = await deliver({ subject: "Bad answer", text: AMBIGUOUS });
		fakeGateway(() => gatewayAnswer(content));
		await consumeAutoLabels(sent);
		expect((await threadOf("Bad answer")).signin_code).toBeNull();
	});

	it("makes no call for a job of a mailbox that turned the setting off", async () => {
		const sent = await deliver({ subject: "Turned off", text: AMBIGUOUS });
		await ada.call("mail.update_signin_codes", { enabled: false });
		const calls = fakeGateway();
		await consumeAutoLabels(sent);
		expect(calls).toHaveLength(0);
	});
});

describe("the setting", () => {
	it("lets an agent read it, and only a person change it", async () => {
		expect(await bot.call("mail.get_signin_codes", {})).toMatchObject({ mailbox_id: bot.id, enabled: false });
		expect(await codeOf(bot.call("mail.update_signin_codes", { enabled: true }))).toBe("forbidden");
		expect(await bot.call("mail.get_signin_codes", {})).toMatchObject({ enabled: false });
	});
});
