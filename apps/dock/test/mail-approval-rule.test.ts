import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type InputOf, MAIL_APPROVAL_LIMITS, MAIL_LIMITS } from "@asterra/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import {
	type Actor,
	api,
	codeOf,
	createActor,
	drainOutbox,
	fakeEmailService,
	PASSWORD,
	seedOrg,
	sentMail,
} from "./helpers.ts";

// The approval rule of a mailbox: the mail of one sender from one mailbox waits for the approval of a person.
// An agent or a service account has the rule in its own mailbox from the start. The owner of a mailbox sets it
// for a delegate, and an owner or an admin sets it for a member of a team mailbox. The people of the mailbox
// decide. `mail-drafts.test.ts` has the drafts that the outbound policy holds.

const CUSTOMER = "customer@example.org";

let owner: Actor;
let ada: Actor;
/** An agent that Ada sponsors, with the rule of a new agent. */
let bot: Actor;
let cy: Actor;

beforeEach(async () => {
	({ owner, ada } = await seedOrg());
	bot = await createActor(owner, {
		kind: "agent",
		display_name: "Desk Bot",
		address: "desk@dock.test",
		sponsor_id: ada.id,
		mailApproval: true,
	});
	cy = await createActor(owner, { kind: "human", display_name: "Cy", address: "cy@dock.test", password: PASSWORD });
});

type Send = Partial<InputOf<"mail.send">>;

const send = (caller: Actor, input: Send = {}) =>
	caller.call("mail.send", { to: ["cy@dock.test"], subject: "Report", text: "The numbers.", ...input });

/** A send that must wait for an approval. */
async function hold(caller: Actor, input: Send = {}) {
	const result = await send(caller, input);
	if (result.status !== "pending_approval") throw new Error(`the message did not wait: ${result.status}`);
	return result;
}

const ids = (people: readonly { principal_id: string }[]) => people.map((person) => person.principal_id);

/** The ids of the drafts that a person can decide now. */
const toDecide = async (person: Actor) => (await person.call("mail.list_pending_drafts")).drafts.map((d) => d.id);

/** The number of sent messages in a mailbox object. */
function messagesIn(mailboxId: string): Promise<number> {
	return runInDurableObject(
		env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId)),
		(_instance, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM messages").one().n,
	);
}

/** The approval rule of an agent, as its sponsor reads it. */
async function ruleOf(agentId: string) {
	const { principals } = await ada.call("directory.get_principals", { ids: agentId });
	return principals[0]?.mail_approval;
}

async function serviceAccount(): Promise<Actor> {
	const { principal } = await owner.call("directory.create_service_account", {
		display_name: "CI Pipeline",
		address: "ci@dock.test",
		sponsor_id: ada.id,
	});
	const { api_key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "ci" });
	return { id: principal.id, address: principal.address, key: api_key.secret, call: api(api_key.secret) };
}

describe("the approval rule of the own mailbox of an agent or a service account", () => {
	it("holds each message of a new agent, also to a person of the organization, for its sponsor, the owners and the admins", async () => {
		expect(await ruleOf(bot.id)).toEqual({ requires_approval: true, approved_recipients: [], auto_cc: [] });
		const email = await fakeEmailService(bot.id);
		const before = await messagesIn(bot.id);

		const held = await send(bot);
		// The outbound policy refuses nothing here: the recipient is a person of the organization.
		expect(held).toMatchObject({
			status: "pending_approval",
			mailbox_id: bot.id,
			held_by: "mailbox",
			blocked_recipients: [],
			unapproved_recipients: ["cy@dock.test"],
			approvers: [
				{ principal_id: ada.id, display_name: "Ada Lovelace" },
				{ principal_id: owner.id, display_name: "Olive Owner" },
			],
		});
		if (held.status !== "pending_approval") throw new Error("the message did not wait");
		expect(await messagesIn(bot.id)).toBe(before);
		// The caller can ask for a refusal in place of a draft.
		expect(await codeOf(send(bot, { on_policy_block: "fail" }))).toBe("policy_denied");
		// Mail to the mailbox itself does not leave it, so the rule does not hold it.
		expect((await send(bot, { to: ["desk@dock.test"] })).status).toBe("sent");

		// A person who does not manage the agent cannot decide, and the agent decides nothing.
		expect(await toDecide(cy)).toEqual([]);
		expect(await codeOf(cy.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");
		for (const person of [ada, owner]) expect(await toDecide(person)).toEqual([held.draft_id]);

		// An owner is not the sponsor. The rule of the mailbox lets each person who manages the agent decide.
		const approved = await owner.call("mail.approve_draft", { draft_id: held.draft_id });
		expect(approved).toMatchObject({
			draft: { status: "approved", held_by: "mailbox" },
			approved_recipients_added: [],
		});
		await drainOutbox(bot.id);
		expect(email.sent).toEqual([]);
		expect((await cy.call("mail.list_threads", { query: "in:inbox" })).threads.map((t) => t.subject)).toEqual([
			"Report",
		]);
		// The action approve is for one message. The next message waits again.
		expect((await send(bot)).status).toBe("pending_approval");
	});

	it("holds the mail of a new service account for the owners and the admins only", async () => {
		const service = await serviceAccount();
		const held = await hold(service);
		expect(held).toMatchObject({ held_by: "mailbox", unapproved_recipients: ["cy@dock.test"] });
		// Only an owner or an admin manages a service account, so its sponsor does not decide.
		expect(ids(held.approvers)).toEqual([owner.id]);
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");
		expect((await owner.call("mail.approve_draft", { draft_id: held.draft_id })).draft.status).toBe("approved");
	});

	it("lets only the people who manage the agent change its rule, and never the agent", async () => {
		const change = { principal_id: bot.id, requires_approval: false };
		expect(await codeOf(bot.call("directory.update_agent_mail_approval", change))).toBe("forbidden");
		expect(await codeOf(cy.call("directory.update_agent_mail_approval", change))).toBe("forbidden");
		expect((await send(bot)).status).toBe("pending_approval");
		// The sponsor of a service account does not manage it.
		const service = await serviceAccount();
		expect(
			await codeOf(ada.call("directory.update_agent_mail_approval", { ...change, principal_id: service.id })),
		).toBe("forbidden");
		// A person has no rule in the own mailbox.
		expect(await codeOf(owner.call("directory.update_agent_mail_approval", { ...change, principal_id: cy.id }))).toBe(
			"not_found",
		);
		expect(await codeOf(owner.call("directory.update_agent_mail_approval", { principal_id: bot.id }))).toBe("invalid");

		// The sponsor changes one field, and the other fields stay.
		await ada.call("directory.update_agent_mail_approval", { principal_id: bot.id, approved_recipients: [CUSTOMER] });
		const { principal } = await ada.call("directory.update_agent_mail_approval", change);
		expect(principal.mail_approval).toEqual({
			requires_approval: false,
			approved_recipients: [CUSTOMER],
			auto_cc: [],
		});
		expect((await send(bot)).status).toBe("sent");

		// The copy list names people of the organization who are active.
		const copy = (auto_cc: string[]) =>
			codeOf(owner.call("directory.update_agent_mail_approval", { principal_id: bot.id, auto_cc }));
		expect(await copy([bot.id])).toBe("invalid");
		await owner.call("directory.archive_principal", { principal_id: cy.id });
		expect(await copy([ada.id, cy.id])).toBe("invalid");
		expect((await ruleOf(bot.id))?.auto_cc).toEqual([]);
	});

	it("shows the rule and the copy list in the settings of the mailbox, to the agent and to an admin", async () => {
		await ada.call("directory.update_agent_mail_approval", {
			principal_id: bot.id,
			approved_recipients: [CUSTOMER],
			auto_cc: [cy.id],
		});
		const rule = {
			requires_approval: true,
			approved_recipients: [CUSTOMER],
			auto_cc: [{ principal_id: cy.id, display_name: "Cy", address: "cy@dock.test" }],
		};
		expect((await bot.call("mail.get_mailbox_settings")).send_approval).toEqual(rule);
		expect((await owner.call("mail.get_mailbox_settings", { mailbox_id: bot.id })).send_approval).toEqual(rule);
		// A person has no rule in the own mailbox.
		expect((await ada.call("mail.get_mailbox_settings")).send_approval).toEqual({
			requires_approval: false,
			approved_recipients: [],
			auto_cc: [],
		});
	});
});

describe("who reads the approved recipients", () => {
	it("gives the lists of an agent only to the agent and to the people who manage it", async () => {
		await ada.call("directory.update_agent_mail_approval", {
			principal_id: bot.id,
			approved_recipients: [CUSTOMER],
			auto_cc: [ada.id],
		});
		const rule = { requires_approval: true, approved_recipients: [CUSTOMER], auto_cc: [ada.id] };
		const read = async (caller: Actor) =>
			(await caller.call("directory.get_principals", { ids: bot.id })).principals[0]?.mail_approval;
		for (const caller of [bot, ada, owner]) expect(await read(caller)).toEqual(rule);
		// Cy does not manage the agent. A different agent does not either.
		const other = await createActor(owner, {
			kind: "agent",
			display_name: "Other Bot",
			address: "other@dock.test",
			sponsor_id: cy.id,
		});
		for (const caller of [cy, other]) expect(await read(caller)).toBeNull();
		const listed = (await other.call("directory.list_principals", {})).principals.find((entry) => entry.id === bot.id);
		expect(listed?.mail_approval).toBeNull();
	});
});

describe("the action approve_always", () => {
	it("lets later mail to the chosen recipients go out with no approval, and holds mail with a different recipient", async () => {
		const email = await fakeEmailService(bot.id);
		const held = await hold(bot, { to: ["cy@dock.test", "Owner@dock.test"], cc: [CUSTOMER] });
		// The rule of the mailbox holds the message. The outbound policy also refuses one recipient.
		expect(held).toMatchObject({
			held_by: "mailbox",
			blocked_recipients: [CUSTOMER],
			unapproved_recipients: ["cy@dock.test", "owner@dock.test", CUSTOMER],
		});
		const draft = { draft_id: held.draft_id };
		// The names must be recipients of the draft, and only this action takes them.
		expect(
			await codeOf(
				ada.call("mail.approve_draft", { ...draft, action: "approve_always", always_recipients: ["eve@example.org"] }),
			),
		).toBe("invalid");
		expect(
			await codeOf(ada.call("mail.approve_draft", { ...draft, action: "approve", always_recipients: [CUSTOMER] })),
		).toBe("invalid");

		const approved = await ada.call("mail.approve_draft", {
			...draft,
			action: "approve_always",
			always_recipients: ["CY@dock.test"],
		});
		expect(approved).toMatchObject({
			draft: { status: "approved", approval_action: "approve_always" },
			approved_recipients_added: ["cy@dock.test"],
			// The person did not choose the address that the policy refused, so the policy stays.
			allowlist_added: [],
		});
		expect((await ruleOf(bot.id))?.approved_recipients).toEqual(["cy@dock.test"]);
		// The decision sent the whole message, also to the recipients that the person did not choose.
		await drainOutbox(bot.id);
		expect(email.sent).toEqual([{ from: "desk@dock.test", to: CUSTOMER }]);

		expect(sentMail(await send(bot)).message_id).toEqual(expect.any(String));
		// One recipient that is not approved holds the complete message.
		expect(await hold(bot, { to: ["cy@dock.test", "owner@dock.test"] })).toMatchObject({
			held_by: "mailbox",
			unapproved_recipients: ["owner@dock.test"],
		});
		// The removal of an address from the list makes its mail wait again.
		await ada.call("directory.update_agent_mail_approval", { principal_id: bot.id, approved_recipients: [] });
		expect((await send(bot)).status).toBe("pending_approval");
	});

	it("adds each recipient without a choice, and the blocked addresses to the allowlist for a person who can change the policy", async () => {
		const held = await hold(bot, { to: [CUSTOMER, "cy@dock.test"] });
		const approved = await ada.call("mail.approve_draft", { draft_id: held.draft_id, action: "approve_always" });
		expect(approved.approved_recipients_added).toEqual([CUSTOMER, "cy@dock.test"]);
		expect(approved.allowlist_added).toEqual([CUSTOMER]);
		const { principals } = await ada.call("directory.get_principals", { ids: bot.id });
		expect(principals[0]?.outbound_policy).toEqual({ mode: "allowlist", allowlist: [CUSTOMER] });
		// The two rules now allow the address, so the next message goes out at once.
		expect((await send(bot, { to: [CUSTOMER] })).status).toBe("sent");
	});

	it("fails before the send when the list of the approved recipients has no room", async () => {
		const full = Array.from(
			{ length: MAIL_APPROVAL_LIMITS.approvedRecipients },
			(_, index) => `person${index}@example.org`,
		);
		await ada.call("directory.update_agent_mail_approval", { principal_id: bot.id, approved_recipients: full });
		const held = await hold(bot);
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id, action: "approve_always" }))).toBe(
			"conflict",
		);
		// Nothing went out, and the draft still waits for a decision.
		expect((await bot.call("mail.get_pending_draft", { draft_id: held.draft_id })).status).toBe("pending");
		expect((await ada.call("mail.approve_draft", { draft_id: held.draft_id })).draft.status).toBe("approved");
	});

	it("needs the scope that changes the rule in the credential, and sends nothing without it", async () => {
		const held = await hold(bot);
		// This token can approve mail. It cannot change the directory, so it cannot change the approved recipients.
		const { api_key } = await ada.call("account.create_api_key", {
			label: "mail only",
			scopes: ["mail.read", "mail.send"],
		});
		const narrow = api(api_key.secret);
		expect(await codeOf(narrow("mail.approve_draft", { draft_id: held.draft_id, action: "approve_always" }))).toBe(
			"forbidden",
		);
		expect((await ruleOf(bot.id))?.approved_recipients).toEqual([]);
		expect(await messagesIn(bot.id)).toBe(0);
		// The same token still approves the one message.
		expect((await narrow("mail.approve_draft", { draft_id: held.draft_id })).draft.status).toBe("approved");
	});
});

describe("the copy list of an agent", () => {
	beforeEach(async () => {
		await ada.call("directory.update_agent_mail_approval", {
			principal_id: bot.id,
			approved_recipients: ["owner@dock.test", "ada@dock.test"],
			auto_cc: [ada.id, cy.id],
		});
	});

	const subjects = async (person: Actor) =>
		(await person.call("mail.list_threads", { query: "in:inbox" })).threads.map((thread) => thread.subject);

	it("adds each person of the list to Cc of a message that goes out with no approval", async () => {
		// Ada is a recipient of the message, so the list does not add Ada again.
		const sent = sentMail(await send(bot, { to: ["owner@dock.test"], cc: ["ada@dock.test"], subject: "Daily" }));
		const message = await bot.call("mail.get_message", { message_id: sent.message_id });
		expect(message.cc.map((entry) => entry.address)).toEqual(["ada@dock.test", "cy@dock.test"]);
		await drainOutbox(bot.id);
		// Cy is not in the approved recipients: a copy is not a recipient that the agent chose.
		expect(await subjects(cy)).toEqual(["Daily"]);
		expect(await subjects(ada)).toEqual(["Daily"]);

		// A person who is archived gets no copy.
		await owner.call("directory.archive_principal", { principal_id: cy.id });
		const later = sentMail(await send(bot, { to: ["owner@dock.test"], subject: "Later" }));
		const copy = await bot.call("mail.get_message", { message_id: later.message_id });
		expect(copy.cc.map((entry) => entry.address)).toEqual(["ada@dock.test"]);
	});

	it("adds no copy that takes the message over the limit of the recipients", async () => {
		await ada.call("directory.update_agent_policy", { principal_id: bot.id, mode: "any", allowlist: [] });
		await ada.call("directory.update_agent_mail_approval", { principal_id: bot.id, requires_approval: false });
		const to = Array.from({ length: MAIL_LIMITS.recipients - 1 }, (_, index) => `buyer${index}@example.org`);
		const sent = sentMail(await send(bot, { to }));
		const message = await bot.call("mail.get_message", { message_id: sent.message_id });
		// The list has Ada and Cy. Only one place is free.
		expect(message.cc.map((entry) => entry.address)).toEqual(["ada@dock.test"]);
	});

	it("gives no copy of a message that a person approves, and none from a team mailbox", async () => {
		const held = await hold(bot, { to: [CUSTOMER], subject: "Offer" });
		const waiting = await ada.call("mail.get_pending_draft", { draft_id: held.draft_id });
		expect(waiting.cc).toEqual([]);
		const approved = await ada.call("mail.approve_draft", { draft_id: held.draft_id });
		const message = await bot.call("mail.get_message", { message_id: approved.message_id });
		expect(message.cc).toEqual([]);
		await drainOutbox(bot.id);
		expect(await subjects(cy)).toEqual([]);

		// The list is for the own mailbox of the agent. A team mailbox has its own people.
		const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
			display_name: "Support",
			address: "support@dock.test",
			member_ids: [bot.id],
		});
		const sent = sentMail(await send(bot, { mailbox_id: team_mailbox.id, to: ["owner@dock.test"], subject: "Team" }));
		const team = await bot.call("mail.get_message", { mailbox_id: team_mailbox.id, message_id: sent.message_id });
		expect(team.cc).toEqual([]);
	});
});

describe("the approval rule of a delegate in the mailbox of a person", () => {
	const grant = (principal: Actor, rule: Partial<InputOf<"mail.set_delegate">> = {}) =>
		ada.call("mail.set_delegate", { principal_id: principal.id, scopes: ["mail.read", "mail.send"], ...rule });
	const delegates = async () => (await ada.call("mail.list_delegates")).delegates;

	it("holds the mail of the delegate for the owner of the mailbox, who alone decides", async () => {
		await grant(cy, { requires_approval: true });
		expect(await delegates()).toMatchObject([
			{ principal_id: cy.id, requires_approval: true, approved_recipients: [] },
		]);
		// A change of the scopes alone keeps the rule.
		await grant(cy);
		expect((await delegates())[0]).toMatchObject({ requires_approval: true });
		expect((await cy.call("mail.get_mailbox_settings", { mailbox_id: ada.id })).send_approval).toMatchObject({
			requires_approval: true,
		});

		const email = await fakeEmailService(ada.id);
		const held = await hold(cy, { mailbox_id: ada.id, to: [CUSTOMER, "owner@dock.test"] });
		expect(held).toMatchObject({
			mailbox_id: ada.id,
			held_by: "mailbox",
			blocked_recipients: [],
			unapproved_recipients: [CUSTOMER, "owner@dock.test"],
			approvers: [{ principal_id: ada.id, display_name: "Ada Lovelace" }],
		});
		// The rule is for this mailbox. The mail of the own mailbox of the delegate needs no approval.
		expect((await send(cy, { to: ["owner@dock.test"] })).status).toBe("sent");

		// The sender reads the own draft and does not decide it. An owner of the organization is not a person of
		// this mailbox.
		expect((await cy.call("mail.list_pending_drafts")).drafts).toEqual([]);
		expect((await cy.call("mail.list_pending_drafts", { role: "author" })).drafts.map((d) => d.id)).toEqual([
			held.draft_id,
		]);
		expect(await codeOf(cy.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");
		expect(await codeOf(owner.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");
		expect(await toDecide(owner)).toEqual([]);
		expect(await toDecide(ada)).toEqual([held.draft_id]);

		const approved = await ada.call("mail.approve_draft", {
			draft_id: held.draft_id,
			action: "approve_always",
			always_recipients: [CUSTOMER],
		});
		expect(approved).toMatchObject({ approved_recipients_added: [CUSTOMER], allowlist_added: [] });
		expect((await delegates())[0]).toMatchObject({ approved_recipients: [CUSTOMER] });
		await drainOutbox(ada.id);
		expect(email.sent).toEqual([{ from: "ada@dock.test", to: CUSTOMER }]);
		// The sent copy names the person who wrote the message and the person who approved it. The mail that
		// leaves is mail of a person: it has no agent header.
		const message = await ada.call("mail.get_message", { message_id: approved.message_id });
		expect(message).toMatchObject({
			sent_by: { principal_id: cy.id, kind: "human", display_name: "Cy" },
			approved_by: { principal_id: ada.id },
			approval_action: "approve_always",
		});
		const { objects } = await env.BLOBS.list({ prefix: `mail/raw/${ada.id}/` });
		const raw = (await (await env.BLOBS.get(objects[0]?.key as string))?.text()) ?? "";
		expect(raw).toMatch(/^From: .*ada@dock\.test/m);
		expect(raw).not.toContain("X-Asterra-Agent");

		expect((await send(cy, { mailbox_id: ada.id, to: [CUSTOMER] })).status).toBe("sent");
		expect((await send(cy, { mailbox_id: ada.id, to: ["owner@dock.test"] })).status).toBe("pending_approval");
		// The owner of the mailbox ends the rule.
		await grant(cy, { requires_approval: false });
		expect((await send(cy, { mailbox_id: ada.id, to: ["owner@dock.test"], subject: "Free" })).status).toBe("sent");
	});

	it("lets the person who wrote a draft cancel it, and nobody else", async () => {
		await grant(cy, { requires_approval: true });
		const held = await hold(cy, { mailbox_id: ada.id });
		expect(await codeOf(ada.call("mail.cancel_pending_draft", { draft_id: held.draft_id }))).toBe("not_found");
		const { draft } = await cy.call("mail.cancel_pending_draft", { draft_id: held.draft_id });
		expect(draft).toMatchObject({ status: "canceled", agent: { principal_id: cy.id, kind: "human" } });
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("conflict");
	});

	it("lets the owner of the mailbox decide for an agent delegate, also when its outbound policy refuses a recipient", async () => {
		const helper = await createActor(owner, {
			kind: "agent",
			display_name: "Helper",
			address: "helper@dock.test",
			sponsor_id: cy.id,
		});
		await grant(helper, { requires_approval: true });
		const email = await fakeEmailService(ada.id);
		const held = await hold(helper, { mailbox_id: ada.id, to: [CUSTOMER] });
		// The two rules hold the message. The rule of the mailbox names the people who decide: the owner of the
		// mailbox, and not the sponsor of the agent.
		expect(held).toMatchObject({ held_by: "mailbox", blocked_recipients: [CUSTOMER] });
		expect(ids(held.approvers)).toEqual([ada.id]);
		expect(await codeOf(cy.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");

		// Ada cannot change the outbound policy of the agent of Cy. The action changes only the list of the grant.
		const approved = await ada.call("mail.approve_draft", { draft_id: held.draft_id, action: "approve_always" });
		expect(approved).toMatchObject({ approved_recipients_added: [CUSTOMER], allowlist_added: [] });
		// The decision of Ada replaces the policy for this message, also at the delivery.
		await drainOutbox(ada.id);
		expect(email.sent).toEqual([{ from: "ada@dock.test", to: CUSTOMER }]);
		// The outbound policy still refuses the address, so the next message waits for the sponsor of the agent.
		const next = await hold(helper, { mailbox_id: ada.id, to: [CUSTOMER] });
		expect(next).toMatchObject({ held_by: "policy", blocked_recipients: [CUSTOMER], unapproved_recipients: [] });
		expect(ids(next.approvers)).toEqual([cy.id]);
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: next.draft_id }))).toBe("forbidden");
	});

	it("does not let the person who decides for the outbound policy change the rule of the mailbox", async () => {
		const helper = await createActor(owner, {
			kind: "agent",
			display_name: "Helper",
			address: "helper@dock.test",
			sponsor_id: cy.id,
		});
		await grant(helper);
		// Only the policy holds this message, so the sponsor of the agent decides it.
		const held = await hold(helper, { mailbox_id: ada.id, to: [CUSTOMER] });
		expect(held).toMatchObject({ held_by: "policy", unapproved_recipients: [] });
		expect(ids(held.approvers)).toEqual([cy.id]);
		// Ada turns the rule on while the draft waits.
		await grant(helper, { requires_approval: true });
		const approved = await cy.call("mail.approve_draft", { draft_id: held.draft_id, action: "approve_always" });
		// Cy changes the policy of the agent of Cy. Cy does not change the list of the mailbox of Ada.
		expect(approved).toMatchObject({ approved_recipients_added: [], allowlist_added: [CUSTOMER] });
		expect(await delegates()).toMatchObject([{ principal_id: helper.id, approved_recipients: [] }]);
		const next = await hold(helper, { mailbox_id: ada.id, to: [CUSTOMER] });
		expect(next).toMatchObject({ held_by: "mailbox", unapproved_recipients: [CUSTOMER] });
		expect(ids(next.approvers)).toEqual([ada.id]);
	});
});

describe("the approval rule of a member of a team mailbox", () => {
	it("holds the mail of the member for the members who send with no approval, the owners and the admins", async () => {
		const grace = await createActor(owner, {
			kind: "human",
			display_name: "Grace Hopper",
			address: "grace@dock.test",
			password: PASSWORD,
		});
		const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
			display_name: "Support",
			address: "support@dock.test",
			member_ids: [ada.id, cy.id, grace.id],
		});
		const support = team_mailbox.id;
		const member = { mailbox_id: support, principal_id: cy.id };
		// Only an owner or an admin sets the rule of a member.
		expect(await codeOf(ada.call("directory.add_team_mailbox_member", { ...member, requires_approval: true }))).toBe(
			"forbidden",
		);
		const changed = await owner.call("directory.add_team_mailbox_member", { ...member, requires_approval: true });
		expect(changed.team_mailbox.members.find((entry) => entry.principal_id === cy.id)).toMatchObject({
			requires_approval: true,
			approved_recipients: [],
		});
		// Grace reads the mailbox and cannot send from it, so Grace does not decide.
		await owner.call("directory.add_team_mailbox_member", {
			mailbox_id: support,
			principal_id: grace.id,
			scopes: ["mail.read"],
		});

		const email = await fakeEmailService(support);
		const held = await hold(cy, { mailbox_id: support, to: [CUSTOMER] });
		expect(held).toMatchObject({ mailbox_id: support, held_by: "mailbox", unapproved_recipients: [CUSTOMER] });
		expect(ids(held.approvers)).toEqual([ada.id, owner.id]);
		expect(await codeOf(grace.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");
		expect(await codeOf(cy.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");
		for (const person of [ada, owner]) expect(await toDecide(person)).toEqual([held.draft_id]);
		expect(await toDecide(grace)).toEqual([]);
		// The people who decide get the request in their notifications.
		const feed = await ada.call("notifications.list", { source: "mail" });
		expect(feed.items).toMatchObject([{ kind: "mail_approval", draft: { draft_id: held.draft_id } }]);
		expect((await grace.call("notifications.list", { source: "mail" })).items).toEqual([]);

		// Ada is a member and no admin. Ada decides, and the choice goes to the membership of Cy.
		const approved = await ada.call("mail.approve_draft", { draft_id: held.draft_id, action: "approve_always" });
		expect(approved.approved_recipients_added).toEqual([CUSTOMER]);
		await drainOutbox(support);
		expect(email.sent).toEqual([{ from: "support@dock.test", to: CUSTOMER }]);
		expect((await send(cy, { mailbox_id: support, to: [CUSTOMER] })).status).toBe("sent");
		// The people of the mailbox and an owner read the list of Cy. An account outside the mailbox does not.
		const listOfCy = async (caller: Actor) =>
			(await caller.call("directory.list_team_mailboxes")).team_mailboxes
				.find((entry) => entry.id === support)
				?.members.find((entry) => entry.principal_id === cy.id);
		for (const caller of [owner, ada, grace, cy])
			expect((await listOfCy(caller))?.approved_recipients).toEqual([CUSTOMER]);
		expect(await listOfCy(bot)).toMatchObject({ requires_approval: true, approved_recipients: [] });
		// A member with no rule sends at once.
		expect((await send(ada, { mailbox_id: support, to: ["new@example.org"] })).status).toBe("sent");

		// A member with the rule decides for no one.
		await owner.call("directory.add_team_mailbox_member", {
			mailbox_id: support,
			principal_id: ada.id,
			requires_approval: true,
		});
		const second = await hold(cy, { mailbox_id: support, to: ["second@example.org"] });
		expect(ids(second.approvers)).toEqual([owner.id]);
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: second.draft_id }))).toBe("forbidden");
	});

	// The access of the organization must not be a way around the rule that an admin set for one member.
	it("holds the mail of the member also when each person can send from the mailbox", async () => {
		const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
			display_name: "Support",
			address: "support@dock.test",
			member_ids: [cy.id],
		});
		const support = team_mailbox.id;
		await owner.call("directory.add_team_mailbox_member", {
			mailbox_id: support,
			principal_id: cy.id,
			scopes: ["mail.read"],
			requires_approval: true,
		});
		await owner.call("directory.set_team_mailbox_access", {
			mailbox_id: support,
			everyone_scopes: ["mail.read", "mail.send"],
		});
		const held = await hold(cy, { mailbox_id: support, to: [CUSTOMER] });
		expect(held).toMatchObject({ held_by: "mailbox", unapproved_recipients: [CUSTOMER] });
		// Ada is not a member. Ada sends with no approval, and does not decide the draft of a member.
		expect((await send(ada, { mailbox_id: support, to: [CUSTOMER] })).status).toBe("sent");
		expect(ids(held.approvers)).toEqual([owner.id]);
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: held.draft_id }))).toBe("forbidden");
		// The sender can still send from the mailbox, so the approval sends the message.
		await owner.call("mail.approve_draft", { draft_id: held.draft_id });
		expect(await toDecide(owner)).toEqual([]);
	});

	it("lets the sponsor of an agent decide for the agent, but not a sponsor who needs an approval there", async () => {
		const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
			display_name: "Support",
			address: "support@dock.test",
			member_ids: [cy.id, bot.id],
		});
		const support = team_mailbox.id;
		const rule = (principal: Actor) =>
			owner.call("directory.add_team_mailbox_member", {
				mailbox_id: support,
				principal_id: principal.id,
				requires_approval: true,
			});
		await rule(bot);
		// Ada is the sponsor of the agent and no member of the mailbox.
		const first = await hold(bot, { mailbox_id: support, to: [CUSTOMER] });
		expect(ids(first.approvers)).toEqual([ada.id, cy.id, owner.id]);
		expect(await toDecide(ada)).toEqual([first.draft_id]);

		// The same rule now applies to Ada, so Ada cannot send the mail of the agent in place of the own mail.
		await rule(ada);
		const second = await hold(bot, { mailbox_id: support, to: ["second@example.org"] });
		expect(ids(second.approvers)).toEqual([cy.id, owner.id]);
		expect(await toDecide(ada)).toEqual([]);
		for (const draft of [first, second]) {
			expect(await codeOf(ada.call("mail.approve_draft", { draft_id: draft.draft_id }))).toBe("forbidden");
		}
	});
});
