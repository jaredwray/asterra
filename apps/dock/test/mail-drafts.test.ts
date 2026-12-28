import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type InputOf, MAIL_DRAFT_WEBHOOK_EVENTS, MAIL_LIMITS } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Actor,
	api,
	base64,
	callTool,
	captureWebhookEvents,
	codeOf,
	consumeWebhooks,
	createActor,
	drainOutbox,
	fakeEmailService,
	ORIGIN,
	PASSWORD,
	receiveWebhooks,
	request,
	SETUP_TOKEN,
	seedOrg,
	sentMail,
	type WebhookPost,
} from "./helpers.ts";

// Pending drafts: the outbound policy of an agent refuses a recipient, and the message waits for a person.
// The sponsor of the agent decides. For a draft in a team mailbox, each owner and admin also decides.

const HOOK = "https://hooks.example.com/drafts";
const CUSTOMER = "customer@example.org";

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

/** A send of the agent that its policy blocks. The result must be a draft that waits. */
async function hold(caller: Actor, input: Partial<InputOf<"mail.send">> = {}) {
	const result = await caller.call("mail.send", { to: [CUSTOMER], subject: "Invoice 42", text: "Pay us.", ...input });
	if (result.status !== "pending_approval") throw new Error(`the message did not wait: ${result.status}`);
	return result;
}

/** The outbound policy of the bot, as its sponsor reads it. */
async function policyOfBot() {
	const { principals } = await ada.call("directory.get_principals", { ids: bot.id });
	return principals[0]?.outbound_policy;
}

/** A team mailbox with the bot and Cy as members. The owner of the organization is not a member. */
async function createSupport(): Promise<string> {
	const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
		display_name: "Support",
		address: "support@dock.test",
		member_ids: [bot.id, cy.id],
	});
	return team_mailbox.id;
}

const mailboxStub = (mailboxId: string) => env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId));

/** The number of sent messages and outbox rows in a mailbox object. */
function stored(mailboxId: string): Promise<{ messages: number; outbox: number }> {
	return runInDurableObject(mailboxStub(mailboxId), (_instance, state) => ({
		messages: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM messages").one().n,
		outbox: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox").one().n,
	}));
}

/** Makes each draft of the mailbox due for its expiry, and runs the alarm of the mailbox. */
async function expire(mailboxId: string): Promise<void> {
	const stub = mailboxStub(mailboxId);
	await runInDurableObject(stub, (_instance, state) => {
		state.storage.sql.exec("UPDATE drafts SET expires_at = ? WHERE status = 'pending'", Date.now() - 1);
	});
	await vi.waitFor(
		async () => {
			await runDurableObjectAlarm(stub);
			const waiting = await runInDurableObject(
				stub,
				(_instance, state) =>
					state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM drafts WHERE status = 'pending'").one().n,
			);
			if (waiting > 0) throw new Error(`${waiting} drafts still wait`);
		},
		{ timeout: 5000, interval: 20 },
	);
}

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

describe("a send that the outbound policy blocks", () => {
	it("stores the complete message as a pending draft, and sends nothing", async () => {
		const email = await fakeEmailService(bot.id);
		await ada.call("mail.send", { to: ["bot@dock.test"], subject: "Question", text: "Cost?" });
		await drainOutbox(ada.id);
		const [question] = (await bot.call("mail.list_threads", { query: "in:inbox" })).threads;
		const original = (await bot.call("mail.get_thread", { thread_id: question?.id as string })).messages[0];
		expect(original?.id).toBeDefined();
		const before = await stored(bot.id);

		const held = await bot.call("mail.send", {
			to: [CUSTOMER, "ada@dock.test"],
			cc: ["cc@example.org"],
			bcc: ["hidden@example.org"],
			subject: "Invoice 42",
			text: "Pay us.",
			html: '<p>Pay <b>us</b>.</p><img src="https://track.example.org/open.png"><script>alert(1)</script>',
			attachments: [{ filename: "invoice.txt", mime_type: "text/plain", content_base64: base64("42 EUR") }],
			reply_to_message_id: original?.id,
		});
		expect(held).toEqual({
			status: "pending_approval",
			draft_id: expect.stringMatching(/^drf_/),
			mailbox_id: bot.id,
			held_by: "policy",
			blocked_recipients: [CUSTOMER, "cc@example.org", "hidden@example.org"],
			unapproved_recipients: [],
			approvers: [{ principal_id: ada.id, display_name: "Ada Lovelace" }],
			expires_at: expect.any(String),
		});
		if (held.status !== "pending_approval") throw new Error("the message did not wait");
		const life = Date.parse(held.expires_at) - Date.now();
		expect(Math.abs(life - MAIL_LIMITS.pendingDraftDays * 86_400_000)).toBeLessThan(60_000);

		// All or nothing: the internal recipient also gets no mail, and the mailbox has no new message.
		await drainOutbox(bot.id);
		expect(await stored(bot.id)).toEqual(before);
		expect(email.sent).toEqual([]);
		expect((await ada.call("mail.list_threads", { query: "in:inbox" })).threads).toEqual([]);
		expect((await env.BLOBS.list({ prefix: `mail/raw/${bot.id}/` })).objects).toHaveLength(before.messages);

		const draft = await bot.call("mail.get_pending_draft", { draft_id: held.draft_id });
		expect(draft).toMatchObject({
			id: held.draft_id,
			mailbox_id: bot.id,
			status: "pending",
			agent: { principal_id: bot.id, kind: "agent", display_name: "Billing Bot" },
			to: [CUSTOMER, "ada@dock.test"],
			cc: ["cc@example.org"],
			bcc: ["hidden@example.org"],
			subject: "Invoice 42",
			attachments: [{ index: 0, filename: "invoice.txt", mime_type: "text/plain", size: 6 }],
			reply_to_message_id: original?.id,
			blocked_recipients: [CUSTOMER, "cc@example.org", "hidden@example.org"],
			decided_at: null,
			decided_by: null,
			message_id: null,
			untrusted: true,
			approvers: [{ principal_id: ada.id, display_name: "Ada Lovelace" }],
			// The agent reads its draft, and cannot decide it.
			can_decide: false,
		});
		expect(draft.body?.text).toBe("Pay us.");
		// The HTML of an agent is external content: the read has no script.
		expect(draft.body?.html).toContain("<b>us</b>");
		expect(draft.body?.html).not.toContain("script");
		// The recipient gets the HTML of the agent. So the read tells what the safe HTML does not show.
		expect(draft.body).toMatchObject({ remote_images_blocked: 1, html_unreadable: false });
		expect(draft.body?.html).not.toContain("track.example.org");
		const file = await bot.call("mail.get_pending_draft_attachment", { draft_id: held.draft_id, index: 0 });
		expect(file).toMatchObject({ filename: "invoice.txt", content_base64: base64("42 EUR"), untrusted: true });
	});

	it("returns the same draft for a retry with the same idempotency key", async () => {
		const send = (text: string) =>
			bot.call("mail.send", { to: [CUSTOMER], subject: "Invoice 42", text, idempotency_key: "invoice-42" });
		const first = await send("Pay us.");
		const second = await send("Pay us.");
		expect(first.status).toBe("pending_approval");
		expect(second).toEqual(first);
		// The mode of the retry is not part of the message, so the retry is the same request.
		expect(
			await bot.call("mail.send", {
				to: [CUSTOMER],
				subject: "Invoice 42",
				text: "Pay us.",
				idempotency_key: "invoice-42",
				on_policy_block: "fail",
			}),
		).toEqual(first);
		expect((await bot.call("mail.list_pending_drafts")).drafts).toHaveLength(1);
		const log = await owner.call("mail.list_draft_log", {});
		expect(log.entries.map((entry) => entry.action)).toEqual(["created"]);
		// The same key with a different message is a different request.
		expect(await codeOf(send("Pay us twice."))).toBe("conflict");
		expect((await ada.call("chat.list_activity")).items.filter((item) => item.kind === "mail_approval")).toHaveLength(
			1,
		);
	});

	it("keeps the key of a draft after its decision, so a late retry sends nothing", async () => {
		const email = await fakeEmailService(bot.id);
		const send = () =>
			bot.call("mail.send", { to: [CUSTOMER], subject: "Invoice 42", text: "Pay us.", idempotency_key: "invoice-42" });
		const first = await send();
		if (first.status !== "pending_approval") throw new Error("the message did not wait");
		// The draft waited two days. That is longer than the life of a key.
		await runInDurableObject(mailboxStub(bot.id), (_instance, state) => {
			state.storage.sql.exec("UPDATE drafts SET created_at = created_at - ?", 2 * 86_400_000);
		});
		await ada.call("mail.approve_draft", { draft_id: first.draft_id, action: "approve_and_allow" });
		// The policy now allows the customer. The retry returns the draft, and makes no second message.
		expect(await send()).toMatchObject({ status: "pending_approval", draft_id: first.draft_id, approvers: [] });
		await drainOutbox(bot.id);
		expect(email.sent).toHaveLength(1);
		expect((await stored(bot.id)).messages).toBe(1);
	});

	it("limits the drafts that wait for one agent, and the holds of one hour", async () => {
		const now = Date.now();
		const rows = (count: number, prefix: string, status: string, createdAt: number) =>
			Array.from({ length: count }, (_unused, n) =>
				env.DIRECTORY.prepare(
					`INSERT INTO mail_drafts (id, mailbox_id, agent_id, status, created_at, expires_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)`,
				).bind(`drf_${prefix}${n}`, bot.id, bot.id, status, createdAt, createdAt + 1, createdAt),
			);
		// A cancel gives a place back, but the holds of the last hour still count.
		await env.DIRECTORY.batch(rows(MAIL_LIMITS.pendingDraftHoldsPerHour - 1, "hour", "canceled", now));
		await hold(bot);
		await expect(bot.call("mail.send", { to: [CUSTOMER], text: "Once more" })).rejects.toMatchObject({
			code: "rate_limited",
			message: expect.stringContaining("in the last hour"),
		});
		await env.DIRECTORY.prepare("UPDATE mail_drafts SET created_at = ? WHERE status = 'canceled'")
			.bind(now - 2 * 3_600_000)
			.run();
		await hold(bot);

		// The index has the most drafts that can wait.
		await env.DIRECTORY.batch(rows(MAIL_LIMITS.pendingDraftsPerAgent - 2, "wait", "pending", now - 2 * 3_600_000));
		await expect(bot.call("mail.send", { to: [CUSTOMER], text: "Once more" })).rejects.toMatchObject({
			code: "rate_limited",
			message: expect.stringContaining("wait for an approval"),
		});

		// The index can be behind. The mailbox has the exact count, and it refuses the draft too.
		await env.DIRECTORY.prepare("DELETE FROM mail_drafts").run();
		await runInDurableObject(mailboxStub(bot.id), (_instance, state) => {
			for (let n = 0; n < MAIL_LIMITS.pendingDraftsPerAgent - 2; n++) {
				state.storage.sql.exec(
					`INSERT INTO drafts (id, mailbox_id, status, agent_id, agent_json, body_key, to_json, cc_json, bcc_json,
						subject, snippet, attachments_json, blocked_json, request_hash, created_at, expires_at)
					SELECT ?, mailbox_id, status, agent_id, agent_json, body_key, to_json, cc_json, bcc_json, subject, snippet,
						attachments_json, blocked_json, request_hash, created_at, expires_at FROM drafts LIMIT 1`,
					`drf_copy${n}`,
				);
			}
		});
		await expect(bot.call("mail.send", { to: [CUSTOMER], text: "Once more" })).rejects.toMatchObject({
			code: "rate_limited",
		});
		// The refused message leaves no body in R2.
		expect((await env.BLOBS.list({ prefix: `mail/drafts/${bot.id}/` })).objects).toHaveLength(2);
	});

	it("sends mail to an internal recipient at once, with no draft", async () => {
		const sent = await bot.call("mail.send", { to: ["ada@dock.test"], subject: "Report", text: "Done." });
		expect(sent).toMatchObject({ status: "sent", message_id: expect.any(String) });
		expect((await bot.call("mail.list_pending_drafts")).drafts).toEqual([]);
		expect((await ada.call("mail.list_pending_drafts")).drafts).toEqual([]);
		expect((await ada.call("mail.list_threads", { query: "in:inbox" })).threads).toHaveLength(1);
		const message = await bot.call("mail.get_message", { message_id: sentMail(sent).message_id });
		expect(message).toMatchObject({ approved_by: null, approved_at: null, approval_action: null, edited: false });
	});

	it("lets the agent hold a message through MCP, with the same result", async () => {
		const result = await callTool(bot.key, "mail_send", { to: [CUSTOMER], text: "Invoice" });
		expect(result.isError).toBeFalsy();
		expect(result.structuredContent).toMatchObject({
			status: "pending_approval",
			draft_id: expect.stringMatching(/^drf_/),
			blocked_recipients: [CUSTOMER],
		});
	});

	// A sponsor cannot be archived while an agent has them as its sponsor. This state is from a directory row
	// of an earlier version, or from a restore.
	it("keeps policy_denied when no person can approve the message", async () => {
		await env.DIRECTORY.prepare("UPDATE principals SET archived_at = ? WHERE id = ?")
			.bind(new Date().toISOString(), ada.id)
			.run();
		await expect(bot.call("mail.send", { to: [CUSTOMER], text: "Invoice" })).rejects.toMatchObject({
			code: "policy_denied",
			message: expect.stringContaining("No person can approve this message."),
		});
		expect((await bot.call("mail.list_pending_drafts")).drafts).toEqual([]);
	});

	it("holds a message of a service account for the owners and the admins", async () => {
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "Deploy",
			address: "deploy@dock.test",
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "deploy" });
		const held = await api(api_key.secret)("mail.send", { to: [CUSTOMER], text: "Build 42 passed." });
		expect(held).toMatchObject({
			status: "pending_approval",
			mailbox_id: principal.id,
			approvers: [expect.objectContaining({ principal_id: owner.id })],
		});
		if (held.status !== "pending_approval") throw new Error("the message did not wait");
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");
		expect((await owner.call("mail.approve_draft", { draft_id: held.draft_id })).draft.status).toBe("approved");
	});

	it("lets only the agent that wrote a draft read it, list it and cancel it", async () => {
		const other = await createActor(owner, {
			kind: "agent",
			display_name: "Other Bot",
			address: "other@dock.test",
			sponsor_id: cy.id,
		});
		const held = await hold(bot);
		expect((await bot.call("mail.list_pending_drafts")).drafts.map((draft) => draft.id)).toEqual([held.draft_id]);
		expect((await other.call("mail.list_pending_drafts")).drafts).toEqual([]);
		expect(await codeOf(other.call("mail.get_pending_draft", { draft_id: held.draft_id }))).toBe("not_found");
		expect(await codeOf(other.call("mail.cancel_pending_draft", { draft_id: held.draft_id }))).toBe("not_found");
		// A person who decides a draft does not cancel it: only its sender does. A person can be the sender of a
		// draft, so the answer is the answer for no draft.
		expect(await codeOf(ada.call("mail.cancel_pending_draft", { draft_id: held.draft_id }))).toBe("not_found");

		const { draft } = await bot.call("mail.cancel_pending_draft", { draft_id: held.draft_id });
		expect(draft).toMatchObject({ status: "canceled", decided_by: null, message_id: null });
		expect((await bot.call("mail.list_pending_drafts")).drafts).toEqual([]);
		expect((await ada.call("mail.list_pending_drafts")).drafts).toEqual([]);
		// The decision of a draft is final.
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("conflict");
		expect(await codeOf(bot.call("mail.cancel_pending_draft", { draft_id: held.draft_id }))).toBe("conflict");
		// The body is gone with the cancel. The record of the draft stays.
		expect((await env.BLOBS.list({ prefix: `mail/drafts/${bot.id}/` })).objects).toEqual([]);
		expect(await bot.call("mail.get_pending_draft", { draft_id: held.draft_id })).toMatchObject({
			status: "canceled",
			body: null,
		});
	});
});

describe("the decision of a person", () => {
	it("sends an approved draft as the agent wrote it, with the record of the approval and no trace of it in the mail", async () => {
		const email = await fakeEmailService(bot.id);
		const held = await hold(bot, { to: [CUSTOMER, "cy@dock.test"] });
		expect((await ada.call("mail.list_pending_drafts")).drafts.map((draft) => draft.id)).toEqual([held.draft_id]);
		expect(await ada.call("mail.get_pending_draft", { draft_id: held.draft_id })).toMatchObject({ can_decide: true });

		const lines = await auditLines(async () => {
			const approved = await ada.call("mail.approve_draft", { draft_id: held.draft_id });
			expect(approved).toMatchObject({
				draft: {
					status: "approved",
					decided_by: { principal_id: ada.id, display_name: "Ada Lovelace" },
					approval_action: "approve",
					edited: false,
					message_id: approved.message_id,
				},
				allowlist_added: [],
			});
		});
		expect(lines).toContainEqual(
			expect.objectContaining({ op: "mail.approve_draft", actor: ada.id, target: held.draft_id, code: "approve" }),
		);
		expect(JSON.stringify(lines)).not.toContain(CUSTOMER);

		await drainOutbox(bot.id);
		expect(email.sent).toEqual([{ from: "bot@dock.test", to: CUSTOMER }]);
		expect((await cy.call("mail.list_threads", { query: "in:inbox" })).threads).toHaveLength(1);

		const draft = await bot.call("mail.get_pending_draft", { draft_id: held.draft_id });
		const message = await bot.call("mail.get_message", { message_id: draft.message_id as string });
		const audit = {
			sent_by: { principal_id: bot.id, kind: "agent", display_name: "Billing Bot" },
			approved_by: { principal_id: ada.id, display_name: "Ada Lovelace" },
			approved_at: draft.decided_at,
			approval_action: "approve",
			edited: false,
		};
		expect(message).toMatchObject({ ...audit, subject: "Invoice 42" });
		const thread = await bot.call("mail.get_thread", { thread_id: message.thread_id });
		expect(thread.messages).toEqual([expect.objectContaining(audit)]);
		// The agent stays the sender, and its policy stays as it was.
		expect(await policyOfBot()).toEqual({ mode: "internal-only", allowlist: [] });
		expect((await hold(bot)).draft_id).not.toBe(held.draft_id);

		// A recipient sees mail from the mailbox. No header and no text tells about the approval.
		const { objects } = await env.BLOBS.list({ prefix: `mail/raw/${bot.id}/` });
		expect(objects).toHaveLength(1);
		const raw = (await (await env.BLOBS.get(objects[0]?.key as string))?.text()) ?? "";
		expect(raw).toMatch(/^From: .*bot@dock\.test/m);
		expect(raw).toMatch(/^X-Asterra-Agent: true\r$/m);
		expect(raw).not.toMatch(/approv/i);
		expect(raw).not.toContain("Ada");
		expect(raw).not.toContain(ada.id);
		expect(raw).not.toContain(held.draft_id);
	});

	it("sends an approved draft from the alias that the agent picked, or from the primary address after a remove", async () => {
		await owner.call("directory.add_mailbox_alias", { mailbox_id: bot.id, address: "billing@dock.test" });
		const email = await fakeEmailService(bot.id);
		const first = await hold(bot, { from_address: "billing@dock.test" });
		const second = await hold(bot, { from_address: "billing@dock.test", subject: "Invoice 43" });
		// The person who decides sees the address that the recipients will see.
		expect((await ada.call("mail.get_pending_draft", { draft_id: first.draft_id })).body?.from_address).toBe(
			"billing@dock.test",
		);
		expect(
			(await ada.call("mail.get_pending_draft", { draft_id: (await hold(bot)).draft_id })).body?.from_address,
		).toBeNull();
		await ada.call("mail.approve_draft", { draft_id: first.draft_id });
		await drainOutbox(bot.id);
		// An admin removes the alias while the second draft waits. The draft then shows the primary address.
		await owner.call("directory.remove_mailbox_alias", { mailbox_id: bot.id, address: "billing@dock.test" });
		expect((await ada.call("mail.get_pending_draft", { draft_id: second.draft_id })).body?.from_address).toBeNull();
		await ada.call("mail.approve_draft", { draft_id: second.draft_id });
		await drainOutbox(bot.id);
		expect(email.sent).toEqual([
			{ from: "billing@dock.test", to: CUSTOMER },
			{ from: "bot@dock.test", to: CUSTOMER },
		]);
	});

	it("adds the blocked addresses to the allowlist of the agent with approve_and_allow", async () => {
		const email = await fakeEmailService(bot.id);
		const held = await hold(bot, { to: [CUSTOMER], cc: ["ada@dock.test", "Second@Example.org"] });
		const approved = await ada.call("mail.approve_draft", { draft_id: held.draft_id, action: "approve_and_allow" });
		expect(approved.allowlist_added).toEqual([CUSTOMER, "second@example.org"]);
		expect(approved.draft).toMatchObject({ approval_action: "approve_and_allow", edited: false });
		expect(await policyOfBot()).toEqual({ mode: "allowlist", allowlist: [CUSTOMER, "second@example.org"] });
		// The next message to the address goes out at once. A different address still waits.
		expect((await bot.call("mail.send", { to: [CUSTOMER], text: "Reminder" })).status).toBe("sent");
		expect((await bot.call("mail.send", { to: ["other@example.org"], text: "Hello" })).status).toBe("pending_approval");
		await drainOutbox(bot.id);
		// The envelope keeps the letter case of the local part. The allowlist has the address in lower case.
		expect(email.sent.map((sent) => sent.to).sort()).toEqual(["Second@example.org", CUSTOMER, CUSTOMER]);
	});

	// The action changes the policy of the agent, so it needs what directory.update_agent_policy needs.
	// The decision is final when the mailbox stored it. An error after it would tell the person that nothing
	// happened, and a second call gets `conflict`.
	it("sends the mail of approve_and_allow also when the write of the allowlist fails", async () => {
		const email = await fakeEmailService(bot.id);
		const held = await hold(bot);
		const prepare = env.DIRECTORY.prepare.bind(env.DIRECTORY);
		let failed = 0;
		vi.spyOn(env.DIRECTORY, "prepare").mockImplementation((query: string) => {
			if (query.includes("SET outbound_mode = 'allowlist'")) {
				failed++;
				throw new Error("the directory failed");
			}
			return prepare(query);
		});
		const approved = await ada.call("mail.approve_draft", { draft_id: held.draft_id, action: "approve_and_allow" });
		vi.restoreAllMocks();
		expect(failed).toBe(1);
		expect(approved).toMatchObject({ draft: { status: "approved" }, allowlist_added: [] });
		expect((await policyOfBot())?.allowlist ?? []).toEqual([]);
		await drainOutbox(bot.id);
		expect(email.sent).toEqual([{ from: "bot@dock.test", to: CUSTOMER }]);
	});

	it("refuses approve_and_allow from a credential that cannot change the policy of the agent", async () => {
		const held = await hold(bot);
		const { api_key } = await ada.call("account.create_api_key", { label: "mail only", scopes: ["mail.send"] });
		const narrow = api(api_key.secret);
		expect(await codeOf(narrow("mail.approve_draft", { draft_id: held.draft_id, action: "approve_and_allow" }))).toBe(
			"forbidden",
		);
		expect((await bot.call("mail.get_pending_draft", { draft_id: held.draft_id })).status).toBe("pending");
		expect((await narrow("mail.approve_draft", { draft_id: held.draft_id })).draft.status).toBe("approved");
	});

	it("sends the edits of the person with edit_and_send, and records that the message changed", async () => {
		const email = await fakeEmailService(bot.id);
		const held = await hold(bot, { html: "<p>Pay us.</p>" });
		expect(
			await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id, edits: { subject: "No action" } })),
		).toBe("invalid");
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id, action: "edit_and_send" }))).toBe(
			"invalid",
		);

		const approved = await ada.call("mail.approve_draft", {
			draft_id: held.draft_id,
			action: "edit_and_send",
			edits: { to: ["billing@partner.example"], subject: "Invoice 42 (corrected)", text: "Please pay us." },
		});
		expect(approved.draft).toMatchObject({
			status: "approved",
			approval_action: "edit_and_send",
			edited: true,
			to: ["billing@partner.example"],
			subject: "Invoice 42 (corrected)",
		});
		await drainOutbox(bot.id);
		// The person decided the new recipient, so the policy of the agent does not stop it.
		expect(email.sent).toEqual([{ from: "bot@dock.test", to: "billing@partner.example" }]);
		const message = await bot.call("mail.get_message", { message_id: approved.message_id });
		expect(message).toMatchObject({
			subject: "Invoice 42 (corrected)",
			approval_action: "edit_and_send",
			edited: true,
			approved_by: { principal_id: ada.id, display_name: "Ada Lovelace" },
			sent_by: { principal_id: bot.id },
		});
		expect(message.body?.text?.trim()).toBe("Please pay us.");
		// The HTML part of the agent had the old text, so the message has no HTML part.
		expect(message.body?.html).toBeNull();
		expect((await policyOfBot())?.mode).toBe("internal-only");

		// edit_and_send without a change of the message is an approval without edits.
		const second = await hold(bot);
		const same = await ada.call("mail.approve_draft", {
			draft_id: second.draft_id,
			action: "edit_and_send",
			edits: { subject: "Invoice 42" },
		});
		expect(same.draft).toMatchObject({ approval_action: "edit_and_send", edited: false });
	});

	it("rejects a draft with a reason for the agent, and sends nothing", async () => {
		const email = await fakeEmailService(bot.id);
		const held = await hold(bot);
		const { draft } = await ada.call("mail.reject_draft", { draft_id: held.draft_id, reason: "Wrong customer." });
		expect(draft).toMatchObject({
			status: "rejected",
			decided_by: { principal_id: ada.id, display_name: "Ada Lovelace" },
			reason: "Wrong customer.",
			message_id: null,
		});
		await drainOutbox(bot.id);
		expect(email.sent).toEqual([]);
		expect(await stored(bot.id)).toEqual({ messages: 0, outbox: 0 });
		expect(await bot.call("mail.get_pending_draft", { draft_id: held.draft_id })).toMatchObject({
			status: "rejected",
			reason: "Wrong customer.",
			body: null,
		});
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("conflict");
		expect(await codeOf(ada.call("mail.reject_draft", { draft_id: held.draft_id }))).toBe("conflict");
	});

	it("lets no agent and no other member decide a draft", async () => {
		const other = await createActor(owner, {
			kind: "agent",
			display_name: "Other Bot",
			address: "other@dock.test",
			sponsor_id: ada.id,
		});
		const held = await hold(bot);
		const decisions = [
			(caller: Actor) => caller.call("mail.approve_draft", { draft_id: held.draft_id }),
			(caller: Actor) => caller.call("mail.approve_draft", { draft_id: held.draft_id, action: "approve_and_allow" }),
			(caller: Actor) => caller.call("mail.reject_draft", { draft_id: held.draft_id }),
		];
		// The agent that wrote the draft, a second agent of the same sponsor, a member, and the owner of the
		// organization, who is not the sponsor.
		for (const caller of [bot, other, cy, owner]) {
			for (const decide of decisions) expect(await codeOf(decide(caller))).toBe("forbidden");
		}
		// A person who cannot decide the draft also cannot read it.
		expect(await codeOf(cy.call("mail.get_pending_draft", { draft_id: held.draft_id }))).toBe("not_found");
		expect(await codeOf(owner.call("mail.get_pending_draft", { draft_id: held.draft_id }))).toBe("not_found");
		expect((await cy.call("mail.list_pending_drafts")).drafts).toEqual([]);
		expect((await owner.call("mail.list_pending_drafts")).drafts).toEqual([]);
		// A key of the sponsor without the scope mail.send cannot decide.
		const { api_key } = await ada.call("account.create_api_key", { label: "read only", scopes: ["mail.read"] });
		expect(await codeOf(api(api_key.secret)("mail.reject_draft", { draft_id: held.draft_id }))).toBe("forbidden");

		expect((await bot.call("mail.get_pending_draft", { draft_id: held.draft_id })).status).toBe("pending");
		// The sponsor decides through MCP, with the tools of the person.
		const approved = await callTool(ada.key, "mail_approve_draft", { draft_id: held.draft_id });
		expect(approved.structuredContent).toMatchObject({ draft: { status: "approved" } });
	});

	it("does not send an approved draft of an agent that lost its access to the mailbox", async () => {
		const support = await createSupport();
		const held = await hold(bot, { mailbox_id: support });
		await owner.call("directory.remove_team_mailbox_member", { mailbox_id: support, principal_id: bot.id });
		expect(await codeOf(owner.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("conflict");
		expect((await owner.call("mail.reject_draft", { draft_id: held.draft_id })).draft.status).toBe("rejected");
	});

	it("does not send an approved draft of an archived agent", async () => {
		const held = await hold(bot);
		// The archive comes when the approval writes the raw message: after its first check of the agent.
		const put = env.BLOBS.put.bind(env.BLOBS);
		vi.spyOn(env.BLOBS, "put").mockImplementation(async (key: string, ...rest: unknown[]) => {
			if (key.startsWith("mail/raw/")) await owner.call("directory.archive_principal", { principal_id: bot.id });
			return (put as (...args: unknown[]) => Promise<R2Object>)(key, ...rest);
		});
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("conflict");
		vi.restoreAllMocks();
		expect(await stored(bot.id)).toEqual({ messages: 0, outbox: 0 });
		// The agent is archived now. An approval from its start gets the same answer.
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("conflict");
		expect((await ada.call("mail.reject_draft", { draft_id: held.draft_id })).draft.status).toBe("rejected");
	});

	it("gives the first of two decisions at the same time, and a conflict to the second", async () => {
		const email = await fakeEmailService(bot.id);
		const held = await hold(bot);
		const results = await Promise.allSettled([
			ada.call("mail.approve_draft", { draft_id: held.draft_id }),
			ada.call("mail.reject_draft", { draft_id: held.draft_id, reason: "No." }),
			ada.call("mail.approve_draft", { draft_id: held.draft_id, action: "approve_and_allow" }),
		]);
		const won = results.filter((result) => result.status === "fulfilled");
		const lost = results.filter((result) => result.status === "rejected");
		expect(won).toHaveLength(1);
		expect(lost.map((result) => (result.reason as { code?: string }).code)).toEqual(["conflict", "conflict"]);

		await drainOutbox(bot.id);
		const draft = await bot.call("mail.get_pending_draft", { draft_id: held.draft_id });
		const approved = draft.status === "approved";
		// One decision has an effect: one message for an approval, and no message for a rejection.
		expect(email.sent).toHaveLength(approved ? 1 : 0);
		expect((await stored(bot.id)).messages).toBe(approved ? 1 : 0);
		expect((await env.BLOBS.list({ prefix: `mail/raw/${bot.id}/` })).objects).toHaveLength(approved ? 1 : 0);
		const decisions = draft.history.filter((entry) => entry.action !== "created").map((entry) => entry.action);
		expect(decisions).toEqual([approved ? "approved" : "rejected"]);
		// An approval that lost did not change the policy of the agent.
		if (draft.approval_action !== "approve_and_allow") {
			expect((await policyOfBot())?.mode).toBe("internal-only");
		}
	});
});

describe("a draft in a shared mailbox", () => {
	it("lets the sponsor, the owners and the admins decide a draft in a team mailbox", async () => {
		const support = await createSupport();
		const admin = await createActor(owner, {
			kind: "human",
			display_name: "Ann Admin",
			address: "ann@dock.test",
			password: PASSWORD,
		});
		await owner.call("directory.update_principal", { principal_id: admin.id, org_role: "admin" });
		const email = await fakeEmailService(support);

		const held = await hold(bot, { mailbox_id: support });
		expect(held.mailbox_id).toBe(support);
		expect(held.approvers.map((approver) => approver.principal_id)).toEqual([ada.id, owner.id, admin.id]);
		for (const person of [ada, owner, admin]) {
			expect((await person.call("mail.list_pending_drafts")).drafts.map((draft) => draft.id)).toEqual([held.draft_id]);
		}
		// A member of the team mailbox who is not an owner or an admin cannot decide, and cannot read the draft.
		expect(await codeOf(cy.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");
		expect(await codeOf(cy.call("mail.get_pending_draft", { draft_id: held.draft_id }))).toBe("not_found");

		const approved = await admin.call("mail.approve_draft", { draft_id: held.draft_id });
		await drainOutbox(support);
		expect(email.sent).toEqual([{ from: "support@dock.test", to: CUSTOMER }]);
		// The sent copy is in the team mailbox, with the agent and the person.
		const copy = await cy.call("mail.get_message", { mailbox_id: support, message_id: approved.message_id });
		expect(copy).toMatchObject({
			sent_by: { principal_id: bot.id, kind: "agent" },
			approved_by: { principal_id: admin.id, display_name: "Ann Admin" },
			approval_action: "approve",
		});

		const second = await hold(bot, { mailbox_id: support, subject: "Second" });
		expect((await owner.call("mail.reject_draft", { draft_id: second.draft_id })).draft.status).toBe("rejected");
		const third = await hold(bot, { mailbox_id: support, subject: "Third" });
		expect((await ada.call("mail.approve_draft", { draft_id: third.draft_id })).draft.status).toBe("approved");
	});

	it("holds a message from the mailbox of a person for the sponsor of the agent", async () => {
		await cy.call("mail.set_delegate", { principal_id: bot.id, scopes: ["mail.read", "mail.send"] });
		const email = await fakeEmailService(cy.id);
		const held = await hold(bot, { mailbox_id: cy.id });
		expect(held).toMatchObject({ mailbox_id: cy.id, approvers: [{ principal_id: ada.id }] });
		const approved = await ada.call("mail.approve_draft", { draft_id: held.draft_id });
		await drainOutbox(cy.id);
		expect(email.sent).toEqual([{ from: "cy@dock.test", to: CUSTOMER }]);
		// The sent copy is in the mailbox of the person.
		expect(await cy.call("mail.get_message", { message_id: approved.message_id })).toMatchObject({
			sent_by: { principal_id: bot.id },
			approved_by: { principal_id: ada.id },
		});
	});

	// The approval reads the body, composes the message and writes it to R2. An admin can remove the agent
	// from the mailbox in that time.
	it("does not send an approved draft when the agent loses the mailbox during the approval", async () => {
		const support = await createSupport();
		const email = await fakeEmailService(support);
		const held = await hold(bot, { mailbox_id: support });
		// The removal comes when the approval writes the raw message: after its first check of the access.
		const put = env.BLOBS.put.bind(env.BLOBS);
		const rawKeys: string[] = [];
		vi.spyOn(env.BLOBS, "put").mockImplementation(async (key: string, ...rest: unknown[]) => {
			if (key.startsWith("mail/raw/")) {
				rawKeys.push(key);
				await owner.call("directory.remove_team_mailbox_member", { mailbox_id: support, principal_id: bot.id });
			}
			return (put as (...args: unknown[]) => Promise<R2Object>)(key, ...rest);
		});
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("conflict");
		vi.restoreAllMocks();
		expect(rawKeys).toHaveLength(1);
		// The draft still waits, nothing is in the outbox, and the raw object of the attempt is gone.
		expect((await ada.call("mail.get_pending_draft", { draft_id: held.draft_id })).status).toBe("pending");
		expect(await stored(support)).toEqual({ messages: 0, outbox: 0 });
		expect(await env.BLOBS.head(rawKeys[0] as string)).toBeNull();
		await drainOutbox(support);
		expect(email.sent).toEqual([]);
	});
});

describe("the expiry of a pending draft", () => {
	it("rejects a draft with the reason expired after its life, and then refuses a decision", async () => {
		const email = await fakeEmailService(bot.id);
		const held = await hold(bot);
		await expire(bot.id);
		const draft = await bot.call("mail.get_pending_draft", { draft_id: held.draft_id });
		expect(draft).toMatchObject({ status: "rejected", reason: "expired", decided_by: null, body: null });
		expect(draft.history.map((entry) => [entry.action, entry.actor.kind, entry.actor.principal_id])).toEqual([
			["created", "agent", bot.id],
			["expired", "system", null],
		]);
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("conflict");
		expect((await ada.call("mail.list_pending_drafts")).drafts).toEqual([]);
		await drainOutbox(bot.id);
		expect(email.sent).toEqual([]);
		expect((await env.BLOBS.list({ prefix: `mail/drafts/${bot.id}/` })).objects).toEqual([]);
	});

	it("holds a draft while Mail is off, so a person can decide when Mail is on again", async () => {
		await fakeEmailService(bot.id);
		const held = await hold(bot);
		const stub = mailboxStub(bot.id);
		await owner.call("directory.update_service_settings", { mail: false });
		await runInDurableObject(stub, async (_instance, state) => {
			state.storage.sql.exec("UPDATE drafts SET expires_at = ?", Date.now() - 1);
			await state.storage.setAlarm(Date.now() + 60_000);
		});
		await runDurableObjectAlarm(stub);
		// The next look at the draft is a day later, not at once.
		const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
		expect(alarm).toBeGreaterThan(Date.now() + 23 * 3_600_000);
		await owner.call("directory.update_service_settings", { mail: true });
		const draft = await ada.call("mail.get_pending_draft", { draft_id: held.draft_id });
		expect(draft).toMatchObject({ status: "pending", body: expect.anything() });
		await ada.call("mail.approve_draft", { draft_id: held.draft_id });
	});

	it("refuses an approval after the time of a draft, also when the alarm is late", async () => {
		const email = await fakeEmailService(bot.id);
		const held = await hold(bot, { idempotency_key: "late" });
		// The time of the draft came, and the alarm of the mailbox did not run yet. One pass of the alarm ends
		// 100 drafts, and 100 older drafts are before this one.
		await runInDurableObject(mailboxStub(bot.id), (_instance, state) => {
			const { sql } = state.storage;
			sql.exec("UPDATE drafts SET expires_at = ?", Date.now() - 1);
			const row = sql.exec("SELECT * FROM drafts").one();
			const columns = Object.keys(row);
			for (let n = 0; n < 100; n++) {
				const copy = { ...row, id: `drf_older${n}`, idempotency_key: null, expires_at: Date.now() - 1000 };
				sql.exec(
					`INSERT INTO drafts (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
					...columns.map((column) => copy[column as keyof typeof copy]),
				);
			}
		});
		// A retry of the send names the same draft, and no person who can decide it.
		expect(await hold(bot, { idempotency_key: "late" })).toMatchObject({ draft_id: held.draft_id, approvers: [] });
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("conflict");
		expect(await bot.call("mail.get_pending_draft", { draft_id: held.draft_id })).toMatchObject({
			status: "rejected",
			reason: "expired",
			message_id: null,
		});
		await drainOutbox(bot.id);
		expect(email.sent).toEqual([]);
	});

	it("uses the life that an admin sets for the organization", async () => {
		expect((await owner.call("mail.get_org_settings")).pending_drafts).toEqual({
			expire_days: MAIL_LIMITS.pendingDraftDays,
		});
		expect(await codeOf(ada.call("mail.update_org_settings", { pending_drafts: { expire_days: 2 } }))).toBe(
			"forbidden",
		);
		expect(
			await codeOf(
				owner.call("mail.update_org_settings", {
					pending_drafts: { expire_days: MAIL_LIMITS.pendingDraftMaxDays + 1 },
				}),
			),
		).toBe("invalid");
		const settings = await owner.call("mail.update_org_settings", { pending_drafts: { expire_days: 2 } });
		expect(settings.pending_drafts).toEqual({ expire_days: 2 });
		const held = await hold(bot);
		const life = Date.parse(held.expires_at) - Date.now();
		expect(Math.abs(life - 2 * 86_400_000)).toBeLessThan(60_000);
	});
});

describe("the events of a pending draft", () => {
	/** The signature that a receiver computes, as Standard Webhooks specifies, to verify a POST. */
	async function receiverSignature(secret: string, content: string): Promise<string> {
		const keyBytes = Uint8Array.from(atob(secret.slice("whsec_".length)), (char) => char.charCodeAt(0));
		const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
		const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(content)));
		return `v1,${btoa(String.fromCharCode(...mac))}`;
	}

	/** The signature that a receiver of the Stripe form computes. */
	async function stripeSignature(secret: string, post: WebhookPost): Promise<string> {
		const encoder = new TextEncoder();
		const timestamp = post.headers.get("webhook-timestamp") ?? "";
		const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
			"sign",
		]);
		const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${post.body}`));
		const hex = [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
		return `t=${timestamp},v1=${hex}`;
	}

	/** One endpoint of `caller` with a subscription for each draft event of the mailbox. */
	async function subscribe(caller: Actor, mailboxId: string, scheme: "standard" | "stripe" = "standard") {
		const { endpoint } = await caller.call("webhooks.create_endpoint", { url: HOOK, signature_scheme: scheme });
		const ids: string[] = [];
		for (const event of MAIL_DRAFT_WEBHOOK_EVENTS) {
			const { subscription } = await caller.call("mail.create_webhook_subscription", {
				endpoint_id: endpoint.id,
				mailbox_id: mailboxId,
				event,
			});
			expect(subscription).toMatchObject({ event, mailbox_id: mailboxId, status: "active" });
			ids.push(subscription.id);
		}
		return { secret: endpoint.secret as string, ids };
	}

	/** Fans out the captured events, delivers them, and returns the POSTs that the receiver got. */
	async function deliver(events: unknown[]): Promise<WebhookPost[]> {
		const fanOut = await consumeWebhooks(events.splice(0));
		const posts = receiveWebhooks();
		const delivered = await consumeWebhooks(fanOut.sent);
		expect(delivered.result.retryMessages).toEqual([]);
		vi.restoreAllMocks();
		return posts;
	}

	const bodyOf = (post: WebhookPost) =>
		JSON.parse(post.body) as { type: string; timestamp: string; data: Record<string, unknown> };

	it("sends each event to the subscriptions of the agent, signed, with the complete payload", async () => {
		const { secret, ids } = await subscribe(ada, bot.id);
		const events = await captureWebhookEvents(bot.id);
		const base = {
			mailbox_id: bot.id,
			agent_id: bot.id,
			approval_action: null,
			approver: null,
			decided_at: null,
			reason: null,
			edited: false,
			recipients: { to: [CUSTOMER], cc: [], bcc: [] },
			subject: "Invoice 42",
			message_id: null,
			idempotency_key: null,
			untrusted: true,
		};
		const person = { principal_id: ada.id, display_name: "Ada Lovelace" };

		// pending, and approved with edits.
		const first = await hold(bot, { idempotency_key: "invoice-42", bcc: ["audit@example.org"] });
		const approved = await ada.call("mail.approve_draft", {
			draft_id: first.draft_id,
			action: "edit_and_send",
			edits: { to: ["billing@partner.example"], bcc: [], subject: "Invoice 42 (corrected)" },
		});
		// rejected.
		const second = await hold(bot);
		await ada.call("mail.reject_draft", { draft_id: second.draft_id, reason: "Wrong customer." });
		// canceled.
		const third = await hold(bot);
		await bot.call("mail.cancel_pending_draft", { draft_id: third.draft_id });
		// expired.
		const fourth = await hold(bot);
		await expire(bot.id);

		expect(events.map((event) => (event as { eventType: string }).eventType)).toEqual([
			"mail.draft.pending",
			"mail.draft.approved",
			"mail.draft.pending",
			"mail.draft.rejected",
			"mail.draft.pending",
			"mail.draft.canceled",
			"mail.draft.pending",
			"mail.draft.expired",
		]);
		// A queue job has ids only. The consumer reads the payload from the mailbox.
		expect(JSON.stringify(events)).not.toContain("Invoice");
		expect(JSON.stringify(events)).not.toContain("example.org");

		const posts = await deliver(events);
		expect(posts).toHaveLength(8);
		for (const post of posts) {
			expect(post.url).toBe(HOOK);
			const id = post.headers.get("webhook-id") ?? "";
			const timestamp = post.headers.get("webhook-timestamp") ?? "";
			expect(id).toMatch(/^dev_.+_whk_/);
			expect(post.headers.get("webhook-signature")).toBe(
				await receiverSignature(secret, `${id}.${timestamp}.${post.body}`),
			);
		}
		const bodies = posts.map(bodyOf);
		const decided = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);
		expect(bodies.map((body) => [body.type, body.data])).toEqual([
			[
				"mail.draft.pending",
				{
					...base,
					webhook_id: ids[0],
					draft_id: first.draft_id,
					decision: "pending",
					recipients: { to: [CUSTOMER], cc: [], bcc: ["audit@example.org"] },
					idempotency_key: "invoice-42",
				},
			],
			[
				"mail.draft.approved",
				{
					...base,
					webhook_id: ids[1],
					draft_id: first.draft_id,
					decision: "approved",
					approval_action: "edit_and_send",
					approver: person,
					decided_at: decided,
					edited: true,
					recipients: { to: ["billing@partner.example"], cc: [], bcc: [] },
					subject: "Invoice 42 (corrected)",
					message_id: approved.message_id,
					idempotency_key: "invoice-42",
				},
			],
			["mail.draft.pending", { ...base, webhook_id: ids[0], draft_id: second.draft_id, decision: "pending" }],
			[
				"mail.draft.rejected",
				{
					...base,
					webhook_id: ids[2],
					draft_id: second.draft_id,
					decision: "rejected",
					approver: person,
					decided_at: decided,
					reason: "Wrong customer.",
				},
			],
			["mail.draft.pending", { ...base, webhook_id: ids[0], draft_id: third.draft_id, decision: "pending" }],
			[
				"mail.draft.canceled",
				{ ...base, webhook_id: ids[4], draft_id: third.draft_id, decision: "canceled", decided_at: decided },
			],
			["mail.draft.pending", { ...base, webhook_id: ids[0], draft_id: fourth.draft_id, decision: "pending" }],
			[
				"mail.draft.expired",
				{
					...base,
					webhook_id: ids[3],
					draft_id: fourth.draft_id,
					decision: "rejected",
					decided_at: decided,
					reason: "expired",
				},
			],
		]);
		// No event has the body of the mail.
		expect(JSON.stringify(bodies)).not.toContain("Pay us.");
	});

	// The event has the subject and the recipients of mail that nobody sent. A read of the mail does not show them.
	it("sends the events of a draft in a team mailbox to members only, also when everyone can read the mailbox", async () => {
		const support = await createSupport();
		const { ids } = await subscribe(cy, support);
		await owner.call("directory.remove_team_mailbox_member", { mailbox_id: support, principal_id: cy.id });
		await owner.call("directory.set_team_mailbox_access", { mailbox_id: support, everyone_scopes: ["mail.read"] });
		const events = await captureWebhookEvents(support);
		await hold(bot, { mailbox_id: support });
		expect(await deliver(events)).toEqual([]);
		const { subscriptions } = await cy.call("mail.list_webhook_subscriptions");
		expect(subscriptions.find((subscription) => subscription.id === ids[0])).toMatchObject({
			status: "disabled",
			disabled_reason: "access_lost",
		});

		const { endpoint } = await cy.call("webhooks.create_endpoint", { url: HOOK });
		const input = { endpoint_id: endpoint.id, mailbox_id: support };
		expect(await codeOf(cy.call("mail.create_webhook_subscription", { ...input, event: "mail.draft.pending" }))).toBe(
			"forbidden",
		);
		await cy.call("mail.create_webhook_subscription", { ...input, event: "mail.inbox.updated" });
	});

	it("sends the events of a draft in a team mailbox to the subscriptions of that mailbox, in the form of Stripe", async () => {
		const support = await createSupport();
		const team = await subscribe(cy, support, "stripe");
		const own = await subscribe(ada, bot.id);
		const events = await captureWebhookEvents(support);
		const held = await hold(bot, { mailbox_id: support });
		await owner.call("mail.reject_draft", { draft_id: held.draft_id });

		const posts = await deliver(events);
		const seen = posts.map((post) => [bodyOf(post).type, bodyOf(post).data.webhook_id]);
		expect(seen.sort()).toEqual(
			[
				["mail.draft.pending", own.ids[0]],
				["mail.draft.pending", team.ids[0]],
				["mail.draft.rejected", own.ids[2]],
				["mail.draft.rejected", team.ids[2]],
			].sort(),
		);
		for (const post of posts) {
			const data = bodyOf(post).data;
			expect(data).toMatchObject({ draft_id: held.draft_id, mailbox_id: support, agent_id: bot.id });
			const toTeam = team.ids.includes(data.webhook_id as string);
			expect(post.headers.get("webhook-signature")).toBe(
				toTeam
					? await stripeSignature(team.secret, post)
					: await receiverSignature(
							own.secret,
							`${post.headers.get("webhook-id")}.${post.headers.get("webhook-timestamp")}.${post.body}`,
						),
			);
		}
		// A draft in the own mailbox of the agent is not an event of the team mailbox.
		const ownEvents = await captureWebhookEvents(bot.id);
		await hold(bot);
		const ownPosts = await deliver(ownEvents);
		expect(ownPosts.map((post) => bodyOf(post).data.webhook_id)).toEqual([own.ids[0]]);
	});

	it("sends an event again after a failure of the receiver, with the same id", async () => {
		const { ids } = await subscribe(ada, bot.id);
		const events = await captureWebhookEvents(bot.id);
		await hold(bot);
		const fanOut = await consumeWebhooks(events);
		const posts = receiveWebhooks(() => new Response(null, { status: 500 }));
		const failed = await consumeWebhooks(fanOut.sent);
		// The consumer puts the retry on the queue, as for each other event.
		expect(failed.sent).toEqual([
			expect.objectContaining({ kind: "mail_draft_delivery", webhookId: ids[0], attempt: 2 }),
		]);
		vi.restoreAllMocks();
		const again = receiveWebhooks();
		await consumeWebhooks(failed.sent);
		expect(again).toHaveLength(1);
		expect(again[0]?.headers.get("webhook-id")).toBe(posts[0]?.headers.get("webhook-id"));
		const { subscriptions } = await ada.call("mail.list_webhook_subscriptions", { mailbox_id: bot.id });
		expect(subscriptions[0]?.endpoint.last_delivery_at).not.toBeNull();
	});

	// An owner is possibly not able to read the mail of the agent. So a capture of the delivery log has no subject.
	it("writes each POST to the delivery log, and a capture keeps the event with no subject", async () => {
		const { ids } = await subscribe(ada, bot.id);
		await owner.call("webhooks.start_capture", { minutes: 15 });
		const events = await captureWebhookEvents(bot.id);
		const held = await hold(bot);
		const posts = await deliver(events);
		expect(bodyOf(posts[0] as WebhookPost).data.subject).toBe("Invoice 42");

		const { deliveries } = await owner.call("webhooks.admin_list_deliveries", {});
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]).toMatchObject({
			subscription_id: ids[0],
			created_by: ada.id,
			target_id: bot.id,
			event: "mail.draft.pending",
			webhook_id: posts[0]?.headers.get("webhook-id"),
			attempt: 1,
			status: "delivered",
			captured: true,
		});
		const kept = JSON.parse(deliveries[0]?.request_body ?? "{}") as { data: Record<string, unknown> };
		expect(kept.data).toMatchObject({
			draft_id: held.draft_id,
			decision: "pending",
			recipients: { to: [CUSTOMER], cc: [], bcc: [] },
			subject: "[redacted]",
			untrusted: true,
		});
	});
});

describe("the log and the notification of a pending draft", () => {
	it("writes one entry for each state change, and lets only the owners and the admins read the log", async () => {
		const first = await hold(bot, { cc: ["ada@dock.test"] });
		await ada.call("mail.approve_draft", {
			draft_id: first.draft_id,
			action: "edit_and_send",
			edits: { to: ["billing@partner.example"] },
		});
		const second = await hold(bot);
		await ada.call("mail.reject_draft", { draft_id: second.draft_id, reason: "Wrong customer." });
		const third = await hold(bot);
		await bot.call("mail.cancel_pending_draft", { draft_id: third.draft_id });
		const fourth = await hold(bot);
		await expire(bot.id);

		const { entries, next_cursor } = await owner.call("mail.list_draft_log", {});
		expect(next_cursor).toBeNull();
		const agent = { principal_id: bot.id, kind: "agent", display_name: "Billing Bot" };
		const person = { principal_id: ada.id, kind: "human", display_name: "Ada Lovelace" };
		const original = { to: [CUSTOMER], cc: [], bcc: [] };
		const row = (draftId: string, action: string, actor: object, recipients: object, reason: string | null = null) => ({
			id: expect.stringMatching(/^dev_/),
			draft_id: draftId,
			mailbox_id: bot.id,
			agent_id: bot.id,
			action,
			actor,
			at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
			recipients,
			reason,
		});
		const sent = { to: ["billing@partner.example"], cc: ["ada@dock.test"], bcc: [] };
		// The newest entry is first.
		expect(entries).toEqual([
			row(
				fourth.draft_id,
				"expired",
				{ principal_id: null, kind: "system", display_name: "Asterra" },
				original,
				"expired",
			),
			row(fourth.draft_id, "created", agent, original),
			row(third.draft_id, "canceled", agent, original),
			row(third.draft_id, "created", agent, original),
			row(second.draft_id, "rejected", person, original, "Wrong customer."),
			row(second.draft_id, "created", agent, original),
			row(first.draft_id, "approved", person, sent),
			row(first.draft_id, "edited", person, sent),
			row(first.draft_id, "created", agent, { ...original, cc: ["ada@dock.test"] }),
		]);
		// The log has no subject and no body.
		expect(JSON.stringify(entries)).not.toContain("Invoice");

		const one = await owner.call("mail.list_draft_log", { draft_id: second.draft_id });
		expect(one.entries.map((entry) => entry.action)).toEqual(["rejected", "created"]);
		const page = await owner.call("mail.list_draft_log", { limit: 2 });
		const next = await owner.call("mail.list_draft_log", { limit: 2, cursor: page.next_cursor as string });
		expect([...page.entries, ...next.entries]).toEqual(entries.slice(0, 4));

		// A member, the sponsor and the agent do not read the log of the organization.
		for (const caller of [ada, cy, bot]) expect(await codeOf(caller.call("mail.list_draft_log", {}))).toBe("forbidden");
		// The people who can read a draft read its part of the log.
		const detail = await bot.call("mail.get_pending_draft", { draft_id: first.draft_id });
		expect(detail.history.map((entry) => entry.action)).toEqual(["created", "edited", "approved"]);
	});

	it("copies a state change to the directory again after a lost copy, with no second entry", async () => {
		const held = await hold(bot);
		const stub = mailboxStub(bot.id);
		// The directory lost the copy, and the outbox of the mailbox still has the change.
		await env.DIRECTORY.batch([
			env.DIRECTORY.prepare("DELETE FROM mail_draft_log"),
			env.DIRECTORY.prepare("DELETE FROM mail_drafts"),
		]);
		expect((await ada.call("mail.list_pending_drafts")).drafts).toEqual([]);
		const again = () =>
			runInDurableObject(stub, (_instance, state) => {
				state.storage.sql.exec("UPDATE draft_events SET done = 0, next_attempt_at = ?", Date.now());
			});
		await again();
		await runDurableObjectAlarm(stub);
		expect((await ada.call("mail.list_pending_drafts")).drafts.map((draft) => draft.id)).toEqual([held.draft_id]);
		// A second copy of the same change adds nothing.
		await again();
		await mailboxStub(bot.id).cancelDraft(held.draft_id, bot.id);
		const log = await owner.call("mail.list_draft_log", { draft_id: held.draft_id });
		expect(log.entries.map((entry) => entry.action)).toEqual(["canceled", "created"]);
	});

	it("ends the drafts that wait at a reset of the directory, and deletes their bodies", async () => {
		const held = await hold(bot);
		expect((await env.BLOBS.list({ prefix: `mail/drafts/${bot.id}/` })).objects).toHaveLength(1);
		const reset = await request("/auth/setup", {
			method: "POST",
			headers: { authorization: `Bearer ${SETUP_TOKEN}`, "content-type": "application/json", origin: ORIGIN },
			body: JSON.stringify({
				display_name: "New owner",
				mail_domain: "dock.test",
				address: "new@dock.test",
				password: PASSWORD,
				start_fresh: "DELETE DIRECTORY",
			}),
		});
		expect(reset.status).toBe(201);
		const old = await runInDurableObject(mailboxStub(bot.id), (_instance, state) => ({
			drafts: state.storage.sql.exec<{ id: string; status: string }>("SELECT id, status FROM drafts").toArray(),
			due: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM draft_events WHERE done = 0").one().n,
		}));
		expect(old).toEqual({ drafts: [{ id: held.draft_id, status: "canceled" }], due: 0 });
		expect((await env.BLOBS.list({ prefix: `mail/drafts/${bot.id}/` })).objects).toEqual([]);
		// The new directory has no draft and no log entry of the old organization.
		const left = await env.DIRECTORY.prepare(
			"SELECT (SELECT COUNT(*) FROM mail_drafts) + (SELECT COUNT(*) FROM mail_draft_log) AS n",
		).first<number>("n");
		expect(left).toBe(0);
	});

	it("tells each approver in the activity list until the draft has a decision", async () => {
		const approvals = async (person: Actor) =>
			(await person.call("chat.list_activity")).items.filter((item) => item.kind === "mail_approval");
		const held = await hold(bot);
		const items = await approvals(ada);
		// The item has the ids for the two answers, and no text of the mail.
		expect(items).toEqual([
			expect.objectContaining({
				kind: "mail_approval",
				actor: expect.objectContaining({ principal_id: bot.id }),
				draft: { draft_id: held.draft_id, mailbox_id: bot.id },
			}),
		]);
		expect(JSON.stringify(items)).not.toContain("Invoice");
		expect(JSON.stringify(items)).not.toContain(CUSTOMER);
		expect(await approvals(owner)).toEqual([]);
		expect(await approvals(cy)).toEqual([]);

		await ada.call("mail.reject_draft", { draft_id: held.draft_id });
		expect(await approvals(ada)).toEqual([]);

		// The item also goes when the draft ends without a call of the person.
		await hold(bot);
		expect(await approvals(ada)).toHaveLength(1);
		await expire(bot.id);
		expect(await approvals(ada)).toEqual([]);
	});
});
