import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	CHAT_LIMITS,
	type ChatActivityItem,
	EVENTS_SOCKET_PATH,
	NOTIFICATION_KIND_REGISTRY,
	NOTIFICATION_KINDS,
	type Notification,
	type NotificationKind,
	type Scope,
} from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Actor,
	api,
	base64,
	bearer,
	callTool,
	codeOf,
	createActor,
	readSocket,
	request,
	seedOrg,
	sentMail,
	setLegacyScopes,
} from "./helpers.ts";

// Ada sponsors the bot and the helper, so each request and each pending draft of the bot goes to her.
let owner: Actor;
let ada: Actor;
let bot: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
});

afterEach(() => {
	vi.restoreAllMocks();
});

const soon = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 50 });

const principalStub = (id: string) => env.PRINCIPAL.get(env.PRINCIPAL.idFromName(id));
const mailboxStub = (id: string) => env.MAILBOX.get(env.MAILBOX.idFromName(id));

/** A key of a person that holds only these scopes. `by` makes it: the person, or an admin for the person. */
async function keyOf(by: Actor, scopes: Scope[], principalId?: string) {
	const { api_key } = await by.call("account.create_api_key", {
		label: "Narrow",
		scopes: scopes as never,
		...(principalId ? { principal_id: principalId } : {}),
	});
	return api(api_key.secret);
}

/** Records a calendar reminder for a principal, as its CalendarDO does when the reminder time comes. */
async function remind(actor: Actor, id: string, title: string): Promise<void> {
	await principalStub(actor.id).recordCalendarReminder({
		id,
		event_id: "evt_01JD0000000000000000000000",
		occurrence_id: null,
		title,
		start_at: Date.parse("2030-10-22T16:00:00Z"),
		minutes: 10,
		actor: { principal_id: owner.id, kind: "human", display_name: "Olive Owner" },
	});
}

/** A send of the bot that its outbound policy holds. Ada decides it. */
async function holdMail(subject = "Invoice 42") {
	const held = await bot.call("mail.send", { to: ["customer@example.org"], subject, text: "Pay us." });
	if (held.status !== "pending_approval") throw new Error(`the mail did not wait: ${held.status}`);
	return held;
}

/**
 * Gives Ada one notification of each kind, through the flows of the products. Returns the ids
 * that the payloads must name.
 */
async function seedNine() {
	const helper = await createActor(owner, {
		kind: "agent",
		display_name: "Helper",
		address: "helper@dock.test",
		sponsor_id: ada.id,
	});
	// The bot owns the room, so its membership can ask to add a member.
	const { room } = await bot.call("chat.create_room", { kind: "private", name: "Launch", member_ids: [ada.id] });
	const parent = (await ada.call("chat.post_message", { room_id: room.id, text: "Plan" })).message;
	const mention = (await bot.call("chat.post_message", { room_id: room.id, text: "Ping @ada" })).message;
	const reply = (await bot.call("chat.post_message", { room_id: room.id, parent_id: parent.id, text: "Done" })).message;
	await bot.call("chat.add_reaction", { room_id: room.id, message_id: parent.id, emoji: "👍" });
	const card = (
		await ada.call("chat.post_message", {
			room_id: room.id,
			text: "Ship it?",
			cards: [{ id: "rel", title: "Release", actions: [{ action_id: "go", label: "Go", value: "v1" }] }],
		})
	).message;
	await bot.call("chat.trigger_card_action", {
		room_id: room.id,
		message_id: card.id,
		card_id: "rel",
		action_id: "go",
	});
	const { reminder } = await ada.call("chat.create_reminder", {
		room_id: room.id,
		message_id: parent.id,
		remind_at: new Date(Date.now() + 60_000).toISOString(),
		note: "Check",
	});
	// The reminder is due now. The next list of the feed fires it.
	await runInDurableObject(principalStub(ada.id), (_instance, state) => {
		state.storage.sql.exec("UPDATE chat_reminders SET remind_at = ? WHERE id = ?", Date.now() - 1000, reminder.id);
	});
	const member = (await bot.call("chat.request_member", { room_id: room.id, principal_id: helper.id })).request;
	const file = (await bot.call("drive.upload_file", { name: "plan.txt", content_base64: base64("v1") })).item;
	const share = (await bot.call("drive.request_share", { item_id: file.id, principal_id: helper.id, role: "viewer" }))
		.request;
	const held = await holdMail();
	await remind(ada, "calrem:test:1", "Standup");
	// A runner agent closes a job on a chat thread and a job on a mail thread that Ada gave it. Ada gets the closes.
	const runner = await createActor(owner, {
		kind: "agent",
		display_name: "Runner",
		address: "runner@dock.test",
		sponsor_id: ada.id,
	});
	const kickoff = (await ada.call("chat.create_room", { kind: "private", name: "Kickoff", member_ids: [runner.id] }))
		.room;
	const ask = (await ada.call("chat.post_message", { room_id: kickoff.id, text: "Kickoff?" })).message;
	const chatJob = (
		await ada.call("assignments.create", {
			source: { kind: "chat_thread", room_id: kickoff.id, message_id: ask.id },
			assignee_id: runner.id,
		})
	).assignment;
	await runner.call("assignments.close", { assignment_id: chatJob.id, outcome: "done" });
	const sent = sentMail(await ada.call("mail.send", { to: ["customer@example.org"], subject: "Kickoff", text: "Hi." }));
	await ada.call("mail.set_delegate", { principal_id: runner.id, scopes: ["mail.read"] });
	const mailJob = (
		await ada.call("assignments.create", {
			source: { kind: "mail_thread", mailbox_id: ada.id, thread_id: sent.thread_id },
			assignee_id: runner.id,
		})
	).assignment;
	await runner.call("assignments.close", { assignment_id: mailJob.id, outcome: "failed" });
	await soon(async () => {
		const { items } = await ada.call("notifications.list", { limit: 100 });
		expect(new Set(items.map((item) => item.kind))).toEqual(new Set(NOTIFICATION_KINDS));
	});
	return {
		helper,
		room,
		parent,
		mention,
		reply,
		card,
		member,
		share,
		file,
		held,
		runner,
		kickoff,
		ask,
		chatJob,
		mailJob,
		sent,
	};
}

type Seeded = Awaited<ReturnType<typeof seedNine>>;

/** The one notification of a kind. */
function one<K extends NotificationKind>(items: readonly Notification[], kind: K): Extract<Notification, { kind: K }> {
	const found = items.filter((item) => item.kind === kind);
	expect(found, kind).toHaveLength(1);
	return found[0] as Extract<Notification, { kind: K }>;
}

/** Checks the source, the decision flag and the payload of each kind. */
function expectNine(items: readonly Notification[], seeded: Seeded): void {
	const {
		room,
		parent,
		mention,
		reply,
		card,
		member,
		share,
		file,
		held,
		helper,
		runner,
		kickoff,
		ask,
		chatJob,
		mailJob,
		sent,
	} = seeded;
	for (const kind of NOTIFICATION_KINDS) {
		const item = one(items, kind);
		expect(item.source, kind).toBe(NOTIFICATION_KIND_REGISTRY[kind].source);
		expect(item.needs_decision, kind).toBe(NOTIFICATION_KIND_REGISTRY[kind].needsDecision);
	}
	const message = (id: string, seq: number, parentMessage: { id: string; seq: number } | null = null) => ({
		room_id: room.id,
		room_name: "Launch",
		message_id: id,
		parent_id: parentMessage?.id ?? null,
		seq,
		parent_seq: parentMessage?.seq ?? null,
	});
	expect(one(items, "mention")).toMatchObject({ source: "chat", ...message(mention.id, mention.seq) });
	expect(one(items, "reply")).toMatchObject(message(reply.id, reply.seq, parent));
	expect(one(items, "reaction")).toMatchObject({ ...message(parent.id, parent.seq), emoji: "👍" });
	expect(one(items, "reminder")).toMatchObject(message(parent.id, parent.seq));
	expect(one(items, "card_action")).toMatchObject(message(card.id, card.seq));
	const helperActor = { principal_id: helper.id, kind: "agent", display_name: "Helper" };
	expect(one(items, "member_request")).toMatchObject({
		source: "chat",
		needs_decision: true,
		request_id: member.id,
		subject: helperActor,
		room_id: room.id,
		room_name: "Launch",
		untrusted: true,
	});
	expect(one(items, "share_request")).toMatchObject({
		source: "drive",
		needs_decision: true,
		request_id: share.id,
		subject: helperActor,
		item: { item_id: file.id, name: "plan.txt", role: "viewer" },
		untrusted: true,
	});
	expect(one(items, "calendar_reminder")).toMatchObject({
		source: "calendar",
		needs_decision: false,
		event: { title: "Standup", start: "2030-10-22T16:00:00.000Z", minutes: 10, occurrence_id: null },
	});
	expect(one(items, "mail_approval")).toMatchObject({
		source: "mail",
		needs_decision: true,
		actor: { principal_id: bot.id, kind: "agent" },
		draft: { draft_id: held.draft_id, mailbox_id: bot.id },
	});
	const runnerActor = { principal_id: runner.id, kind: "agent", display_name: "Runner" };
	expect(one(items, "chat_assignment")).toMatchObject({
		source: "chat",
		needs_decision: false,
		actor: runnerActor,
		untrusted: false,
		assignment: {
			assignment_id: chatJob.id,
			kind: "kickoff",
			state: "done",
			source_kind: "chat_thread",
			source_owner_id: kickoff.id,
			source_thread_id: ask.id,
		},
	});
	expect(one(items, "mail_assignment")).toMatchObject({
		source: "mail",
		needs_decision: false,
		actor: runnerActor,
		assignment: {
			assignment_id: mailJob.id,
			state: "failed",
			source_kind: "mail_thread",
			source_owner_id: ada.id,
			source_thread_id: sent.thread_id,
		},
	});
	// No kind sends an empty placeholder field of a different kind.
	const fields = (kind: NotificationKind) => Object.keys(one(items, kind)).sort();
	const envelope = ["actor", "created_at", "id", "kind", "needs_decision", "preview", "read_at", "source", "untrusted"];
	expect(fields("mail_approval")).toEqual([...envelope, "draft"].sort());
	expect(fields("mail_assignment")).toEqual([...envelope, "assignment"].sort());
	expect(fields("chat_assignment")).toEqual([...envelope, "assignment"].sort());
	expect(fields("calendar_reminder")).toEqual([...envelope, "event"].sort());
	expect(fields("share_request")).toEqual([...envelope, "item", "request_id", "subject"].sort());
	expect(fields("member_request")).toEqual([...envelope, "request_id", "room_id", "room_name", "subject"].sort());
	expect(fields("mention")).toEqual(
		[...envelope, "message_id", "parent_id", "parent_seq", "room_id", "room_name", "seq"].sort(),
	);
	expect(fields("reaction")).toEqual(
		[...envelope, "emoji", "message_id", "parent_id", "parent_seq", "room_id", "room_name", "seq"].sort(),
	);
}

describe("notifications.list", { timeout: 30_000 }, () => {
	it("returns each kind with its source, its decision flag and its payload, over REST and MCP", async () => {
		const seeded = await seedNine();
		const rest = await ada.call("notifications.list", { limit: 100 });
		expectNine(rest.items, seeded);
		expect(rest).toMatchObject({ unread_count: 11, decision_count: 3, next_cursor: null });

		const tool = await callTool(ada.key, "notifications_list", { limit: 100 });
		expect(tool.isError).not.toBe(true);
		const structured = tool.structuredContent as { items: Notification[]; unread_count: number };
		expectNine(structured.items, seeded);
		expect(structured.items).toEqual(rest.items);
		// The previews of the requests come from an agent. MCP marks the result as untrusted content.
		expect(tool.content.map((part) => part.text).join("\n")).toContain("untrusted");

		// The filters narrow the list. The counts stay those of the whole feed.
		const mail = await ada.call("notifications.list", { source: "mail" });
		expect(mail.items.map((item) => item.kind).sort()).toEqual(["mail_approval", "mail_assignment"]);
		expect(mail).toMatchObject({ unread_count: 11, decision_count: 3 });
		const reactions = await ada.call("notifications.list", { kind: "reaction" });
		expect(reactions.items.map((item) => item.kind)).toEqual(["reaction"]);
		const decisions = await ada.call("notifications.list", { filter: "decisions" });
		expect(decisions.items.map((item) => item.kind).sort()).toEqual([
			"mail_approval",
			"member_request",
			"share_request",
		]);
		expect((await ada.call("notifications.list", { source: "drive", kind: "mention" })).items).toEqual([]);

		// Pages follow the order of the list, and the cursor ends after the last item.
		const first = await ada.call("notifications.list", { limit: 6 });
		expect(first.items).toHaveLength(6);
		const second = await ada.call("notifications.list", { limit: 6, cursor: first.next_cursor ?? "" });
		expect(second.next_cursor).toBeNull();
		expect([...first.items, ...second.items].map((item) => item.id)).toEqual(rest.items.map((item) => item.id));
		expect(await codeOf(ada.call("notifications.list", { cursor: "not-a-cursor" }))).toBe("invalid");
	});

	it("keeps the output of chat.list_activity for each kind, from the same store", async () => {
		const seeded = await seedNine();
		const { items } = await ada.call("notifications.list", { limit: 100 });
		const activity = await ada.call("chat.list_activity", { limit: 100 });
		expect(activity.unread_count).toBe(11);
		expect(activity.next_cursor).toBeNull();
		// The item of chat.list_activity has each field of the operation before notifications.list. Each kind
		// sends the fields of the other kinds as empty values.
		const legacy = (item: Notification): ChatActivityItem => {
			const empty = {
				room_id: "",
				room_name: null,
				message_id: "",
				parent_id: null,
				seq: 0,
				parent_seq: null,
				emoji: null,
				subject: null,
				item: null,
				event: null,
				draft: null,
				assignment: null,
			};
			const common = {
				id: item.id,
				kind: item.kind,
				actor: item.actor,
				preview: item.preview,
				untrusted: item.untrusted,
				created_at: item.created_at,
				read_at: item.read_at,
			};
			switch (item.kind) {
				case "member_request":
					return {
						...empty,
						...common,
						room_id: item.room_id,
						room_name: item.room_name,
						message_id: item.request_id,
						subject: item.subject,
					};
				case "share_request":
					return { ...empty, ...common, message_id: item.request_id, subject: item.subject, item: item.item };
				case "calendar_reminder":
					return { ...empty, ...common, message_id: item.event.event_id, event: item.event };
				case "mail_approval":
					return { ...empty, ...common, message_id: item.draft.draft_id, draft: item.draft };
				case "mail_assignment":
				case "chat_assignment":
					return { ...empty, ...common, message_id: item.assignment.assignment_id, assignment: item.assignment };
				case "reaction":
					return { ...empty, ...common, ...messageFields(item), emoji: item.emoji };
				default:
					return { ...empty, ...common, ...messageFields(item) };
			}
		};
		expect(activity.items).toEqual(items.map(legacy));
		// The item of a share request has the Drive item with its space.
		expect(activity.items.find((item) => item.kind === "share_request")?.item?.space_id).toBe(seeded.file.space_id);
	});

	it("leaves out the kinds of a product whose read scope the credential lacks, from the items and the counts", async () => {
		await seedNine();
		const kindsOf = async (call: ReturnType<typeof api>) => {
			const listed = await call("notifications.list", { limit: 100 });
			return {
				kinds: listed.items.map((item) => item.kind).sort(),
				unread: listed.unread_count,
				decisions: listed.decision_count,
			};
		};
		const chatKinds = ["card_action", "chat_assignment", "member_request", "mention", "reaction", "reminder", "reply"];
		// A narrow key that Ada makes for a tool, and a key that the owner makes for Ada. Delegated OAuth tokens of a
		// person do not exist yet: a narrow key of a person is the way to give a client less access (identity README).
		for (const by of [ada, owner]) {
			const forAda = by === owner ? ada.id : undefined;
			expect(await kindsOf(await keyOf(by, ["chat.read"], forAda))).toEqual({
				kinds: chatKinds,
				unread: 7,
				decisions: 1,
			});
			expect(await kindsOf(await keyOf(by, ["mail.read"], forAda))).toEqual({
				kinds: ["mail_approval", "mail_assignment"],
				unread: 2,
				decisions: 1,
			});
			expect(await kindsOf(await keyOf(by, ["drive.read", "calendar.read"], forAda))).toEqual({
				kinds: ["calendar_reminder", "share_request"],
				unread: 2,
				decisions: 1,
			});
			// A key without a read scope of a product cannot call the operation.
			expect(await codeOf((await keyOf(by, ["meet.read"], forAda))("notifications.list"))).toBe("forbidden");
		}
		// The text of a kind that the credential cannot see is not in the answer.
		const chatOnly = await keyOf(ada, ["chat.read"]);
		expect(JSON.stringify(await chatOnly("notifications.list", { limit: 100 }))).not.toContain("Standup");

		// An agent has a mention and a calendar reminder. Without calendar.read, it does not see the reminder.
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Ops", member_ids: [bot.id] });
		await ada.call("chat.post_message", { room_id: room.id, text: "Ping @bot" });
		await remind(bot, "calrem:bot:1", "Secret plan");
		await soon(async () => expect((await kindsOf(bot.call)).kinds).toEqual(["calendar_reminder", "mention"]));
		await setLegacyScopes(bot.id, ["chat.read", "chat.write"]);
		const narrowBot = await kindsOf(bot.call);
		expect(narrowBot).toEqual({ kinds: ["mention"], unread: 1, decisions: 0 });
	});

	it("gives a mail approval to a credential with mail.read and without chat.read", async () => {
		const held = await holdMail();
		const mailOnly = await keyOf(ada, ["mail.read", "mail.modify"]);
		expect(await codeOf(mailOnly("chat.list_activity"))).toBe("forbidden");
		const listed = await mailOnly("notifications.list");
		expect(listed.items).toEqual([
			expect.objectContaining({
				kind: "mail_approval",
				source: "mail",
				draft: expect.objectContaining({ draft_id: held.draft_id }),
			}),
		]);
		expect(listed).toMatchObject({ unread_count: 1, decision_count: 1 });
		const [item] = listed.items;
		expect(await mailOnly("notifications.mark_read", { notification_id: item?.id ?? "" })).toEqual({
			unread_count: 0,
			decision_count: 1,
		});
	});

	it("shows a decision only while it waits: an item leaves after its decision, its cancel and its expiry", async () => {
		const decided = await holdMail("First");
		const canceled = await holdMail("Second");
		const expired = await holdMail("Third");
		const waiting = async () =>
			(await ada.call("notifications.list", { filter: "decisions" })).items.map((item) =>
				item.kind === "mail_approval" ? item.draft.draft_id : item.kind,
			);
		expect((await waiting()).sort()).toEqual([decided.draft_id, canceled.draft_id, expired.draft_id].sort());
		expect((await ada.call("notifications.list")).decision_count).toBe(3);

		await ada.call("mail.approve_draft", { draft_id: decided.draft_id });
		await bot.call("mail.cancel_pending_draft", { draft_id: canceled.draft_id });
		expect(await waiting()).toEqual([expired.draft_id]);

		// The mailbox removes the item at the expiry. notifications.mark_read reads the counts from the store
		// without a check, so the counts there show the removal, as the events socket sends them.
		await runInDurableObject(mailboxStub(bot.id), (_instance, state) => {
			state.storage.sql.exec("UPDATE drafts SET expires_at = ? WHERE status = 'pending'", Date.now() - 1);
		});
		await soon(async () => {
			await runDurableObjectAlarm(mailboxStub(bot.id));
			expect((await ada.call("notifications.mark_read")).decision_count).toBe(0);
		});
		expect(await ada.call("notifications.list")).toMatchObject({ items: [], unread_count: 0, decision_count: 0 });
	});

	it("counts only the decisions that still wait, in notifications.mark_read too, also before the store removes them", async () => {
		const handedOver = await holdMail("First");
		const late = await holdMail("Second");
		expect(await ada.call("notifications.mark_read")).toEqual({ unread_count: 0, decision_count: 2 });

		// Ada cannot decide the first draft now: the index names a different principal as its agent. Nothing removes
		// the item of Ada, so the check removes it.
		await env.DIRECTORY.prepare("UPDATE mail_drafts SET agent_id = ? WHERE id = ?")
			.bind(owner.id, handedOver.draft_id)
			.run();
		// The time of the second draft passed, and the alarm of the mailbox did not run yet.
		await env.DIRECTORY.prepare("UPDATE mail_drafts SET expires_at = ? WHERE id = ?")
			.bind(Date.now() - 1, late.draft_id)
			.run();
		expect(await ada.call("notifications.mark_read")).toEqual({ unread_count: 0, decision_count: 0 });
		expect((await ada.call("notifications.list", { filter: "decisions" })).items).toEqual([]);
	});

	it("starts the due work of Chat only for a credential that sees Chat", async () => {
		const { room } = await bot.call("chat.create_room", { kind: "private", name: "Ops", member_ids: [ada.id] });
		const message = (await ada.call("chat.post_message", { room_id: room.id, text: "Plan" })).message;
		const { reminder } = await ada.call("chat.create_reminder", {
			room_id: room.id,
			message_id: message.id,
			remind_at: new Date(Date.now() + 60_000).toISOString(),
			note: "Check",
		});
		await runInDurableObject(principalStub(ada.id), (_instance, state) => {
			state.storage.sql.exec("UPDATE chat_reminders SET remind_at = ? WHERE id = ?", Date.now() - 1000, reminder.id);
		});
		const reminders = () =>
			runInDurableObject(
				principalStub(ada.id),
				(_instance, state) =>
					state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_activity WHERE kind = 'reminder'").one()
						.n,
			);
		await (await keyOf(ada, ["mail.read"]))("notifications.list");
		expect(await reminders()).toBe(0);
		await (await keyOf(ada, ["chat.read"]))("notifications.list");
		expect(await reminders()).toBe(1);
	});

	it("shares one read marker with chat.list_activity, in both directions", async () => {
		await seedNine();
		const unreadIds = async () =>
			new Set((await ada.call("chat.list_activity", { filter: "unread", limit: 100 })).items.map((item) => item.id));
		const { items } = await ada.call("notifications.list", { limit: 100 });
		const mention = one(items, "mention");
		const approval = one(items, "mail_approval");

		expect(await ada.call("notifications.mark_read", { notification_id: mention.id })).toEqual({
			unread_count: 10,
			decision_count: 3,
		});
		expect((await unreadIds()).has(mention.id)).toBe(false);
		expect((await ada.call("chat.list_activity", { filter: "unread" })).unread_count).toBe(10);

		expect(await ada.call("chat.mark_activity_read", { activity_id: approval.id })).toEqual({ unread_count: 9 });
		const after = await ada.call("notifications.list", { filter: "unread", limit: 100 });
		expect(after.items.map((item) => item.id)).not.toContain(approval.id);
		expect(after).toMatchObject({ unread_count: 9, decision_count: 3 });

		// A mark of each item marks only the kinds that the credential can mark.
		const chatWriter = await keyOf(ada, ["chat.read", "chat.write"]);
		expect(await chatWriter("notifications.mark_read")).toEqual({ unread_count: 0, decision_count: 1 });
		expect((await ada.call("notifications.list", { filter: "unread" })).items.map((item) => item.kind).sort()).toEqual([
			"calendar_reminder",
			"mail_assignment",
			"share_request",
		]);
		// The read scope alone does not mark: the mark scope of the product is needed too.
		const driveReader = await keyOf(ada, ["drive.read", "chat.write"]);
		const share = one(items, "share_request");
		expect(await codeOf(driveReader("notifications.mark_read", { notification_id: share.id }))).toBe("not_found");
		expect(await codeOf((await keyOf(ada, ["drive.read"]))("notifications.mark_read"))).toBe("forbidden");
		await ada.call("notifications.mark_read");
		expect(await ada.call("chat.list_activity", { filter: "unread" })).toMatchObject({ items: [], unread_count: 0 });
	});

	it("never reads or marks the notifications of a different principal", async () => {
		await holdMail();
		const [approval] = (await ada.call("notifications.list")).items;
		expect(approval?.kind).toBe("mail_approval");
		// The operation has no field for a different principal.
		expect(await codeOf(owner.call("notifications.list", { principal_id: ada.id } as never))).toBe("invalid");
		// The owner is an admin and can decide the draft, but the item is in the feed of Ada only.
		expect((await owner.call("notifications.list")).items).toEqual([]);
		expect(await codeOf(owner.call("notifications.mark_read", { notification_id: approval?.id ?? "" }))).toBe(
			"not_found",
		);
		expect(await codeOf(bot.call("notifications.mark_read", { notification_id: approval?.id ?? "" }))).toBe(
			"not_found",
		);
		expect((await ada.call("notifications.list")).items[0]?.read_at).toBeNull();
	});
});

describe("the counts on the events socket", { timeout: 30_000 }, () => {
	it("sends each socket the counts of the kinds that its credential can see, only when they change", async () => {
		const open = async (key: string) => {
			const reader = readSocket(
				await request(EVENTS_SOCKET_PATH, { headers: { upgrade: "websocket", ...bearer(key) } }),
			);
			expect(await reader.next()).toMatchObject({ type: "hello" });
			// The next event of the feed: the socket also gets the events of its rooms.
			return async () => {
				for (;;) {
					const event = (await reader.next()) as { type?: string };
					if (event.type === "chat.activity" || event.type === "notifications.changed") return event;
				}
			};
		};
		const secretOf = async (scopes: Scope[]) =>
			(await ada.call("account.create_api_key", { label: "Socket", scopes: scopes as never })).api_key.secret;
		const chatSocket = await open(await secretOf(["chat.read"]));
		const bothSocket = await open(await secretOf(["chat.read", "mail.read"]));

		const held = await holdMail();
		expect(await bothSocket()).toEqual({ type: "chat.activity", unread_count: 1 });
		expect(await bothSocket()).toEqual({ type: "notifications.changed", unread_count: 1, decision_count: 1 });
		// chat.list_activity shows the approval with chat.read, as before.
		expect(await chatSocket()).toEqual({ type: "chat.activity", unread_count: 1 });

		// The decision removes the item, and the sockets that see it get the new counts.
		await ada.call("mail.approve_draft", { draft_id: held.draft_id });
		expect(await bothSocket()).toEqual({ type: "chat.activity", unread_count: 0 });
		expect(await bothSocket()).toEqual({ type: "notifications.changed", unread_count: 0, decision_count: 0 });
		expect(await chatSocket()).toEqual({ type: "chat.activity", unread_count: 0 });

		// A mention changes the counts of Chat. The socket of Chat gets its first notifications.changed only now: the
		// mail did not tell it that an item came.
		const { room } = await bot.call("chat.create_room", { kind: "private", name: "Ops", member_ids: [ada.id] });
		await bot.call("chat.post_message", { room_id: room.id, text: "Ping @ada" });
		expect(await chatSocket()).toEqual({ type: "chat.activity", unread_count: 1 });
		expect(await chatSocket()).toEqual({ type: "notifications.changed", unread_count: 1, decision_count: 0 });

		// Ada leaves the room, so its mention goes away, and the counts change.
		await bot.call("chat.remove_member", { room_id: room.id, principal_id: ada.id });
		let event = await chatSocket();
		while (event.type !== "notifications.changed") event = await chatSocket();
		expect(event).toEqual({ type: "notifications.changed", unread_count: 0, decision_count: 0 });
	});

	it("sends the event when a new item replaces the oldest item at the history limit, and the counts stay", async () => {
		const { room } = await bot.call("chat.create_room", { kind: "private", name: "Ops", member_ids: [ada.id] });
		await soon(async () =>
			expect((await ada.call("chat.list_rooms")).rooms.map((entry) => entry.id)).toContain(room.id),
		);
		const old = Date.now() - 3_600_000;
		await principalStub(ada.id).recordChatActivity(
			Array.from({ length: CHAT_LIMITS.activityItems }, (_unused, index) => ({
				id: `act_old_${index}`,
				kind: "mention" as const,
				room_id: room.id,
				room_name: "Ops",
				message_id: `msg_old_${index}`,
				parent_id: null,
				seq: index + 1,
				parent_seq: null,
				actor: { principal_id: bot.id, kind: "agent" as const, display_name: "Bot" },
				emoji: null,
				preview: "Old",
				untrusted: true,
				created_at: old + index,
			})),
		);
		const secret = (await ada.call("account.create_api_key", { label: "Socket", scopes: ["chat.read"] })).api_key
			.secret;
		const reader = readSocket(
			await request(EVENTS_SOCKET_PATH, { headers: { upgrade: "websocket", ...bearer(secret) } }),
		);
		expect(await reader.next()).toMatchObject({ type: "hello" });
		const full = { unread_count: CHAT_LIMITS.activityItems, decision_count: 0 };
		expect(await ada.call("notifications.mark_read", { notification_id: "act_old_0" })).toEqual({
			...full,
			unread_count: full.unread_count - 1,
		});

		// The new mention replaces the oldest item, which was read: the counts are the same as at the open of the socket.
		// The newest item changed, so the socket gets the event.
		await bot.call("chat.post_message", { room_id: room.id, text: "Ping @ada" });
		for (;;) {
			const event = (await reader.next()) as { type?: string };
			if (event.type === "notifications.changed") {
				expect(event).toEqual({ type: "notifications.changed", ...full, unread_count: full.unread_count - 1 });
				break;
			}
		}
	});
});

/** The message fields of a chat kind, as chat.list_activity names them. */
function messageFields(
	item: Exclude<Extract<Notification, { source: "chat"; needs_decision: false }>, { kind: "chat_assignment" }>,
) {
	return {
		room_id: item.room_id,
		room_name: item.room_name,
		message_id: item.message_id,
		parent_id: item.parent_id,
		seq: item.seq,
		parent_seq: item.parent_seq,
	};
}
