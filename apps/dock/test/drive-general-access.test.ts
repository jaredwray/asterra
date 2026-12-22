import type { InputOf, OutputOf } from "@asterra/contracts";
import { publicDocImagePath, publicDocPath, publicSheetPath } from "@asterra/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { type Actor, api, base64, codeOf, createActor, drainDrive, PASSWORD, request, seedOrg } from "./helpers.ts";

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

const doc = async (actor: Actor, name: string, extra: { space_id?: string; parent_id?: string } = {}) =>
	(await actor.call("docs.create", { name, markdown: `# ${name}`, ...extra })).item;

const open = (actor: Actor, itemId: string, input: Omit<InputOf<"drive.set_general_access">, "item_id">) =>
	actor.call("drive.set_general_access", { item_id: itemId, ...input });

const openDrive = (role: "viewer" | "editor" | null, actor = ada) =>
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

	it("gives nothing to an agent or a service account", async () => {
		const item = await doc(ada, "Holidays", { space_id: driveId });
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "Exporter",
			address: "exporter@dock.test",
			description: "Copies the handbook",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: service.id, label: "deploy" });
		const exporter: Actor = {
			id: service.id,
			address: service.address,
			key: api_key.secret,
			call: api(api_key.secret),
		};
		await openDrive("editor");
		for (const account of [bot, exporter]) {
			expect(await listed(account)).toEqual([]);
			expect(await codeOf(read(account, item))).toBe("not_found");
			expect(await codeOf(account.call("drive.get_shared_drive", { drive_id: driveId }))).toBe("not_found");
		}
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
		await open(ada, item.id, { audience: "organization" });
		const moved = await ada.call("drive.move_to_drive", { item_ids: [item.id], target_space_id: driveId });
		expect(moved.status).toBe("done");
		expect((await read(nora, { id: item.id, space_id: driveId })).item.role).toBe("viewer");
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
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const image = async (name: string) =>
			(await ada.call("docs.upload_image", { item_id: item.id, content_base64: png, name })).image;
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
		expect((await answer.arrayBuffer()).byteLength).toBe(atob(png).length);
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

	it("is open to an agent of the organization too", async () => {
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
