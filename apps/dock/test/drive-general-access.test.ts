import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { GeneralRole, InputOf, OutputOf } from "@asterra/contracts";
import { DRIVE_LIMITS, publicDocImagePath, publicDocPath, publicSheetPath } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriveSpaceDO } from "../src/drive/space.ts";
import { clientNetwork } from "../src/platform/index.ts";
import {
	type Actor,
	api,
	base64,
	callTool,
	codeOf,
	createActor,
	drainDrive,
	PASSWORD,
	request,
	seedOrg,
} from "./helpers.ts";

// Three settings open an item without a grant for each reader: a shared drive that is open to everyone in the
// organization, the general access of an item, and a public link. Ada manages the drive, Nora is a person with no
// membership and no grant, and the bot is an agent with no membership and no grant.
let owner: Actor;
let ada: Actor;
let nora: Actor;
let bot: Actor;
let driveId: string;

const person = (name: string) =>
	createActor(owner, {
		kind: "human",
		display_name: name,
		address: `${name.toLowerCase()}@dock.test`,
		password: PASSWORD,
	});

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	nora = await person("Nora");
	driveId = (
		await owner.call("drive.create_shared_drive", {
			name: "Handbook",
			members: [{ principal_id: ada.id, role: "manager" }],
		})
	).shared_drive.id;
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** A picture of one pixel. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const drive = (id: string) => env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(id));

const addMember = (principalId: string, role: GeneralRole) =>
	ada.call("drive.add_shared_drive_members", {
		drive_id: driveId,
		members: [{ principal_id: principalId, role }],
	});

/** The log lines of a call that have `msg`. */
async function linesOf(msg: string, run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
	const spy = vi.spyOn(console, "log");
	await run();
	const lines = spy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
	spy.mockRestore();
	return lines.filter((line) => line.msg === msg);
}

/** A service account with no membership and no grant. */
async function serviceAccount(): Promise<Actor> {
	const { principal } = await owner.call("directory.create_service_account", {
		display_name: "Exporter",
		address: "exporter@dock.test",
		description: "Copies the handbook",
		sponsor_id: ada.id,
	});
	const { api_key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "deploy" });
	return { id: principal.id, address: principal.address, key: api_key.secret, call: api(api_key.secret) };
}

const doc = async (actor: Actor, name: string, extra: { space_id?: string; parent_id?: string } = {}) =>
	(await actor.call("docs.create", { name, markdown: `# ${name}`, ...extra })).item;

const open = (actor: Actor, itemId: string, input: Omit<InputOf<"drive.set_general_access">, "item_id">) =>
	actor.call("drive.set_general_access", { item_id: itemId, ...input });

const openDrive = (role: GeneralRole | null, actor = ada) =>
	actor.call("drive.set_shared_drive_access", { drive_id: driveId, everyone_role: role });

const read = (actor: Actor, item: { id: string; space_id: string }) =>
	actor.call("docs.get", { space_id: item.space_id, item_id: item.id });

const linksOf = async (actor: Actor, ...items: { id: string; space_id: string }[]) =>
	(await actor.call("drive.resolve_links", { links: items.map((item) => `${item.space_id}/${item.id}`).join(",") }))
		.links;

const listed = async (actor: Actor, input: InputOf<"drive.list_shared_drives"> = {}) =>
	(await actor.call("drive.list_shared_drives", input)).shared_drives.map(({ name, role, everyone_role }) => ({
		name,
		role,
		everyone_role,
	}));

describe("drive.set_shared_drive_access", () => {
	it("gives each person the role at once, in the drive and in the list, and takes it away again", async () => {
		const item = await doc(ada, "Holidays", { space_id: driveId });
		expect(await listed(nora)).toEqual([]);
		expect(await codeOf(read(nora, item))).toBe("not_found");

		const { shared_drive } = await openDrive("viewer");
		// Everyone is not a member: the count and the list of the members stay.
		expect(shared_drive).toMatchObject({ role: "manager", everyone_role: "viewer", member_count: 1 });
		expect(await listed(nora)).toEqual([{ name: "Handbook", role: "viewer", everyone_role: "viewer" }]);
		expect((await read(nora, item)).item.role).toBe("viewer");
		expect((await nora.call("drive.get_shared_drive", { drive_id: driveId })).members).toHaveLength(1);
		expect(await codeOf(nora.call("docs.create", { name: "Mine", space_id: driveId }))).toBe("forbidden");
		// A person who joins the organization later has the role too.
		expect(await listed(await person("Zed"))).toHaveLength(1);

		await openDrive("editor");
		expect((await doc(nora, "Mine", { space_id: driveId })).role).toBe("editor");
		expect(await codeOf(nora.call("drive.delete_items", { space_id: driveId, item_ids: [item.id] }))).toBe("forbidden");

		await openDrive(null);
		expect(await listed(nora)).toEqual([]);
		expect(await codeOf(read(nora, item))).toBe("not_found");
	});

	it("never lowers the role of a member, and raises a viewer", async () => {
		await ada.call("drive.add_shared_drive_members", {
			drive_id: driveId,
			members: [{ principal_id: nora.id, role: "viewer" }],
		});
		await openDrive("editor");
		expect(await listed(nora)).toEqual([{ name: "Handbook", role: "editor", everyone_role: "editor" }]);
		expect((await nora.call("drive.get_about", { space_id: driveId })).role).toBe("editor");
		await openDrive("viewer");
		expect(await listed(ada)).toEqual([{ name: "Handbook", role: "manager", everyone_role: "viewer" }]);
	});

	it("opens to agents and to service accounts only with the setting of each kind", async () => {
		const item = await doc(ada, "Holidays", { space_id: driveId });
		const exporter = await serviceAccount();
		const set = (
			open: { open_to_agents?: boolean; open_to_service_accounts?: boolean },
			role: "viewer" | null = "viewer",
		) => ada.call("drive.set_shared_drive_access", { drive_id: driveId, everyone_role: role, ...open });
		const closed = async (account: Actor) => {
			expect(await listed(account)).toEqual([]);
			expect(await codeOf(read(account, item))).toBe("not_found");
			expect(await codeOf(account.call("drive.get_shared_drive", { drive_id: driveId }))).toBe("not_found");
		};
		const opened = async (account: Actor) => {
			expect(await listed(account)).toEqual([{ name: "Handbook", role: "viewer", everyone_role: "viewer" }]);
			expect((await read(account, item)).item.role).toBe("viewer");
			expect(await codeOf(account.call("docs.create", { name: "Mine", space_id: driveId }))).toBe("forbidden");
		};
		await set({});
		await closed(bot);
		await closed(exporter);

		const { shared_drive } = await set({ open_to_agents: true });
		expect(shared_drive).toMatchObject({ open_to_agents: true, open_to_service_accounts: false });
		await opened(bot);
		await closed(exporter);
		const access = await ada.call("drive.list_permissions", { space_id: driveId, item_id: item.id });
		expect(access).toMatchObject({ drive_open_to_agents: true, drive_open_to_service_accounts: false });

		await set({ open_to_service_accounts: true });
		await closed(bot);
		await opened(exporter);
		expect(await codeOf(set({ open_to_agents: true }, null))).toBe("invalid");
		await set({}, null);
		await closed(exporter);
	});

	it("opens to an agent only as far as the Drive scopes of the agent go", async () => {
		const item = await doc(ada, "Holidays", { space_id: driveId });
		const agent = (name: string, legacyScopes: string[]) =>
			createActor(owner, { kind: "agent", display_name: name, address: `${name}@dock.test`, legacyScopes });
		const mailer = await agent("mailer", ["mail.read"]);
		const reader = await agent("reader", ["drive.read"]);
		await ada.call("drive.set_shared_drive_access", {
			drive_id: driveId,
			everyone_role: "editor",
			open_to_agents: true,
		});
		const inDrive = { audience: "organization", role: "editor", open_to_agents: true } as const;
		await open(ada, item.id, { space_id: driveId, ...inDrive });
		expect((await read(bot, item)).item.role).toBe("editor");
		expect((await read(reader, item)).item.role).toBe("viewer");
		expect(await listed(reader)).toEqual([{ name: "Handbook", role: "viewer", everyone_role: "editor" }]);
		expect(await codeOf(reader.call("docs.create", { name: "Mine", space_id: driveId }))).toBe("forbidden");
		expect(await codeOf(read(mailer, item))).toBe("not_found");
		expect(await codeOf(mailer.call("drive.get_shared_drive", { drive_id: driveId }))).toBe("not_found");
		expect(await listed(mailer)).toEqual([]);
		// The role counts for a new item, and for a move into the drive, which the drive decides after the call.
		expect((await doc(bot, "Notes", { space_id: driveId })).role).toBe("editor");
		const report = await doc(bot, "Report");
		await bot.call("drive.move_to_drive", { item_ids: [report.id], target_space_id: driveId });
		await drainDrive(bot.id);
		expect((await read(bot, { id: report.id, space_id: driveId })).item.name).toBe("Report");
		// The same rule for the setting of an item that is not in a shared drive.
		const own = await doc(ada, "Plan");
		await open(ada, own.id, inDrive);
		expect((await read(reader, own)).item.role).toBe("viewer");
		expect(await codeOf(read(mailer, own))).toBe("not_found");
	});

	it.each([
		["editor", ["drive.read"], "viewer"],
		["editor", ["drive.read", "drive.comment"], "commenter"],
		["editor", ["drive.read", "drive.write"], "editor"],
		["commenter", ["drive.read"], "viewer"],
		["commenter", ["drive.read", "drive.write"], "viewer"],
		["commenter", ["drive.read", "drive.comment"], "commenter"],
		["viewer", ["drive.read", "drive.comment", "drive.write"], "viewer"],
	] as const)("gives, from the open role %s, an agent with %j the role %s", async (role, legacyScopes, given) => {
		const item = await doc(ada, "Holidays", { space_id: driveId });
		const own = await doc(ada, "Plan");
		const agent = await createActor(owner, {
			kind: "agent",
			display_name: "Helper",
			address: "helper@dock.test",
			legacyScopes,
		});
		await ada.call("drive.set_shared_drive_access", { drive_id: driveId, everyone_role: role, open_to_agents: true });
		await open(ada, own.id, { audience: "organization", role, open_to_agents: true });
		expect((await read(agent, item)).item.role).toBe(given);
		expect((await read(agent, own)).item.role).toBe(given);
		expect(await listed(agent)).toEqual([{ name: "Handbook", role: given, everyone_role: role }]);
		// The role of a member and of a grant does not need the scope.
		await addMember(agent.id, "commenter");
		await ada.call("drive.share_item", { item_id: own.id, principal_id: agent.id, role: "commenter" });
		const kept = given === "editor" ? "editor" : "commenter";
		expect((await read(agent, item)).item.role).toBe(kept);
		expect((await read(agent, own)).item.role).toBe(kept);
		expect(await listed(agent)).toEqual([{ name: "Handbook", role: kept, everyone_role: role }]);
	});

	it.each([
		["commenter", "viewer", "commenter"],
		["viewer", "commenter", "commenter"],
		["editor", "commenter", "editor"],
	] as const)("gives a member with the role %s in a drive open as %s the role %s", async (member, everyone, role) => {
		const item = await doc(ada, "Holidays", { space_id: driveId });
		await addMember(nora.id, member);
		await openDrive(everyone);
		expect((await read(nora, item)).item.role).toBe(role);
		expect(await listed(nora)).toEqual([{ name: "Handbook", role, everyone_role: everyone }]);
	});

	it("shows in the list of all drives of an admin, with the role that the admin has", async () => {
		const others = async () => (await listed(owner, { all: "true" })).filter((entry) => entry.name === "Handbook");
		await owner.call("drive.remove_shared_drive_member", { drive_id: driveId, principal_id: owner.id });
		expect(await others()).toEqual([{ name: "Handbook", role: null, everyone_role: null }]);
		await openDrive("editor");
		expect(await others()).toEqual([{ name: "Handbook", role: "editor", everyone_role: "editor" }]);
	});

	it("works as an MCP tool, and writes an audit line", async () => {
		const lines = await linesOf("audit", async () => {
			const result = await callTool(ada.key, "drive_set_shared_drive_access", {
				drive_id: driveId,
				everyone_role: "viewer",
			});
			expect(result.isError ?? false).toBe(false);
		});
		expect(lines).toContainEqual(expect.objectContaining({ space: driveId }));
		expect(await listed(nora)).toHaveLength(1);
	});

	it("is for a manager, an owner or an admin only", async () => {
		// Nora has no role, so the drive does not exist for her.
		expect(await codeOf(openDrive("editor", nora))).toBe("not_found");
		await ada.call("drive.add_shared_drive_members", {
			drive_id: driveId,
			members: [
				{ principal_id: nora.id, role: "editor" },
				{ principal_id: bot.id, role: "editor" },
			],
		});
		expect(await codeOf(openDrive("editor", nora))).toBe("forbidden");
		expect(await codeOf(openDrive("editor", bot))).toBe("forbidden");
		const { api_key: reader } = await ada.call("account.create_api_key", { label: "read", scopes: ["drive.read"] });
		expect(
			await codeOf(api(reader.secret)("drive.set_shared_drive_access", { drive_id: driveId, everyone_role: "viewer" })),
		).toBe("forbidden");
		// The owner of the organization is not a member.
		expect((await openDrive("viewer", owner)).shared_drive.everyone_role).toBe("viewer");
	});
});

describe("drive.set_general_access for the organization", () => {
	it("opens a personal item to each person, and not to an agent", async () => {
		const item = await doc(ada, "Plan");
		expect(item.shared).toBe(false);
		const { general_access } = await open(ada, item.id, { audience: "organization" });
		expect(general_access).toMatchObject({
			audience: "organization",
			role: "viewer",
			item_id: item.id,
			inherited: false,
			set_by: { principal_id: ada.id },
		});
		expect((await read(nora, item)).item).toMatchObject({ role: "viewer", shared: true });
		expect(await codeOf(nora.call("docs.update", { space_id: ada.id, item_id: item.id, markdown: "x" }))).toBe(
			"forbidden",
		);
		expect(await codeOf(read(bot, item))).toBe("not_found");
		// The item opens by its link. It does not go into the shared view of each person.
		await drainDrive(ada.id);
		expect((await nora.call("drive.list_items", { view: "shared" })).items).toEqual([]);

		await open(ada, item.id, { audience: "organization", role: "editor" });
		await nora.call("docs.update", { space_id: ada.id, item_id: item.id, markdown: "# New" });
		// An editor cannot share, so an editor cannot change who opens the item.
		expect(await codeOf(open(nora, item.id, { space_id: ada.id, audience: "public" }))).toBe("forbidden");

		expect((await open(ada, item.id, { audience: "restricted" })).general_access).toBeNull();
		expect(await codeOf(read(nora, item))).toBe("not_found");
	});

	it("opens an item to agents and service accounts only when a person sets it, and keeps it in a move", async () => {
		const exporter = await serviceAccount();
		const item = await doc(ada, "Plan");
		await open(ada, item.id, { audience: "organization", role: "editor", open_to_agents: true });
		expect((await read(bot, item)).item.role).toBe("editor");
		expect(await codeOf(read(exporter, item))).toBe("not_found");
		await ada.call("drive.move_to_drive", { item_ids: [item.id], target_space_id: driveId });
		await drainDrive(ada.id);
		const moved = { id: item.id, space_id: driveId };
		expect((await read(bot, moved)).item.role).toBe("editor");
		const { general_access } = await open(ada, item.id, {
			space_id: driveId,
			audience: "organization",
			open_to_service_accounts: true,
		});
		expect(general_access).toMatchObject({ open_to_agents: false, open_to_service_accounts: true });
		expect(await codeOf(read(bot, moved))).toBe("not_found");
		expect((await read(exporter, moved)).item.role).toBe("viewer");
		// Only the access of the organization has the two settings.
		expect(await codeOf(open(ada, item.id, { space_id: driveId, audience: "public", open_to_agents: true }))).toBe(
			"invalid",
		);

		// An agent opens its own item to people. A person must decide about agents and service accounts.
		const own = await doc(bot, "Report");
		for (const kind of ["open_to_agents", "open_to_service_accounts"] as const) {
			expect(await codeOf(open(bot, own.id, { audience: "organization", [kind]: true }))).toBe("forbidden");
		}
	});

	it("applies to all that a folder holds, and stops in the trash", async () => {
		const folder = (await ada.call("drive.create_folder", { name: "Policies" })).item;
		const inside = await doc(ada, "Travel", { parent_id: folder.id });
		await open(ada, folder.id, { audience: "organization" });
		expect((await read(nora, inside)).item.parent_id).toBe(folder.id);
		const access = await ada.call("drive.list_permissions", { item_id: inside.id });
		expect(access.general_access).toMatchObject([{ audience: "organization", item_id: folder.id, inherited: true }]);
		await ada.call("drive.trash_items", { item_ids: [inside.id] });
		expect(await codeOf(read(nora, inside))).toBe("not_found");
		expect(await codeOf(open(ada, inside.id, { audience: "organization" }))).toBe("invalid");
	});

	it("works as an MCP tool for an agent, and writes an audit line", async () => {
		const own = await doc(bot, "Report");
		const args = { item_id: own.id, audience: "organization" };
		const lines = await linesOf("audit", async () => {
			expect((await callTool(bot.key, "drive_set_general_access", args)).isError ?? false).toBe(false);
		});
		expect(lines).toContainEqual(
			expect.objectContaining({ actorKind: "agent", target: `${own.id}:organization:viewer` }),
		);
		const refused = await callTool(bot.key, "drive_set_general_access", { ...args, audience: "public" });
		expect(refused.isError).toBe(true);
		const links = await callTool(nora.key, "drive_resolve_links", { links: `${bot.id}/${own.id}` });
		expect(JSON.stringify(links)).toContain("Report");
	});

	it("lets an agent open its own item to people, and only a manager open an item of a shared drive", async () => {
		const own = await doc(bot, "Report");
		await open(bot, own.id, { audience: "organization" });
		expect((await read(nora, own)).item.name).toBe("Report");

		const item = await doc(ada, "Budget", { space_id: driveId });
		await ada.call("drive.add_shared_drive_members", {
			drive_id: driveId,
			members: [{ principal_id: bot.id, role: "editor" }],
		});
		expect(await codeOf(open(bot, item.id, { space_id: driveId, audience: "organization" }))).toBe("forbidden");
		await open(ada, item.id, { space_id: driveId, audience: "organization" });
		expect((await read(nora, item)).item.role).toBe("viewer");
	});

	it("goes with an item that moves to a different drive", async () => {
		const item = await doc(ada, "Plan");
		await open(ada, item.id, { audience: "organization", role: "commenter" });
		const moved = await ada.call("drive.move_to_drive", { item_ids: [item.id], target_space_id: driveId });
		expect(moved.status).toBe("done");
		expect((await read(nora, { id: item.id, space_id: driveId })).item.role).toBe("commenter");
		expect(await codeOf(read(nora, item))).toBe("not_found");
	});
});

describe("a public item", () => {
	const publish = (actor: Actor, item: { id: string; space_id: string }) =>
		open(actor, item.id, { space_id: item.space_id, audience: "public" });

	it("opens a doc and a sheet without a sign-in, and closes them at once", async () => {
		const item = await doc(ada, "Launch");
		const path = publicDocPath(ada.id, item.id);
		expect((await request(path)).status).toBe(404);
		await publish(ada, item);
		const answer = await request(path);
		expect(answer.status).toBe(200);
		expect(answer.headers.get("cache-control")).toBe("no-store");
		expect(answer.headers.get("x-robots-tag")).toContain("noindex");
		const body = (await answer.json()) as Record<string, unknown>;
		// The page gets no person, no folder and no role.
		expect(body.item).toEqual({
			id: item.id,
			space_id: ada.id,
			kind: "doc",
			name: "Launch",
			modified_at: expect.any(String),
		});
		expect(JSON.stringify(body)).toContain("Launch");
		expect(JSON.stringify(body)).not.toContain("Ada");

		const { item: sheet } = await ada.call("sheets.create", { name: "Prices", cells: [{ cell: "A1", input: "=1+2" }] });
		await publish(ada, sheet);
		const tab = (await (await request(publicSheetPath(ada.id, sheet.id))).json()) as OutputOf<"sheets.get">;
		expect(tab).toMatchObject({ item: { name: "Prices" }, cells: [{ cell: "A1", value: 3 }] });
		expect((await request(publicSheetPath(ada.id, sheet.id, tab.tab_id))).status).toBe(200);
		expect((await request(publicSheetPath(ada.id, sheet.id, "tab_9"))).status).toBe(404);

		await ada.call("drive.trash_items", { item_ids: [sheet.id] });
		expect((await request(publicSheetPath(ada.id, sheet.id))).status).toBe(404);
		await open(ada, item.id, { audience: "restricted" });
		expect((await request(path)).status).toBe(404);
	});

	it("gives one answer for each link that is not public, and makes no write route", async () => {
		const shared = await doc(ada, "Internal");
		await open(ada, shared.id, { audience: "organization" });
		const open_ = await doc(ada, "Launch");
		await publish(ada, open_);
		const answers = await Promise.all(
			[
				publicDocPath(ada.id, shared.id),
				publicDocPath(ada.id, "itm_01JD0000000000000000000000"),
				publicDocPath("prn_01JD0000000000000000000000", open_.id),
				// The item is public in the drive of Ada, not in a different drive.
				publicDocPath(driveId, open_.id),
				publicSheetPath(ada.id, open_.id),
				publicDocPath("nothing", "x"),
			].map(async (path) => {
				const answer = await request(path);
				const { code, detail } = (await answer.json()) as { code: string; detail: string };
				return `${answer.status} ${code} ${detail}`;
			}),
		);
		expect(new Set(answers)).toEqual(new Set(["404 not_found No public document has this link."]));
		expect((await request(publicDocPath(ada.id, open_.id), { method: "POST", body: "{}" })).status).toBe(404);
	});

	it("shows only the images that the content uses, as pictures that run nothing", async () => {
		const item = await doc(ada, "Launch");
		const image = async (name: string) =>
			(await ada.call("docs.upload_image", { item_id: item.id, content_base64: PNG, name })).image;
		const used = await image("secret-name.png");
		const unused = await image("draft.png");
		await ada.call("docs.update", {
			item_id: item.id,
			content: {
				type: "doc",
				content: [{ type: "paragraph", content: [{ type: "image", attrs: { id: used.id } }] }],
			} as never,
		});
		expect((await request(publicDocImagePath(ada.id, item.id, used.id))).status).toBe(404);
		await publish(ada, item);
		const text = await (await request(publicDocPath(ada.id, item.id))).text();
		expect((JSON.parse(text) as { images: { id: string }[] }).images.map((entry) => entry.id)).toEqual([used.id]);
		expect(text).not.toContain("secret-name");
		const answer = await request(publicDocImagePath(ada.id, item.id, used.id));
		expect(answer.status).toBe(200);
		expect(answer.headers.get("content-type")).toBe("image/png");
		expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
		expect(answer.headers.get("content-security-policy")).toContain("sandbox");
		expect(answer.headers.get("cache-control")).toBe("no-store");
		expect((await answer.arrayBuffer()).byteLength).toBe(atob(PNG).length);
		expect((await request(publicDocImagePath(ada.id, item.id, unused.id))).status).toBe(404);
	});

	it("is for a person to set, on a doc or a sheet, with the viewer role", async () => {
		const own = await doc(bot, "Report");
		expect(await codeOf(publish(bot, own))).toBe("forbidden");
		expect((await request(publicDocPath(bot.id, own.id))).status).toBe(404);
		const { item: file } = await ada.call("drive.upload_file", { name: "a.txt", content_base64: base64("a") });
		const { item: folder } = await ada.call("drive.create_folder", { name: "Folder" });
		expect(await codeOf(publish(ada, file))).toBe("invalid");
		expect(await codeOf(publish(ada, folder))).toBe("invalid");
		const item = await doc(ada, "Launch");
		expect(await codeOf(open(ada, item.id, { audience: "public", role: "editor" }))).toBe("invalid");
		// A token of a person needs the scope to share.
		const { api_key: writer } = await ada.call("account.create_api_key", {
			label: "write",
			scopes: ["drive.read", "drive.write"],
		});
		expect(await codeOf(api(writer.secret)("drive.set_general_access", { item_id: item.id, audience: "public" }))).toBe(
			"forbidden",
		);
	});

	// A change of a public item goes to the internet at once.
	it("takes no change from an agent, also with the editor role", async () => {
		await addMember(bot.id, "editor");
		await addMember(nora.id, "editor");
		const item = await doc(ada, "Launch", { space_id: driveId });
		const at = { space_id: driveId, item_id: item.id };
		await bot.call("docs.update", { ...at, markdown: "before" });
		await publish(ada, item);
		expect(await codeOf(bot.call("docs.update", { ...at, markdown: "leak" }))).toBe("forbidden");
		expect(await codeOf(bot.call("drive.rename_item", { ...at, name: "leak" }))).toBe("forbidden");
		expect(await codeOf(bot.call("docs.upload_image", { ...at, content_base64: PNG }))).toBe("forbidden");
		expect((await read(bot, item)).item.name).toBe("Launch");
		const { item: sheet } = await ada.call("sheets.create", { name: "Prices", space_id: driveId });
		await publish(ada, sheet);
		expect(
			await codeOf(
				bot.call("sheets.update_cells", {
					space_id: driveId,
					item_id: sheet.id,
					cells: [{ cell: "A1", input: "leak" }],
				}),
			),
		).toBe("forbidden");
		await nora.call("docs.update", { ...at, markdown: "after" });
		expect(await (await request(publicDocPath(driveId, item.id))).text()).toContain("after");
		await open(ada, item.id, { space_id: driveId, audience: "restricted" });
		await bot.call("docs.update", { ...at, markdown: "private again" });
	});

	it("can close in the trash, and only a person who can publish restores it as public", async () => {
		await addMember(nora.id, "editor");
		const folder = (await ada.call("drive.create_folder", { name: "Press", space_id: driveId })).item;
		const item = await doc(ada, "Launch", { space_id: driveId, parent_id: folder.id });
		const status = async () => (await request(publicDocPath(driveId, item.id))).status;
		const trash = (id: string) => ada.call("drive.trash_items", { space_id: driveId, item_ids: [id] });
		const restore = (actor: Actor, id: string) =>
			actor.call("drive.restore_items", { space_id: driveId, item_ids: [id] });
		await publish(ada, item);
		await trash(folder.id);
		expect(await status()).toBe(404);
		await restore(ada, folder.id);
		expect(await status()).toBe(200);
		await trash(folder.id);
		const audits = await linesOf("audit", () => restore(nora, folder.id));
		expect(audits).toContainEqual(expect.objectContaining({ actor: nora.id, target: `${item.id}:restricted` }));
		expect(await status()).toBe(404);

		await publish(ada, item);
		await trash(item.id);
		await open(ada, item.id, { space_id: driveId, audience: "restricted" });
		await restore(ada, item.id);
		expect(await status()).toBe(404);
	});

	it("stays public after a move only when the person can publish in the target", async () => {
		await openDrive("editor");
		const move = (actor: Actor, id: string) =>
			actor.call("drive.move_to_drive", { item_ids: [id], target_space_id: driveId });
		const status = async (spaceId: string, id: string) => (await request(publicDocPath(spaceId, id))).status;
		const mine = await doc(nora, "Mine");
		await publish(nora, mine);
		expect((await move(nora, mine.id)).status).toBe("done");
		expect(await status(driveId, mine.id)).toBe(404);

		const launch = await doc(ada, "Launch");
		await publish(ada, launch);
		await move(ada, launch.id);
		expect(await status(ada.id, launch.id)).toBe(404);
		expect(await status(driveId, launch.id)).toBe(200);
	});

	// A Worker from before the table leaves the row of an item that moves away. The row must not open the item again.
	it("does not open an item again from the row of an earlier stay in the drive", async () => {
		const item = await doc(ada, "Launch", { space_id: driveId });
		await ada.call("drive.move_to_drive", { space_id: driveId, item_ids: [item.id], target_space_id: ada.id });
		await runInDurableObject(drive(driveId), (_instance, state) => {
			state.storage.sql.exec(
				"INSERT INTO general_access (item_id, audience, role, set_by_json, created_at) VALUES (?, 'public', 'viewer', NULL, 1)",
				item.id,
			);
		});
		const back = await ada.call("drive.move_to_drive", { item_ids: [item.id], target_space_id: driveId });
		expect(back.status).toBe("done");
		expect((await request(publicDocPath(driveId, item.id))).status).toBe(404);
	});

	it("goes away with the account of its owner", async () => {
		const item = await doc(nora, "Launch");
		await publish(nora, item);
		await owner.call("directory.delete_principal", { principal_id: nora.id });
		expect((await request(publicDocPath(nora.id, item.id))).status).toBe(404);
	});

	it("limits the reads of one visitor, and logs each read without the address", async () => {
		const item = await doc(ada, "Launch");
		await publish(ada, item);
		const get = (address: string) =>
			request(publicDocPath(ada.id, item.id), { headers: { "cf-connecting-ip": address } });
		const lines = await linesOf("public read", () => get("192.0.2.1"));
		expect(lines).toEqual([expect.objectContaining({ space: ada.id, item: item.id, kind: "doc" })]);
		expect(JSON.stringify(lines)).not.toContain("192.0.2.1");
		// The rest of the reads of this minute, without the content.
		await runInDurableObject(drive(ada.id), (instance) => {
			const space = instance as DriveSpaceDO;
			const limited = (address: string) => "error" in (space.publicItem(ada.id, item.id, address) ?? {});
			for (let n = 1; n < DRIVE_LIMITS.publicReadsPerVisitor; n++) expect(limited("192.0.2.1")).toBe(false);
		});
		expect((await get("192.0.2.1")).status).toBe(429);
		// A different reader still reads.
		expect((await get("192.0.2.2")).status).toBe(200);
	});

	it("limits the reads of one drive from all visitors, for one minute", async () => {
		const item = await doc(ada, "Launch");
		await publish(ada, item);
		await runInDurableObject(drive(ada.id), (instance) => {
			const space = instance as DriveSpaceDO;
			const limited = (n: number) => "error" in (space.publicItem(ada.id, item.id, `reader ${n}`) ?? {});
			const start = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(start);
			// A link that is not public does not count.
			expect(space.publicItem(ada.id, "itm_01JD0000000000000000000000", "x")).toBeNull();
			let refused = 0;
			for (let n = 0; n < DRIVE_LIMITS.publicReadsPerDrive; n++) if (limited(n)) refused++;
			expect(refused).toBe(0);
			expect(limited(-1)).toBe(true);
			clock.mockReturnValue(start + 60_000);
			expect(limited(-1)).toBe(false);
		});
	});

	it("counts the addresses of one IPv6 network as one reader", () => {
		expect(clientNetwork("192.0.2.1")).toBe("192.0.2.1");
		expect(clientNetwork("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2");
		expect(clientNetwork("2001:db8:1:2::9")).toBe("2001:db8:1:2");
		expect(clientNetwork("2001:db8::9")).toBe("2001:db8:0:0");
		expect(clientNetwork("::1")).toBe("0:0:0:0");
	});

	it("is open to an agent of the organization with no membership too", async () => {
		const item = await doc(ada, "Launch");
		await publish(ada, item);
		expect((await read(bot, item)).item.role).toBe("viewer");
	});
});

describe("drive.resolve_links", () => {
	it("shows each reader what that reader can see, and never the name of a private item", async () => {
		const secret = await doc(ada, "Layoffs", { space_id: driveId });
		const mine = await doc(ada, "Plan");
		const gone = { id: "itm_01JD0000000000000000000000", space_id: driveId };
		const nowhere = { id: mine.id, space_id: "drv_01JD0000000000000000000000" };
		expect(await linksOf(ada, secret, mine, secret)).toMatchObject([
			{ item: { name: "Layoffs", role: "manager" }, drive_name: "Handbook", audience: "restricted" },
			{ item: { name: "Plan", role: "owner" }, drive_name: null, audience: "restricted" },
		]);
		for (const outsider of [nora, bot]) {
			const closed = await linksOf(outsider, secret, gone, nowhere);
			expect(closed.map(({ space_id: _space, item_id: _item, ...rest }) => rest)).toEqual(
				Array.from({ length: 3 }, () => ({ item: null, drive_name: null, audience: null })),
			);
		}

		await openDrive("viewer");
		expect(await linksOf(nora, secret)).toMatchObject([
			{ item: { name: "Layoffs", role: "viewer" }, drive_name: "Handbook", audience: "organization" },
		]);
	});

	it("names the audience of the item, and keeps the name of a drive from a reader of one item", async () => {
		const item = await doc(ada, "Budget", { space_id: driveId });
		await open(ada, item.id, { space_id: driveId, audience: "organization" });
		expect(await linksOf(nora, item)).toMatchObject([{ drive_name: null, audience: "organization" }]);
		await open(ada, item.id, { space_id: driveId, audience: "public" });
		expect(await linksOf(bot, item)).toMatchObject([{ item: { role: "viewer" }, audience: "public" }]);
	});

	it("refuses text that is not a list of links", async () => {
		for (const links of ["", "https://dock.test/docs/x/y", `${driveId}`, `${driveId}/${driveId}`]) {
			expect(await codeOf(ada.call("drive.resolve_links", { links }))).toBe("invalid");
		}
	});
});
