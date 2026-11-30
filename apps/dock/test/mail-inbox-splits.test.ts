import { MAIL_LIMITS } from "@asterra/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { type Actor, api, callTool, codeOf, createActor, inject, PASSWORD, rawMessage, seedOrg } from "./helpers.ts";

// The split inbox shows the inbox in tabs: one for each label split, then Other. A thread is in the first
// split whose label one of its messages has, so the splits partition the inbox. The members of a mailbox
// share the splits. An agent reads them and lists a split, as the web app does.

let owner: Actor;
let ada: Actor;
let bot: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
});

/** Puts one external message in the inbox of `to`, and returns its thread id. */
async function receive(subject: string, options: { to?: string; messageId?: string; inReplyTo?: string } = {}) {
	const to = options.to ?? "ada@dock.test";
	await inject(
		rawMessage({
			from: "Cy <cy@customer.example>",
			to,
			subject,
			...(options.messageId ? { messageId: options.messageId } : {}),
			...(options.inReplyTo ? { inReplyTo: options.inReplyTo } : {}),
		}),
		to,
	);
	const { threads } = await ada.call("mail.list_threads", { query: `subject:"${subject.replace(/^Re: /, "")}"` });
	return threads[0]?.id as string;
}

const label = (actor: Actor, threadIds: string[], add: string[], mailboxId?: string) =>
	actor.call("mail.modify_threads", {
		thread_ids: threadIds,
		add_label_ids: add,
		...(mailboxId ? { mailbox_id: mailboxId } : {}),
	});

const splitSubjects = async (actor: Actor, split: string, mailboxId?: string) =>
	(await actor.call("mail.list_threads", { split, ...(mailboxId ? { mailbox_id: mailboxId } : {}) })).threads
		.map((thread) => thread.subject)
		.sort();

describe("the inbox splits", () => {
	it("have no split by default, and Important then Needs reply when auto labels are on", async () => {
		expect(await ada.call("mail.get_inbox_splits")).toEqual({ mailbox_id: ada.id, customized: false, splits: [] });
		const settings = await ada.call("mail.update_auto_labels", { enabled: true });
		const needsReply = settings.labels.find((entry) => entry.key === "needs_reply")?.label_id;
		const on = await ada.call("mail.get_inbox_splits");
		expect(on.customized).toBe(false);
		expect(on.splits.map((split) => [split.id, split.label_id, split.name])).toEqual([
			["IMPORTANT", "IMPORTANT", "IMPORTANT"],
			[needsReply, needsReply, "Needs reply"],
			["other", null, "Other"],
		]);
		// The default follows the auto label Important: with it off, the inbox has no split.
		await ada.call("mail.update_auto_labels", { labels: [{ key: "important", enabled: false }] });
		expect((await ada.call("mail.get_inbox_splits")).splits).toEqual([]);
	});

	it("put each inbox thread in one split, and the counts add up to the inbox", async () => {
		const clients = await ada.call("mail.create_label", { name: "Clients" });
		await ada.call("mail.update_inbox_splits", { label_ids: ["IMPORTANT", clients.id] });
		const urgent = await receive("Urgent");
		const both = await receive("Both");
		await receive("Plain");
		const later = await receive("Later", { messageId: "<later-1@customer.example>" });
		const archived = await receive("Archived");
		await label(ada, [urgent], ["IMPORTANT"]);
		await label(ada, [both], ["IMPORTANT", clients.id]);
		await label(ada, [later], ["IMPORTANT"]);
		await label(ada, [archived], ["IMPORTANT"]);
		await ada.call("mail.modify_threads", { thread_ids: [archived], remove_label_ids: ["INBOX"] });
		// The reply has no label of its own. The thread stays in Important, and not in Other.
		await receive("Re: Later", { inReplyTo: "<later-1@customer.example>" });
		await ada.call("mail.modify_threads", { thread_ids: [urgent], remove_label_ids: ["UNREAD"] });

		const { splits } = await ada.call("mail.get_inbox_splits");
		expect(splits.map((split) => [split.id, split.threads_total, split.threads_unread])).toEqual([
			["IMPORTANT", 3, 2],
			[clients.id, 0, 0],
			["other", 1, 1],
		]);
		expect(await splitSubjects(ada, "IMPORTANT")).toEqual(["Both", "Later", "Urgent"]);
		expect(await splitSubjects(ada, clients.id)).toEqual([]);
		expect(await splitSubjects(ada, "other")).toEqual(["Plain"]);

		const inbox = (await ada.call("mail.list_labels")).labels.find((entry) => entry.id === "INBOX");
		const { inbox_unread } = await ada.call("mail.get_profile");
		expect(splits.reduce((sum, split) => sum + split.threads_total, 0)).toBe(inbox?.threads_total);
		expect(splits.reduce((sum, split) => sum + split.threads_unread, 0)).toBe(inbox_unread);
	});

	it("list a split in pages, and refuse a split with a query or a split that the mailbox does not have", async () => {
		await ada.call("mail.update_inbox_splits", { label_ids: ["STARRED"] });
		const ids = [await receive("One"), await receive("Two"), await receive("Three")];
		await label(ada, ids, ["STARRED"]);

		const first = await ada.call("mail.list_threads", { split: "STARRED", limit: 2 });
		expect(first.threads).toHaveLength(2);
		const second = await ada.call("mail.list_threads", {
			split: "STARRED",
			limit: 2,
			cursor: first.next_cursor as string,
		});
		expect(second.next_cursor).toBeNull();
		expect([...first.threads, ...second.threads].map((thread) => thread.id).sort()).toEqual([...ids].sort());

		expect(await codeOf(ada.call("mail.list_threads", { split: "STARRED", query: "in:inbox" }))).toBe("invalid");
		expect(await codeOf(ada.call("mail.list_threads", { split: "IMPORTANT" }))).toBe("not_found");
		// An empty split is not the plain inbox.
		expect(await codeOf(ada.call("mail.list_threads", { split: "" }))).toBe("invalid");
		await ada.call("mail.update_inbox_splits", { label_ids: [] });
		expect(await codeOf(ada.call("mail.list_threads", { split: "other" }))).toBe("not_found");
	});

	it("save the order, turn off, go back to the default, and refuse labels that cannot be a split", async () => {
		const a = await ada.call("mail.create_label", { name: "Alpha" });
		const b = await ada.call("mail.create_label", { name: "Beta" });
		const { version } = await ada.call("mail.get_profile");
		const saved = await ada.call("mail.update_inbox_splits", { label_ids: [b.id, "STARRED", a.id] });
		expect(saved.customized).toBe(true);
		expect(saved.splits.map((split) => split.id)).toEqual([b.id, "STARRED", a.id, "other"]);
		// Open clients and the other members load the tabs again.
		expect((await ada.call("mail.get_profile")).version).toBeGreaterThan(version);

		// A deleted label leaves the splits.
		await ada.call("mail.delete_label", { label_id: b.id });
		expect((await ada.call("mail.get_inbox_splits")).splits.map((split) => split.id)).toEqual([
			"STARRED",
			a.id,
			"other",
		]);
		expect(await ada.call("mail.update_inbox_splits", { label_ids: [] })).toEqual({
			mailbox_id: ada.id,
			customized: true,
			splits: [],
		});
		expect(await ada.call("mail.update_inbox_splits", { label_ids: null })).toEqual({
			mailbox_id: ada.id,
			customized: false,
			splits: [],
		});

		expect(await codeOf(ada.call("mail.update_inbox_splits", { label_ids: ["INBOX"] }))).toBe("invalid");
		expect(await codeOf(ada.call("mail.update_inbox_splits", { label_ids: [a.id, a.id] }))).toBe("invalid");
		expect(await codeOf(ada.call("mail.update_inbox_splits", { label_ids: ["lbl_01HZZZZZZZZZZZZZZZZZZZZZZZ"] }))).toBe(
			"not_found",
		);
		const many = await Promise.all(
			Array.from({ length: MAIL_LIMITS.inboxSplits + 1 }, (_, i) => ada.call("mail.create_label", { name: `L${i}` })),
		);
		expect(await codeOf(ada.call("mail.update_inbox_splits", { label_ids: many.map((entry) => entry.id) }))).toBe(
			"invalid",
		);
		// A refused change keeps the default.
		expect((await ada.call("mail.get_inbox_splits")).customized).toBe(false);
	});
});

describe("access to the inbox splits", () => {
	it("works through MCP, and a key with only mail.read reads them and cannot change them", async () => {
		const tool = await callTool(ada.key, "mail_update_inbox_splits", { label_ids: ["STARRED"] });
		expect(tool.structuredContent).toEqual(await ada.call("mail.get_inbox_splits"));
		expect((await callTool(ada.key, "mail_get_inbox_splits")).structuredContent).toEqual(tool.structuredContent);

		const { api_key } = await ada.call("account.create_api_key", { label: "Narrow", scopes: ["mail.read"] });
		const reader = api(api_key.secret);
		expect((await reader("mail.get_inbox_splits")).splits.map((split) => split.id)).toEqual(["STARRED", "other"]);
		expect(await codeOf(reader("mail.update_inbox_splits", { label_ids: [] }))).toBe("forbidden");
	});

	it("are shared by the members of a team mailbox, and only people change them there", async () => {
		const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
			display_name: "Support",
			address: "support@dock.test",
			member_ids: [ada.id, bot.id],
		});
		await ada.call("mail.update_inbox_splits", { mailbox_id: team_mailbox.id, label_ids: ["STARRED"] });
		await receive("Refund", { to: "support@dock.test" });
		const [refund] = (await bot.call("mail.list_threads", { mailbox_id: team_mailbox.id })).threads;
		await label(bot, [refund?.id as string], ["STARRED"], team_mailbox.id);
		expect(await splitSubjects(bot, "STARRED", team_mailbox.id)).toEqual(["Refund"]);
		expect((await bot.call("mail.get_inbox_splits", { mailbox_id: team_mailbox.id })).splits[0]).toMatchObject({
			id: "STARRED",
			threads_total: 1,
		});
		// An agent that a message tricks must not hide the mail of the members.
		expect(await codeOf(bot.call("mail.update_inbox_splits", { mailbox_id: team_mailbox.id, label_ids: [] }))).toBe(
			"forbidden",
		);
		// The splits of the team mailbox are not the splits of the own mailbox of a member.
		expect((await ada.call("mail.get_inbox_splits")).splits).toEqual([]);
	});

	it("let an agent change its own splits, a delegate only read them, and an owner only read those of an agent", async () => {
		expect((await bot.call("mail.update_inbox_splits", { label_ids: ["STARRED"] })).splits).toHaveLength(2);
		expect((await owner.call("mail.get_inbox_splits", { mailbox_id: bot.id })).splits).toHaveLength(2);
		expect(await codeOf(owner.call("mail.update_inbox_splits", { mailbox_id: bot.id, label_ids: [] }))).toBe(
			"forbidden",
		);

		const ben = await createActor(owner, {
			kind: "human",
			display_name: "Ben Assistant",
			address: "ben@dock.test",
			password: PASSWORD,
		});
		await ada.call("mail.set_delegate", { principal_id: ben.id, scopes: ["mail.read", "mail.modify"] });
		expect((await ben.call("mail.get_inbox_splits", { mailbox_id: ada.id })).mailbox_id).toBe(ada.id);
		expect(await codeOf(ben.call("mail.update_inbox_splits", { mailbox_id: ada.id, label_ids: ["STARRED"] }))).toBe(
			"forbidden",
		);
	});
});
