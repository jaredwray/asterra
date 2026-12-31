import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	DOC_SOCKET_CLOSE,
	DOC_SOCKET_LIMITS,
	docSocketPath,
	type GeneralRole,
	type InputOf,
	type Scope,
} from "@asterra/contracts";
import { docSchema } from "@asterra/contracts/doc-model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_LIMITS } from "../src/collab/log.ts";
import { DocClient } from "./doc-client.ts";
import {
	type Actor,
	base64,
	bearer,
	breakR2,
	callTool,
	codeOf,
	createActor,
	ORIGIN,
	PASSWORD,
	readSocket,
	request,
	runMoves,
	seedOrg,
	signIn,
	upgradeDocSocket,
} from "./helpers.ts";

let owner: Actor;
let ada: Actor;
let bot: Actor;
let eve: Actor;
let doc: { space_id: string; item_id: string };

/** The time of the test. The runtime starts the alarms at real times. */
const MINUTE = 60_000;

const person = (name: string) =>
	createActor(owner, {
		kind: "human",
		display_name: name,
		address: `${name.toLowerCase()}@dock.test`,
		password: PASSWORD,
	});

const stub = () => env.DOCUMENT.get(env.DOCUMENT.idFromName(doc.item_id));
const rows = (query: string) =>
	runInDurableObject(stub(), (_instance, state) => state.storage.sql.exec(query).toArray());
const markdown = async (actor = ada, at = doc) => (await actor.call("docs.get", at)).markdown;
const open = (actor: Actor, from?: DocClient, at = doc) => DocClient.open(at, bearer(actor.key), from);
const share = (actor: Actor, role: GeneralRole, itemId = doc.item_id) =>
	ada.call("drive.share_item", { item_id: itemId, principal_id: actor.id, role });

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	eve = await person("Eve");
	const { item } = await ada.call("docs.create", { name: "Plan", markdown: "One.\n\nTwo.\n\nThree.\n" });
	doc = { space_id: ada.id, item_id: item.id };
	await share(eve, "editor");
	await share(bot, "editor");
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("live edits of a doc", () => {
	it("brings two editors and a call of an operation to the same text", async () => {
		const mine = await open(ada);
		const other = await open(eve);
		expect(mine.hello).toMatchObject({ role: "editor", batches: null, revision: other.version });

		// Both type at the same time, on the same revision. The server moves the second batch over the first one.
		mine.type(0, " By Ada.").send();
		other.type(0, " By Eve.").type(2, " Also by Eve.").send();
		await Promise.all([mine.until("ack"), other.until("ack")]);
		// An operation gets the newest text at once, and its change goes to the open editors.
		const seen = await bot.call("docs.get", doc);
		expect(seen.markdown).toContain("By Ada.");
		expect(seen.markdown).toContain("Also by Eve.");
		const written = await bot.call("docs.update", {
			...doc,
			markdown: seen.markdown.replace("Two.", "Two, by the agent."),
			base_revision: seen.revision,
		});
		await Promise.all([mine.reach(written.revision), other.reach(written.revision)]);
		expect(mine.doc.eq(other.doc)).toBe(true);
		expect(mine.text).toContain("Two, by the agent.");
		expect(await markdown()).toBe((await bot.call("docs.get", doc)).markdown);
		expect(await markdown()).toBe(`${mine.text.split("\n").filter(Boolean).join("\n\n")}\n`);
	});

	it("gives each change its author and its client, and no client id to a change of an operation", async () => {
		const mine = await open(ada);
		const other = await open(eve);
		await other.type(0, " By Eve.").flush();
		expect(await mine.until("steps")).toMatchObject({
			client_id: other.hello.client_id,
			author: { principal_id: eve.id, kind: "human", display_name: "Eve" },
		});
		await bot.call("docs.update", { ...doc, markdown: "By the agent." });
		expect(await mine.until("steps")).toMatchObject({ client_id: null, author: { principal_id: bot.id } });
	});

	it("keeps the changes when the object stops before it writes the content", async () => {
		const mine = await open(ada);
		await mine.type(0, " First.").flush();
		await mine.type(1, " Second.").flush();
		// The content of the second change is only in the log.
		expect(JSON.stringify(await rows("SELECT content FROM document"))).not.toContain("Second.");
		await evictDurableObject(stub());
		expect(await markdown()).toBe("One. First.\n\nTwo. Second.\n\nThree.\n");
		// The sockets stay open while the object sleeps.
		await mine.type(2, " Third.").flush();
		await runDurableObjectAlarm(stub());
		expect(JSON.stringify(await rows("SELECT content FROM document"))).toContain("Third.");
		await vi.waitFor(async () => {
			await runDurableObjectAlarm(stub());
			const { items } = await ada.call("drive.list_items", { view: "search", query: "Second" });
			expect(items.map((item) => item.id)).toEqual([doc.item_id]);
		});
	});

	it("sends each change to all editors when many type at the same places", async () => {
		// A small generator with a fixed seed, so a failure comes back.
		let seed = 20261227;
		const random = (limit: number) => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
			return Math.floor((seed / 2 ** 32) * limit);
		};
		vi.useFakeTimers({ toFake: ["Date"] });
		const clients = await Promise.all([ada, eve, bot, ada, eve].map((actor) => open(actor)));
		for (let round = 0; round < 40; round++) {
			vi.setSystemTime(Date.now() + 1000);
			for (const client of clients) {
				if (random(3) === 0) continue;
				client.edit((tr) => {
					const place = tr.doc.resolve(random(tr.doc.content.size + 1));
					const action = random(5);
					if (action === 0 && place.parent.inlineContent) {
						const end = Math.min(place.end(), place.pos + 6);
						if (end > place.pos) tr.delete(place.pos, end);
					} else if (action === 1 && place.parent.inlineContent && place.depth === 1) {
						tr.split(place.pos);
					} else if (action === 2 && tr.doc.childCount > 2) {
						const block = tr.doc.resolve(tr.doc.resolve(place.pos).posAtIndex(place.index(0), 0));
						tr.delete(block.pos, block.pos + (block.nodeAfter?.nodeSize ?? 0));
					} else if (action === 3) {
						tr.addMark(place.pos, Math.min(tr.doc.content.size, place.pos + 9), docSchema.marks.strong.create());
					} else if (place.parent.inlineContent) {
						tr.insert(place.pos, docSchema.text(String.fromCharCode(97 + random(26)).repeat(3)));
					}
				});
				if (random(4) > 0) client.send();
			}
			// Some clients read, and the others stay behind.
			const reads = clients.filter(() => random(2) === 0);
			if (round % 8 === 7) await Promise.all(clients.map((client) => client.flush()));
			else for (const client of reads) if (client.isWaiting) await client.until("ack");
		}
		for (const client of clients) await client.flush();
		const { revision, content } = await ada.call("docs.get", doc);
		for (const client of clients) {
			await client.reach(revision);
			expect(client.content).toEqual(content);
		}
		await evictDurableObject(stub());
		expect((await ada.call("docs.get", doc)).content).toEqual(content);
	});
});

describe("a new connection", () => {
	it("adds the text of a batch one time when its answer did not arrive", async () => {
		const mine = await open(ada);
		const other = await open(eve);
		mine.type(0, " Once.").send();
		await other.until("steps");
		// The answer is on its way, and the client never reads it.
		mine.reader.socket.close(1000);
		mine.type(1, " Later.");
		const again = await open(ada, mine);
		expect(again.hello).toMatchObject({ content: null, client_id: mine.hello.client_id });
		await again.flush();
		expect(await markdown()).toBe("One. Once.\n\nTwo. Later.\n\nThree.\n");
	});

	it("gives a client the full content when the log does not have its revision, or when the id is of a different person", async () => {
		const mine = await open(ada);
		await (await open(eve)).type(0, " By Eve.").flush();
		mine.reader.socket.close(1000);
		// The resume id of Ada does not work for Eve.
		const thief = await DocClient.open(doc, bearer(eve.key), mine);
		expect(thief.hello).toMatchObject({ batches: null });
		expect(thief.hello.client_id).not.toBe(mine.hello.client_id);

		await runDurableObjectAlarm(stub());
		await runInDurableObject(stub(), (_instance, state) => {
			state.storage.sql.exec("UPDATE changes SET at = at - ?", LOG_LIMITS.keepMs);
			state.storage.sql.exec("UPDATE checkpoints SET at = at - ?", LOG_LIMITS.keepMs);
		});
		await runDurableObjectAlarm(stub());
		const again = await open(ada, mine);
		expect(again.hello).toMatchObject({ batches: null, client_id: mine.hello.client_id });
		expect(again.text).toContain("By Eve.");
	});

	it("shows no deleted text to a person who gets access after the delete", async () => {
		const secret = await ada.call("docs.update", { ...doc, markdown: "The secret.\n\nTwo.\n" });
		await ada.call("docs.update", { ...doc, markdown: "Two.\n" });
		const nora = await person("Nora");
		await share(nora, "editor");
		const late = await open(nora);
		const { hello } = late;
		late.reader.socket.close(1000);
		// The log has the revision with the secret, and the client asks for the changes after it.
		late.version = secret.revision;
		const again = await open(nora, late);
		expect(again.hello.batches).toBeNull();
		expect(JSON.stringify(again.hello)).not.toContain("secret");
		// A batch on that revision tells nothing also.
		again.raw({
			type: "steps",
			client_id: hello.client_id,
			base_revision: secret.revision,
			steps: [{ stepType: "replace", from: 1, to: 11 }],
		});
		expect(await again.until("refused")).toMatchObject({ code: "invalid" });
	});

	it("shows no deleted text to an editor who lost the access and got it again with no socket", async () => {
		const mine = await open(eve);
		mine.reader.socket.close(1000);
		await ada.call("drive.unshare_item", { item_id: doc.item_id, principal_id: eve.id });
		await ada.call("docs.update", { ...doc, markdown: "The secret.\n\nTwo.\n" });
		await ada.call("docs.update", { ...doc, markdown: "Two.\n" });
		await share(eve, "editor");
		const again = await open(eve, mine);
		expect(again.hello.batches).toBeNull();
		expect(JSON.stringify(again.hello)).not.toContain("secret");
	});

	it("forgets the client of a doc that nobody wrote, and its alarm stops", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { item } = await ada.call("docs.create", { name: "Empty" });
		doc = { space_id: ada.id, item_id: item.id };
		(await open(ada)).reader.socket.close(1000);
		vi.setSystemTime(Date.now() + 25 * 60 * MINUTE);
		await runDurableObjectAlarm(stub());
		expect(await rows("SELECT * FROM clients")).toEqual([]);
		expect(await runInDurableObject(stub(), (_instance, state) => state.storage.getAlarm())).toBeNull();
	});

	it("closes the old socket of a client that saves with docs.update, so a late batch cannot arrive", async () => {
		const mine = await open(ada);
		mine.type(0, " Once.");
		const saved = await ada.call("docs.update", {
			...doc,
			content: mine.content,
			base_revision: mine.version,
			on_conflict: "merge",
			client_id: mine.hello.client_id,
		});
		expect(await mine.closed()).toBe(DOC_SOCKET_CLOSE.reconnect);
		expect(await markdown()).toBe("One. Once.\n\nTwo.\n\nThree.\n");
		expect((await ada.call("docs.get", doc)).revision).toBe(saved.revision);
		// The client id of a different person closes nothing.
		const other = await open(eve);
		await ada.call("docs.update", { ...doc, markdown: "New.\n", client_id: other.hello.client_id });
		await other.until("steps");
		await other.type(0, " By Eve.").flush();
	});

	it("sends no change from before its first hello, also when the change waits for a check", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const mine = await open(ada);
		const nora = await person("Nora");
		await share(nora, "editor");
		vi.setSystemTime(Date.now() + MINUTE);
		// The next check of the access takes a long time, so the frames wait.
		const check = Promise.withResolvers<void>();
		await runInDurableObject(stub(), (instance) => {
			const { sockets } = instance as unknown as { sockets: { recheck(): Promise<void> } };
			vi.spyOn(sockets, "recheck").mockImplementationOnce(() => check.promise);
		});
		await ada.call("docs.update", { ...doc, markdown: "The secret.\n\nTwo.\n" });
		await ada.call("docs.update", { ...doc, markdown: "Two.\n" });
		const late = await open(nora);
		await runInDurableObject(stub(), () => check.resolve());
		await mine.reach(late.hello.revision);
		await mine.type(0, " By Ada.").flush();
		// The client of the test throws for a batch from before its revision.
		await late.until("steps");
		expect(late.text).toBe("Two. By Ada.");
	});

	it("replaces the older socket of the same client, and the oldest one over the limit of a person", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const mine = await open(ada);
		const again = await open(ada, mine);
		expect(await mine.closed()).toBe(DOC_SOCKET_CLOSE.replaced);
		for (let index = 0; index < DOC_SOCKET_LIMITS.socketsPerPrincipal; index++) {
			vi.setSystemTime(Date.now() + 1000);
			await open(ada);
		}
		expect(await again.closed()).toBe(DOC_SOCKET_CLOSE.replaced);
	});
});

describe("a batch that the server does not take", () => {
	const block = (value: unknown) => ({
		stepType: "replace",
		from: 0,
		to: 0,
		slice: { content: [value] },
	});
	const text = (value: string) => ({ type: "text", text: value });
	const cases: [string, unknown[], string][] = [
		[
			"a type of step that the editor does not make",
			[{ stepType: "attr", pos: 0, attr: "level", value: 1 }],
			"invalid",
		],
		["a place that the doc does not have", [{ stepType: "replace", from: 900, to: 901 }], "invalid"],
		["a block that the schema does not have", [block({ type: "script", content: [text("x")] })], "invalid"],
		[
			"a link that a doc cannot hold",
			[
				block({
					type: "paragraph",
					content: [{ ...text("x"), marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }],
				}),
			],
			"invalid",
		],
		[
			"a value that a heading cannot have",
			[block({ type: "heading", attrs: { level: 99 }, content: [text("x")] })],
			"invalid",
		],
		[
			"an image that the doc does not hold",
			[
				block({
					type: "paragraph",
					content: [{ type: "image", attrs: { id: "att_01JD0000000000000000000000", alt: "", width: 200 } }],
				}),
			],
			"invalid",
		],
	];
	it.each(cases)("has %s", async (_name, steps, code) => {
		const mine = await open(ada);
		const other = await open(eve);
		const before = await ada.call("docs.get", doc);
		mine.raw({ type: "steps", client_id: mine.hello.client_id, base_revision: mine.version, steps });
		expect(await mine.until("refused")).toMatchObject({ code });
		expect((await ada.call("docs.get", doc)).revision).toBe(before.revision);
		// The socket stays open, and the next good batch works.
		await mine.type(0, " Good.").flush();
		expect((await other.until("steps")).base_revision).toBe(before.revision);
	});

	it("has the id of a different client, a revision that the doc does not have, or too many bytes", async () => {
		const mine = await open(ada);
		const other = await open(eve);
		const before = await ada.call("docs.get", doc);
		const steps = [{ stepType: "replace", from: 1, to: 1, slice: { content: [text("x")] } }];
		const base = { type: "steps", client_id: mine.hello.client_id, base_revision: mine.version, steps };
		for (const [frame, code] of [
			[{ ...base, client_id: other.hello.client_id }, "invalid"],
			[{ ...base, base_revision: mine.version + 5 }, "invalid"],
			[{ ...base, extra: true }, "invalid"],
			["not json", "invalid"],
			["x".repeat(DOC_SOCKET_LIMITS.frameChars + 1), "payload_too_large"],
			[{ ...base, steps: [{ ...steps[0], slice: { content: [text("x".repeat(1024 * 1024))] } }] }, "payload_too_large"],
		] as const) {
			mine.raw(frame);
			expect(await mine.until("refused")).toMatchObject({ code });
		}
		expect(await ada.call("docs.get", doc)).toMatchObject({ revision: before.revision, markdown: before.markdown });
	});

	it("comes too fast after the first ones", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const mine = await open(ada);
		for (let index = 0; index < DOC_SOCKET_LIMITS.batchBurst; index++) await mine.type(0, "x").flush();
		mine.type(0, "y").send();
		expect(await mine.until("refused")).toMatchObject({ code: "rate_limited" });
		vi.setSystemTime(Date.now() + DOC_SOCKET_LIMITS.batchIntervalMs);
		await mine.flush();
		expect(await markdown()).toContain(`${"x".repeat(DOC_SOCKET_LIMITS.batchBurst)}y`);
	});
});

describe("the access of a socket", () => {
	const status = async (headers: Record<string, string>, at = doc) => (await upgradeDocSocket(at, headers)).status;

	it("needs what docs.get needs, for each kind of caller", async () => {
		const cookie = await signIn(ada.address);
		expect(await status({ cookie, origin: ORIGIN })).toBe(101);
		// A browser sends the cookie on a WebSocket request from each site.
		expect(await status({ cookie })).toBe(403);
		expect(await status({ cookie, origin: "https://evil.example" })).toBe(403);
		expect(await status({})).toBe(401);
		expect(await status(bearer(bot.key))).toBe(101);
		const nora = await person("Nora");
		expect(await status(bearer(nora.key))).toBe(404);
		expect(await status(bearer(ada.key), { ...doc, item_id: "itm_01JD0000000000000000000000" })).toBe(404);
		expect(await status(bearer(ada.key), { ...doc, item_id: "not-an-item" })).toBe(404);
		expect((await request(docSocketPath(doc.space_id, doc.item_id), { headers: bearer(ada.key) })).status).toBe(400);
		// A folder has no content, so it has no socket.
		const { item } = await ada.call("drive.create_folder", { name: "Team" });
		expect(await status(bearer(ada.key), { ...doc, item_id: item.id })).not.toBe(101);

		const { service_account } = await owner
			.call("directory.create_service_account", {
				display_name: "CI",
				address: "ci@dock.test",
			})
			.then((created) => ({ service_account: created.principal }));
		const { api_key } = await owner.call("account.create_api_key", {
			label: "ci",
			principal_id: service_account.id,
		} as InputOf<"account.create_api_key">);
		expect(await status(bearer(api_key.secret))).toBe(404);
		await ada.call("drive.share_item", { item_id: doc.item_id, principal_id: service_account.id, role: "editor" });
		const service = await DocClient.open(doc, bearer(api_key.secret));
		await service.type(0, " By the service.").flush();
		expect(await markdown()).toContain("By the service.");
	});

	it("follows the scopes of a token: no socket without drive.read, and no change without drive.write", async () => {
		const token = async (...scopes: InputOf<"account.create_api_key">["scopes"] & string[]) =>
			(await ada.call("account.create_api_key", { label: "part", scopes })).api_key.secret;
		expect(await status(bearer(await token("mail.read")))).toBe(403);
		const reader = await DocClient.open(doc, bearer(await token("drive.read")));
		expect(reader.hello.role).toBe("viewer");
		reader.type(0, " No.").send();
		expect(await reader.until("refused")).toMatchObject({ code: "forbidden" });
		const commenter = await DocClient.open(doc, bearer(await token("drive.read", "drive.comment")));
		expect(commenter.hello.role).toBe("commenter");
		commenter.type(0, " No.").send();
		expect(await commenter.until("refused")).toMatchObject({ code: "forbidden" });
		const writer = await DocClient.open(doc, bearer(await token("drive.read", "drive.write")));
		await writer.type(0, " Yes.").flush();
		expect(await markdown()).toBe("One. Yes.\n\nTwo.\n\nThree.\n");
	});

	it("ends when the owner removes an editor, on the doc and on a folder above it", async () => {
		const mine = await open(ada);
		const other = await open(eve);
		await ada.call("drive.unshare_item", { item_id: doc.item_id, principal_id: eve.id });
		expect(await other.closed()).toBe(DOC_SOCKET_CLOSE.ended);
		expect(await status(bearer(eve.key))).toBe(404);

		const folder = (await ada.call("drive.create_folder", { name: "Team" })).item;
		await share(eve, "editor", folder.id);
		await ada.call("drive.move_items", { item_ids: [doc.item_id], parent_id: folder.id });
		// A new access starts with the content of that time.
		const back = await open(eve, other);
		expect(back.hello.batches).toBeNull();
		await ada.call("drive.unshare_item", { item_id: folder.id, principal_id: eve.id });
		// The answer of the operation comes after the close, so Eve cannot send one more change.
		expect(back.reader.socket.readyState).not.toBe(WebSocket.OPEN);
		expect(await back.closed()).toBe(DOC_SOCKET_CLOSE.ended);
		await mine.type(0, " Mine.").flush();
		expect(await markdown()).toBe("One. Mine.\n\nTwo.\n\nThree.\n");
	});

	it("does not send a change to a removed editor also when no message of the drive arrives", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const mine = await open(ada);
		const other = await open(eve);
		// The drive forgets that the doc is open, so only the check of the object finds the change.
		await runInDurableObject(env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(ada.id)), (_instance, state) => {
			state.storage.sql.exec("DELETE FROM live_documents");
		});
		await ada.call("drive.unshare_item", { item_id: doc.item_id, principal_id: eve.id });
		vi.setSystemTime(Date.now() + MINUTE);
		await mine.type(0, " Private.").flush();
		const frames: unknown[] = [];
		for (;;) {
			const frame = await other.next();
			if ("closed" in frame) break;
			frames.push(frame.type);
		}
		expect(frames).not.toContain("steps");
	});

	it("closes a socket when the check after a change of the access fails", async () => {
		const mine = await open(eve);
		vi.spyOn(env.DIRECTORY, "prepare").mockImplementation(() => {
			throw new Error("the directory is not available");
		});
		await runInDurableObject(stub(), (instance) =>
			(instance as unknown as { accessChanged(): unknown }).accessChanged(),
		);
		vi.restoreAllMocks();
		expect(await mine.closed()).toBe(DOC_SOCKET_CLOSE.reconnect);
	});

	it.each(["a grant", "a membership"])("refuses a change of an agent that is a commenter with %s", async (how) => {
		await share(bot, "commenter");
		if (how === "a membership") {
			const { shared_drive } = await owner.call("drive.create_shared_drive", {
				name: "Design",
				members: [
					{ principal_id: ada.id, role: "manager" },
					{ principal_id: bot.id, role: "commenter" },
				],
			});
			const { item } = await ada.call("docs.create", { name: "Plan", markdown: "One.\n", space_id: shared_drive.id });
			doc = { space_id: shared_drive.id, item_id: item.id };
		}
		const before = await markdown();
		const agent = await open(bot);
		expect(agent.hello.role).toBe("commenter");
		agent.type(0, " No.").send();
		expect(await agent.until("refused")).toMatchObject({ code: "forbidden" });
		expect(await markdown()).toBe(before);
	});

	it.each(["viewer", "commenter"] as const)("keeps the page of an editor that becomes a %s", async (role) => {
		const mine = await open(ada);
		const other = await open(eve);
		await share(eve, role);
		expect(await other.until("role")).toMatchObject({ role });
		other.type(0, " No.").send();
		expect(await other.until("refused")).toMatchObject({ code: "forbidden" });
		await mine.type(1, " Mine.").flush();
		expect((await other.until("steps")).client_id).toBe(mine.hello.client_id);
	});

	it("refuses changes in the trash, and ends when the doc is deleted", async () => {
		const mine = await open(ada);
		await ada.call("drive.trash_items", { item_ids: [doc.item_id] });
		expect(await mine.until("role")).toMatchObject({ role: "viewer" });
		await ada.call("drive.restore_items", { item_ids: [doc.item_id] });
		expect(await mine.until("role")).toMatchObject({ role: "editor" });
		await ada.call("drive.trash_items", { item_ids: [doc.item_id] });
		await ada.call("drive.delete_items", { item_ids: [doc.item_id] });
		expect(await mine.closed()).toBe(DOC_SOCKET_CLOSE.ended);
	});

	it("lets no agent change a doc that becomes public, and a person can still change it", async () => {
		const mine = await open(ada);
		const agent = await open(bot);
		await ada.call("drive.set_general_access", { item_id: doc.item_id, audience: "public" });
		// A comment does not change the content that the public page shows, so the agent can still comment.
		expect(await agent.until("role")).toMatchObject({ role: "commenter" });
		agent.type(0, " By the agent.").send();
		expect(await agent.until("refused")).toMatchObject({ code: "forbidden" });
		await mine.type(0, " By Ada.").flush();
		expect(await markdown()).toBe("One. By Ada.\n\nTwo.\n\nThree.\n");
	});

	it("ends when the credential stops, and asks for a new socket after an hour", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { api_key } = await ada.call("account.create_api_key", { label: "x", scopes: ["drive.read", "drive.write"] });
		const mine = await DocClient.open(doc, bearer(api_key.secret));
		await ada.call("account.revoke_api_key", { key_id: api_key.id } as InputOf<"account.revoke_api_key">);
		vi.setSystemTime(Date.now() + MINUTE);
		mine.type(0, " No.").send();
		expect(await mine.closed()).toBe(DOC_SOCKET_CLOSE.ended);
		const other = await open(eve);
		vi.setSystemTime(Date.now() + 60 * MINUTE);
		other.type(0, " No.").send();
		expect(await other.closed()).toBe(DOC_SOCKET_CLOSE.reconnect);
		expect(await markdown()).toBe("One.\n\nTwo.\n\nThree.\n");
	});
});

describe("a move to a shared drive", () => {
	let driveId: string;
	let folderId: string;

	/** Starts a move that waits, because R2 does not copy the bytes of a file in the same folder. */
	const startMove = async () => {
		const repair = await breakR2(ada.id);
		const moved = await ada.call("drive.move_to_drive", { item_ids: [folderId], target_space_id: driveId });
		expect(moved.status).toBe("moving");
		return repair;
	};

	beforeEach(async () => {
		driveId = (
			await owner.call("drive.create_shared_drive", {
				name: "Design",
				members: [
					{ principal_id: ada.id, role: "manager" },
					{ principal_id: owner.id, role: "manager" },
				],
			})
		).shared_drive.id;
		folderId = (await ada.call("drive.create_folder", { name: "Team" })).item.id;
		await ada.call("drive.move_items", { item_ids: [doc.item_id], parent_id: folderId });
		await ada.call("drive.upload_file", { name: "a.txt", content_base64: base64("bytes"), parent_id: folderId });
	});

	it("continues for a member and for a person with a share, with no lost text", async () => {
		const mine = await open(ada);
		const other = await open(eve);
		const repair = await startMove();
		mine.type(0, " During the move.").send();
		expect(await mine.until("refused")).toMatchObject({ code: "moving" });
		await repair();
		await runMoves(ada.id);

		const target = { ...doc, space_id: driveId };
		for (const [client, actor] of [
			[mine, ada],
			[other, eve],
		] as const) {
			expect(await client.until("moved")).toEqual({ type: "moved", space_id: driveId });
			expect(await client.closed()).toBe(DOC_SOCKET_CLOSE.reconnect);
			const again = await open(actor, client, target);
			expect(again.hello).toMatchObject({ content: null, client_id: client.hello.client_id });
			await again.type(1, ` ${actor === ada ? "Ada" : "Eve"} again.`).flush();
		}
		const text = await markdown(ada, target);
		expect(text).toContain("One. During the move.");
		expect(text).toContain("Ada again.");
		expect(text).toContain("Eve again.");
	});

	it("sends no change to a person with no access in the target", async () => {
		// Eve has the doc through the folder only, and a move does not keep the share of a parent.
		await ada.call("drive.unshare_item", { item_id: doc.item_id, principal_id: eve.id });
		const top = (await ada.call("drive.create_folder", { name: "Top" })).item.id;
		await share(eve, "editor", top);
		await ada.call("drive.move_items", { item_ids: [folderId], parent_id: top });
		const other = await open(eve);
		await ada.call("drive.move_to_drive", { item_ids: [folderId], target_space_id: driveId });
		await runMoves(ada.id);
		expect(await other.closed()).toBe(DOC_SOCKET_CLOSE.ended);
		expect(await status404(eve, { ...doc, space_id: driveId })).toBe(404);
	});

	const status404 = async (actor: Actor, at: typeof doc) => (await upgradeDocSocket(at, bearer(actor.key))).status;

	it("lets the editors continue when the move stops", async () => {
		const mine = await open(ada);
		const repair = await startMove();
		mine.type(0, " Waits.").send();
		expect(await mine.until("refused")).toMatchObject({ code: "moving" });
		// The target refuses the commit.
		await owner.call("drive.remove_shared_drive_member", { drive_id: driveId, principal_id: ada.id });
		await repair();
		await runMoves(ada.id);
		await mine.until("resume");
		await mine.flush();
		expect(await markdown()).toBe("One. Waits.\n\nTwo.\n\nThree.\n");
	});
});

describe("who has the doc open", () => {
	it("is a list for the sockets and an operation for REST and MCP, with each cursor on the newest doc", async () => {
		const mine = await open(ada);
		expect((await mine.until("editors")).editors).toEqual([
			{
				principal_id: ada.id,
				kind: "human",
				display_name: "Ada Lovelace",
				role: "editor",
				client_id: mine.hello.client_id,
			},
		]);
		const tab = await open(ada);
		const agent = await open(bot);
		await mine.until("editors");
		expect((await mine.until("editors")).editors).toHaveLength(3);
		const { editors } = await eve.call("docs.list_editors", doc);
		// One entry for each person, also with two tabs. It has the highest role of the tabs.
		expect(editors).toEqual([
			{ principal_id: ada.id, kind: "human", display_name: "Ada Lovelace", role: "editor" },
			{ principal_id: bot.id, kind: "agent", display_name: "Billing Bot", role: "editor" },
		]);
		expect((await callTool(bot.key, "docs_list_editors", doc)).structuredContent).toEqual({ editors });
		const nora = await person("Nora");
		expect(await codeOf(nora.call("docs.list_editors", doc))).toBe("not_found");

		// The cursor is on an older doc than the one that the server has.
		await mine.type(0, " Text before it.").flush();
		agent.raw({ type: "cursor", revision: agent.version, anchor: 9, head: 9 });
		expect(await mine.until("cursor")).toEqual({
			type: "cursor",
			client_id: agent.hello.client_id,
			revision: mine.version,
			anchor: 9 + " Text before it.".length,
			head: 9 + " Text before it.".length,
		});
		tab.reader.socket.close(1000);
		expect((await mine.until("editors")).editors).toHaveLength(2);
	});

	it("has the highest role of a person with tabs of different roles", async () => {
		const tab = async (...scopes: Scope[]) => {
			const { api_key } = await ada.call("account.create_api_key", { label: "part", scopes: scopes as never });
			return DocClient.open(doc, bearer(api_key.secret));
		};
		const roles = async () => (await eve.call("docs.list_editors", doc)).editors.map((editor) => editor.role);
		await tab("drive.read");
		expect(await roles()).toEqual(["viewer"]);
		await tab("drive.read", "drive.comment");
		expect(await roles()).toEqual(["commenter"]);
		await tab("drive.read");
		expect(await roles()).toEqual(["commenter"]);
		await tab("drive.read", "drive.write");
		expect(await roles()).toEqual(["editor"]);
	});
});

describe("the audit and the drive", () => {
	it("get few entries while a person types for a long time", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
		const log = vi.spyOn(console, "log");
		let messages = 0;
		await runInDurableObject(stub(), (instance) => {
			const target = instance as unknown as { env: Env };
			const drives = target.env.DRIVE_SPACE;
			target.env = {
				...target.env,
				DRIVE_SPACE: {
					idFromName: (name: string) => drives.idFromName(name),
					get: (id: DurableObjectId) => ({
						applyDocumentChange: async (change: never) => {
							messages++;
							await drives.get(id).applyDocumentChange(change);
						},
					}),
				} as unknown as Env["DRIVE_SPACE"],
			};
		});
		const mine = await open(ada);
		let changes = 0;
		// One change each 4 seconds, for one hour less one minute: a socket stays open for one hour.
		for (let second = 0; second < 59 * 60; second += 4) {
			vi.setSystemTime(Date.now() + 4000);
			await mine.type(0, "x").flush();
			changes++;
			await runDurableObjectAlarm(stub());
		}
		vi.setSystemTime(Date.now() + 10 * MINUTE);
		await runDurableObjectAlarm(stub());
		const lines = log.mock.calls
			.map(([line]) => JSON.parse(String(line)) as { op?: string; actor?: string; target?: string; changes?: number })
			.filter((line) => line.op === "docs.update" && line.target === doc.item_id);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.length).toBeLessThanOrEqual(7);
		expect(lines.reduce((sum, line) => sum + (line.changes ?? 0), 0)).toBe(changes);
		expect(messages).toBeGreaterThan(1);
		expect(messages).toBeLessThanOrEqual((59 * 60) / 10 + 2);
	}, 60_000);
});

describe("a restore from a backup", () => {
	/** Restores the document object of an item from a page of its export. */
	async function restore(itemId: string, exported: unknown[]) {
		type Entry = Record<string, unknown>;
		const records = exported as Entry[];
		const header = records.find((record) => record.t === "header") as Entry;
		const ddl = records.find((record) => record.t === "ddl") as Entry;
		const target = { kind: "document" as const, id: itemId };
		const { restore_id } = await owner.call("backups.restore_begin", {
			...target,
			drive_id: ada.id,
			snapshot_id: "20261204T000000Z",
			schema_version: header.schema_version as number,
			ddl: ddl.items as InputOf<"backups.restore_begin">["ddl"],
		});
		await owner.call("backups.restore_rows", {
			...target,
			restore_id,
			seq: 1,
			records: records.filter((record) => record.t !== "header" && record.t !== "ddl"),
		} as InputOf<"backups.restore_rows">);
		await owner.call("backups.restore_commit", { ...target, restore_id, drive_id: ada.id });
	}

	it("brings back a sheet", async () => {
		const { item } = await ada.call("sheets.create", { name: "Budget", cells: [{ cell: "A1", input: "Rent" }] });
		const socket = readSocket(await upgradeDocSocket({ space_id: ada.id, item_id: item.id }, bearer(ada.key)));
		const page = await owner.call("backups.export_object", { kind: "document", id: item.id });
		await ada.call("sheets.update_cells", { item_id: item.id, cells: [{ cell: "A1", input: "Food" }] });
		await restore(item.id, page.records);
		// The page opens a new socket, and reads the sheet.
		let frame: unknown = null;
		do frame = await socket.next();
		while (!(frame as { closed?: number }).closed);
		expect(frame).toEqual({ closed: DOC_SOCKET_CLOSE.restored });
		const sheet = await ada.call("sheets.get", { item_id: item.id });
		expect(JSON.stringify(sheet)).toContain("Rent");
	});

	it("closes the sockets, and a change of an open editor cannot go on the restored content", async () => {
		const mine = await open(ada);
		await mine.type(0, " In the backup.").flush();
		const page = await owner.call("backups.export_object", { kind: "document", id: doc.item_id });
		// The export has the change that `document` did not have.
		expect(JSON.stringify(page.records)).toContain("In the backup.");
		await mine.type(1, " After the backup.").flush();
		mine.type(2, " Not sent.");

		await restore(doc.item_id, page.records);
		expect(await mine.closed()).toBe(DOC_SOCKET_CLOSE.restored);
		expect(await markdown()).toBe("One. In the backup.\n\nTwo.\n\nThree.\n");
		// The client starts with the restored content: no batch of the old doc continues.
		const again = await DocClient.open(doc, bearer(ada.key), mine);
		expect(again.hello).toMatchObject({ batches: null, restored: true });
		await again.type(1, " New.").flush();
		again.reader.socket.close(1000);
		expect((await open(ada, again)).hello.restored).toBe(false);
		expect(await markdown()).toBe("One. In the backup.\n\nTwo. New.\n\nThree.\n");
	});
});
