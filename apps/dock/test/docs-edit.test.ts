import { DOC_LIMITS, type InputOf } from "@asterra/contracts";
import { docSchema } from "@asterra/contracts/doc-model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocClient } from "./doc-client.ts";
import { type Actor, api, bearer, callTool, codeOf, seedOrg, setLegacyScopes } from "./helpers.ts";

// `docs.edit` changes parts of a doc. A person types in the same doc through its socket.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let doc: { space_id: string; item_id: string };

type Edits = InputOf<"docs.edit">["edits"];
type Options = Omit<InputOf<"docs.edit">, "item_id" | "space_id" | "edits">;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TEXT = "# Plan\n\nThe launch is in **May**. We need a venue.\n\n- One\n- Two\n\nThe end.\n";

const read = async (at = doc) => ada.call("docs.get", at);
const edit = (actor: Actor, edits: Edits, options: Partial<Options> = {}) =>
	actor.call("docs.edit", { ...doc, edits, ...options } as InputOf<"docs.edit">);
const errorOf = async (promise: Promise<unknown>) => {
	const error = await promise.then(
		() => null,
		(caught: { code?: string; message?: string }) => caught,
	);
	return `${error?.code}: ${error?.message}`;
};
/** The position in the doc of a client after a text. */
function endOf(client: DocClient, value: string): number {
	let end = 0;
	client.doc.descendants((node, pos) => {
		if (node.text === value) end = pos + value.length;
	});
	return end;
}
const text = (find: string, replace: string): Edits[number] => ({ type: "replace_text", find, replace });

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	const { item } = await ada.call("docs.create", { name: "Plan", markdown: TEXT });
	doc = { space_id: ada.id, item_id: item.id };
	await ada.call("drive.share_item", { item_id: item.id, principal_id: bot.id, role: "editor" });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("docs.edit", () => {
	it("replaces one sentence while a person types in the same paragraph", async () => {
		const person = await DocClient.open(doc, bearer(ada.key));
		// The person typed, and the server does not have the text when the edit arrives.
		person.type(1, " By Ada.");
		const result = await edit(bot, [text("We need a venue.", "The venue is booked.")]);
		expect(result).toMatchObject({
			changed: true,
			dry_run: false,
			item: { modified_by: { principal_id: bot.id } },
			blocks: [{ index: 1, markdown: "The launch is in **May**. The venue is booked.\n" }],
		});
		await person.flush();
		expect((await read()).markdown).toContain("The launch is in **May**. The venue is booked. By Ada.\n");
		expect(person.text).toContain("The venue is booked. By Ada.");
	});

	it("finds a text in a list and across formats, and gives the new text the format of the first character", async () => {
		await edit(bot, [
			text("Two", "Second"),
			text("May. We", "June.\nThey"),
			text("The end.", ""),
			text("Plan", "The plan"),
		]);
		expect((await read()).markdown).toBe(
			"# The plan\n\nThe launch is in **June.**\\\n**They** need a venue.\n\n- One\n- Second\n",
		);
	});

	it("refuses a text that is not in the doc or is in it two times, and then changes nothing", async () => {
		const before = await read();
		for (const [edits, message] of [
			[
				[text("The end.", "Bye."), text("a date", "June")],
				"edits[1] did not apply. The text of find is not in the doc.",
			],
			// The signs of Markdown are not in the text, and a text of two blocks is not one text.
			[[text("**May**", "June")], "edits[0] did not apply. The text of find is not in the doc."],
			[[text("Plan\nThe", "x")], "edits[0] did not apply. The text of find is not in the doc."],
			[[text("The ", "A ")], "edits[0] did not apply. The text of find is in the doc more than one time."],
			[[text("a venue", "x"), text("need a", "y")], "edits[1] did not apply. It changes the same text"],
		] as [Edits, string][]) {
			expect(await errorOf(edit(bot, edits))).toContain(`invalid: ${message}`);
		}
		expect(await read()).toMatchObject({ revision: before.revision, markdown: before.markdown });
	});

	it("inserts, replaces and deletes blocks by their numbers in the doc that the caller read", async () => {
		const { revision } = await read();
		const result = await edit(
			bot,
			[
				{ type: "insert_blocks", index: 4, markdown: "Last." },
				{ type: "delete_blocks", index: 3 },
				{ type: "replace_blocks", index: 1, count: 2, markdown: "## Dates\n\nJune." },
				{ type: "insert_blocks", index: 1, markdown: "First." },
				{ type: "insert_blocks", index: 1, markdown: "Second." },
				text("Plan", "New plan"),
			],
			{ base_revision: revision },
		);
		expect((await read()).markdown).toBe("# New plan\n\nFirst.\n\nSecond.\n\n## Dates\n\nJune.\n\nLast.\n");
		expect(result.blocks?.map(({ index, markdown }) => [index, markdown.trim()])).toEqual([
			[0, "# New plan"],
			[1, "First."],
			[2, "Second."],
			[3, "## Dates"],
			[4, "June."],
			[5, "Last."],
		]);
		// A doc always has a block.
		await edit(bot, [{ type: "delete_blocks", index: 0, count: 6 }], { base_revision: result.revision });
		expect((await read()).content.content).toEqual([{ type: "paragraph" }]);
	});

	it("needs base_revision for a block number, and refuses a number after the last block", async () => {
		const { revision } = await read();
		const insert: Edits = [{ type: "insert_blocks", index: 5, markdown: "x" }];
		expect(await codeOf(edit(bot, insert))).toBe("invalid");
		expect(await errorOf(edit(bot, insert, { base_revision: revision }))).toContain("The doc has 4 blocks");
		expect(await codeOf(edit(bot, insert, { base_revision: revision + 5 }))).toBe("conflict");
	});

	it("moves the edits over the newer changes of others, and refuses a place that they changed", async () => {
		const { revision } = await read();
		const person = await DocClient.open(doc, bearer(ada.key));
		// A new block at the start moves each number. The new text has the text of `find` too.
		await ada.call("docs.update", { ...doc, markdown: `The end. No.\n\n${TEXT}` });
		await person.reach((await read()).revision);
		await person.edit((tr) => tr.insert(endOf(person, "Two"), docSchema.text("!"))).flush();
		const base = { base_revision: revision };
		const before = await read();
		for (const edits of [
			[{ type: "delete_blocks", index: 2 }],
			[text("The end.", "Bye."), { type: "replace_blocks", index: 1, count: 2, markdown: "x" }],
		] as Edits[]) {
			expect(await codeOf(edit(bot, edits, base))).toBe("conflict");
		}
		expect((await read()).revision).toBe(before.revision);
		const insert = { type: "insert_blocks" as const, index: 1, markdown: "New." };
		await edit(bot, [text("Two", "2"), text("The end.", "Bye."), insert], base);
		expect((await read()).markdown).toBe(
			"The end. No.\n\n# Plan\n\nNew.\n\nThe launch is in **May**. We need a venue.\n\n- One\n- 2!\n\nBye.\n",
		);
		// The text changed after the revision.
		await ada.call("docs.edit", { ...doc, edits: [text("a venue", "a new venue")] });
		expect(await codeOf(edit(bot, [text("need a venue", "have one")], base))).toBe("conflict");
	});

	it("tells the result of a dry run, and changes nothing", async () => {
		const before = await read();
		const person = await DocClient.open(doc, bearer(ada.key));
		const options = { dry_run: true, idempotency_key: "one" };
		const result = await edit(bot, [text("May", "June")], options);
		expect(result).toMatchObject({
			revision: before.revision,
			changed: true,
			dry_run: true,
			blocks: [{ index: 1, markdown: "The launch is in **June**. We need a venue.\n" }],
		});
		expect(await codeOf(edit(bot, [text("Junk", "June")], options))).toBe("invalid");
		expect(await read()).toMatchObject({ revision: before.revision, markdown: before.markdown });
		// The dry run did not use the key.
		expect(await edit(bot, [text("May", "June")], { idempotency_key: "one" })).toMatchObject({ changed: true });
		expect((await person.until("steps")).author.principal_id).toBe(bot.id);
	});

	it("applies the edits of one idempotency key one time, also after newer changes", async () => {
		const edits = [text("One", "One One")];
		const [first, second] = await Promise.all([1, 2].map(() => edit(bot, edits, { idempotency_key: "k" })));
		expect([first?.changed, second?.changed].sort()).toEqual([false, true]);
		await edit(ada, [text("Two", "One")]);
		const again = await edit(bot, edits, { idempotency_key: "k" });
		expect(again).toMatchObject({ changed: false, blocks: null });
		expect((await read()).markdown).toContain("- One One\n- One\n");
		// The key is for this request of this caller only.
		expect(await codeOf(edit(bot, [text("Plan", "x")], { idempotency_key: "k" }))).toBe("conflict");
		expect(await edit(ada, [text("Plan", "Plans")], { idempotency_key: "k" })).toMatchObject({ changed: true });
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DOC_LIMITS.editKeyHours * 3_600_000 + 1000 });
		expect(await edit(bot, [text("Plans", "Plan")], { idempotency_key: "k" })).toMatchObject({ changed: true });
	});

	it("uses the idempotency key also for edits that change nothing", async () => {
		const edits = [text("Two", "Two")];
		const options = { idempotency_key: "k" };
		expect(await edit(bot, edits, options)).toMatchObject({ changed: false, blocks: [] });
		// Now the same edits remove the bold text of somebody else.
		const { markdown } = await read();
		await ada.call("docs.update", { ...doc, markdown: markdown.replace("Two", "T**w**o") });
		expect(await edit(bot, edits, options)).toMatchObject({ changed: false, blocks: null });
		expect((await read()).markdown).toContain("T**w**o");
		expect(await codeOf(edit(bot, [text("One", "x")], options))).toBe("conflict");
	});

	it("puts only an image that the doc holds in the text, and refuses a doc over the limit", async () => {
		const { image } = await ada.call("docs.upload_image", { ...doc, content_base64: PNG });
		const { revision } = await read();
		const insert = (markdown: string): Edits => [{ type: "insert_blocks", index: 0, markdown }];
		const other = image.id.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
		expect(await codeOf(edit(bot, insert(`![](image:${other})`), { base_revision: revision }))).toBe("invalid");
		await edit(bot, insert(`![](image:${image.id})`), { base_revision: revision });
		expect((await read()).markdown).toContain(`(image:${image.id}`);
		const large = insert("x".repeat(90_000));
		const base = { base_revision: (await read()).revision };
		expect(await codeOf(edit(bot, Array.from({ length: 12 }, () => large[0]) as Edits, base))).toBe(
			"payload_too_large",
		);
		expect((await read()).revision).toBe(base.base_revision);
	});
});

describe("the access of docs.edit", () => {
	it("needs the editor role and the two scopes, for each principal, on REST and MCP", async () => {
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "CI",
			address: "ci@dock.test",
		});
		const { api_key } = await owner.call("account.create_api_key", {
			label: "ci",
			principal_id: principal.id,
		} as InputOf<"account.create_api_key">);
		const service = { ...bot, id: principal.id, key: api_key.secret, call: api(api_key.secret) };
		const share = (actor: Actor, role: "viewer" | "editor") =>
			ada.call("drive.share_item", { item_id: doc.item_id, principal_id: actor.id, role });
		const edits = [text("May", "June")];
		const tool = async (actor: Actor, find: string, replace: string) =>
			JSON.stringify(await callTool(actor.key, "docs_edit", { ...doc, edits: [text(find, replace)] }));

		for (const actor of [owner, service]) {
			expect(await codeOf(edit(actor, edits))).toBe("not_found");
			expect(await tool(actor, "May", "June")).toContain("not_found");
		}
		for (const actor of [owner, service, bot]) {
			await share(actor, "viewer");
			// A dry run tells if a text is in the doc, so it needs the same role.
			expect(await codeOf(edit(actor, edits, { dry_run: true }))).toBe("forbidden");
			expect(await tool(actor, "May", "June")).toContain("forbidden");
		}
		const token = async (...scopes: InputOf<"account.create_api_key">["scopes"] & string[]) => {
			const { secret } = (await ada.call("account.create_api_key", { label: "part", scopes })).api_key;
			return { ...ada, key: secret, call: api(secret) };
		};
		for (const scope of ["drive.read", "drive.write"] as const) {
			const part = await token(scope);
			expect(await codeOf(edit(part, edits))).toBe("forbidden");
			// MCP does not have the tool for a token without one of the scopes.
			expect(await tool(part, "May", "June")).toBeUndefined();
		}
		expect((await read()).markdown).toBe(TEXT);

		// A grant on the item opens the call, also for an agent without the Drive scopes.
		await setLegacyScopes(bot.id, []);
		let month = "May";
		for (const actor of [await token("drive.read", "drive.write"), owner, service, bot]) {
			if (actor.id !== ada.id) await share(actor, "editor");
			expect(await edit(actor, [text(month, `${month}!`)])).toMatchObject({
				item: { modified_by: { principal_id: actor.id } },
			});
			month += "!";
			expect(await tool(actor, month, `${month}!`)).toContain('"changed":true');
			month += "!";
		}
		expect((await read()).markdown).toContain(`**${month}**`);

		// Only a person can change a public doc.
		await ada.call("drive.set_general_access", { item_id: doc.item_id, audience: "public" });
		expect(await codeOf(edit(bot, [text("Plan", "x")]))).toBe("forbidden");
	});
});
