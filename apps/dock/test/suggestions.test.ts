import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { COMMENT_LIMITS, type GeneralRole, type InputOf } from "@asterra/contracts";
import { type DocPlace, docSchema, placeOfText } from "@asterra/contracts/doc-model";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DocClient } from "./doc-client.ts";
import { type Actor, api, bearer, codeOf, createActor, PASSWORD, seedOrg } from "./helpers.ts";

let owner: Actor;
let ada: Actor;
let bot: Actor;
let eve: Actor;
let doc: { space_id: string; item_id: string };

const stub = () => env.DOCUMENT.get(env.DOCUMENT.idFromName(doc.item_id));
const share = (actor: Actor, role: GeneralRole) =>
	ada.call("drive.share_item", { item_id: doc.item_id, principal_id: actor.id, role });
const suggest = async (input: Omit<InputOf<"comments.create">, "item_id">, actor = eve) => {
	const { thread } = await actor.call("comments.create", { ...doc, ...input });
	return { ...doc, thread_id: thread.id };
};
const token = async (actor: Actor, ...scopes: InputOf<"account.create_api_key">["scopes"] & string[]) =>
	(await actor.call("account.create_api_key", { label: "Limited", scopes })).api_key.secret;
/** The position of a text in a doc. */
const posOf = (node: DocClient["doc"], text: string) => {
	const place = placeOfText(node, text);
	if (typeof place === "string") throw new Error(`${text}: ${place}`);
	return place.from;
};
const read = async () => (await ada.call("docs.get", doc)).markdown;
const threads = async () => (await ada.call("comments.list", doc)).threads;
const setAgent = (accept: "default" | "on" | "off", actor = ada, target = bot) =>
	actor.call("directory.update_agent_suggestions", { principal_id: target.id, accept });
const setDefault = (agents_accept: boolean) => owner.call("comments.update_settings", { agents_accept });
/** The code of an accept, or "ok". */
const accept = (actor: Actor, at: InputOf<"comments.accept">) =>
	actor.call("comments.accept", at).then(
		() => "ok",
		(error: { code: string }) => error.code,
	);
// A PNG of 1 by 1 pixel.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";
const CHANGE = { find: "budget is 40", replace: "budget is 50" };

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	eve = await createActor(owner, {
		kind: "human",
		display_name: "Eve",
		address: "eve@dock.test",
		password: PASSWORD,
	});
	const { item } = await ada.call("docs.create", {
		name: "Plan",
		markdown: "One day.\n\nThe **budget** is 40 now.\n\nThree.\n",
	});
	doc = { space_id: ada.id, item_id: item.id };
	await share(eve, "commenter");
});

describe("a suggestion", () => {
	it("changes only the text of its place when an editor accepts it, and keeps the text that others type", async () => {
		const at = await suggest({ ...CHANGE, text: "The board said 50." });
		const before = await read();
		expect(await threads()).toMatchObject([
			{
				state: "open",
				quote: "budget is 40",
				comments: [{ text: "The board said 50." }],
				suggestion: { author: { principal_id: eve.id }, replace: "budget is 50", result: null, applies: true },
			},
		]);
		expect(await codeOf(eve.call("comments.accept", at))).toBe("forbidden");

		// Ada types on the two sides of the text, and the server has these changes before the accept.
		const editor = await DocClient.open(doc, bearer(ada.key));
		await editor.type(1, " at last").flush();
		// The server does not have this one before the accept.
		editor.type(1, " Yes.").edit((tr) => tr.insert(posOf(tr.doc, "The"), docSchema.text("Now: ")));
		const dry = await ada.call("comments.accept", { ...at, dry_run: true });
		expect(dry).toMatchObject({
			dry_run: true,
			block: { index: 1, markdown: "The **budget is 50** now. at last\n" },
			thread: { state: "open" },
		});
		expect(await read()).toBe(before.replace("now.", "now. at last"));

		const { thread, block, revision } = await ada.call("comments.accept", at);
		expect(block).toEqual(dry.block);
		expect(thread).toMatchObject({
			state: "resolved",
			state_by: { principal_id: ada.id },
			suggestion: { author: { principal_id: eve.id }, result: "accepted", applies: false },
		});
		await editor.reach(revision);
		await editor.flush();
		expect(await read()).toBe("One day.\n\nNow: The **budget is 50** now. at last Yes.\n\nThree.\n");
	});

	it("does not change a text that is not the quote now", async () => {
		const at = await suggest(CHANGE);
		const { revision } = await ada.call("docs.edit", {
			...doc,
			edits: [{ type: "replace_text", find: "is 40", replace: "is 41" }],
		});
		expect(await threads()).toMatchObject([{ suggestion: { applies: false } }]);
		expect(await codeOf(ada.call("comments.accept", at))).toBe("conflict");
		await ada.call("docs.edit", { ...doc, edits: [{ type: "delete_blocks", index: 1 }], base_revision: revision });
		expect(await codeOf(ada.call("comments.accept", at))).toBe("conflict");
		expect(await read()).toBe("One day.\n\nThree.\n");
		expect(await threads()).toMatchObject([{ state: "open", place: null, suggestion: { result: null } }]);
		// The author reads that the text changed, also when the suggestion is new.
		expect(await codeOf(suggest({ ...CHANGE, base_revision: revision }))).toBe("invalid");
		expect(await codeOf(suggest({ find: "budget is 41", replace: "", base_revision: revision }))).toBe("conflict");
	});

	it("does not apply over two blocks when a new paragraph takes the place of a line break", async () => {
		await ada.call("docs.update", { ...doc, markdown: "One\\\ntwo\n" });
		const at = await suggest({ find: "One\ntwo", replace: "Three" });
		const editor = await DocClient.open(doc, bearer(ada.key));
		await editor.edit((tr) => tr.delete(4, 5).split(4)).flush();
		expect(await threads()).toMatchObject([{ suggestion: { applies: false } }]);
		expect(await codeOf(ada.call("comments.accept", at))).toBe("conflict");
	});

	it("refuses a new suggestion for a text that somebody changed after base_revision", async () => {
		const { revision } = await ada.call("docs.get", doc);
		await ada.call("docs.edit", { ...doc, edits: [{ type: "replace_text", find: "is 40", replace: "is 41" }] });
		expect(await codeOf(suggest({ find: "The budget is 40 now", replace: "No", base_revision: revision }))).toBe(
			"conflict",
		);
		// A comment has no such rule: it is about the text that is there now.
		await suggest({ find: "The budget is 40 now", text: "Hm.", base_revision: revision });
	});

	it("changes the doc one time when two people accept it at the same time, or when a call comes again", async () => {
		const tom = await createActor(owner, {
			kind: "human",
			display_name: "Tom",
			address: "tom@dock.test",
			password: PASSWORD,
		});
		await share(tom, "editor");
		const at = await suggest({ find: "Three", replace: "Three Three" });
		const results = await Promise.all([ada, tom].map((actor) => accept(actor, at)));
		expect(results.sort()).toEqual(["conflict", "ok"]);
		expect(await read()).toContain("\n\nThree Three.\n");

		const next = await suggest({ find: "One day", replace: "" });
		const input = { ...next, idempotency_key: "one" };
		const first = await ada.call("comments.accept", input);
		expect(await ada.call("comments.accept", input)).toEqual({ ...first, block: null });
		expect(await codeOf(ada.call("comments.accept", { ...at, idempotency_key: "one" }))).toBe("conflict");
		expect(await read()).toMatch(/^\.\n/);
	});

	it("ends with a reject of an editor or of its author, and never with set_state", async () => {
		await share(bot, "commenter");
		const at = await suggest(CHANGE);
		expect(await codeOf(bot.call("comments.reject", at))).toBe("forbidden");
		expect(await codeOf(eve.call("comments.set_state", { ...at, state: "resolved" }))).toBe("invalid");
		const { thread } = await eve.call("comments.reject", at);
		expect(thread).toMatchObject({ state: "resolved", suggestion: { result: "rejected", applies: false } });
		// A second reject tells who made the first one.
		expect((await ada.call("comments.reject", at)).thread.state_by).toMatchObject({ principal_id: eve.id });
		expect(await codeOf(ada.call("comments.accept", at))).toBe("conflict");
		await ada.call("comments.reject", await suggest(CHANGE));
		expect(await read()).toContain("is 40");

		const comment = await suggest({ text: "Hm.", find: "Three" });
		expect(await codeOf(ada.call("comments.accept", comment))).toBe("invalid");
		expect(await codeOf(ada.call("comments.reject", comment))).toBe("invalid");
		expect(
			await codeOf(
				ada.call("comments.reject", {
					...at,
					thread_id: at.thread_id.replace(/.$/, (last) => (last === "0" ? "1" : "0")),
				}),
			),
		).toBe("not_found");
	});

	it.each<[string, Omit<InputOf<"comments.create">, "item_id">]>([
		["no place", { replace: "New" }],
		["the same text", { find: "Three", replace: "Three" }],
		["a place in two blocks", { range: { from: 1, to: 14 }, base_revision: 1, replace: "New" }],
		["no text and no new text", { find: "Three" }],
	])("cannot have %s", async (_name, input) => {
		expect(await codeOf(suggest(input))).toBe("invalid");
		expect(await threads()).toEqual([]);
	});

	it("cannot have a place that is too long for the quote, or one with an image", async () => {
		const { image } = await ada.call("docs.upload_image", { ...doc, content_base64: PNG });
		await ada.call("docs.update", { ...doc, markdown: `Look ![](image:${image.id}) here\n` });
		const read = await ada.call("docs.get", doc);
		const place = { range: { from: 1, to: 9 }, base_revision: read.revision, replace: "b" };
		expect(await codeOf(suggest(place))).toBe("invalid");

		const long = "a".repeat(COMMENT_LIMITS.suggestChars + 1);
		await ada.call("docs.update", { ...doc, markdown: `${long}\n` });
		const { revision } = await ada.call("docs.get", doc);
		const range: DocPlace = { from: 1, to: long.length };
		await suggest({ range, base_revision: revision, replace: "b" });
		expect(
			await codeOf(suggest({ range: { from: 1, to: long.length + 1 }, base_revision: revision, replace: "b" })),
		).toBe("invalid");
	});

	it("makes a version with the principal that accepts, by the rules of the version history", async () => {
		await share(bot, "editor");
		await setAgent("on");
		await bot.call("comments.accept", await suggest(CHANGE));
		const authors = async () =>
			(await ada.call("versions.list", doc)).versions.map((version) =>
				version.authors.map((author) => author.principal_id),
			);
		// The text before the accept is a version, because an agent changed the text of a person.
		expect(await authors()).toEqual([[ada.id]]);
		const { item } = await ada.call("drive.get_item", doc);
		expect(item.modified_by).toMatchObject({ principal_id: bot.id });
		await ada.call("versions.create", { ...doc, name: "Agreed" });
		expect(await authors()).toEqual([[bot.id], [ada.id]]);
	});

	it("tells the owner about its start, and those who wrote in it about its end", async () => {
		await share(bot, "commenter");
		const feed = async (actor: Actor) => {
			await vi.waitFor(
				async () => {
					await runDurableObjectAlarm(stub());
					const left = await runInDurableObject(stub(), (_instance, state) =>
						state.storage.sql.exec("SELECT id FROM comment_outbox").toArray(),
					);
					expect(left).toEqual([]);
				},
				{ timeout: 5000, interval: 20 },
			);
			const { items } = await actor.call("notifications.list", { source: "drive" });
			return items.flatMap((item) =>
				item.kind === "document_comment" ? [`${item.reason} ${item.actor.display_name}`] : [],
			);
		};
		const at = await suggest(CHANGE);
		expect(await feed(ada)).toEqual(["suggestion Eve"]);
		await bot.call("comments.reply", { ...at, text: "Good." });
		await ada.call("comments.accept", at);
		expect(await feed(eve)).toEqual(["accepted Ada Lovelace", "reply Billing Bot"]);
		expect(await feed(bot)).toEqual(["accepted Ada Lovelace"]);
		const second = await suggest({ find: "Three", replace: "Four" }, bot);
		await ada.call("comments.reject", second);
		expect((await feed(bot))[0]).toBe("rejected Ada Lovelace");
		// A deleted comment of somebody else keeps the item.
		const [first] = (await ada.call("comments.list", { ...doc, thread_id: at.thread_id })).threads[0]?.comments ?? [];
		await eve.call("comments.delete", { ...at, comment_id: first?.id ?? "" });
		expect(await feed(bot)).toEqual(["rejected Ada Lovelace", "accepted Ada Lovelace"]);
		expect(await feed(eve)).toEqual(["reply Billing Bot"]);
		// The person who ends it gets no item about it.
		expect(await feed(ada)).toEqual(["suggestion Billing Bot"]);
	});
});

describe("the setting that lets an agent accept", () => {
	it("is off after an install, and follows the default and then the value of the agent", async () => {
		await share(bot, "editor");
		const accepts = async () => {
			const at = await suggest({ find: "Three", replace: "Four" });
			const code = await accept(bot, at);
			const { suggestion_accept: shown } = (await bot.call("account.whoami", {})).principal;
			expect(shown?.allowed).toBe(code === "ok");
			if (code === "ok") {
				await ada.call("docs.edit", { ...doc, edits: [{ type: "replace_text", find: "Four", replace: "Three" }] });
			} else await ada.call("comments.reject", at);
			return code;
		};
		expect(await ada.call("comments.get_settings", {})).toEqual({ agents_accept: false });
		expect(await accepts()).toBe("forbidden");
		// The agent can still end a suggestion with no change of the text.
		await bot.call("comments.reject", await suggest(CHANGE));

		expect(await setDefault(true)).toEqual({ agents_accept: true });
		expect(await accepts()).toBe("ok");
		const { principal } = await setAgent("off");
		expect(principal.suggestion_accept).toEqual({ setting: "off", allowed: false });
		expect(await accepts()).toBe("forbidden");
		await setDefault(false);
		await setAgent("on");
		expect(await accepts()).toBe("ok");
		await setAgent("default");
		expect(await accepts()).toBe("forbidden");
		// It gives no role.
		await setAgent("on");
		await share(bot, "commenter");
		expect(await accept(bot, await suggest(CHANGE))).toBe("forbidden");
	});

	it("holds for a service account, and is no replacement for the scopes of a token", async () => {
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "Sync",
			address: "sync@dock.test",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "sync" });
		const service = { id: principal.id, address: principal.address, key: api_key.secret, call: api(api_key.secret) };
		await share(service, "editor");
		const at = await suggest(CHANGE);
		expect(await accept(service, at)).toBe("forbidden");
		await setAgent("on", owner, service);
		expect(await accept(service, { ...at, dry_run: true })).toBe("ok");

		// The owner of the doc with a credential that can comment, and cannot change a doc.
		const limited = api(await token(ada, "drive.read", "drive.comment"));
		const { thread } = await limited("comments.create", { ...doc, find: "Three", replace: "Four" });
		const own = { ...doc, thread_id: thread.id };
		expect(await codeOf(limited("comments.accept", own))).toBe("forbidden");
		await limited("comments.reject", own);
		expect(await read()).toContain("Three.");
	});

	it("never lets an agent accept in a public doc", async () => {
		await share(bot, "editor");
		await setAgent("on");
		const at = await suggest(CHANGE);
		await ada.call("drive.set_general_access", { item_id: doc.item_id, audience: "public", role: "viewer" });
		expect(await codeOf(bot.call("comments.accept", at))).toBe("forbidden");
		await ada.call("comments.accept", at);
	});

	it("refuses an agent when nobody can read it", async () => {
		await share(bot, "editor");
		await setAgent("on");
		const at = await suggest(CHANGE);
		await env.DIRECTORY.prepare("ALTER TABLE comment_settings RENAME TO comment_settings_away").run();
		try {
			expect(await codeOf(bot.call("comments.accept", at))).toBe("unavailable");
			// A person needs no setting.
			expect((await ada.call("comments.accept", { ...at, dry_run: true })).block).not.toBeNull();
		} finally {
			await env.DIRECTORY.prepare("ALTER TABLE comment_settings_away RENAME TO comment_settings").run();
		}
	});

	it("changes only for the people who manage the agent, and shows only to them", async () => {
		expect(await codeOf(setAgent("on", bot))).toBe("forbidden");
		expect(await codeOf(setAgent("on", eve))).toBe("forbidden");
		await setAgent("on", owner);
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "Sync",
			address: "sync@dock.test",
			sponsor_id: ada.id,
		});
		const forService = { principal_id: service.id, accept: "on" as const };
		expect(await codeOf(ada.call("directory.update_agent_suggestions", forService))).toBe("forbidden");
		await owner.call("directory.update_agent_suggestions", forService);
		expect(
			await codeOf(owner.call("directory.update_agent_suggestions", { ...forService, principal_id: eve.id })),
		).toBe("not_found");
		const shown = async (actor: Actor) => {
			const { principals } = await actor.call("directory.list_principals", { kind: "agent" });
			return principals.find(({ id }) => id === bot.id)?.suggestion_accept;
		};
		expect(await shown(ada)).toEqual({ setting: "on", allowed: true });
		expect(await shown(eve)).toBeNull();

		const admin = await createActor(owner, {
			kind: "human",
			display_name: "Kim",
			address: "kim@dock.test",
			password: PASSWORD,
			org_role: "admin",
		});
		await setAgent("off", admin);
		await setAgent("on", admin, { ...bot, id: service.id });

		// The default of the organization: a person with the owner or the admin role, and a full credential.
		expect(await codeOf(ada.call("comments.update_settings", { agents_accept: true }))).toBe("forbidden");
		expect(await codeOf(bot.call("comments.update_settings", { agents_accept: true }))).toBe("forbidden");
		const limited = api(await token(admin, "directory.read", "directory.write"));
		expect(await codeOf(limited("comments.update_settings", { agents_accept: true }))).toBe("forbidden");
		expect(await limited("comments.get_settings", {})).toEqual({ agents_accept: false });
	});
});
