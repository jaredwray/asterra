import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type InputOf, VERSION_LIMITS } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocClient } from "./doc-client.ts";
import { type Actor, api, bearer, callTool, codeOf, createActor, PASSWORD, seedOrg } from "./helpers.ts";

// The names of versions, and the version from just before an agent (`src/collab/README.md` › Names, and a version before
// an agent).

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let owner: Actor;
let ada: Actor;
let bot: Actor;
let eve: Actor;
let start: number;

/** The head of a PNG image with 4 by 3 pixels. */
const PNG = btoa(
	String.fromCharCode(
		...[0x89, 0x50, 0x4e, 0x47, 13, 10, 0x1a, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52],
		...[0, 0, 0, 4, 0, 0, 0, 3, 8, 6, 0, 0, 0],
	),
);

const at = (ms: number) => vi.setSystemTime(start + ms);
const documentOf = (itemId: string) => env.DOCUMENT.get(env.DOCUMENT.idFromName(itemId));
const sql = (itemId: string, query: string) =>
	runInDurableObject(documentOf(itemId), (_instance, state) => state.storage.sql.exec(query).toArray());
const list = async (itemId: string) => (await ada.call("versions.list", { item_id: itemId })).versions;
const share = (itemId: string, actor: Actor, role: "viewer" | "editor") =>
	ada.call("drive.share_item", { item_id: itemId, principal_id: actor.id, role });
const name = (itemId: string, text: string, more: Partial<InputOf<"versions.create">> = {}, actor = ada) =>
	actor.call("versions.create", { space_id: ada.id, item_id: itemId, name: text, ...more });
const rename = (
	itemId: string,
	version_id: string,
	text: string | null,
	more: Partial<InputOf<"versions.update">> = {},
	actor = ada,
) => actor.call("versions.update", { space_id: ada.id, item_id: itemId, version_id, name: text, ...more });

const kinds = {
	doc: {
		create: async (text: string) => (await ada.call("docs.create", { name: "Plan", markdown: `${text}\n` })).item.id,
		write: (id: string, text: string, actor = ada) =>
			actor.call("docs.update", { space_id: ada.id, item_id: id, markdown: `${text}\n` }),
		read: async (id: string, version_id: string) =>
			(await ada.call("docs.get", { item_id: id, version_id })).markdown.trim(),
	},
	sheet: {
		create: async (text: string) =>
			(await ada.call("sheets.create", { name: "Plan", cells: [{ cell: "A1", input: text }] })).item.id,
		write: (id: string, text: string, actor = ada) =>
			actor.call("sheets.update_cells", { space_id: ada.id, item_id: id, cells: [{ cell: "A1", input: text }] }),
		read: async (id: string, version_id: string) =>
			(await ada.call("sheets.get", { item_id: id, version_id })).cells[0]?.input,
	},
};

async function serviceAccount(): Promise<Actor> {
	const { principal } = await owner.call("directory.create_service_account", {
		display_name: "CI Pipeline",
		address: "ci@dock.test",
		description: "Posts build results",
		sponsor_id: ada.id,
	});
	const { api_key: key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "ci" });
	return { id: principal.id, address: principal.address, key: key.secret, call: api(key.secret) };
}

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

describe.each(["doc", "sheet"] as const)("the name of a version of a %s", (kind) => {
	const { create, write, read } = kinds[kind];

	it("keeps the content of now, one time for one key and for one revision", async () => {
		const id = await create("First");
		const lines = vi.spyOn(console, "log");
		const made = await name(id, " Draft ", { idempotency_key: "k" });
		expect(made).toMatchObject({
			created: true,
			version: { name: "Draft", reason: "manual", authors: [{ principal_id: ada.id }] },
		});
		const { version } = made;
		// The next change starts a new group, and the days of the version start there.
		at(MINUTE);
		await write(id, "Second");
		expect(await name(id, "Draft", { idempotency_key: "k" })).toMatchObject({
			created: false,
			version: { id: version.id, replaced_at: new Date(start + MINUTE).toISOString() },
		});
		expect(await codeOf(name(id, "Other", { idempotency_key: "k" }))).toBe("conflict");
		expect((await list(id)).map((entry) => entry.id)).toEqual([version.id]);
		expect(await read(id, version.id)).toBe("First");

		const second = await name(id, "Final");
		expect(await name(id, "Final 2", { base_revision: second.version.revision })).toMatchObject({
			created: false,
			version: { id: second.version.id, name: "Final 2" },
		});
		expect(await codeOf(name(id, "Final 3", { base_revision: version.revision }))).toBe("conflict");
		expect((await list(id)).map((entry) => entry.name)).toEqual(["Final 2", "Draft"]);
		await ada.call("versions.delete", { item_id: id, version_ids: [version.id] });
		expect(await codeOf(name(id, "Draft", { idempotency_key: "k" }))).toBe("not_found");
		const audits = lines.mock.calls.filter(([line]) => String(line).includes('"versions.create"'));
		expect(audits).toHaveLength(3);
	});

	it("keeps the version after the days of the setting, and the version goes away without the name", async () => {
		const id = await create("First");
		at(HOUR);
		await write(id, "Second");
		at(2 * HOUR);
		await write(id, "Third");
		const [second, first] = await list(id);
		await rename(id, first?.id as string, "Keep");
		at(200 * DAY);
		await runDurableObjectAlarm(documentOf(id));
		expect((await list(id)).map((entry) => entry.id)).toEqual([first?.id]);
		expect(await codeOf(rename(id, second?.id as string, "Late"))).toBe("not_found");
		expect(await read(id, first?.id as string)).toBe("First");

		expect(await rename(id, first?.id as string, null, { dry_run: true })).toMatchObject({
			deleted_ids: [first?.id],
			dry_run: true,
		});
		expect(await list(id)).toMatchObject([{ name: "Keep" }]);
		const lines = vi.spyOn(console, "log");
		expect(await rename(id, first?.id as string, null)).toMatchObject({
			deleted_ids: [first?.id],
			version: { name: null },
		});
		expect(await list(id)).toEqual([]);
		expect(await sql(id, "SELECT id FROM versions")).toEqual([]);
		expect(lines.mock.calls.filter(([line]) => String(line).includes('"versions.update"'))).toHaveLength(1);
	});
});

describe("the names of versions", () => {
	const { create, write } = kinds.doc;

	it("can go away while the version stays, and then its days count again", async () => {
		const id = await create("First");
		at(HOUR);
		await write(id, "Second");
		const version_id = (await list(id))[0]?.id as string;
		await rename(id, version_id, "Keep");
		expect(await rename(id, version_id, null)).toMatchObject({ deleted_ids: [], version: { name: null } });
		expect(await list(id)).toMatchObject([{ id: version_id, name: null }]);
		at(HOUR + 91 * DAY);
		expect(await list(id)).toEqual([]);
		await runDurableObjectAlarm(documentOf(id));
		expect(await sql(id, "SELECT id FROM versions")).toEqual([]);
	});

	it("cannot push out the other versions when they come and go, and stay when the group is over its limits", async () => {
		const id = await create("First");
		await share(id, bot, "editor");
		for (const hour of [1, 2, 3]) {
			at(hour * HOUR);
			await write(id, `Text ${hour}`);
		}
		const [third, second, first] = await list(id);
		await rename(id, first?.id as string, "Keep");
		for (let count = 0; count < VERSION_LIMITS.recent; count++) {
			await write(id, `Bot ${count}`, bot);
			const { version } = await name(id, "Gone soon", {}, bot);
			await rename(id, version.id, null, {}, bot);
		}
		const kept = await list(id);
		expect(kept.filter((version) => version.reason === "manual")).toHaveLength(VERSION_LIMITS.manual);
		expect(kept.map((version) => version.id)).toEqual(expect.arrayContaining([third?.id, second?.id, first?.id]));
	});

	it("tell each version that goes away with a name, also in a dry run", async () => {
		const id = await create("First");
		for (const hour of [1, 2]) {
			at(hour * HOUR);
			await write(id, `Text ${hour}`);
		}
		const [last, earlier] = await list(id);
		await rename(id, last?.id as string, "Keep");
		at(3 * DAY);
		await runDurableObjectAlarm(documentOf(id));
		expect(await list(id)).toHaveLength(2);
		// Without the name, the last version of the day takes the place of the earlier one.
		const gone = { deleted_ids: [earlier?.id] };
		expect(await rename(id, last?.id as string, null, { dry_run: true })).toMatchObject(gone);
		expect(await list(id)).toHaveLength(2);
		expect(await rename(id, last?.id as string, null)).toMatchObject(gone);
		expect((await list(id)).map((version) => version.id)).toEqual([last?.id]);
	});

	it("have a limit, and a version with a name can still get a different one", async () => {
		const id = await create("Text");
		let last = "";
		for (let count = 0; count < VERSION_LIMITS.named; count++) {
			await write(id, `Text ${count}`);
			last = (await name(id, `Name ${count}`)).version.id;
		}
		at(HOUR);
		await write(id, "More");
		at(2 * HOUR);
		await write(id, "Even more");
		const plain = (await list(id))[0]?.id as string;
		expect(await codeOf(rename(id, plain, "Too many"))).toBe("invalid");
		expect(await codeOf(name(id, "Too many"))).toBe("invalid");
		expect(await rename(id, last, "New name")).toMatchObject({ version: { name: "New name" } });
		await rename(id, last, null);
		expect(await name(id, "Fits now")).toMatchObject({ created: true });
	});

	it("have a limit for the images of their versions together", async () => {
		const id = await create("First");
		const { version: first } = await name(id, "First");
		await write(id, "Second");
		const { version: second } = await name(id, "Second");
		await rename(id, second.id, null);
		const images = (revision: number, from: number, to: number) =>
			sql(
				id,
				`WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to})
				INSERT INTO version_attachments (revision, attachment_id) SELECT ${revision}, 'img_' || i FROM n`,
			);
		await images(first.revision, 1, VERSION_LIMITS.images);
		// The versions share these images, so the count stays the same.
		await images(second.revision, 1, 10);
		expect(await rename(id, second.id, "Second")).toMatchObject({ version: { name: "Second" } });
		await rename(id, second.id, null);
		await images(second.revision, VERSION_LIMITS.images + 1, VERSION_LIMITS.images + 1);
		expect(await codeOf(rename(id, second.id, "Second"))).toBe("invalid");

		const { image } = await ada.call("docs.upload_image", { item_id: id, content_base64: PNG });
		const content = {
			type: "doc",
			content: [{ type: "paragraph", content: [{ type: "image", attrs: { id: image.id } }] }],
		};
		await ada.call("docs.update", { item_id: id, content: content as never });
		expect(await codeOf(name(id, "Third"))).toBe("invalid");
	});

	it("have the text of a socket that the object did not write to `document` yet", async () => {
		const id = await create("One");
		const client = await DocClient.open({ space_id: ada.id, item_id: id }, bearer(ada.key));
		await client.type(0, " Typed").flush();
		const { version } = await name(id, "Now");
		expect(await kinds.doc.read(id, version.id)).toBe("One Typed");
	});

	it("do not take an idempotency key that a different operation used", async () => {
		const id = await create("First");
		const { version } = await name(id, "First", { idempotency_key: "one" });
		await write(id, "Second");
		const restore = (idempotency_key: string) =>
			ada.call("versions.restore", { item_id: id, version_id: version.id, idempotency_key });
		expect(await codeOf(restore("one"))).toBe("conflict");
		await restore("two");
		expect(await codeOf(name(id, "Third", { idempotency_key: "two" }))).toBe("conflict");
	});

	it("are for editors: a person, an agent or a service account with a grant, and a token with the two scopes", async () => {
		const id = await create("First");
		const { version } = await name(id, "Ada");
		const narrow = await createActor(owner, {
			kind: "agent",
			display_name: "Narrow",
			address: "narrow@dock.test",
			legacyScopes: ["mail.read"],
		});
		const service = await serviceAccount();
		for (const actor of [eve, bot, narrow, service]) {
			expect(await codeOf(name(id, "No", {}, actor))).toBe("not_found");
			await share(id, actor, "viewer");
			expect(await codeOf(name(id, "No", {}, actor))).toBe("forbidden");
			expect(await codeOf(rename(id, version.id, "No", {}, actor))).toBe("forbidden");
			await share(id, actor, "editor");
			expect(await name(id, "Yes", {}, actor)).toMatchObject({ version: { name: "Yes" } });
			expect(await rename(id, version.id, "Changed", {}, actor)).toMatchObject({ version: { name: "Changed" } });
		}
		for (const scopes of [["drive.read"], ["drive.write"], ["drive.read", "drive.write"]] as const) {
			const { api_key } = await ada.call("account.create_api_key", { label: "part", scopes: [...scopes] });
			const token = { ...ada, call: api(api_key.secret) };
			const code = scopes.length === 2 ? null : "forbidden";
			if (code) {
				expect(await codeOf(name(id, "Part", {}, token))).toBe(code);
				expect(await codeOf(rename(id, version.id, "Part", {}, token))).toBe(code);
			} else {
				expect(await name(id, "Part", {}, token)).toMatchObject({ created: false });
				expect(await rename(id, version.id, "Part 2", {}, token)).toMatchObject({ deleted_ids: [] });
			}
		}
		const input = { space_id: ada.id, item_id: id, name: "Tool" };
		expect((await callTool(bot.key, "versions_create", input)).structuredContent).toMatchObject({ created: false });
		const tool = await callTool(bot.key, "versions_update", { ...input, version_id: version.id, name: null });
		expect(tool.structuredContent).toMatchObject({ deleted_ids: [], version: { name: null } });
		await ada.call("drive.set_general_access", { item_id: id, audience: "public" });
		expect(await codeOf(name(id, "Public", {}, bot))).toBe("forbidden");
	});
});

describe("the version from just before an agent", () => {
	it.each(["doc", "sheet"] as const)("of a %s has the content of the person, one time in 10 minutes", async (kind) => {
		const { create, write, read } = kinds[kind];
		const id = await create("Person");
		await share(id, bot, "editor");
		at(MINUTE);
		await write(id, "Agent", bot);
		const [version] = await list(id);
		expect(version).toMatchObject({ reason: "agent", authors: [{ principal_id: ada.id }] });
		expect(await read(id, version?.id as string)).toBe("Person");

		// The agent continues, and then the two take turns.
		at(2 * MINUTE);
		await write(id, "Agent 2", bot);
		await write(id, "Person 2");
		at(11 * MINUTE - 1);
		await write(id, "Agent 3", bot);
		expect(await list(id)).toHaveLength(1);
		await write(id, "Person 3");
		at(11 * MINUTE);
		await write(id, "Agent 4", bot);
		expect((await list(id)).map((entry) => entry.reason)).toEqual(["agent", "agent"]);
		expect(await read(id, (await list(id))[0]?.id as string)).toBe("Person 3");
	});

	it("comes one time in 10 minutes, also when a person names the content between the changes", async () => {
		const { create, write } = kinds.doc;
		const id = await create("Person");
		await share(id, bot, "editor");
		await write(id, "Agent", bot);
		at(MINUTE);
		await write(id, "Person 2");
		await name(id, "Mine");
		await write(id, "Agent 2", bot);
		expect((await list(id)).map((entry) => entry.reason)).toEqual(["manual", "agent"]);
	});

	it("comes from a service account too, and from an agent on a socket, and a name on that content stays", async () => {
		const service = await serviceAccount();
		const id = await kinds.doc.create("Person");
		await share(id, service, "editor");
		await share(id, bot, "editor");
		await kinds.doc.write(id, "Service", service);
		expect(await list(id)).toMatchObject([{ reason: "agent" }]);
		at(11 * MINUTE);
		await kinds.doc.write(id, "Person 2");
		await name(id, "Mine");
		const client = await DocClient.open({ space_id: ada.id, item_id: id }, bearer(bot.key));
		await client.type(0, " and bot").flush();
		const [newest] = await list(id);
		expect(newest).toMatchObject({ reason: "agent", name: "Mine" });
		expect(await kinds.doc.read(id, newest?.id as string)).toBe("Person 2");
	});
});
