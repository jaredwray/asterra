import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DocContent, InputOf } from "@asterra/contracts";
import { docSchema } from "@asterra/contracts/doc-model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocClient } from "./doc-client.ts";
import {
	type Actor,
	api,
	bearer,
	callTool,
	codeOf,
	createActor,
	PASSWORD,
	readSocket,
	seedOrg,
	upgradeDocSocket,
} from "./helpers.ts";

// The restore of a version of a doc or a sheet (`src/collab/README.md` › A restore while the document is open).

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

let owner: Actor;
let ada: Actor;
let bot: Actor;
let eve: Actor;
let start: number;

const at = (ms: number) => vi.setSystemTime(start + ms);
const documentOf = (itemId: string) => env.DOCUMENT.get(env.DOCUMENT.idFromName(itemId));
const share = (itemId: string, actor: Actor, role: "viewer" | "editor") =>
	ada.call("drive.share_item", { item_id: itemId, principal_id: actor.id, role });
const versionsOf = async (itemId: string) => (await ada.call("versions.list", { item_id: itemId })).versions;
const newestOf = async (itemId: string) => (await versionsOf(itemId))[0]?.id as string;
const restore = (itemId: string, version_id: string, more: Partial<InputOf<"versions.restore">> = {}, actor = ada) =>
	actor.call("versions.restore", { space_id: ada.id, item_id: itemId, version_id, ...more });

/** A doc and a sheet have the same rules, so the tests of the call run for the two. */
const kinds = {
	doc: {
		create: async (text: string) => (await ada.call("docs.create", { name: "Plan", markdown: `${text}\n` })).item.id,
		write: (id: string, text: string) => ada.call("docs.update", { item_id: id, markdown: `${text}\n` }),
		read: async (id: string) => (await ada.call("docs.get", { item_id: id })).markdown.trim(),
	},
	sheet: {
		create: async (text: string) =>
			(await ada.call("sheets.create", { name: "Plan", cells: [{ cell: "A1", input: text }] })).item.id,
		write: (id: string, text: string) =>
			ada.call("sheets.update_cells", { item_id: id, cells: [{ cell: "A1", input: text }] }),
		read: async (id: string) => (await ada.call("sheets.get", { item_id: id })).cells[0]?.input,
	},
};

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	eve = await createActor(owner, {
		kind: "human",
		display_name: "Eve",
		address: "eve@dock.test",
		password: PASSWORD,
	});
	start = Math.ceil(Date.now() / DAY) * DAY + 12 * HOUR;
	vi.useFakeTimers({ toFake: ["Date"], now: start });
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe.each(["doc", "sheet"] as const)("versions.restore of a %s", (kind) => {
	const { create, write, read } = kinds[kind];

	async function changed() {
		const id = await create("First");
		at(HOUR);
		await write(id, "Second");
		return { id, first: await newestOf(id) };
	}

	it("makes a new revision, and the version from just before it brings the content back", async () => {
		const { id, first } = await changed();
		at(HOUR + 1);
		// This change is in the same group, so only the restore makes a version of it.
		const { revision } = await write(id, "Zeppelin");
		const lines = vi.spyOn(console, "log");
		const result = await restore(id, first);
		expect(result).toMatchObject({ changed: true, dry_run: false, item: { id, kind } });
		expect(result.revision).toBeGreaterThan(revision);
		expect(await read(id)).toBe("First");
		const audits = lines.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('"versions.restore"'));
		expect(audits.map((line) => JSON.parse(line))).toEqual([
			expect.objectContaining({ audit: true, actor: ada.id, target: id }),
		]);

		expect(await versionsOf(id)).toMatchObject([
			{ id: result.previous_version_id, revision, reason: "restore", authors: [{ principal_id: ada.id }] },
			{ id: first, reason: null },
		]);
		const found = async (query: string) => (await ada.call("drive.list_items", { view: "search", query })).items.length;
		expect([await found("First"), await found("Zeppelin")]).toEqual([1, 0]);
		await restore(id, result.previous_version_id as string);
		expect(await read(id)).toBe("Zeppelin");
	});

	it("changes nothing for a second call with one key, for a dry run, and from an old revision", async () => {
		const { id, first } = await changed();
		const { revision } = await write(id, "Third");
		const same = { revision, changed: false, previous_version_id: null };
		expect(await restore(id, first, { dry_run: true, idempotency_key: "k" })).toMatchObject({
			...same,
			changed: true,
			dry_run: true,
		});
		expect(await codeOf(restore(id, first, { base_revision: revision - 1 }))).toBe("conflict");
		expect(await read(id)).toBe("Third");
		expect(await versionsOf(id)).toHaveLength(1);

		await restore(id, first, { base_revision: revision, idempotency_key: "k" });
		const after = await write(id, "Fourth");
		// The version can go away before the retry.
		await ada.call("versions.delete", { item_id: id, version_ids: [first] });
		expect(await restore(id, first, { base_revision: revision, idempotency_key: "k" })).toMatchObject({
			...same,
			revision: after.revision,
		});
		expect(await read(id)).toBe("Fourth");
		expect(await codeOf(restore(id, first, { idempotency_key: "k" }))).toBe("conflict");
		expect(await codeOf(restore(id, first))).toBe("not_found");
	});

	it("keeps the key of a restore that changed nothing", async () => {
		const { id, first } = await changed();
		await restore(id, first);
		expect(await restore(id, first, { idempotency_key: "k" })).toMatchObject({ changed: false });
		await write(id, "Later");
		expect(await restore(id, first, { idempotency_key: "k" })).toMatchObject({ changed: false });
		expect(await read(id)).toBe("Later");
	});

	it("is for editors with the two scopes, and not for an agent on a public item", async () => {
		const { id, first } = await changed();
		expect(await codeOf(restore(id, first, {}, eve))).toBe("not_found");
		await share(id, eve, "viewer");
		expect(await codeOf(restore(id, first, {}, eve))).toBe("forbidden");
		for (const scopes of [["drive.read"], ["drive.write"]] as const) {
			const { api_key } = await ada.call("account.create_api_key", { label: "part", scopes: [...scopes] });
			expect(await codeOf(restore(id, first, {}, { ...ada, call: api(api_key.secret) }))).toBe("forbidden");
		}
		await share(id, bot, "editor");
		await ada.call("drive.set_general_access", { item_id: id, audience: "public" });
		expect(await codeOf(restore(id, first, {}, bot))).toBe("forbidden");
		expect(await read(id)).toBe("Second");
		await ada.call("drive.set_general_access", { item_id: id, audience: "restricted" });
		const input = { space_id: ada.id, item_id: id, version_id: first };
		expect((await callTool(bot.key, "versions_restore", input)).structuredContent).toMatchObject({ changed: true });

		// The grant on the item is sufficient for an agent or a service account without the drive scopes.
		const narrow = await createActor(owner, {
			kind: "agent",
			display_name: "Narrow",
			address: "narrow@dock.test",
			legacyScopes: ["mail.read"],
		});
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "CI Pipeline",
			address: "ci@dock.test",
			description: "Posts build results",
			sponsor_id: ada.id,
		});
		const { api_key: key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "ci" });
		const service: Actor = { id: principal.id, address: principal.address, key: key.secret, call: api(key.secret) };
		for (const actor of [narrow, service]) {
			await write(id, "Changed");
			await share(id, actor, "viewer");
			expect(await codeOf(restore(id, first, {}, actor))).toBe("forbidden");
			await share(id, actor, "editor");
			expect(await restore(id, first, {}, actor)).toMatchObject({ changed: true });
			expect(await codeOf(actor.call("versions.delete", { space_id: ada.id, item_id: id, version_ids: [first] }))).toBe(
				"forbidden",
			);
		}
		await write(id, "Third");
		const { api_key } = await ada.call("account.create_api_key", {
			label: "two",
			scopes: ["drive.read", "drive.write"],
		});
		expect(await restore(id, first, {}, { ...ada, call: api(api_key.secret) })).toMatchObject({ changed: true });
		await ada.call("drive.trash_items", { item_ids: [id] });
		expect(await codeOf(restore(id, first))).toBe("invalid");
	});
});

it("lets the membership of a shared drive decide the versions, for an agent without the drive scopes", async () => {
	const narrow = await createActor(owner, {
		kind: "agent",
		display_name: "Narrow",
		address: "narrow@dock.test",
		legacyScopes: ["mail.read"],
	});
	const { shared_drive } = await owner.call("drive.create_shared_drive", {
		name: "Sales",
		members: [
			{ principal_id: ada.id, role: "manager" },
			{ principal_id: narrow.id, role: "editor" },
		],
	});
	const { item } = await ada.call("docs.create", { space_id: shared_drive.id, name: "Plan", markdown: "First\n" });
	const place = { space_id: shared_drive.id, item_id: item.id };
	at(HOUR);
	await narrow.call("docs.update", { ...place, markdown: "Second\n" });
	const version_id = (await narrow.call("versions.list", place)).versions[0]?.id as string;
	expect(await narrow.call("versions.restore", { ...place, version_id })).toMatchObject({ changed: true });
	expect(await codeOf(narrow.call("versions.delete", { ...place, version_ids: [version_id] }))).toBe("forbidden");
	await owner.call("drive.add_shared_drive_members", {
		drive_id: shared_drive.id,
		members: [{ principal_id: narrow.id, role: "viewer" }],
	});
	expect(await codeOf(narrow.call("versions.restore", { ...place, version_id }))).toBe("forbidden");
});

it("does not find a version that is too old for the setting", async () => {
	const id = await kinds.doc.create("First");
	at(HOUR);
	await kinds.doc.write(id, "Second");
	const first = await newestOf(id);
	await owner.call("versions.update_settings", { max_days: 7 });
	at(9 * DAY);
	expect(await codeOf(restore(id, first))).toBe("not_found");
	expect(await kinds.doc.read(id)).toBe("Second");
});

describe("a restore of a doc that is open", () => {
	const open = (actor: Actor, itemId: string, from?: DocClient) =>
		DocClient.open({ space_id: ada.id, item_id: itemId }, bearer(actor.key), from);

	it("sends its steps to each editor, and its version has the text that the sockets sent", async () => {
		const id = await kinds.doc.create("First");
		await share(id, eve, "editor");
		at(HOUR);
		await kinds.doc.write(id, "Second");
		const first = await newestOf(id);
		const clients = [await open(ada, id), await open(eve, id)];
		await clients[1]?.type(0, " Typed.").flush();
		const { revision, previous_version_id } = await restore(id, first);
		for (const client of clients) expect((await client.reach(revision)).text).toBe("First");
		await restore(id, previous_version_id as string);
		expect(await kinds.doc.read(id)).toBe("Second Typed.");
	});

	it("gives all editors one doc while they type during restores, and keeps new text in a part with no change", async () => {
		// A small generator with a fixed seed, so a failure comes back.
		let seed = 20261228;
		const random = (limit: number) => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
			return Math.floor((seed / 2 ** 32) * limit);
		};
		const id = await kinds.doc.create("Same.\n\nA.\n\nB.\n\nC.");
		await share(id, eve, "editor");
		await share(id, bot, "editor");
		const actors = [ada, eve, bot, ada, eve];
		let clients = await Promise.all(actors.map((actor) => open(actor, id)));
		/** A change after the first block. */
		const change = (client: DocClient) =>
			client.edit((tr) => {
				const from = tr.doc.child(0).nodeSize;
				const place = tr.doc.resolve(from + random(tr.doc.content.size - from + 1));
				if (!place.parent.inlineContent) return;
				const end = Math.min(place.end(), place.pos + 5);
				const action = random(3);
				if (action === 0 && end > place.pos) tr.delete(place.pos, end);
				else if (action === 1) tr.split(place.pos);
				else tr.insert(place.pos, docSchema.text(String.fromCharCode(97 + random(26)).repeat(3)));
			});
		for (let round = 0; round < 15; round++) {
			at((round + 1) * HOUR);
			// A socket ends after an hour, and its editor continues with a new one.
			clients = await Promise.all(clients.map((client, index) => open(actors[index] as Actor, id, client)));
			const { revision, content } = await ada.call("docs.get", { item_id: id });
			// The first block is the same in the version and in the content after this change.
			await ada.call("docs.edit", {
				item_id: id,
				base_revision: revision,
				edits: [
					{
						type: "replace_blocks",
						index: 1,
						count: content.content.length - 1,
						markdown: `R${round}.\n\nS${round}.\n`,
					},
				],
			});
			const target = await newestOf(id);
			const late: [DocClient, string][] = [];
			for (const [index, client] of clients.entries()) {
				if (random(2) === 0) await client.reach((await ada.call("docs.get", { item_id: id })).revision);
				change(client);
				if (random(2) === 0) client.send();
				else late.push([client, ` ${round}-${index}`]);
			}
			await restore(id, target);
			// These editors do not know about the restore yet.
			for (const [client, text] of late) client.type(0, text).send();
			for (const client of clients) await client.flush();
			const now = await ada.call("docs.get", { item_id: id });
			for (const client of clients) expect((await client.reach(now.revision)).content).toEqual(now.content);
			for (const [, text] of late) expect(now.markdown.split("\n")[0]).toContain(text);
		}
	});

	it("sends the new revision to an open sheet", async () => {
		const id = await kinds.sheet.create("First");
		at(HOUR);
		await kinds.sheet.write(id, "Second");
		const reader = readSocket(await upgradeDocSocket({ space_id: ada.id, item_id: id }, bearer(ada.key)));
		const { revision } = await restore(id, await newestOf(id));
		for (;;) {
			const frame = (await reader.next()) as { type: string; revision?: number };
			if (frame.type === "revision") {
				expect(frame.revision).toBe(revision);
				break;
			}
		}
	});
});

describe("a restore of the parts of a document", () => {
	const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAAAAAAA";

	/** A doc with a version whose image only that version has. */
	async function docWithOldImage() {
		const id = await kinds.doc.create("Text.");
		const { image } = await ada.call("docs.upload_image", { item_id: id, content_base64: PNG });
		const content = {
			type: "doc",
			content: [{ type: "paragraph", content: [{ type: "image", attrs: { id: image.id } }] }],
		} as unknown as DocContent;
		await ada.call("docs.update", { item_id: id, content });
		at(HOUR);
		await kinds.doc.write(id, "No image.");
		at(HOUR + DAY);
		await runDurableObjectAlarm(documentOf(id));
		expect((await ada.call("docs.get", { item_id: id })).images).toEqual([]);
		return { id, image, version: await newestOf(id) };
	}

	it("brings back an image that only the version had, and the next sweep keeps it", async () => {
		const { id, image, version } = await docWithOldImage();
		await restore(id, version);
		await ada.call("versions.delete", { item_id: id, version_ids: [version] });
		at(3 * DAY);
		await runDurableObjectAlarm(documentOf(id));
		expect((await ada.call("docs.get", { item_id: id })).images).toEqual([image]);
		expect((await ada.call("docs.get_image", { item_id: id, image_id: image.id })).content_base64).toBe(PNG);
	});

	it("is refused when an image of the version is gone, and the doc does not change", async () => {
		const { id, version } = await docWithOldImage();
		await runInDurableObject(documentOf(id), (_instance, state) => {
			state.storage.sql.exec("DELETE FROM kept_attachments");
		});
		expect(await codeOf(restore(id, version, { dry_run: true }))).toBe("invalid");
		expect(await codeOf(restore(id, version))).toBe("invalid");
		expect(await kinds.doc.read(id)).toBe("No image.");
		expect(await versionsOf(id)).toHaveLength(1);
	});

	it("gives a new tab an id that the sheet did not use before", async () => {
		const id = await kinds.sheet.create("First");
		at(HOUR);
		const added = await ada.call("sheets.add_tab", { item_id: id, name: "Costs" });
		await restore(id, await newestOf(id));
		expect((await ada.call("sheets.get", { item_id: id })).tabs).toHaveLength(1);
		const { tabs } = await ada.call("sheets.add_tab", { item_id: id, name: "Other" });
		expect(tabs).toHaveLength(2);
		expect(added.tabs.map((tab) => tab.id)).not.toContain(tabs[1]?.id);
	});
});
