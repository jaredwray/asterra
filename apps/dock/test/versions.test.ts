import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type InputOf, VERSION_LIMITS } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgedVersion, keptVersions } from "../src/collab/versions.ts";
import { DocClient } from "./doc-client.ts";
import {
	type Actor,
	api,
	bearer,
	callTool,
	codeOf,
	createActor,
	PASSWORD,
	request,
	seedOrg,
	sessionApi,
	signIn,
} from "./helpers.ts";

// The version history of docs and sheets (`src/collab/README.md` › Version history).

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let owner: Actor;
let ada: Actor;
let bot: Actor;
let eve: Actor;
let start: number;

const person = (name: string) =>
	createActor(owner, {
		kind: "human",
		display_name: name,
		address: `${name.toLowerCase()}@dock.test`,
		password: PASSWORD,
	});

/** Sets the clock of the test. The alarms of the objects then run only when a test runs them. */
const at = (ms: number) => vi.setSystemTime(start + ms);

const documentOf = (itemId: string) => env.DOCUMENT.get(env.DOCUMENT.idFromName(itemId));
const rows = (itemId: string, query: string) =>
	runInDurableObject(documentOf(itemId), (_instance, state) => state.storage.sql.exec(query).toArray());
const list = async (itemId: string, actor = ada) =>
	(await actor.call("versions.list", { space_id: ada.id, item_id: itemId })).versions;
const share = (itemId: string, actor: Actor, role: "viewer" | "editor") =>
	ada.call("drive.share_item", { item_id: itemId, principal_id: actor.id, role });
const newDoc = async (markdown: string) => (await ada.call("docs.create", { name: "Plan", markdown })).item.id;
const write = (itemId: string, markdown: string, actor = ada) =>
	actor.call("docs.update", { space_id: ada.id, item_id: itemId, markdown });
const keep = (max_days: number | null) => owner.call("versions.update_settings", { max_days });

type Records = Record<string, unknown>[];
const exported = async (id: string) =>
	(await owner.call("backups.export_object", { kind: "document", id })).records as Records;

async function restore(id: string, records: Records) {
	const target = { kind: "document" as const, id };
	const { restore_id } = await owner.call("backups.restore_begin", {
		...target,
		drive_id: ada.id,
		snapshot_id: "20261204T000000Z",
		schema_version: records[0]?.schema_version as number,
		ddl: records.find((record) => record.t === "ddl")?.items as InputOf<"backups.restore_begin">["ddl"],
	});
	const content = records.filter((record) => record.t !== "header" && record.t !== "ddl");
	await owner.call("backups.restore_rows", { ...target, restore_id, seq: 1, records: content } as never);
	await owner.call("backups.restore_commit", { ...target, restore_id, drive_id: ada.id });
}

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	eve = await person("Eve");
	// Noon UTC on a later day, so some hours more or less stay on the same day.
	start = Math.ceil(Date.now() / DAY) * DAY + 12 * HOUR;
	vi.useFakeTimers({ toFake: ["Date"], now: start });
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("a version", () => {
	it("has the content and the authors of a group of doc changes, when a change comes 15 minutes later", async () => {
		const id = await newDoc("One.\n");
		await share(id, eve, "editor");
		at(5 * MINUTE);
		await write(id, "One. Two.\n", eve);
		at(20 * MINUTE - 1);
		await write(id, "One. Two. Three.\n");
		expect(await list(id)).toEqual([]);

		at(35 * MINUTE);
		const { revision } = await ada.call("docs.get", { item_id: id });
		await write(id, "New.\n", eve);
		const [version, ...others] = await list(id);
		expect(others).toEqual([]);
		expect(version).toMatchObject({
			revision,
			modified_at: new Date(start + 20 * MINUTE - 1).toISOString(),
			replaced_at: new Date(start + 35 * MINUTE).toISOString(),
			more_authors: 0,
		});
		expect(version?.authors.map((author) => author.principal_id)).toEqual([ada.id, eve.id]);
		const read = await ada.call("docs.get", { item_id: id, version_id: version?.id as string });
		expect(read).toMatchObject({ revision, markdown: "One. Two. Three.\n" });
		expect((await ada.call("docs.get", { item_id: id })).markdown).toBe("New.\n");
	});

	it("has the changes of a socket that the object did not write to `document` yet", async () => {
		const id = await newDoc("One.\n");
		const client = await DocClient.open({ space_id: ada.id, item_id: id }, bearer(ada.key));
		await client.type(0, " Typed.").flush();
		expect(JSON.stringify(await rows(id, "SELECT content FROM document"))).not.toContain("Typed.");
		at(15 * MINUTE);
		await client.type(0, " Later.").flush();
		const versions = await list(id);
		expect(versions).toHaveLength(1);
		expect(await ada.call("docs.get", { item_id: id, version_id: versions[0]?.id as string })).toMatchObject({
			markdown: "One. Typed.\n",
		});
	});

	it("has the tabs and the inputs of a sheet", async () => {
		const { item } = await ada.call("sheets.create", { name: "Budget", cells: [{ cell: "A1", input: "Rent" }] });
		const set = (input: string) =>
			ada.call("sheets.update_cells", { item_id: item.id, cells: [{ cell: "A1", input }] });
		at(MINUTE);
		await set("=1+1");
		at(16 * MINUTE);
		await set("Food");
		const versions = await list(item.id);
		expect(versions).toHaveLength(1);
		expect(versions[0]?.authors.map((author) => author.principal_id)).toEqual([ada.id]);
		const read = await ada.call("sheets.get", { item_id: item.id, version_id: versions[0]?.id as string });
		expect(read.revision).toBe(versions[0]?.revision);
		expect(read.cells).toEqual([expect.objectContaining({ cell: "A1", input: "=1+1", value: 2 })]);
	});

	it("comes one time each hour while a person works without a break", async () => {
		const id = await newDoc("0\n");
		for (let minute = 10; minute <= 130; minute += 10) {
			at(minute * MINUTE);
			await write(id, `${minute}\n`);
		}
		const texts = await Promise.all(
			(await list(id)).map(
				async ({ id: version_id }) => (await ada.call("docs.get", { item_id: id, version_id })).markdown,
			),
		);
		expect(texts).toEqual(["110\n", "50\n"]);
	});

	it("starts its days at the replacement, so old content stays after a change that comes 120 days later", async () => {
		const id = await newDoc("Old.\n");
		at(120 * DAY);
		await write(id, "New.\n");
		await runDurableObjectAlarm(documentOf(id));
		expect(await list(id)).toHaveLength(1);
		at(209 * DAY);
		await runDurableObjectAlarm(documentOf(id));
		expect(await list(id)).toHaveLength(1);
		at(210 * DAY);
		expect(await list(id)).toEqual([]);
		// The alarm of day 209 set the next look, 7 days later.
		at(216 * DAY);
		await runDurableObjectAlarm(documentOf(id));
		expect(await rows(id, "SELECT id FROM versions")).toEqual([]);
	});
});

describe("the versions that stay", () => {
	/** A Wednesday at noon UTC. */
	const now = Date.UTC(2026, 11, 30, 12);
	/** Versions with one replacement each `every`, newest first. */
	const versions = (count: number, every: number, size = 1): AgedVersion[] =>
		Array.from({ length: count }, (_, index) => ({
			revision: count - index,
			replacedAt: now - index * every,
			size,
			reason: null,
		}));
	const ages = (kept: AgedVersion[]) => kept.map((version) => (now - version.replacedAt) / DAY);

	it("are all of 24 hours, then one for each day, each week and each month, to the limit of the setting", () => {
		// Six versions each day, for three years.
		const all = versions(3 * 365 * 6, 4 * HOUR);
		const unlimited = keptVersions(all, now, null);
		// Today from 00:00 to 12:00 has four, and the evening before has two that are not the last one of the day.
		expect(unlimited.recent.map((version) => (now - version.replacedAt) / HOUR)).toEqual([0, 4, 8, 12, 20]);
		const days = ages(unlimited.old);
		expect(days.filter((age) => age <= 30)).toHaveLength(30);
		const weeks = days.filter((age) => age > 30 && age <= 365);
		expect(weeks.length).toBeGreaterThanOrEqual(47);
		expect(weeks.length).toBeLessThanOrEqual(48);
		// The last version of a week is of a Sunday.
		for (const age of weeks) expect(new Date(now - age * DAY).getUTCDay()).toBe(0);
		const months = days.filter((age) => age > 365).map((age) => new Date(now - age * DAY).toISOString().slice(0, 7));
		expect(new Set(months).size).toBe(months.length);
		expect(months.length).toBeGreaterThanOrEqual(23);

		expect(Math.max(...ages(keptVersions(all, now, 90).old))).toBeLessThan(90);
		expect(keptVersions(all, now, 90).old).toEqual(
			unlimited.old.filter((version) => now - version.replacedAt < 90 * DAY),
		);
	});

	it("keep their place in a group when they are looked at again on a later day", () => {
		// The object deletes the others, so the next look must select from the versions that stayed.
		let all = versions(60 * 6, 4 * HOUR);
		for (let day = 0; day < 60; day++) {
			const { recent, old } = keptVersions(all, now + day * DAY, null);
			all = [...recent, ...old].sort((a, b) => b.revision - a.revision);
		}
		const direct = keptVersions(versions(60 * 6, 4 * HOUR), now + 59 * DAY, null);
		expect(all).toEqual(direct.old);
	});

	it("keep one for a month when the first look comes a year later", () => {
		// The last version of December is in the week of the January version, and it is still in the group of the weeks.
		const [january, late, december] = [Date.UTC(2026, 0, 2), Date.UTC(2025, 11, 30), Date.UTC(2025, 11, 20)].map(
			(replacedAt, index) => ({ revision: 3 - index, replacedAt, size: 1, reason: null }),
		) as [AgedVersion, AgedVersion, AgedVersion];
		expect(keptVersions([january, late, december], late.replacedAt + 364.5 * DAY, null).old).toEqual([
			january,
			december,
		]);
	});

	it("lose the oldest one of their own group over its limits", () => {
		const recent = versions(VERSION_LIMITS.recent + 10, MINUTE);
		const yesterday = { revision: 0, replacedAt: now - DAY, size: 1, reason: null };
		const kept = keptVersions([...recent, yesterday], now, null);
		expect(kept.recent).toEqual(recent.slice(0, VERSION_LIMITS.recent));
		expect(kept.old).toEqual([yesterday]);

		// 100 KB more than half of the limit, so only one of the large versions fits.
		const large = versions(3, MINUTE, VERSION_LIMITS.recentBytes / 2 + 100_000);
		expect(keptVersions(large, now, null).recent).toEqual(large.slice(0, 1));
		const months = versions(VERSION_LIMITS.old + 5, 31 * DAY);
		expect(keptVersions(months, now, null).old).toHaveLength(VERSION_LIMITS.old);
		expect(keptVersions(months, now, null).recent).toHaveLength(1);
	});

	it("stay when a caller makes many restores, or an agent and a person take turns", () => {
		const ordinary = versions(VERSION_LIMITS.recent, MINUTE).map((version) => ({
			...version,
			replacedAt: version.replacedAt - HOUR,
		}));
		const special = (reason: "restore" | "agent" | "manual", count: number, size: number) =>
			versions(count, 1000, size).map((version) => ({
				...version,
				revision: version.revision + 1000,
				reason,
			}));
		const many = special("restore", 60, 1);
		expect(keptVersions([...many, ...ordinary], now, null).recent).toEqual([
			...many.slice(0, VERSION_LIMITS.restores),
			...ordinary.slice(0, VERSION_LIMITS.recent - VERSION_LIMITS.restores),
		]);
		const large = special("restore", 8, 1024 * 1024);
		expect(keptVersions([...large, ...ordinary], now, null).recent).toEqual([
			...large.slice(0, 4),
			...ordinary.slice(0, VERSION_LIMITS.recent - 4),
		]);
		const agents = special("agent", 60, 1);
		expect(keptVersions([...agents, ...ordinary], now, null).recent).toEqual([
			...agents.slice(0, VERSION_LIMITS.agents),
			...ordinary.slice(0, VERSION_LIMITS.recent - VERSION_LIMITS.agents),
		]);
		const manual = special("manual", 60, 1024 * 1024);
		expect(keptVersions([...manual, ...ordinary], now, null).recent).toEqual([
			...manual.slice(0, 4),
			...ordinary.slice(0, VERSION_LIMITS.recent - 4),
		]);
	});
});

describe("the access to versions", () => {
	async function docWithVersion() {
		const id = await newDoc("Secret.\n");
		at(HOUR);
		await write(id, "Public.\n");
		const [version] = await list(id);
		return { item: { space_id: ada.id, item_id: id }, version_id: version?.id as string };
	}

	it("is for editors: a person, an agent or a service account with a grant, and a delegated token with drive.read", async () => {
		const { item, version_id } = await docWithVersion();
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "CI Pipeline",
			address: "ci@dock.test",
			description: "Posts build results",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "deploy" });
		const service: Actor = {
			id: principal.id,
			address: principal.address,
			key: api_key.secret,
			call: api(api_key.secret),
		};
		for (const actor of [eve, bot, service]) {
			expect(await codeOf(actor.call("versions.list", item))).toBe("not_found");
			await share(item.item_id, actor, "viewer");
			expect((await actor.call("docs.get", item)).markdown).toBe("Public.\n");
			expect(await codeOf(actor.call("versions.list", item))).toBe("forbidden");
			expect(await codeOf(actor.call("docs.get", { ...item, version_id }))).toBe("forbidden");
			await share(item.item_id, actor, "editor");
			expect(await actor.call("versions.list", item)).toMatchObject({ versions: [{ id: version_id }], max_days: 90 });
			expect((await actor.call("docs.get", { ...item, version_id })).markdown).toBe("Secret.\n");
		}
		expect((await callTool(bot.key, "versions_list", item)).structuredContent).toMatchObject({
			versions: [{ id: version_id }],
		});

		const token = async (scopes: string[]) =>
			api(
				(await ada.call("account.create_api_key", { label: "part", scopes } as InputOf<"account.create_api_key">))
					.api_key.secret,
			);
		expect((await (await token(["drive.read"]))("versions.list", item)).versions).toHaveLength(1);
		expect(await codeOf((await token(["mail.read"]))("versions.list", item))).toBe("forbidden");
		expect(await codeOf((await token(["drive.read"]))("versions.delete", { ...item, version_ids: [version_id] }))).toBe(
			"forbidden",
		);
	});

	it("is for the editors of a sheet, and not for its viewers", async () => {
		const { item } = await ada.call("sheets.create", { name: "Budget", cells: [{ cell: "A1", input: "Secret" }] });
		at(HOUR);
		await ada.call("sheets.update_cells", { item_id: item.id, cells: [{ cell: "A1", input: "Public" }] });
		const [version] = await list(item.id);
		const input = { space_id: ada.id, item_id: item.id, version_id: version?.id as string };
		await share(item.id, eve, "viewer");
		expect(await codeOf(eve.call("sheets.get", input))).toBe("forbidden");
		await share(item.id, eve, "editor");
		expect((await eve.call("sheets.get", input)).cells).toMatchObject([{ input: "Secret" }]);
	});

	it("is closed for the public link, for an agent on a public item, and in the trash", async () => {
		const { item, version_id } = await docWithVersion();
		await share(item.item_id, bot, "editor");
		await ada.call("drive.set_general_access", { item_id: item.item_id, audience: "public" });
		expect(await codeOf(bot.call("versions.list", item))).toBe("forbidden");
		expect(await codeOf(bot.call("docs.get", { ...item, version_id }))).toBe("forbidden");
		const anonymous = await request(`/api/v1/public/docs/${ada.id}/${item.item_id}?version_id=${version_id}`);
		expect(anonymous.status).toBe(200);
		const text = await anonymous.text();
		expect(text).toContain("Public.");
		expect(text).not.toContain("Secret.");
		await ada.call("drive.trash_items", { item_ids: [item.item_id] });
		expect(await codeOf(ada.call("versions.list", item))).toBe("invalid");
		await ada.call("drive.restore_items", { item_ids: [item.item_id] });
		expect(await list(item.item_id)).toHaveLength(1);
	});

	it("is not for a file, and a version of one doc is not in a different doc", async () => {
		const { item, version_id } = await docWithVersion();
		const other = await newDoc("Other.\n");
		expect(await codeOf(ada.call("docs.get", { item_id: other, version_id }))).toBe("not_found");
		await expect(ada.call("drive.list_versions", { item_id: item.item_id })).rejects.toThrow("versions.list");
	});
});

describe("the delete of versions", () => {
	it("is for the owner, and dry_run changes nothing", async () => {
		const id = await newDoc("One.\n");
		await share(id, eve, "editor");
		for (const hour of [1, 2]) {
			at(hour * HOUR);
			await write(id, `${hour}\n`);
		}
		const [second, first] = await list(id);
		const input = { space_id: ada.id, item_id: id, version_ids: [first?.id as string, `dvr_${"0".repeat(26)}`] };
		expect(await codeOf(eve.call("versions.delete", { ...input, dry_run: true }))).toBe("forbidden");
		expect(await ada.call("versions.delete", { ...input, dry_run: true })).toEqual({
			deleted_ids: [first?.id],
			dry_run: true,
		});
		expect(await list(id)).toHaveLength(2);
		const lines = vi.spyOn(console, "log");
		expect(await ada.call("versions.delete", input)).toEqual({ deleted_ids: [first?.id], dry_run: false });
		const audits = lines.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('"versions.delete"'));
		expect(audits.map((line) => JSON.parse(line))).toEqual([
			expect.objectContaining({ audit: true, actor: ada.id, target: id, versions: 1 }),
		]);
		expect((await list(id)).map((version) => version.id)).toEqual([second?.id]);
		expect(await codeOf(ada.call("docs.get", { item_id: id, version_id: first?.id as string }))).toBe("not_found");
		expect((await ada.call("versions.delete", input)).deleted_ids).toEqual([]);
	});

	it("is for a manager of a shared drive, and not for its editors", async () => {
		const { shared_drive } = await owner.call("drive.create_shared_drive", {
			name: "Finance",
			members: [
				{ principal_id: ada.id, role: "manager" },
				{ principal_id: eve.id, role: "editor" },
			],
		});
		const space_id = shared_drive.id;
		const { item } = await eve.call("docs.create", { space_id, name: "Plan", markdown: "One.\n" });
		at(HOUR);
		await eve.call("docs.update", { space_id, item_id: item.id, markdown: "Two.\n" });
		const { versions } = await eve.call("versions.list", { space_id, item_id: item.id });
		const input = { space_id, item_id: item.id, version_ids: versions.map((version) => version.id) };
		expect(input.version_ids).toHaveLength(1);
		expect(await codeOf(eve.call("versions.delete", input))).toBe("forbidden");
		expect((await ada.call("versions.delete", input)).deleted_ids).toEqual(input.version_ids);
	});
});

describe("the images of versions", () => {
	const be32 = (value: number) => [0, 0, value >> 8, value & 0xff];
	const PNG = btoa(
		String.fromCharCode(
			...[0x89, 0x50, 0x4e, 0x47, 13, 10, 0x1a, 10, ...be32(13), 0x49, 0x48, 0x44, 0x52],
			...[...be32(4), ...be32(3), 8, 6, 0, 0, 0],
		),
	);
	const keysOf = async (itemId: string) =>
		(await env.BLOBS.list({ prefix: `document/${itemId}/` })).objects.map((object) => object.key);

	/** A doc whose version has an image that the content does not use for more than a day. */
	async function docWithOldImage() {
		const id = await newDoc("Text.\n");
		const { image } = await ada.call("docs.upload_image", { item_id: id, content_base64: PNG });
		const content = {
			type: "doc",
			content: [{ type: "paragraph", content: [{ type: "image", attrs: { id: image.id } }] }],
		} as never;
		await ada.call("docs.update", { item_id: id, content });
		at(HOUR);
		await write(id, "No image.\n");
		at(HOUR + DAY);
		await runDurableObjectAlarm(documentOf(id));
		const [version] = await list(id);
		return { id, image, content, version_id: version?.id as string };
	}

	it("stay for the version only: the doc, its viewers and its limit do not have them", async () => {
		const { id, image, version_id } = await docWithOldImage();
		expect(await keysOf(id)).toHaveLength(1);
		const old = await ada.call("docs.get", { item_id: id, version_id });
		expect(old.images).toEqual([image]);
		expect((await ada.call("docs.get_image", { item_id: id, image_id: image.id, version_id })).content_base64).toBe(
			PNG,
		);

		expect((await ada.call("docs.get", { item_id: id })).images).toEqual([]);
		expect(await codeOf(ada.call("docs.get_image", { item_id: id, image_id: image.id }))).toBe("not_found");
		await share(id, eve, "viewer");
		const viewed = { space_id: ada.id, item_id: id, image_id: image.id };
		expect(await codeOf(eve.call("docs.get_image", viewed))).toBe("not_found");
		expect(await codeOf(eve.call("docs.get_image", { ...viewed, version_id }))).toBe("forbidden");
		expect(await rows(id, "SELECT COUNT(*) AS n FROM attachments")).toEqual([{ n: 0 }]);
	});

	it("are not in a copy of the doc, and the versions are not in it", async () => {
		const { id } = await docWithOldImage();
		const { item: copy } = await ada.call("drive.copy_item", { item_id: id });
		expect((await ada.call("docs.get", { item_id: copy.id })).images).toEqual([]);
		expect(await keysOf(copy.id)).toEqual([]);
		expect(await list(copy.id)).toEqual([]);
	});

	it("are in a backup, and come back with their versions", async () => {
		const { id, image, version_id } = await docWithOldImage();
		await restore(id, await exported(id));
		await runDurableObjectAlarm(documentOf(id));
		const input = { item_id: id, image_id: image.id, version_id };
		expect((await ada.call("docs.get_image", input)).content_base64).toBe(PNG);
		await ada.call("versions.delete", { item_id: id, version_ids: [version_id] });
		await runDurableObjectAlarm(documentOf(id));
		expect(await keysOf(id)).toEqual([]);
	});

	it("come back to the doc with a copy of the same image, and keep their bytes", async () => {
		const { id, image, content, version_id } = await docWithOldImage();
		// A second doc has the image under the same id. It gets a copy back.
		const other = await newDoc("Other.\n");
		await runInDurableObject(documentOf(id), (_instance, state) =>
			state.storage.sql.exec("SELECT id FROM kept_attachments").one(),
		);
		await env.BLOBS.put(`document/${other}/${image.id}`, "x");
		await runInDurableObject(documentOf(other), (instance) =>
			instance.addAttachment({
				id: image.id,
				blobKey: `document/${other}/${image.id}`,
				size: image.size,
				meta: JSON.stringify({ mime_type: "image/png", width: 4, height: 3, name: null, untrusted: false }),
				limit: 200,
				used: false,
			}),
		);
		await ada.call("docs.copy_image", { item_id: id, from_item_id: other, from_image_id: image.id });
		expect(await rows(id, "SELECT id FROM kept_attachments")).toEqual([]);
		await ada.call("docs.update", { item_id: id, content });
		// The version goes away, and the doc still uses the image.
		await ada.call("versions.delete", { item_id: id, version_ids: [version_id] });
		at(3 * DAY);
		await runDurableObjectAlarm(documentOf(id));
		expect(await keysOf(id)).toHaveLength(1);
		expect((await ada.call("docs.get", { item_id: id })).images.map((entry) => entry.id)).toEqual([image.id]);
	});

	it("leave R2 when the last version with them goes away", async () => {
		const { id, version_id } = await docWithOldImage();
		await ada.call("versions.delete", { item_id: id, version_ids: [version_id] });
		await runDurableObjectAlarm(documentOf(id));
		expect(await keysOf(id)).toEqual([]);
	});

	it("have a limit: over it, the oldest version goes away", async () => {
		const id = await newDoc("0\n");
		for (const hour of [1, 2, 3]) {
			at(hour * HOUR);
			await write(id, `${hour}\n`);
		}
		// 100 images for each version, that no other version has.
		await runInDurableObject(documentOf(id), (_instance, state) => {
			state.storage.sql.exec(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
				INSERT INTO version_attachments (revision, attachment_id)
				SELECT v.revision, 'img_' || v.revision || '_' || n.i FROM versions v, n`,
			);
		});
		const before = await list(id);
		expect(before).toHaveLength(3);
		at(4 * HOUR);
		await write(id, "4\n");
		expect((await list(id)).slice(1)).toEqual(before.slice(0, 2));
	});
});

describe("the setting of the version history", () => {
	const threeVersions = async () => {
		const id = await newDoc("0\n");
		for (const day of [10, 15]) {
			at(day * DAY);
			await write(id, `${day}\n`);
		}
		at(20 * DAY);
		return id;
	};

	it("hides the versions that are too old at once, and the alarm deletes them", async () => {
		const id = await threeVersions();
		const [newer, older] = await list(id);
		expect(await keep(7)).toEqual({ max_days: 7 });
		expect(await ada.call("versions.list", { item_id: id })).toEqual({ versions: [newer], max_days: 7 });
		expect(await codeOf(ada.call("docs.get", { item_id: id, version_id: older?.id as string }))).toBe("not_found");
		// The rows are there until the alarm. Then a higher number does not bring them back.
		expect(await rows(id, "SELECT id FROM versions")).toHaveLength(2);
		await runDurableObjectAlarm(documentOf(id));
		await keep(365);
		expect(await list(id)).toEqual([newer]);
	});

	it("deletes nothing for its age when the object cannot read the setting, and the object tries again", async () => {
		const id = await threeVersions();
		await keep(7);
		await env.DIRECTORY.prepare("ALTER TABLE version_settings RENAME TO version_settings_away").run();
		try {
			await runDurableObjectAlarm(documentOf(id));
		} finally {
			await env.DIRECTORY.prepare("ALTER TABLE version_settings_away RENAME TO version_settings").run();
		}
		expect(await rows(id, "SELECT id FROM versions")).toHaveLength(2);
		const alarm = await runInDurableObject(documentOf(id), (_instance, state) => state.storage.getAlarm());
		expect(alarm).toBeGreaterThan(Date.now());
		expect(alarm).toBeLessThanOrEqual(Date.now() + HOUR);
		at(20 * DAY + HOUR);
		await runDurableObjectAlarm(documentOf(id));
		expect(await rows(id, "SELECT id FROM versions")).toHaveLength(1);
	});

	it("wakes a document at least one time in 7 days, and a document with no version never", async () => {
		// A sheet has no log, so no other work sets an alarm.
		const { item } = await ada.call("sheets.create", { name: "Budget" });
		const id = item.id;
		for (const input of ["1", "2"])
			await ada.call("sheets.update_cells", { item_id: id, cells: [{ cell: "A1", input }] });
		at(DAY);
		await ada.call("sheets.update_cells", { item_id: id, cells: [{ cell: "A1", input: "3" }] });
		at(3 * DAY);
		await runDurableObjectAlarm(documentOf(id));
		const alarmOf = () => runInDurableObject(documentOf(id), (_instance, state) => state.storage.getAlarm());
		expect(await alarmOf()).toBe(Date.now() + 7 * DAY);
		at(200 * DAY);
		await runDurableObjectAlarm(documentOf(id));
		expect(await alarmOf()).toBeNull();
	});

	it("keeps a version of two years with no time limit", async () => {
		await keep(null);
		const id = await threeVersions();
		at(750 * DAY);
		await runDurableObjectAlarm(documentOf(id));
		expect(await ada.call("versions.list", { item_id: id })).toMatchObject({ versions: [{}], max_days: null });
	});

	it("is for each person to read, and for an owner or an admin with each human scope to change", async () => {
		expect(await ada.call("versions.get_settings", {})).toEqual({ max_days: 90 });
		const change = { max_days: 7 };
		expect(await codeOf(ada.call("versions.update_settings", change))).toBe("forbidden");
		expect(await codeOf(bot.call("versions.update_settings", change))).toBe("forbidden");
		expect(await codeOf(bot.call("versions.get_settings", {}))).toBe("forbidden");
		const { api_key } = await owner.call("account.create_api_key", {
			label: "part",
			scopes: ["directory.read", "directory.write"],
		});
		expect(await codeOf(api(api_key.secret)("versions.update_settings", change))).toBe("forbidden");
		for (const max_days of [6, 366, 7.5]) {
			expect(await codeOf(owner.call("versions.update_settings", { max_days }))).toBe("invalid");
		}
		expect(await sessionApi(await signIn(owner.address))("versions.update_settings", { max_days: null })).toEqual({
			max_days: null,
		});
		expect(await ada.call("versions.get_settings", {})).toEqual({ max_days: null });
	});
});

describe("a backup of a document with versions", () => {
	it("brings back the versions, and the first change after it makes a version without authors", async () => {
		const id = await newDoc("One.\n");
		at(HOUR);
		await write(id, "Two.\n");
		const version_id = (await list(id))[0]?.id as string;
		await ada.call("versions.update", { item_id: id, version_id, name: "Final" });
		const before = await list(id);
		const records = await exported(id);
		await ada.call("versions.delete", { item_id: id, version_ids: before.map((version) => version.id) });
		await restore(id, records);

		expect(await list(id)).toEqual(before);
		await write(id, "Three.\n");
		const [newest, ...others] = await list(id);
		expect(others).toEqual(before);
		expect(newest?.authors).toEqual([]);
		expect((await ada.call("docs.get", { item_id: id, version_id: newest?.id as string })).markdown).toBe("Two.\n");
	});

	it("from a release that had no versions restores too, and the document then makes versions", async () => {
		const id = await newDoc("One.\n");
		const added = ["versions", "version_attachments", "kept_attachments", "version_state"];
		const records = (await exported(id)).flatMap((record) => {
			if (record.t === "rows") return added.includes(record.table as string) ? [] : [record];
			if (record.t === "ddl") {
				const items = record.items as { tbl_name: string }[];
				expect(items.map((item) => item.tbl_name)).toEqual(expect.arrayContaining(["versions"]));
				return [{ ...record, items: items.filter((item) => !added.includes(item.tbl_name)) }];
			}
			if (record.t === "end") {
				const tables = Object.entries(record.tables as Record<string, number>);
				return [{ ...record, tables: Object.fromEntries(tables.filter(([name]) => !added.includes(name))) }];
			}
			return [record];
		});
		await restore(id, records);
		expect(await rows(id, "SELECT name FROM sqlite_master WHERE name = 'versions'")).toEqual([]);
		await runDurableObjectAlarm(documentOf(id));
		expect(await list(id)).toEqual([]);
		await write(id, "Two.\n");
		expect(await list(id)).toMatchObject([{ authors: [], more_authors: 0 }]);
	});
});
