import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type GeneralRole, type InputOf, SHEET_LIMITS, type SheetSocketEvent } from "@asterra/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type Actor, bearer, codeOf, createActor, PASSWORD, readSocket, seedOrg, upgradeDocSocket } from "./helpers.ts";

// The comments of a sheet. The rules that a doc and a sheet share (the changes of a thread, the limits, the scopes) have
// their tests in comments.test.ts.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let eve: Actor;
let sheet: { space_id: string; item_id: string };
let second: string;

const share = (actor: Actor, role: GeneralRole) =>
	ada.call("drive.share_item", { item_id: sheet.item_id, principal_id: actor.id, role });
const create = (input: Omit<InputOf<"comments.create">, "item_id">, actor = ada) =>
	actor.call("comments.create", { ...sheet, ...input });
const threads = async (actor = ada, at = sheet) => (await actor.call("comments.list", at)).threads;
const cellOf = async () => (await threads())[0]?.cell;

async function connect(actor: Actor) {
	const { next } = readSocket(await upgradeDocSocket(sheet, bearer(actor.key)));
	/** The types of the frames up to the first frame of the type. */
	return async (type: SheetSocketEvent["type"]) => {
		const types: string[] = [];
		while (types.at(-1) !== type) {
			const frame = (await next()) as SheetSocketEvent | { closed: number };
			if ("closed" in frame) throw new Error(`the socket closed with ${frame.closed}`);
			types.push(frame.type);
		}
		return types;
	};
}

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	eve = await createActor(owner, { kind: "human", display_name: "Eve", address: "eve@dock.test", password: PASSWORD });
	const { item } = await ada.call("sheets.create", { name: "Budget" });
	sheet = { space_id: ada.id, item_id: item.id };
	await ada.call("sheets.update_cells", { ...sheet, cells: [{ cell: "B2", input: "40" }] });
	second = (await ada.call("sheets.add_tab", { ...sheet, name: "Costs" })).tab_id;
});

describe("the cell of a thread", () => {
	it("stays the same after a move, a new name and a delete of its tab, and the tab comes back with a restore", async () => {
		const { thread } = await create({ text: "Is this right?", tab_id: second, cell: "c5" });
		const cell = { tab_id: second, cell: "C5", tab_name: "Costs", tab_exists: true };
		expect(thread).toMatchObject({ state: "open", place: null, quote: null, suggestion: null, cell });

		const { version } = await ada.call("versions.create", { ...sheet, name: "Start" });
		await ada.call("sheets.move_tab", { ...sheet, tab_id: second, index: 0 });
		await ada.call("sheets.rename_tab", { ...sheet, tab_id: second, name: "Spending" });
		expect(await cellOf()).toEqual({ ...cell, tab_name: "Spending" });
		await ada.call("sheets.delete_tab", { ...sheet, tab_id: second });
		expect(await cellOf()).toEqual({ ...cell, tab_exists: false });
		// People can still answer and resolve.
		await ada.call("comments.reply", { ...sheet, thread_id: thread.id, text: "The tab is gone." });
		await ada.call("versions.restore", { ...sheet, version_id: version.id });
		expect(await cellOf()).toEqual(cell);
	});

	it("is in the first tab without a tab_id, and a thread without a cell is about the full sheet", async () => {
		await ada.call("sheets.move_tab", { ...sheet, tab_id: second, index: 0 });
		expect((await create({ text: "Here.", cell: "B2" })).thread.cell).toMatchObject({ tab_id: second, cell: "B2" });
		expect((await create({ text: "All." })).thread.cell).toBeNull();
	});

	it("can be in a sheet that nobody changed", async () => {
		const { item } = await ada.call("sheets.create", { name: "Empty" });
		const at = { ...sheet, item_id: item.id };
		const { revision, tabs } = await ada.call("sheets.get", at);
		const { thread } = await ada.call("comments.create", { ...at, text: "Start here.", cell: "A1" });
		expect(thread.cell).toMatchObject({ tab_id: tabs[0]?.id, tab_name: tabs[0]?.name, tab_exists: true });
		expect((await ada.call("sheets.get", at)).revision).toBe(revision);
	});

	it.each<[string, Omit<InputOf<"comments.create">, "item_id" | "text">, string]>([
		["a tab that the sheet does not have", { tab_id: "tab_99", cell: "A1" }, "not_found"],
		["a tab without a cell", { tab_id: "tab_1" }, "invalid"],
		["a cell after the last row", { cell: `A${SHEET_LIMITS.rows + 1}` }, "invalid"],
		["a cell after the last column", { cell: "BA1" }, "invalid"],
		["a text of a doc", { find: "40" }, "invalid"],
		["a range of a doc", { range: { from: 1, to: 2 }, base_revision: 1 }, "invalid"],
		["a cell with a suggestion", { cell: "B2", find: "40", replace: "50" }, "invalid"],
	])("refuses %s", async (_name, place, code) => {
		expect(await codeOf(create({ text: "Hm.", ...place }))).toBe(code);
		expect(await threads()).toEqual([]);
	});

	it("is not for a doc, and a sheet has no suggestion to accept or reject", async () => {
		const { item } = await ada.call("docs.create", { name: "Plan", markdown: "Text." });
		const at = { space_id: ada.id, item_id: item.id };
		expect(await codeOf(ada.call("comments.create", { ...at, text: "Hm.", cell: "A1" }))).toBe("invalid");
		const { thread } = await create({ text: "Hm.", cell: "A1" });
		const ended = { ...sheet, thread_id: thread.id };
		expect(await codeOf(ada.call("comments.accept", ended))).toBe("invalid");
		expect(await codeOf(ada.call("comments.reject", ended))).toBe("invalid");
	});
});

describe("the threads of a sheet", () => {
	it("change no revision and no version, and take each change of a thread", async () => {
		const before = await ada.call("sheets.get", sheet);
		const input = { text: "Once.", cell: "B2", idempotency_key: "one" };
		const first = await create(input);
		expect(await create(input)).toEqual(first);
		const at = { ...sheet, thread_id: first.thread.id };
		const { comment_id } = await ada.call("comments.reply", { ...at, text: "Second." });
		await ada.call("comments.update", { ...at, comment_id, text: "New second." });
		const { thread } = await ada.call("comments.set_state", { ...at, state: "resolved" });
		expect(thread).toMatchObject({ state: "resolved", cell: { cell: "B2" } });
		expect(thread.comments.map(({ text }) => text)).toEqual(["Once.", "New second."]);
		expect(await ada.call("sheets.get", sheet)).toEqual(before);
		expect((await ada.call("versions.list", sheet)).versions).toEqual([]);
		const { item: copy } = await ada.call("drive.copy_item", sheet);
		expect(await threads(ada, { ...sheet, item_id: copy.id })).toEqual([]);
		// A write of a cell keeps the thread, and a delete takes the cell with it.
		await ada.call("sheets.update_cells", { ...sheet, cells: [{ cell: "B2", input: "50" }] });
		expect(await threads()).toEqual([thread]);
		await ada.call("comments.delete", at);
		const rows = await runInDurableObject(env.DOCUMENT.get(env.DOCUMENT.idFromName(sheet.item_id)), (_i, state) =>
			state.storage.sql.exec("SELECT thread_id FROM comment_cells").toArray(),
		);
		expect(rows).toEqual([]);
	});

	it("are for a person and an agent with the commenter role, and a viewer gets no thread and no frame", async () => {
		await share(eve, "viewer");
		await share(bot, "commenter");
		const viewer = await connect(eve);
		const editor = await connect(ada);
		const agent = await connect(bot);
		await create({ text: "By an agent.", cell: "B2" }, bot);
		await editor("comments");
		await agent("comments");
		await ada.call("sheets.update_cells", { ...sheet, cells: [{ cell: "A1", input: "x" }] });
		// The first frame that the viewer gets after the comment is the new revision.
		expect(await viewer("revision")).not.toContain("comments");
		expect(await codeOf(threads(eve))).toBe("forbidden");
		expect(await codeOf(create({ text: "Hello.", cell: "B2" }, eve))).toBe("forbidden");
		expect((await threads(bot))[0]?.comments[0]?.author.kind).toBe("agent");
		// A commenter cannot change the cells.
		const write = bot.call("sheets.update_cells", { ...sheet, cells: [{ cell: "A1", input: "y" }] });
		expect(await codeOf(write)).toBe("forbidden");
	});

	it("tell the mentioned person, with the kind of the document for the link", async () => {
		await share(eve, "commenter");
		const { thread, comment_id, without_access } = await create({ text: "@eve and @bot", cell: "B2" });
		expect(without_access.map((actor) => actor.principal_id)).toEqual([bot.id]);
		const items = await vi.waitFor(
			async () => {
				await runDurableObjectAlarm(env.DOCUMENT.get(env.DOCUMENT.idFromName(sheet.item_id)));
				const list = await eve.call("notifications.list", { source: "drive" });
				expect(list.items).toHaveLength(1);
				return list.items;
			},
			{ timeout: 5000, interval: 20 },
		);
		expect(items).toMatchObject([
			{
				kind: "document_comment",
				document: { ...sheet, kind: "sheet", name: "Budget" },
				thread_id: thread.id,
				comment_id,
				reason: "mention",
			},
		]);
	});
});
