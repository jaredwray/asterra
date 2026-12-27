import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DocContent, InputOf } from "@asterra/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { LOG_LIMITS } from "../src/collab/log.ts";
import { type Actor, api, callTool, codeOf, seedOrg, setLegacyScopes } from "./helpers.ts";

// Each write of a doc goes through the log of its object, and `on_conflict: "merge"` puts a write from an old revision
// on the changes of others. The rules of the merge itself have their tests in packages/contracts/test/doc-model.test.ts.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let docId: string;
let space: { space_id: string; item_id: string };

const DAY_MS = 24 * 60 * 60 * 1000;

const p = (text: string, ...marks: ("underline" | "strong")[]): DocContent["content"][number] => ({
	type: "paragraph",
	content: [{ type: "text", text, ...(marks.length > 0 ? { marks: marks.map((type) => ({ type })) } : {}) }],
});
const content = (...blocks: DocContent["content"]): DocContent => ({ type: "doc", content: blocks });

/** The first content: block 3 has an underline, which Markdown does not show. */
const BASE = content(p("One."), p("Two."), p("Three.", "underline"), p("Four."), p("Five."));

const stub = () => env.DOCUMENT.get(env.DOCUMENT.idFromName(docId));
const rows = (query: string, ...bind: unknown[]) =>
	runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec(query, ...bind).toArray());
const read = (actor = ada) => actor.call("docs.get", { ...space });
const update = (actor: Actor, input: Omit<InputOf<"docs.update">, "item_id" | "space_id">) =>
	actor.call("docs.update", { ...space, ...input } as InputOf<"docs.update">);
const messageOf = (promise: Promise<unknown>) =>
	promise.then(
		() => null,
		(error: Error) => error.message,
	);

/** Block `index` of a content gets a new text. */
function edited(doc: DocContent, index: number, text: string): DocContent {
	return content(...doc.content.map((block, at) => (at === index ? p(text) : block)));
}

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	const { item } = await ada.call("docs.create", { name: "Plan", content: BASE });
	docId = item.id;
	space = { space_id: ada.id, item_id: docId };
	await ada.call("drive.share_item", { item_id: docId, principal_id: bot.id, role: "editor" });
});

describe("docs.update with on_conflict merge", () => {
	it("keeps the change of a person and the change of an agent in different blocks", async () => {
		const seen = await read(bot);
		await update(ada, { content: edited(BASE, 0, "One, by Ada."), base_revision: seen.revision });
		const merged = await update(bot, {
			content: edited(seen.content, 4, "Five, by the agent."),
			base_revision: seen.revision,
			on_conflict: "merge",
		});
		const doc = await read();
		expect(doc.markdown).toBe("One, by Ada.\n\nTwo.\n\nThree.\n\nFour.\n\nFive, by the agent.\n");
		// The agent does not have the text of Ada. The answer has it, so the next write of the agent keeps it.
		expect(merged).toMatchObject({
			merged: true,
			revision: doc.revision,
			content: doc.content,
			markdown: doc.markdown,
			item: { modified_by: { principal_id: bot.id } },
		});
		expect(doc.revision).toBeGreaterThan(seen.revision + 1);
		// The search index has the text of the two.
		for (const query of ["Ada", "agent"]) {
			expect((await ada.call("drive.list_items", { view: "search", query })).items).toHaveLength(1);
		}
	});

	it("does the same with Markdown, and keeps the underline of a block that the agent did not change", async () => {
		const seen = await read(bot);
		await update(ada, { content: edited(BASE, 0, "One, by Ada."), base_revision: seen.revision });
		await callTool(bot.key, "docs_update", {
			...space,
			markdown: seen.markdown.replace("Five.", "Five, by the agent."),
			base_revision: seen.revision,
			on_conflict: "merge",
		});
		const doc = await read();
		expect(doc.markdown).toBe("One, by Ada.\n\nTwo.\n\nThree.\n\nFour.\n\nFive, by the agent.\n");
		expect(doc.content.content[2]).toEqual(p("Three.", "underline"));
	});

	it("refuses two changes of one block with the index of the block, and changes nothing", async () => {
		const seen = await read(bot);
		await update(ada, { content: edited(BASE, 3, "Four, by Ada."), base_revision: seen.revision });
		const before = await read();
		for (const change of [
			{ content: edited(seen.content, 3, "Four, by the agent.") },
			{ markdown: seen.markdown.replace("Four.", "Four, by the agent.") },
		]) {
			const call = () => update(bot, { ...change, base_revision: seen.revision, on_conflict: "merge" });
			expect(await codeOf(call())).toBe("conflict");
			expect(await messageOf(call())).toContain(`after revision ${seen.revision}: 3.`);
		}
		// Without on_conflict, an old revision gets the refusal of before, also for a different block.
		const old = { content: edited(seen.content, 0, "One, by the agent."), base_revision: seen.revision };
		expect(await codeOf(update(bot, old))).toBe("conflict");
		expect(await read()).toEqual(before);
	});

	it("changes nothing for a second call after a lost answer, also when the doc changed after the first call", async () => {
		const seen = await read(bot);
		const call = {
			content: content(...seen.content.content, p("Six, by the agent.")),
			base_revision: seen.revision,
			on_conflict: "merge" as const,
		};
		const first = await update(bot, call);
		expect(first).toMatchObject({ merged: false });
		// Ada changes the block of the agent and the block before it.
		const after = (await read()).content;
		await update(ada, { content: edited(edited(after, 4, "Five, by Ada."), 5, "Six, by both.") });
		const doc = await read();
		const second = await update(bot, call);
		expect(second).toMatchObject({ merged: true, revision: doc.revision, content: doc.content });
		expect(await read()).toEqual(doc);
	});

	it("needs base_revision, and refuses a revision that the doc never had", async () => {
		const change = { content: edited(BASE, 0, "x"), on_conflict: "merge" as const };
		expect(await codeOf(update(bot, change))).toBe("invalid");
		expect(await codeOf(update(bot, { ...change, base_revision: 99 }))).toBe("conflict");
	});

	it("keeps the images of the two sides", async () => {
		const bytes = btoa("\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x0a\0\0\0\x0a\x08\x06\0\0\0");
		const [first, second] = [
			(await ada.call("docs.upload_image", { ...space, content_base64: bytes })).image.id,
			(await bot.call("docs.upload_image", { ...space, content_base64: bytes })).image.id,
		];
		const seen = await read(bot);
		await update(ada, { markdown: `![](image:${first})\n\n${seen.markdown}`, base_revision: seen.revision });
		await update(bot, {
			markdown: `${seen.markdown}\n![](image:${second})\n`,
			base_revision: seen.revision,
			on_conflict: "merge",
		});
		const unused = await rows("SELECT id FROM attachments WHERE unused_since IS NOT NULL");
		expect(unused).toEqual([]);
		expect((await read()).markdown).toContain(first);
		expect((await read()).markdown).toContain(second);
	});

	// A merge is a write: each principal gets the same refusal as for a write of today.
	it("needs the editor role and the write scope, for each principal", async () => {
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "Exporter",
			address: "exporter@dock.test",
			description: "Copies the plan",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "export" });
		const service = { id: principal.id, address: principal.address, key: api_key.secret, call: api(api_key.secret) };
		const seen = await read();
		const merge = {
			content: edited(BASE, 0, "From outside."),
			base_revision: seen.revision,
			on_conflict: "merge" as const,
		};
		expect(await codeOf(update(owner, merge))).toBe("not_found");
		expect(await codeOf(update(service, merge))).toBe("not_found");
		for (const actor of [owner, service]) {
			await ada.call("drive.share_item", { item_id: docId, principal_id: actor.id, role: "viewer" });
			expect(await codeOf(update(actor, merge))).toBe("forbidden");
		}
		await ada.call("drive.share_item", { item_id: docId, principal_id: bot.id, role: "viewer" });
		expect(await codeOf(update(bot, merge))).toBe("forbidden");
		// A token that acts for Ada, with the read scope only.
		const token = await ada.call("account.create_api_key", { label: "reader", scopes: ["drive.read"] });
		const reader = { ...ada, key: token.api_key.secret, call: api(token.api_key.secret) };
		expect(await codeOf(update(reader, merge))).toBe("forbidden");
		expect(await messageOf(update(reader, merge))).toContain("drive.write");
		// The answer of a merge has the text of others, so a key that cannot read the doc cannot merge.
		const write = await ada.call("account.create_api_key", { label: "writer", scopes: ["drive.write"] });
		const writer = { ...ada, key: write.api_key.secret, call: api(write.api_key.secret) };
		expect(await codeOf(update(writer, merge))).toBe("forbidden");
		expect(await messageOf(update(writer, merge))).toContain("drive.read");
		expect(await codeOf(update(writer, { ...merge, base_revision: 0, on_conflict: "fail" }))).toBe("conflict");
		expect(await read()).toMatchObject({ revision: seen.revision, content: seen.content });

		// A grant on the item opens the read and the write, also for an agent without the Drive scopes.
		await setLegacyScopes(bot.id, []);
		await ada.call("drive.share_item", { item_id: docId, principal_id: bot.id, role: "editor" });
		expect((await update(bot, { ...merge, content: seen.content })).revision).toBe(seen.revision);
		await ada.call("drive.share_item", { item_id: docId, principal_id: service.id, role: "editor" });
		expect((await update(service, merge)).item.modified_by).toMatchObject({ principal_id: service.id });
	});
});

describe("the log of a doc", () => {
	it("gives the same doc, and still merges, after the object starts again", async () => {
		const seen = await read(bot);
		await update(ada, { content: edited(BASE, 0, "One, by Ada.") });
		const before = await read();
		await evictDurableObject(stub());
		expect(await read()).toEqual(before);
		await update(bot, {
			content: edited(seen.content, 4, "Five, by the agent."),
			base_revision: seen.revision,
			on_conflict: "merge",
		});
		expect((await read()).markdown).toMatch(/^One, by Ada\.[\s\S]*Five, by the agent\.\n$/);
	});

	it("starts for a doc from an earlier release, which has no log", async () => {
		// A release before the log stored the content only, also in a form that the editor does not make.
		await rows("DROP TABLE changes");
		await rows("DROP TABLE checkpoints");
		await rows("DROP TABLE log_state");
		const old = content(
			{
				type: "paragraph",
				content: [
					{ type: "text", text: "Two " },
					{ type: "text", text: "texts." },
				],
			},
			{ type: "ordered_list", content: [{ type: "list_item", content: [p("item")] }] },
			p("End."),
		);
		await rows("UPDATE document SET revision = 7, content = ?", JSON.stringify(old));
		await evictDurableObject(stub());
		const seen = await read(bot);
		expect(seen).toMatchObject({ revision: 7, markdown: "Two texts.\n\n1. item\n\nEnd.\n" });
		await update(ada, { markdown: seen.markdown.replace("End.", "End, by Ada."), base_revision: 7 });
		await update(bot, {
			markdown: seen.markdown.replace("Two", "2"),
			base_revision: 7,
			on_conflict: "merge",
		});
		expect((await read()).markdown).toBe("2 texts.\n\n1. item\n\nEnd, by Ada.\n");
	});

	// An operator can install the release before the log. Its write replaces the content and adds 1 to the revision.
	it("uses the content that an older release wrote, with a new revision and an empty log", async () => {
		const seen = await read(bot);
		await update(ada, { content: edited(edited(BASE, 0, "One, by Ada."), 1, "Two, by Ada.") });
		const latest = (await read()).revision;
		await rows(
			"UPDATE document SET revision = ?, content = ?, modified_at = modified_at + 1",
			seen.revision,
			JSON.stringify(content(p("From the older release."))),
		);
		// The install of a release starts each object again.
		await evictDurableObject(stub());
		const doc = await read();
		expect(doc.markdown).toBe("From the older release.\n");
		expect(doc.revision).toBeGreaterThan(latest);
		expect((await read()).revision).toBe(doc.revision);
		expect(await rows("SELECT * FROM changes")).toEqual([]);
		for (const revision of [seen.revision, latest]) {
			const merge = { markdown: "x", base_revision: revision, on_conflict: "merge" as const };
			expect(await codeOf(update(bot, merge))).toBe("conflict");
		}
		await update(bot, { markdown: "Next.", base_revision: doc.revision, on_conflict: "merge" });
		expect((await read()).markdown).toBe("Next.\n");
	});

	it("deletes the changes 7 days after the last one of their day, also when nobody opens the doc", async () => {
		const seen = await read(bot);
		await update(ada, { content: edited(BASE, 0, "One, by Ada.") });
		await runDurableObjectAlarm(stub());
		const alarm = await runInDurableObject(stub(), (_instance, state) => state.storage.getAlarm());
		const [last] = await rows("SELECT MAX(at) AS at FROM changes");
		expect(alarm).toBe(Number(last?.at) + LOG_LIMITS.keepMs);

		const age = (ms: number) =>
			runInDurableObject(stub(), (_instance, state) => {
				state.storage.sql.exec("UPDATE changes SET at = at - ?", ms);
				state.storage.sql.exec("UPDATE checkpoints SET at = at - ?", ms);
			});
		await age(LOG_LIMITS.keepMs - 60_000);
		await runDurableObjectAlarm(stub());
		expect((await rows("SELECT * FROM changes")).length).toBeGreaterThan(0);
		await age(60_000);
		await runDurableObjectAlarm(stub());
		expect(await rows("SELECT * FROM changes")).toEqual([]);
		expect(await rows("SELECT * FROM checkpoints")).toEqual([]);

		const merge = {
			content: edited(seen.content, 4, "Five."),
			base_revision: seen.revision,
			on_conflict: "merge" as const,
		};
		expect(await codeOf(update(bot, merge))).toBe("conflict");
		expect(await messageOf(update(bot, merge))).toContain("does not keep that revision");
		// The doc stays, and its next change starts the log again.
		const doc = await read(bot);
		expect(doc.markdown).toMatch(/^One, by Ada\./);
		await update(ada, { content: edited(doc.content, 0, "One again.") });
		await update(bot, {
			content: edited(doc.content, 4, "Five, by the agent."),
			base_revision: doc.revision,
			on_conflict: "merge",
		});
		expect((await read()).markdown).toMatch(/^One again\.[\s\S]*Five, by the agent\.\n$/);
	});

	it("starts a new checkpoint each day, so old changes go away while people still change the doc", async () => {
		const first = await read(bot);
		await runInDurableObject(stub(), (_instance, state) => {
			state.storage.sql.exec("UPDATE changes SET at = at - ?", LOG_LIMITS.keepMs + DAY_MS);
			state.storage.sql.exec("UPDATE checkpoints SET at = at - ?", LOG_LIMITS.keepMs + DAY_MS);
		});
		await update(ada, { content: edited(BASE, 0, "One, by Ada.") });
		expect(await rows("SELECT revision FROM checkpoints")).toEqual([{ revision: first.revision }]);
		expect(await rows("SELECT base_revision FROM changes")).toEqual([{ base_revision: first.revision }]);
	});

	it("stays in its limit of size, and merges from the revisions that it keeps", async () => {
		const large = (seed: number) =>
			content(p("Start."), ...Array.from({ length: 9 }, () => p(String(seed).repeat(90_000))), p("End."));
		const revisions: number[] = [];
		for (let seed = 1; seed <= 9; seed++) revisions.push((await update(ada, { content: large(seed) })).revision);
		const [{ size } = { size: 0 }] = await rows(
			"SELECT (SELECT SUM(length(steps)) FROM changes) + (SELECT SUM(length(content)) FROM checkpoints) AS size",
		);
		expect(Number(size)).toBeGreaterThan(1024 * 1024);
		expect(Number(size)).toBeLessThanOrEqual(LOG_LIMITS.bytes);
		const merge = (base: number, doc: DocContent) =>
			update(bot, { content: doc, base_revision: base, on_conflict: "merge" });
		expect(await codeOf(merge(revisions[0] as number, large(1)))).toBe("conflict");
		const last = revisions[8] as number;
		await update(ada, { content: edited(large(9), 0, "Start, by Ada.") });
		const { revision } = await merge(last, edited(large(9), 10, "End, by the agent."));
		const doc = await read();
		expect(doc.revision).toBe(revision);
		expect(doc.content.content[0]).toEqual(p("Start, by Ada."));
		expect(doc.content.content[10]).toEqual(p("End, by the agent."));
	});
});
