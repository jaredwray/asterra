import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { COMMENT_LIMITS, EVENTS_SOCKET_PATH, type GeneralRole, type InputOf } from "@asterra/contracts";
import { type DocPlace, docSchema, mapPlace, quoteAt, stepOf } from "@asterra/contracts/doc-model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocClient } from "./doc-client.ts";
import {
	type Actor,
	bearer,
	codeOf,
	createActor,
	PASSWORD,
	readSocket,
	request,
	runMoves,
	seedOrg,
} from "./helpers.ts";

let owner: Actor;
let ada: Actor;
let bot: Actor;
let eve: Actor;
let doc: { space_id: string; item_id: string };

const person = (name: string) =>
	createActor(owner, {
		kind: "human",
		display_name: name,
		address: `${name.toLowerCase()}@dock.test`,
		password: PASSWORD,
	});
const stub = (itemId = doc.item_id) => env.DOCUMENT.get(env.DOCUMENT.idFromName(itemId));
const sql = <T extends Record<string, SqlStorageValue>>(query: string) =>
	runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec<T>(query).toArray());
const open = (actor: Actor) => DocClient.open(doc, bearer(actor.key));
const share = (actor: Actor, role: GeneralRole) =>
	ada.call("drive.share_item", { item_id: doc.item_id, principal_id: actor.id, role });
const create = (input: Omit<InputOf<"comments.create">, "item_id">, actor = ada) =>
	actor.call("comments.create", { ...doc, ...input });
const threads = async (actor = ada, at = doc) => (await actor.call("comments.list", at)).threads;
const token = async (actor: Actor, ...scopes: InputOf<"account.create_api_key">["scopes"] & string[]) =>
	(await actor.call("account.create_api_key", { label: "Limited", scopes })).api_key.secret;

/** A shared drive with Ada as a manager, and one commenter. */
const team = async (member: Actor) => {
	const members = [
		{ principal_id: ada.id, role: "manager" as const },
		{ principal_id: member.id, role: "commenter" as const },
	];
	return (await owner.call("drive.create_shared_drive", { name: "Team", members })).shared_drive;
};

/** The text that a thread is on now, from the doc that a reader gets. */
async function textOf(threadId: string): Promise<string | null> {
	const client = await open(ada);
	const { revision, threads: list } = await ada.call("comments.list", { ...doc, thread_id: threadId });
	await client.reach(revision);
	const place = list[0]?.place ?? null;
	client.reader.socket.close();
	return place && quoteAt(client.doc, place);
}

/** Runs the alarm of the doc until no notification waits. */
const sendNotices = () =>
	vi.waitFor(
		async () => {
			await runDurableObjectAlarm(stub());
			expect(await sql("SELECT id FROM comment_outbox")).toEqual([]);
		},
		{ timeout: 5000, interval: 20 },
	);
const feed = async (actor: Actor) => {
	const list = await actor.call("notifications.list", { source: "drive" });
	return { items: list.items.filter((item) => item.kind === "document_comment"), unread: list.unread_count };
};

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	eve = await person("Eve");
	const { item } = await ada.call("docs.create", {
		name: "Plan",
		markdown: "One day.\n\nThe budget is 40.\n\nThree.\n",
	});
	doc = { space_id: ada.id, item_id: item.id };
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("the place of a thread", () => {
	it("stays on its text while others type before, in and after it, and while operations change the doc", async () => {
		await share(eve, "editor");
		const { thread } = await create({ text: "Is this right?", find: "budget is 40" });
		expect(thread).toMatchObject({ state: "open", quote: "budget is 40", quote_chars: 12, place: { block: 1 } });
		const editor = await open(eve);
		const { from, to } = thread.place as DocPlace;
		await editor
			.edit((tr) =>
				tr
					.insert(to, docSchema.text("!"))
					.insert(from + 6, docSchema.text(" plan"))
					.insert(from, docSchema.text("new ")),
			)
			.type(0, " First.")
			.flush();
		expect(await textOf(thread.id)).toBe("budget plan is 40");

		const { revision } = await ada.call("docs.get", doc);
		await ada.call("docs.edit", {
			...doc,
			base_revision: revision,
			edits: [{ type: "insert_blocks", index: 0, markdown: "# Title\n" }],
		});
		expect((await threads())[0]?.place?.block).toBe(2);
		const now = await ada.call("docs.get", doc);
		await ada.call("docs.update", { ...doc, markdown: now.markdown.replace("40", "50"), base_revision: now.revision });
		expect(await textOf(thread.id)).toBe("budget plan is 50");
	});

	it("is the same for the object and for each open editor, with many changes and a restart", async () => {
		await share(eve, "editor");
		let seed = 20261231;
		const random = (limit: number) => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
			return Math.floor((seed / 2 ** 32) * limit);
		};
		vi.useFakeTimers({ toFake: ["Date"] });
		const markdown = Array.from({ length: 8 }, (_, index) => `Block ${index} has word${index} in it.`).join("\n\n");
		await ada.call("docs.update", { ...doc, markdown });
		const watcher = await open(ada);
		const places = new Map<string, DocPlace | null>();
		for (let index = 0; index < 8; index++) {
			const { thread } = await create({ text: "Look.", find: `word${index} in` });
			places.set(thread.id, thread.place as DocPlace);
		}
		/** The watcher moves the places over each step that it gets, as the page does. */
		const follow = async (revision: number) => {
			while (watcher.version < revision) {
				const before = watcher.doc;
				const frame = await watcher.next();
				if ("closed" in frame || frame.type !== "steps") continue;
				let at = before;
				for (const json of frame.steps) {
					const step = stepOf(at, json);
					for (const [id, place] of places) places.set(id, place && mapPlace(place, step.getMap()));
					at = step.apply(at).doc as typeof at;
				}
			}
		};
		const writers = await Promise.all([ada, eve].map((actor) => open(actor)));
		let lost = 0;
		for (let round = 0; round < 24; round++) {
			vi.setSystemTime(Date.now() + 1000);
			for (const client of writers) {
				client.edit((tr) => {
					const place = tr.doc.resolve(random(tr.doc.content.size + 1));
					if (!place.parent.inlineContent) return;
					const end = Math.min(place.end(), place.pos + 6);
					if (random(3) === 0 && end > place.pos) tr.delete(place.pos, end);
					else if (random(5) === 0) tr.split(place.pos);
					else tr.insert(place.pos, docSchema.text("xyz"));
				});
				client.send();
			}
			for (const client of writers) await client.flush();
			// The changes after the last write of the content are only in the log.
			if (round % 6 === 5) await evictDurableObject(stub());
			const list = await ada.call("comments.list", doc);
			await follow(list.revision);
			for (const thread of list.threads) {
				const { from, to } = thread.place ?? { from: 0, to: 0 };
				expect(thread.place && { from, to }).toEqual(places.get(thread.id));
				if (!thread.place) lost++;
			}
		}
		// The test must see places that moved, and not only places that are gone.
		expect(lost).toBeLessThan(24 * 4);
	});

	it("goes to the newest revision from the revision that the caller read, and not to a deleted text", async () => {
		const { revision } = await ada.call("docs.get", doc);
		await (await open(ada)).type(0, " Again.").flush();
		const { thread } = await create({ text: "Hm.", find: "budget", base_revision: revision });
		expect(await textOf(thread.id)).toBe("budget");
		const { from, to } = (await create({ text: "Hm.", find: "One" })).thread.place as DocPlace;
		const range = await create({ text: "Hm.", range: { from, to }, base_revision: revision });
		expect(range.thread.quote).toBe("One");

		const now = await ada.call("docs.get", doc);
		await ada.call("docs.update", { ...doc, markdown: "Three.\n", base_revision: now.revision });
		expect(await codeOf(create({ text: "Hm.", find: "budget", base_revision: now.revision }))).toBe("conflict");
	});

	it.each<[string, Omit<InputOf<"comments.create">, "item_id" | "text">]>([
		["a text that the doc does not have", { find: "nothing" }],
		["a text that the doc has two times", { find: "e" }],
		["a range without a revision", { range: { from: 1, to: 3 } }],
		["a range with no text", { range: { from: 9, to: 11 }, base_revision: 1 }],
		["a range after the end", { range: { from: 1, to: 9999 }, base_revision: 1 }],
		["a range that ends before its start", { range: { from: 3, to: 3 }, base_revision: 1 }],
		["a text and a range", { find: "One", range: { from: 1, to: 3 }, base_revision: 1 }],
	])("refuses %s", async (_name, place) => {
		expect(await codeOf(create({ text: "Hm.", ...place }))).toBe("invalid");
		expect(await threads()).toEqual([]);
	});

	it("goes away with the text, and comes back with a restore of a version or with an operation", async () => {
		const before = await ada.call("docs.get", doc);
		const { version } = await ada.call("versions.create", { ...doc, name: "Start" });
		const { thread } = await create({ text: "Is this right?", find: "budget is 40" });
		await ada.call("docs.update", { ...doc, markdown: "One day.\n", base_revision: before.revision });
		expect((await threads())[0]).toMatchObject({
			place: null,
			quote: "budget is 40",
			comments: [{ text: "Is this right?" }],
		});
		const watcher = await open(ada);
		await ada.call("versions.restore", { ...doc, version_id: version.id });
		await watcher.until("comments");
		expect(await textOf(thread.id)).toBe("budget is 40");

		// The text comes two times, so nobody knows which one it was.
		await ada.call("docs.update", { ...doc, markdown: "Nothing.\n" });
		await ada.call("docs.update", { ...doc, markdown: "A budget is 40.\n\nThe budget is 40.\n" });
		expect((await threads())[0]?.place).toBeNull();
	});

	it("writes the places one time with the content, and nothing for a batch of a socket", async () => {
		await create({ text: "One.", find: "budget" });
		await create({ text: "Two.", find: "Three" });
		const stored = () => sql<{ revision: number }>("SELECT revision FROM comment_places");
		const client = await open(ada);
		const [before] = await stored();
		await client.type(0, " a").flush();
		await client.type(0, " b").flush();
		expect(await stored()).toEqual([before]);
		await runDurableObjectAlarm(stub());
		expect(await stored()).toEqual([{ revision: client.version }]);
	});
});

describe("the changes of a thread", () => {
	it("takes replies, a new text, a new state and deletes, and tells the open pages", async () => {
		await share(eve, "commenter");
		const page = await open(eve);
		const { thread, comment_id: first } = await create({ text: "First." });
		expect(thread).toMatchObject({ place: null, quote: null, state: "open", state_by: null });
		await page.until("comments");
		const at = { ...doc, thread_id: thread.id };
		const { comment_id: second } = await eve.call("comments.reply", { ...at, text: "Second." });
		expect((await eve.call("comments.set_state", { ...at, state: "resolved" })).thread).toMatchObject({
			state: "resolved",
			state_by: { principal_id: eve.id },
		});
		expect((await ada.call("comments.list", { ...doc, state: "open" })).threads).toEqual([]);
		// A reply does not open a resolved thread.
		expect((await ada.call("comments.reply", { ...at, text: "Third." })).thread.state).toBe("resolved");
		await ada.call("comments.set_state", { ...at, state: "open" });

		const changed = await eve.call("comments.update", { ...at, comment_id: second, text: "New second." });
		expect(changed.thread.comments.map(({ text, updated_at }) => [text, updated_at !== null])).toEqual([
			["First.", false],
			["New second.", true],
			["Third.", false],
		]);
		// The other comments stay when the first one goes away.
		expect(await ada.call("comments.delete", { ...at, comment_id: first })).toEqual({ thread_deleted: false });
		expect((await threads())[0]?.comments.map((comment) => comment.text)).toEqual(["New second.", "Third."]);
		expect(await ada.call("comments.delete", at)).toEqual({ thread_deleted: true });
		expect(await threads()).toEqual([]);
		expect(await codeOf(ada.call("comments.reply", { ...at, text: "Late." }))).toBe("not_found");
	});

	it("lets only the author change a text, and only the author or the owner of the doc delete a comment", async () => {
		await share(eve, "editor");
		const { thread, comment_id } = await create({ text: "By Ada." });
		const at = { ...doc, thread_id: thread.id };
		const { comment_id: reply } = await eve.call("comments.reply", { ...at, text: "By Eve." });
		expect(await codeOf(eve.call("comments.update", { ...at, comment_id, text: "No." }))).toBe("forbidden");
		expect(await codeOf(ada.call("comments.update", { ...at, comment_id: reply, text: "No." }))).toBe("forbidden");
		expect(await codeOf(eve.call("comments.delete", { ...at, comment_id }))).toBe("forbidden");
		expect(await codeOf(eve.call("comments.delete", at))).toBe("forbidden");
		await eve.call("comments.delete", { ...at, comment_id: reply });
		await eve.call("comments.reply", { ...at, text: "By Eve." });
		await ada.call("comments.delete", at);
		// A person deletes a thread with only their own comments.
		const own = await create({ text: "Mine." }, eve);
		expect(await eve.call("comments.delete", { ...doc, thread_id: own.thread.id })).toEqual({ thread_deleted: true });
	});

	it("makes one comment for one idempotency key", async () => {
		const input = { text: "Once.", find: "budget", idempotency_key: "one" };
		const first = await create(input);
		expect(await create(input)).toEqual(first);
		const reply = { ...doc, thread_id: first.thread.id, text: "Reply.", idempotency_key: "two" };
		const { comment_id } = await ada.call("comments.reply", reply);
		expect((await ada.call("comments.reply", reply)).comment_id).toBe(comment_id);
		expect((await threads()).map((thread) => thread.comments.length)).toEqual([2]);
		expect(await codeOf(create({ ...input, text: "Different." }))).toBe("conflict");
	});

	it("changes no revision, version, Markdown, copy or public page of the doc", async () => {
		const before = await ada.call("docs.get", doc);
		await create({ text: "A secret remark.", find: "budget" });
		await create({ text: "A secret remark." });
		expect(await ada.call("docs.get", doc)).toEqual(before);
		expect((await ada.call("versions.list", doc)).versions).toEqual([]);
		const { item: copy } = await ada.call("drive.copy_item", doc);
		expect(await threads(ada, { ...doc, item_id: copy.id })).toEqual([]);
		await ada.call("drive.set_general_access", { item_id: doc.item_id, audience: "public", role: "viewer" });
		const page = await request(`/api/v1/public/items/${doc.item_id}`);
		expect(await page.text()).not.toContain("remark");
		expect((await ada.call("drive.list_items", { view: "search", query: "remark" })).items).toEqual([]);
	});

	it("comments on a doc that has no text yet", async () => {
		const { item } = await ada.call("docs.create", { name: "Empty" });
		const at = { ...doc, item_id: item.id };
		await ada.call("comments.create", { ...at, text: "Start here." });
		expect(await threads(ada, at)).toHaveLength(1);
		expect((await ada.call("docs.get", at)).revision).toBe(0);
	});

	it("refuses a call over a limit", async () => {
		const { thread } = await create({ text: "First." });
		const author = JSON.stringify(thread.comments[0]?.author);
		const fill = (statement: string) =>
			runInDurableObject(stub(), (_instance, state) => {
				state.storage.sql.exec(statement);
			});
		const numbers = (count: number) =>
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;
		const at = { ...doc, thread_id: thread.id };
		await fill(`${numbers(COMMENT_LIMITS.comments - 1)}
			INSERT INTO comments (id, thread_id, author, author_id, text, mentions, created_at)
			SELECT 'cmt_' || i, '${thread.id}', '${author}', 'x', 'x', '[]', 0 FROM n`);
		expect(await codeOf(ada.call("comments.reply", { ...at, text: "Too many." }))).toBe("invalid");

		await share(bot, "commenter");
		await fill(`${numbers(COMMENT_LIMITS.agentOpenThreads)}
			INSERT INTO comment_threads (id, state, starter, quote_chars, created_at)
			SELECT 'cth_' || i, 'open', '${bot.id}', 0, 0 FROM n`);
		expect(await codeOf(create({ text: "Too many." }, bot))).toBe("invalid");
		// The limit of an agent is not a limit of a person, and a resolved thread does not count.
		await create({ text: "Fine." });
		await fill("UPDATE comment_threads SET state = 'resolved' WHERE id = 'cth_1'");
		const { thread: old } = await create({ text: "Fine." }, bot);
		// An agent cannot pass its limit with a thread that it opens again. A person can open the thread.
		const again = { ...doc, thread_id: old.id, state: "open" as const };
		await bot.call("comments.set_state", { ...again, state: "resolved" });
		await create({ text: "Fine." }, bot);
		expect(await codeOf(bot.call("comments.set_state", again))).toBe("invalid");
		expect((await ada.call("comments.set_state", again)).thread.state).toBe("open");

		// The limit of threads stops a new thread, and not a longer text of a comment that exists.
		await fill(`${numbers(COMMENT_LIMITS.threads)}
			INSERT OR IGNORE INTO comment_threads (id, state, starter, quote_chars, created_at)
			SELECT 'cth_' || i, 'open', 'x', 0, 0 FROM n`);
		expect(await codeOf(create({ text: "Too many." }))).toBe("invalid");
		const own = { ...at, comment_id: thread.comments[0]?.id ?? "" };
		await ada.call("comments.update", { ...own, text: "First, and longer." });

		await ada.call("comments.update", { ...own, text: "a".repeat(500) });
		// The 99 other comments fill the doc up to its size limit, with less than 500 bytes left.
		const half = Math.floor(COMMENT_LIMITS.docBytes / (COMMENT_LIMITS.comments - 1) / 2) - 4;
		await fill(`UPDATE comments SET text = hex(zeroblob(${half})) WHERE author_id = 'x'`);
		// The size counts the change of a text, not the full new text.
		await ada.call("comments.update", { ...own, text: "b".repeat(501) });
		const long = "b".repeat(COMMENT_LIMITS.textChars);
		expect(await codeOf(ada.call("comments.update", { ...own, text: long }))).toBe("invalid");
	});
});

describe("who can use the threads", () => {
	it("gives a viewer, a stranger and the public no thread and no frame", async () => {
		await create({ text: "For the team." });
		expect(await codeOf(eve.call("comments.list", doc))).toBe("not_found");
		await share(eve, "viewer");
		expect(await codeOf(eve.call("comments.list", doc))).toBe("forbidden");
		expect(await codeOf(create({ text: "Hello." }, eve))).toBe("forbidden");
		const viewer = await open(eve);
		const editor = await open(ada);
		await create({ text: "More." });
		await editor.until("comments");
		await editor.type(0, " x").flush();
		// The first frame that the viewer gets after the comment is the change of the text.
		const kinds: string[] = [];
		while (!kinds.includes("steps")) {
			const frame = await viewer.next();
			kinds.push("closed" in frame ? "closed" : frame.type);
		}
		expect(kinds).not.toContain("comments");
		const res = await request(`/api/v1/documents/${doc.item_id}/comments?space_id=${ada.id}`);
		expect(res.status).toBe(401);
	});

	it("lets a commenter, an agent with a grant and an agent of a shared drive comment", async () => {
		await share(eve, "commenter");
		await share(bot, "commenter");
		await create({ text: "By a person." }, eve);
		await create({ text: "By an agent.", find: "budget" }, bot);
		expect((await threads(bot)).map((thread) => thread.comments[0]?.author.kind)).toEqual(["human", "agent"]);

		const drive = await team(bot);
		const { item } = await ada.call("docs.create", { space_id: drive.id, name: "Shared", markdown: "Text." });
		const at = { space_id: drive.id, item_id: item.id };
		await bot.call("comments.create", { ...at, text: "By a member.", find: "Text" });
		expect(await threads(ada, at)).toHaveLength(1);
	});

	it("follows the scopes of a token", async () => {
		await create({ text: "First." });
		const call = async (key: string, method: string, body?: unknown) =>
			(
				await request(`/api/v1/documents/${doc.item_id}/comments${method === "GET" ? `?space_id=${ada.id}` : ""}`, {
					method,
					headers: { ...bearer(key), "content-type": "application/json" },
					...(body ? { body: JSON.stringify(body) } : {}),
				})
			).status;
		const reader = await token(ada, "drive.read");
		expect(await call(reader, "GET")).toBe(200);
		expect(await call(reader, "POST", { space_id: ada.id, text: "No." })).toBe(403);
		const commenter = await token(ada, "drive.read", "drive.comment");
		expect(await call(commenter, "POST", { space_id: ada.id, text: "Yes." })).toBe(200);
		expect(await call(await token(ada, "mail.read"), "GET")).toBe(403);
	});

	it("stops the reads at once when a commenter becomes a viewer", async () => {
		await share(eve, "commenter");
		const page = await open(eve);
		expect(await threads(eve)).toEqual([]);
		await share(eve, "viewer");
		expect(await page.until("role")).toMatchObject({ role: "viewer" });
		expect(await codeOf(threads(eve))).toBe("forbidden");
	});

	it("shows no thread of a doc in the trash", async () => {
		await create({ text: "First." });
		await ada.call("drive.trash_items", { item_ids: [doc.item_id] });
		expect(await codeOf(threads())).toBe("invalid");
		await ada.call("drive.restore_items", { item_ids: [doc.item_id] });
		expect(await threads()).toHaveLength(1);
	});
});

describe("the notifications of a comment", () => {
	it("reach a mentioned person one time, and name who cannot read the threads", async () => {
		await share(eve, "commenter");
		const { thread, comment_id, without_access } = await create({
			text: "Look, @eve and @bot and @here.",
			find: "budget",
		});
		expect(thread.comments[0]?.mentions).toEqual([
			{ principal_id: eve.id, label: "eve" },
			{ principal_id: bot.id, label: "bot" },
		]);
		expect(without_access.map((actor) => actor.principal_id)).toEqual([bot.id]);
		const waiting = await sql<{ principal_id: string }>("SELECT * FROM comment_outbox");
		expect(waiting.map((row) => row.principal_id)).toEqual([eve.id]);
		await sendNotices();
		// The object can send a notification again when it does not know that it arrived.
		await runInDurableObject(stub(), (_instance, state) => {
			const row = waiting[0] as Record<string, SqlStorageValue>;
			const names = Object.keys(row);
			state.storage.sql.exec(
				`INSERT INTO comment_outbox (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
				...Object.values(row),
			);
		});
		await sendNotices();
		expect(await feed(eve)).toMatchObject({
			unread: 1,
			items: [
				{
					actor: { principal_id: ada.id },
					document: { ...doc, name: "Plan" },
					thread_id: thread.id,
					comment_id,
					reason: "mention",
					untrusted: true,
				},
			],
		});
		expect((await feed(bot)).items).toEqual([]);
		// A Chat client from before the feed does not know the kind.
		expect((await eve.call("chat.list_activity", {})).items).toEqual([]);

		// A new text tells only the persons that the old text did not mention.
		await share(bot, "commenter");
		const at = { ...doc, thread_id: thread.id, comment_id };
		await ada.call("comments.update", { ...at, text: "@eve @bot @owner" });
		await sendNotices();
		expect((await feed(eve)).items).toHaveLength(1);
		expect((await feed(bot)).items).toEqual([]);
		expect((await feed(owner)).items).toEqual([]);
	});

	it("reach the owner for a new thread, and those who wrote in it for a reply", async () => {
		await share(eve, "commenter");
		await share(bot, "commenter");
		const { thread } = await create({ text: "New." }, eve);
		await sendNotices();
		expect((await feed(ada)).items.map((item) => item.reason)).toEqual(["comment"]);
		expect((await feed(eve)).items).toEqual([]);
		await ada.call("comments.reply", { ...doc, thread_id: thread.id, text: "A reply." });
		await bot.call("comments.reply", { ...doc, thread_id: thread.id, text: "For @ada." });
		await sendNotices();
		expect((await feed(eve)).items.map((item) => item.reason)).toEqual(["reply", "reply"]);
		expect((await feed(ada)).items.map((item) => item.reason)).toEqual(["mention", "comment"]);
		expect((await feed(bot)).items).toEqual([]);
	});

	it("do not show for a doc in the trash, and come back with it", async () => {
		await share(eve, "commenter");
		await create({ text: "@eve" });
		await sendNotices();
		await ada.call("drive.trash_items", { item_ids: [doc.item_id] });
		expect(await feed(eve)).toEqual({ items: [], unread: 0 });
		await ada.call("drive.restore_items", { item_ids: [doc.item_id] });
		expect((await feed(eve)).items).toHaveLength(1);
	});

	it("go away with the comment and with the access", async () => {
		await share(eve, "commenter");
		const { thread } = await create({ text: "@eve" });
		const { comment_id } = await ada.call("comments.reply", { ...doc, thread_id: thread.id, text: "@eve again" });
		await sendNotices();
		expect((await feed(eve)).unread).toBe(2);
		await ada.call("comments.delete", { ...doc, thread_id: thread.id, comment_id });
		expect(await feed(eve)).toMatchObject({ unread: 1, items: [{ comment_id: thread.comments[0]?.id }] });
		await share(eve, "viewer");
		expect(await feed(eve)).toEqual({ items: [], unread: 0 });
		// The feed deleted the item, so a new role does not bring it back.
		await share(eve, "commenter");
		expect((await feed(eve)).items).toEqual([]);
	});

	it("follow a doc to a different drive", async () => {
		const drive = await team(eve);
		await share(eve, "commenter");
		await create({ text: "@eve", find: "budget" });
		await sendNotices();
		await ada.call("drive.move_to_drive", { item_ids: [doc.item_id], target_space_id: drive.id });
		await runMoves(ada.id);
		const moved = { space_id: drive.id, item_id: doc.item_id };
		expect((await feed(eve)).items).toMatchObject([{ document: moved }]);
		expect(await threads(eve, moved)).toHaveLength(1);
		// A search with no end keeps the item: the doc can be in a drive that the search did not ask.
		const setTarget = (target: string) =>
			runInDurableObject(env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(ada.id)), (_instance, state) => {
				state.storage.sql.exec("UPDATE moved SET target = ? WHERE item_id = ?", target, doc.item_id);
			});
		await setTarget(ada.id);
		expect((await feed(eve)).items).toEqual([]);
		await setTarget(drive.id);
		expect((await feed(eve)).items).toHaveLength(1);
		// The first drive can go away after the move.
		const next = await team(eve);
		await ada.call("drive.move_to_drive", { space_id: drive.id, item_ids: [doc.item_id], target_space_id: next.id });
		await runMoves(drive.id);
		await owner.call("drive.delete_shared_drive", { drive_id: drive.id });
		expect((await feed(eve)).items).toMatchObject([{ document: { ...moved, space_id: next.id } }]);
	});

	it("tell the events socket that its count can have a comment that is gone", async () => {
		await share(eve, "commenter");
		const socket = readSocket(
			await request(EVENTS_SOCKET_PATH, { headers: { upgrade: "websocket", ...bearer(eve.key) } }),
		);
		const counts = async () => {
			for (;;) {
				const event = (await socket.next()) as { type?: string };
				if (event.type === "notifications.changed") return event;
			}
		};
		const { thread } = await create({ text: "@eve" });
		await sendNotices();
		expect(await counts()).toMatchObject({ unread_count: 1, recount: true });
		// The feed of Eve does not know about the delete before its next read.
		await ada.call("comments.delete", { ...doc, thread_id: thread.id });
		expect(await feed(eve)).toEqual({ items: [], unread: 0 });
		expect(await counts()).toEqual({ type: "notifications.changed", unread_count: 0, decision_count: 0 });
	});

	it("follow the scopes of the credential", async () => {
		await share(eve, "commenter");
		await create({ text: "@eve" });
		await sendNotices();
		const { items } = await feed(eve);
		const call = async (key: string, method: string, path: string, body?: unknown) => {
			const res = await request(path, {
				method,
				headers: { ...bearer(key), "content-type": "application/json" },
				...(body ? { body: JSON.stringify(body) } : {}),
			});
			return (await res.json()) as { items?: unknown[]; unread_count?: number };
		};
		const list = "/api/v1/notifications";
		expect(await call(await token(eve, "chat.read"), "GET", list)).toMatchObject({ items: [], unread_count: 0 });
		const key = await token(eve, "drive.read", "drive.comment");
		expect(await call(key, "GET", list)).toMatchObject({ unread_count: 1 });
		await call(key, "POST", `${list}/read`, { notification_id: items[0]?.id });
		expect((await feed(eve)).unread).toBe(0);
	});
});
