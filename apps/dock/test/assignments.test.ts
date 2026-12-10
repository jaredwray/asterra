import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ASSIGNMENT_LIMITS, type InputOf, type Scope } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Actor,
	api,
	calendarStub,
	callTool,
	codeOf,
	createActor,
	fakeEmailService,
	inject,
	ORIGIN,
	PASSWORD,
	rawMessage,
	request,
	SETUP_TOKEN,
	seedOrg,
	sentMail,
	setLegacyScopes,
	settleCalendars,
} from "./helpers.ts";

// Assignments: a person gives the job on a thread to an agent, and each person who can read the thread sees who
// has it, what waits on whom, and if the reply and the invitation went out. Ada sponsors the bot. The bot is her
// delegate, so it reads her mailbox and writes replies there that wait for her approval. Rover is an agent with
// no access to her mailbox. Cy is a person with no access to her mailbox.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let cy: Actor;
let rover: Actor;

const CUSTOMER = "customer@example.org";

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	cy = await createActor(owner, { kind: "human", display_name: "Cy", address: "cy@dock.test", password: PASSWORD });
	rover = await createActor(owner, {
		kind: "agent",
		display_name: "Rover",
		address: "rover@dock.test",
		sponsor_id: ada.id,
	});
	await ada.call("mail.set_delegate", {
		principal_id: bot.id,
		scopes: ["mail.read", "mail.send"],
		requires_approval: true,
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** A key of a person that holds only these scopes. */
const keyOf = async (by: Actor, scopes: Scope[]) =>
	api((await by.call("account.create_api_key", { label: "Narrow", scopes: scopes as never })).api_key.secret);

/** A thread in the mailbox of Ada: a mail that she sent to the customer. */
async function adaThread(subject = "Kickoff"): Promise<string> {
	return sentMail(await ada.call("mail.send", { to: [CUSTOMER], subject, text: "Can we meet?" })).thread_id;
}

const mailSource = (threadId: string, mailboxId = ada.id) =>
	({ kind: "mail_thread", mailbox_id: mailboxId, thread_id: threadId }) as const;

const assign = (
	by: Actor,
	input: Partial<InputOf<"assignments.create">> & Pick<InputOf<"assignments.create">, "source">,
) => by.call("assignments.create", { assignee_id: bot.id, ...input });

const getOf = async (actor: Actor | ReturnType<typeof api>, id: string) => {
	const call = typeof actor === "function" ? actor : actor.call;
	return (await call("assignments.get", { assignment_id: id })).assignment;
};

/** The assignment items in the notifications of an actor. */
async function assignmentItems(actor: Actor) {
	const { items } = await actor.call("notifications.list", { limit: 100 });
	return items.filter((item) => item.kind === "mail_assignment" || item.kind === "chat_assignment");
}

/** A team mailbox with Ada, Cy and the bot as members, and a thread from the customer in it. */
async function supportThread(): Promise<{ mailboxId: string; threadId: string }> {
	const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
		display_name: "Support",
		address: "support@dock.test",
		member_ids: [ada.id, cy.id, bot.id],
	});
	await inject(
		rawMessage({ from: CUSTOMER, to: "support@dock.test", subject: "Kickoff please" }),
		"support@dock.test",
		{
			from: CUSTOMER,
		},
	);
	const { threads } = await cy.call("mail.list_threads", { mailbox_id: team_mailbox.id, query: "in:inbox" });
	const threadId = threads[0]?.id;
	if (!threadId) throw new Error("the support thread did not arrive");
	return { mailboxId: team_mailbox.id, threadId };
}

describe("assignments.create", { timeout: 30_000 }, () => {
	it("assigns a mail thread to an agent once, over REST and MCP, and tells the agent", async () => {
		const threadId = await adaThread();
		const first = await assign(ada, { source: mailSource(threadId), instructions: "Find a time next week." });
		expect(first.created).toBe(true);
		expect(first.assignment).toMatchObject({
			kind: "kickoff",
			source: { kind: "mail_thread", owner_id: ada.id, thread_id: threadId },
			assignee: { principal_id: bot.id, kind: "agent", display_name: "Billing Bot" },
			assigned_by: { principal_id: ada.id, kind: "human" },
			instructions: "Find a time next week.",
			state: "open",
			untrusted: true,
			waiting_on: { kind: "assignee", principal: { principal_id: bot.id } },
			reply: null,
			invitation: null,
		});
		expect(first.assignment.steps.map((step) => [step.action, step.actor.principal_id])).toEqual([["created", ada.id]]);

		// A second call for the same thread returns the open assignment. MCP gives the same answer as REST.
		const again = await callTool(ada.key, "assignments_create", { source: mailSource(threadId), assignee_id: bot.id });
		expect(again.isError).not.toBe(true);
		const structured = again.structuredContent as { assignment: { id: string }; created: boolean };
		expect(structured).toMatchObject({ created: false, assignment: { id: first.assignment.id } });
		const tool = await callTool(bot.key, "assignments_get", { assignment_id: first.assignment.id });
		expect((tool.structuredContent as { assignment: unknown }).assignment).toEqual(
			await getOf(bot, first.assignment.id),
		);
		// The instructions come from a person. MCP marks the result as untrusted content.
		expect(tool.content.map((part) => part.text).join("\n")).toContain("untrusted");

		// The agent gets one notification, with ids only.
		const items = await assignmentItems(bot);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			kind: "mail_assignment",
			source: "mail",
			actor: { principal_id: ada.id },
			untrusted: false,
			assignment: { assignment_id: first.assignment.id, state: "open", source_owner_id: ada.id },
		});
		expect(JSON.stringify(items[0])).not.toContain("Find a time");
	});

	it("refuses a caller or an agent that cannot use the thread, and gives no access", async () => {
		const threadId = await adaThread();
		const source = mailSource(threadId);
		// Rover cannot read the mailbox of Ada. The call gives it no access.
		expect(await codeOf(assign(ada, { source, assignee_id: rover.id }))).toBe("conflict");
		expect(await codeOf(rover.call("mail.get_thread", { mailbox_id: ada.id, thread_id: threadId }))).toBe("forbidden");
		// The assignee must be an agent that is not a service account.
		expect(await codeOf(assign(ada, { source, assignee_id: cy.id }))).toBe("invalid");
		const service = (
			await owner.call("directory.create_service_account", {
				display_name: "Sync",
				address: "sync@dock.test",
				sponsor_id: ada.id,
			})
		).principal;
		expect(await codeOf(assign(ada, { source, assignee_id: service.id }))).toBe("invalid");
		expect(await codeOf(assign(ada, { source, assignee_id: "prn_01JD0000000000000000000000" }))).toBe("not_found");
		// An agent cannot give a job, also not to itself.
		expect(await codeOf(assign(bot, { source }))).toBe("forbidden");
		// A key of Ada without mail.modify cannot change the thread.
		const reader = await keyOf(ada, ["mail.read", "chat.write"]);
		expect(await codeOf(reader("assignments.create", { source, assignee_id: bot.id }))).toBe("forbidden");
		// Cy has no access to the mailbox of Ada.
		expect(await codeOf(assign(cy, { source }))).toBe("forbidden");
		expect(await codeOf(assign(ada, { source: mailSource("thr_01JD0000000000000000000000") }))).toBe("not_found");
		expect((await ada.call("assignments.list", {})).assignments).toEqual([]);
	});
});

describe("reading an assignment", { timeout: 30_000 }, () => {
	it("shows the assignment to each principal who can read the thread, and to nobody else", async () => {
		const { mailboxId, threadId } = await supportThread();
		const { assignment } = await assign(ada, { source: mailSource(threadId, mailboxId) });
		const filter = { source_kind: "mail_thread", source_owner_id: mailboxId, source_thread_id: threadId } as const;
		// A different member of the team mailbox opens the thread and sees who has the job.
		expect(await getOf(cy, assignment.id)).toMatchObject({ id: assignment.id, assignee: { principal_id: bot.id } });
		expect((await cy.call("assignments.list", filter)).assignments.map((a) => a.id)).toEqual([assignment.id]);
		expect((await getOf(bot, assignment.id)).id).toBe(assignment.id);
		// A different agent, and an admin who is not a member, get the answer for an id that does not exist.
		expect(await codeOf(getOf(rover, assignment.id))).toBe("not_found");
		expect(await codeOf(getOf(owner, assignment.id))).toBe("not_found");
		expect(await codeOf(owner.call("assignments.list", filter))).toBe("forbidden");
		// A key of Cy without mail.read cannot read an assignment of a mail thread.
		expect(await codeOf(getOf(await keyOf(cy, ["chat.read"]), assignment.id))).toBe("not_found");

		// Without a source, an agent lists its own jobs, and a person the jobs that the person gave.
		expect((await bot.call("assignments.list", {})).assignments.map((a) => a.id)).toEqual([assignment.id]);
		expect((await ada.call("assignments.list", {})).assignments.map((a) => a.id)).toEqual([assignment.id]);
		expect((await cy.call("assignments.list", {})).assignments).toEqual([]);
		expect((await rover.call("assignments.list", {})).assignments).toEqual([]);
		expect((await (await keyOf(ada, ["chat.read"]))("assignments.list", {})).assignments).toEqual([]);

		// Ada leaves the team mailbox. The job then leaves her list too, as a get of it gives not_found.
		await owner.call("directory.remove_team_mailbox_member", { mailbox_id: mailboxId, principal_id: ada.id });
		expect(await codeOf(getOf(ada, assignment.id))).toBe("not_found");
		const left = await ada.call("assignments.list", { state: "all" });
		expect(left).toEqual({ assignments: [], next_cursor: null });
		expect((await bot.call("assignments.list", {})).assignments.map((a) => a.id)).toEqual([assignment.id]);
	});

	it("lets each member who can change the thread cancel the job, and the thread then takes a new one", async () => {
		const { mailboxId, threadId } = await supportThread();
		const source = mailSource(threadId, mailboxId);
		const { assignment } = await assign(ada, { source });
		expect(await codeOf(rover.call("assignments.cancel", { assignment_id: assignment.id }))).toBe("forbidden");
		expect(await codeOf(bot.call("assignments.cancel", { assignment_id: assignment.id }))).toBe("forbidden");
		const canceled = (await cy.call("assignments.cancel", { assignment_id: assignment.id, note: "Handled by phone." }))
			.assignment;
		expect(canceled).toMatchObject({
			state: "canceled",
			result_note: "Handled by phone.",
			closed_by: { principal_id: cy.id },
			waiting_on: { kind: "nobody" },
		});
		expect(await assignmentItems(bot)).toEqual([]);
		expect(await codeOf(bot.call("assignments.report", { assignment_id: assignment.id, note: "Late" }))).toBe(
			"conflict",
		);
		expect(await codeOf(cy.call("assignments.cancel", { assignment_id: assignment.id }))).toBe("conflict");
		const next = await assign(ada, { source });
		expect(next.created).toBe(true);
		expect(next.assignment.id).not.toBe(assignment.id);
		expect(
			(
				await cy.call("assignments.list", {
					source_kind: "mail_thread",
					source_owner_id: mailboxId,
					source_thread_id: threadId,
					state: "all",
				})
			).assignments.map((a) => a.state),
		).toEqual(["open", "canceled"]);
	});
});

describe("assignments.report and assignments.close", { timeout: 30_000 }, () => {
	it("records the links of the agent, and refuses each other caller and each link that is not its own", async () => {
		const { assignment } = await assign(ada, { source: mailSource(await adaThread()) });
		const id = assignment.id;
		const reported = (
			await bot.call("assignments.report", {
				assignment_id: id,
				note: "Tuesday works for both.",
				proposed_time: { start: "2030-01-08T15:00:00Z", end: "2030-01-08T15:30:00Z" },
			})
		).assignment;
		expect(reported.links.proposed_time).toEqual({ start: "2030-01-08T15:00:00Z", end: "2030-01-08T15:30:00Z" });
		expect(reported.steps.map((step) => [step.action, step.note])).toEqual([
			["created", null],
			["reported", "Tuesday works for both."],
			["time_proposed", null],
		]);
		expect(await codeOf(rover.call("assignments.report", { assignment_id: id, note: "Mine" }))).toBe("not_found");
		expect(await codeOf(ada.call("assignments.report", { assignment_id: id, note: "Mine" }))).toBe("forbidden");
		// A draft that a different sender wrote, and an event that the agent did not add, are not its links.
		const roverDraft = await rover.call("mail.send", { to: [CUSTOMER], subject: "Hi", text: "Hi." });
		if (roverDraft.status !== "pending_approval") throw new Error("the mail of Rover did not wait");
		expect(
			await codeOf(
				bot.call("assignments.report", {
					assignment_id: id,
					draft: { draft_id: roverDraft.draft_id, mailbox_id: rover.id },
				}),
			),
		).toBe("invalid");
		const { event } = await ada.call("calendar.create_event", {
			title: "Kickoff",
			when: { kind: "timed", start: "2030-01-08T15:00:00Z", end: "2030-01-08T15:30:00Z", time_zone: "UTC" },
		});
		expect(
			await codeOf(
				bot.call("assignments.report", { assignment_id: id, event: { calendar_id: ada.id, event_id: event.id } }),
			),
		).toBe("invalid");
		expect(await codeOf(bot.call("assignments.report", { assignment_id: id }))).toBe("invalid");
	});

	it("caps the log of an assignment", async () => {
		const { assignment } = await assign(ada, { source: mailSource(await adaThread()) });
		for (let i = 1; i < ASSIGNMENT_LIMITS.steps; i++) {
			await bot.call("assignments.report", { assignment_id: assignment.id, note: `Step ${i}` });
		}
		expect(await codeOf(bot.call("assignments.report", { assignment_id: assignment.id, note: "One more" }))).toBe(
			"conflict",
		);
		// The agent can still close the job.
		expect(
			(await bot.call("assignments.close", { assignment_id: assignment.id, outcome: "failed" })).assignment.state,
		).toBe("failed");
	});

	it("shows what waits on whom and if the reply and the invitation went out, from the mailbox and the calendar", async () => {
		await fakeEmailService(ada.id);
		const { assignment } = await assign(ada, { source: mailSource(await adaThread()) });
		const id = assignment.id;

		// The bot writes the reply in the mailbox of Ada. The grant holds it for her approval.
		const held = await bot.call("mail.send", {
			mailbox_id: ada.id,
			to: [CUSTOMER],
			subject: "Re: Kickoff",
			text: "Tue?",
		});
		if (held.status !== "pending_approval") throw new Error(`the reply did not wait: ${held.status}`);
		await bot.call("assignments.report", { assignment_id: id, draft: { draft_id: held.draft_id, mailbox_id: ada.id } });
		const waiting = await getOf(ada, id);
		expect(waiting.reply).toMatchObject({
			draft_id: held.draft_id,
			status: "pending",
			message_id: null,
			delivery: null,
		});
		expect(waiting.waiting_on.kind).toBe("approval");
		if (waiting.waiting_on.kind !== "approval") throw new Error("unreachable");
		expect(waiting.waiting_on.approvers.map((person) => person.principal_id)).toContain(ada.id);

		// Ada approves. The reply went out, and the job waits on the agent again.
		await ada.call("mail.approve_draft", { draft_id: held.draft_id });
		const approved = await getOf(ada, id);
		expect(approved.reply).toMatchObject({ status: "approved", decided_by: { principal_id: ada.id } });
		expect(approved.reply?.message_id).toEqual(expect.any(String));
		expect(approved.reply?.delivery).toMatchObject({ failed: 0 });
		expect(approved.waiting_on).toMatchObject({ kind: "assignee", principal: { principal_id: bot.id } });

		// The bot adds the event in the calendar of Ada, with the customer as an attendee by mail.
		await ada.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		// The sponsor lets the bot invite the customer. The policy of an agent limits its invitations by mail too.
		await ada.call("directory.update_agent_policy", { principal_id: bot.id, mode: "allowlist", allowlist: [CUSTOMER] });
		const { event } = await bot.call("calendar.create_event", {
			calendar_id: ada.id,
			title: "Kickoff",
			when: { kind: "timed", start: "2030-01-08T15:00:00Z", end: "2030-01-08T15:30:00Z", time_zone: "UTC" },
			attendee_emails: [CUSTOMER],
		});
		await bot.call("assignments.report", { assignment_id: id, event: { calendar_id: ada.id, event_id: event.id } });
		await settleCalendars(ada.id);
		const sent = (await getOf(ada, id)).invitation;
		expect(sent).toMatchObject({
			exists: true,
			start: "2030-01-08T15:00:00.000Z",
			external_invited: 1,
			external_sent: 1,
			went_out: true,
		});
		// The clock moves ahead, so the runtime does not fire the alarm of the calendar by itself during the test. The
		// rows of the outbox then wait until the test runs the alarm.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2029-06-01T00:00:00Z"));
		try {
			const move = (day: string) =>
				bot.call("calendar.update_event", {
					calendar_id: ada.id,
					event_id: event.id,
					when: { kind: "timed", start: `${day}T15:00:00Z`, end: `${day}T15:30:00Z`, time_zone: "UTC" },
				});
			// A new time queues an updated invitation. Until it leaves the outbox, the current invitation did not go out.
			await move("2030-01-09");
			expect((await getOf(ada, id)).invitation).toMatchObject({
				start: "2030-01-09T15:00:00.000Z",
				external_sent: 0,
				went_out: false,
			});
			await runDurableObjectAlarm(calendarStub(ada.id));
			expect((await getOf(ada, id)).invitation).toMatchObject({ external_sent: 1, went_out: true });
			// The send checks the policy of the agent again. A refused updated invitation did not go out.
			await move("2030-01-10");
			await ada.call("directory.update_agent_policy", { principal_id: bot.id, mode: "internal-only" });
			await runDurableObjectAlarm(calendarStub(ada.id));
			const refused = await runInDurableObject(
				calendarStub(ada.id),
				(_instance, state) =>
					state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind = 'mail'").one().n,
			);
			expect(refused).toBe(0);
			expect((await getOf(ada, id)).invitation).toMatchObject({ external_sent: 0, went_out: false });
		} finally {
			vi.useRealTimers();
		}
		// The answer comes from the calendar: an invitation that did not leave the outbox did not go out.
		await runInDurableObject(env.CALENDAR.get(env.CALENDAR.idFromName(ada.id)), (_instance, state) => {
			state.storage.sql.exec("UPDATE external_attendees SET request_sent = 0");
		});
		expect((await getOf(ada, id)).invitation).toMatchObject({ external_sent: 0, went_out: false });
		// A thread reader who cannot read the calendar learns no title.
		expect(JSON.stringify(await getOf(ada, id))).not.toContain('"title"');

		// The bot closes the job. Ada gets one notification. The recorded state and the calendar both show.
		const closed = (await bot.call("assignments.close", { assignment_id: id, outcome: "done", note: "Sent." }))
			.assignment;
		expect(closed).toMatchObject({ state: "done", waiting_on: { kind: "nobody" }, invitation: { went_out: false } });
		expect(await codeOf(bot.call("assignments.close", { assignment_id: id, outcome: "done" }))).toBe("conflict");
		const items = await assignmentItems(ada);
		expect(items.map((item) => [item.kind, item.assignment.state, item.actor.principal_id])).toEqual([
			["mail_assignment", "done", bot.id],
		]);
	});

	it("shows a rejected reply, and a reply after its time as rejected", async () => {
		const { assignment } = await assign(ada, { source: mailSource(await adaThread()) });
		const reply = async () => {
			const held = await bot.call("mail.send", {
				mailbox_id: ada.id,
				to: [CUSTOMER],
				subject: "Re: Kickoff",
				text: "Tue?",
			});
			if (held.status !== "pending_approval") throw new Error("the reply did not wait");
			await bot.call("assignments.report", {
				assignment_id: assignment.id,
				draft: { draft_id: held.draft_id, mailbox_id: ada.id },
			});
			return held.draft_id;
		};
		await ada.call("mail.reject_draft", { draft_id: await reply(), reason: "Wrong day." });
		const rejected = await getOf(ada, assignment.id);
		expect(rejected.reply).toMatchObject({ status: "rejected", message_id: null });
		expect(rejected.waiting_on.kind).toBe("assignee");

		// The time of a draft ends before the alarm of the mailbox runs. The draft waits for nobody now.
		const late = await reply();
		expect((await getOf(ada, assignment.id)).waiting_on.kind).toBe("approval");
		await runInDurableObject(env.MAILBOX.get(env.MAILBOX.idFromName(ada.id)), (_instance, state) => {
			state.storage.sql.exec("UPDATE drafts SET expires_at = 0 WHERE id = ?", late);
		});
		const expired = await getOf(ada, assignment.id);
		expect(expired.reply).toMatchObject({ draft_id: late, status: "rejected" });
		expect(expired.waiting_on.kind).toBe("assignee");
	});
});

describe("calls at the same time", { timeout: 30_000 }, () => {
	it("gives one open assignment to two creates of the same thread", async () => {
		const source = mailSource(await adaThread());
		const results = await Promise.all([assign(ada, { source }), assign(ada, { source })]);
		expect(results.map((result) => result.created).sort()).toEqual([false, true]);
		expect(results[0].assignment.id).toBe(results[1].assignment.id);
		expect((await getOf(ada, results[0].assignment.id)).steps.map((step) => step.action)).toEqual(["created"]);
	});

	// Two calls in the same millisecond: only the call that made the change writes its log line.
	it("logs only the cancel that ended the job", async () => {
		const source = mailSource(await adaThread());
		const { assignment } = await assign(ada, { source });
		const frozen = new Date().toISOString();
		vi.spyOn(Date.prototype, "toISOString").mockReturnValue(frozen);
		const results = await Promise.allSettled([
			ada.call("assignments.cancel", { assignment_id: assignment.id, note: "a" }),
			ada.call("assignments.cancel", { assignment_id: assignment.id, note: "b" }),
		]);
		vi.restoreAllMocks();
		expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		const ended = await getOf(ada, assignment.id);
		const canceled = ended.steps.filter((step) => step.action === "canceled");
		expect(canceled).toHaveLength(1);
		expect(canceled[0]?.note).toBe(ended.result_note);
	});
});

describe("a fresh start of the directory", { timeout: 30_000 }, () => {
	it("deletes the assignments and their logs of the old organization", async () => {
		const { assignment } = await assign(ada, { source: mailSource(await adaThread()), instructions: "Old notes." });
		await bot.call("assignments.report", { assignment_id: assignment.id, note: "Old report." });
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
		const left = await env.DIRECTORY.prepare(
			"SELECT (SELECT COUNT(*) FROM assignments) + (SELECT COUNT(*) FROM assignment_steps) AS n",
		).first<number>("n");
		expect(left).toBe(0);
	});
});

describe("assignments of chat threads", { timeout: 30_000 }, () => {
	it("follows the membership of the room", async () => {
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Deals", member_ids: [bot.id] });
		const root = (await ada.call("chat.post_message", { room_id: room.id, text: "The customer asks for a kickoff." }))
			.message;
		const source = { kind: "chat_thread", room_id: room.id, message_id: root.id } as const;
		// A reply is not a thread.
		const reply = (await ada.call("chat.post_message", { room_id: room.id, text: "Next week?", parent_id: root.id }))
			.message;
		expect(await codeOf(assign(ada, { source: { ...source, message_id: reply.id } }))).toBe("not_found");
		// Cy is not a member of the room, and Rover is not a member either.
		expect(await codeOf(assign(cy, { source }))).toBe("forbidden");
		expect(await codeOf(assign(ada, { source, assignee_id: rover.id }))).toBe("conflict");
		const { assignment } = await assign(ada, { source });
		expect(assignment.source).toEqual({ kind: "chat_thread", owner_id: room.id, thread_id: root.id });
		expect(await codeOf(getOf(cy, assignment.id))).toBe("not_found");
		expect((await getOf(bot, assignment.id)).id).toBe(assignment.id);
		expect((await assignmentItems(bot)).map((item) => item.kind)).toEqual(["chat_assignment"]);
		// In a public room, a person who reads the room without a membership sees the job of its thread.
		const open = (await ada.call("chat.create_room", { kind: "public", name: "Open", member_ids: [bot.id] })).room;
		const openRoot = (await ada.call("chat.post_message", { room_id: open.id, text: "Kickoff?" })).message;
		const openJob = (await assign(ada, { source: { kind: "chat_thread", room_id: open.id, message_id: openRoot.id } }))
			.assignment;
		expect((await getOf(cy, openJob.id)).id).toBe(openJob.id);
		// The bot without chat.read does not see the job of a chat thread.
		await setLegacyScopes(bot.id, ["mail.read"]);
		expect(await codeOf(getOf(bot, assignment.id))).toBe("not_found");
	});
});

describe("the markers of a list of threads", { timeout: 30_000 }, () => {
	const markersOf = (actor: Actor | ReturnType<typeof api>, input: InputOf<"assignments.list_for_threads">) =>
		(typeof actor === "function" ? actor : actor.call)("assignments.list_for_threads", input);

	it("shows the open job of a mail thread to each reader of the mailbox", async () => {
		const { mailboxId, threadId } = await supportThread();
		const other = await adaThread("Other");
		const { assignment } = await assign(ada, { source: mailSource(threadId, mailboxId) });
		const input = {
			source_kind: "mail_thread",
			source_owner_id: mailboxId,
			thread_ids: `${threadId},thr_01JD0000000000000000000000`,
		} as const;
		// Cy did not give the job, but she reads the team mailbox, so she sees who has the thread.
		const { markers } = await markersOf(cy, input);
		expect(markers).toEqual([
			{
				thread_id: threadId,
				assignment_id: assignment.id,
				state: "open",
				assignee: { principal_id: bot.id, kind: "agent", display_name: "Billing Bot" },
				assigned_by: { principal_id: ada.id, kind: "human", display_name: expect.any(String) },
			},
		]);
		const tool = await callTool(cy.key, "assignments_list_for_threads", input);
		expect(tool.structuredContent).toEqual({ markers });
		// A thread of a different mailbox does not show in this mailbox.
		expect(
			(await markersOf(ada, { source_kind: "mail_thread", source_owner_id: mailboxId, thread_ids: other })).markers,
		).toEqual([]);
		// A principal who cannot read the mailbox gets forbidden, as for mail.list_threads.
		expect(await codeOf(markersOf(rover, input))).toBe("forbidden");
		expect(await codeOf(markersOf(owner, input))).toBe("forbidden");
		expect(await codeOf(markersOf(await keyOf(cy, ["chat.read"]), input))).toBe("forbidden");
		// The list has 1 to 100 ids.
		const ids = Array.from(
			{ length: ASSIGNMENT_LIMITS.markerThreads + 1 },
			(_, i) => `thr_${String(i).padStart(26, "0")}`,
		);
		expect(await codeOf(markersOf(cy, { ...input, thread_ids: ids.join(",") }))).toBe("invalid");
		expect(await codeOf(markersOf(cy, { ...input, thread_ids: " , " }))).toBe("invalid");
		// A closed job has no marker.
		await cy.call("assignments.cancel", { assignment_id: assignment.id });
		expect((await markersOf(cy, input)).markers).toEqual([]);
	});

	it("follows the read of the room for a chat thread", async () => {
		const open = (await ada.call("chat.create_room", { kind: "public", name: "Open", member_ids: [bot.id] })).room;
		const root = (await ada.call("chat.post_message", { room_id: open.id, text: "Kickoff?" })).message;
		const { assignment } = await assign(ada, {
			source: { kind: "chat_thread", room_id: open.id, message_id: root.id },
		});
		const input = { source_kind: "chat_thread", source_owner_id: open.id, thread_ids: root.id } as const;
		// Cy reads the public room without a membership.
		expect((await markersOf(cy, input)).markers.map((marker) => marker.assignment_id)).toEqual([assignment.id]);
		// A deleted thread has no marker, as assignments.get gives not_found for its job.
		const gone = (await ada.call("chat.post_message", { room_id: open.id, text: "Old kickoff" })).message;
		await assign(ada, { source: { kind: "chat_thread", room_id: open.id, message_id: gone.id } });
		await ada.call("chat.delete_message", { room_id: open.id, message_id: gone.id });
		expect(
			(await markersOf(cy, { ...input, thread_ids: `${root.id},${gone.id}` })).markers.map((m) => m.thread_id),
		).toEqual([root.id]);
		// A private room hides itself from a person who is not a member, as for chat.list_messages.
		const closed = (await ada.call("chat.create_room", { kind: "private", name: "Deals", member_ids: [bot.id] })).room;
		expect(await codeOf(markersOf(cy, { ...input, source_owner_id: closed.id }))).toBe("not_found");
		expect((await markersOf(bot, { ...input, source_owner_id: closed.id })).markers).toEqual([]);
		// A key of Cy without chat.read cannot ask.
		expect(await codeOf(markersOf(await keyOf(cy, ["mail.read"]), input))).toBe("forbidden");
	});
});

describe("the list of jobs with what each waits on", { timeout: 30_000 }, () => {
	/** A job on a thread of Ada whose reply waits for her approval. */
	async function waitingJob(): Promise<{ id: string; draftId: string }> {
		const { assignment } = await assign(ada, { source: mailSource(await adaThread()) });
		const held = await bot.call("mail.send", {
			mailbox_id: ada.id,
			to: [CUSTOMER],
			subject: "Re: Kickoff",
			text: "Tue?",
		});
		if (held.status !== "pending_approval") throw new Error("the reply did not wait");
		await bot.call("assignments.report", {
			assignment_id: assignment.id,
			draft: { draft_id: held.draft_id, mailbox_id: ada.id },
		});
		return { id: assignment.id, draftId: held.draft_id };
	}

	it("gives waiting_on as assignments.get does, only when the call asks for it", async () => {
		const job = await waitingJob();
		const other = (await assign(ada, { source: mailSource(await adaThread("Second")) })).assignment;
		const listed = (await ada.call("assignments.list", { include_waiting_on: "true" })).assignments;
		expect(listed.map((item) => item.id).sort()).toEqual([job.id, other.id].sort());
		for (const item of listed) expect(item.waiting_on).toEqual((await getOf(ada, item.id)).waiting_on);
		expect(listed.find((item) => item.id === job.id)?.waiting_on?.kind).toBe("approval");
		expect(listed.find((item) => item.id === other.id)?.waiting_on?.kind).toBe("assignee");
		const plain = (await ada.call("assignments.list", {})).assignments;
		expect(plain.every((item) => !("waiting_on" in item))).toBe(true);
		expect(await codeOf(ada.call("assignments.list", { include_waiting_on: "true", limit: 26 }))).toBe("invalid");
	});

	it("gives no item to a person who can decide the reply but cannot read the thread", async () => {
		// A team mailbox of Cy and the bot. Ada (the sponsor of the bot) and the owner (an admin) are not members.
		const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
			display_name: "Desk",
			address: "desk@dock.test",
			member_ids: [cy.id, bot.id],
		});
		await inject(rawMessage({ from: CUSTOMER, to: "desk@dock.test", subject: "Kickoff" }), "desk@dock.test", {
			from: CUSTOMER,
		});
		const threadId = (await cy.call("mail.list_threads", { mailbox_id: team_mailbox.id, query: "in:inbox" })).threads[0]
			?.id;
		if (!threadId) throw new Error("the desk thread did not arrive");
		const { assignment } = await assign(cy, { source: mailSource(threadId, team_mailbox.id) });
		// The outbound policy of the bot holds its reply to the customer for its sponsor and the admins.
		const held = await bot.call("mail.send", {
			mailbox_id: team_mailbox.id,
			to: [CUSTOMER],
			subject: "Re",
			text: "Tue?",
		});
		if (held.status !== "pending_approval") throw new Error("the reply did not wait");
		await bot.call("assignments.report", {
			assignment_id: assignment.id,
			draft: { draft_id: held.draft_id, mailbox_id: team_mailbox.id },
		});
		const view = { view: "waiting_on_me" } as const;
		for (const person of [ada, owner]) {
			expect((await person.call("mail.list_pending_drafts")).drafts.map((draft) => draft.id)).toEqual([held.draft_id]);
			expect((await person.call("assignments.list", view)).assignments).toEqual([]);
		}
		// The owner becomes a member, so the owner reads the thread and gets the job. A key without mail.read does not.
		await owner.call("directory.add_team_mailbox_member", {
			mailbox_id: team_mailbox.id,
			principal_id: owner.id,
			scopes: ["mail.read"],
		});
		expect((await owner.call("assignments.list", view)).assignments.map((item) => item.id)).toEqual([assignment.id]);
		expect((await (await keyOf(owner, ["chat.read"]))("assignments.list", view)).assignments).toEqual([]);
		// The agent reads waiting_on of its own jobs as assignments.get gives it.
		const own = (await bot.call("assignments.list", { include_waiting_on: "true" })).assignments;
		expect(own.map((item) => item.waiting_on)).toEqual([(await getOf(bot, assignment.id)).waiting_on]);
	});

	it("lists the jobs whose reply waits for the approval of the caller", async () => {
		const job = await waitingJob();
		await assign(ada, { source: mailSource(await adaThread("No reply yet")) });
		const mine = await ada.call("assignments.list", { view: "waiting_on_me" });
		expect(mine.next_cursor).toBeNull();
		expect(mine.assignments.map((item) => [item.id, item.links.draft?.draft_id, item.waiting_on?.kind])).toEqual([
			[job.id, job.draftId, "approval"],
		]);
		const tool = await callTool(ada.key, "assignments_list", { view: "waiting_on_me" });
		expect(tool.structuredContent).toEqual(mine);
		// The view is for the approver: the agent, a person who cannot decide the draft, and an admin get no item.
		for (const actor of [bot, cy, owner]) {
			expect((await actor.call("assignments.list", { view: "waiting_on_me" })).assignments).toEqual([]);
		}
		// After the decision, the job waits on the agent again and leaves the view.
		await ada.call("mail.approve_draft", { draft_id: job.draftId });
		expect((await ada.call("assignments.list", { view: "waiting_on_me" })).assignments).toEqual([]);
		// The view has no source, no cursor, no state other than open, and at most 25 items.
		const thread = {
			source_kind: "mail_thread",
			source_owner_id: ada.id,
			source_thread_id: "thr_01JD0000000000000000000000",
		} as const;
		for (const input of [
			{ view: "waiting_on_me", ...thread },
			{ view: "waiting_on_me", cursor: "x" },
			{ view: "waiting_on_me", state: "all" },
			{ view: "waiting_on_me", limit: 26 },
		] as const) {
			expect(await codeOf(ada.call("assignments.list", input))).toBe("invalid");
		}
	});
});
