import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	DOC_SOCKET_CLOSE,
	type DocSocketResume,
	type InputOf,
	SHEET_LIMITS,
	type SheetSocketEvent,
} from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Actor,
	api,
	base64,
	bearer,
	breakR2,
	callTool,
	codeOf,
	createActor,
	ORIGIN,
	PASSWORD,
	readSocket,
	runMoves,
	seedOrg,
	signIn,
	upgradeDocSocket,
} from "./helpers.ts";

// The socket of a sheet. The rules of the sockets that a doc and a sheet share (the limits, the order of the frames, the
// life of a socket) have their tests in docs-socket.test.ts.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let eve: Actor;
let sheet: { space_id: string; item_id: string };

type EventOf<T extends SheetSocketEvent["type"]> = Extract<SheetSocketEvent, { type: T }>;
type Frame = SheetSocketEvent | { closed: number };

async function connect(headers: Record<string, string>, at = sheet, resume?: DocSocketResume) {
	const { socket, next } = readSocket(await upgradeDocSocket(at, headers, resume));
	const hello = (await next()) as EventOf<"hello">;
	expect(hello.type).toBe("hello");
	async function until<T extends SheetSocketEvent["type"]>(type: T): Promise<EventOf<T>> {
		for (;;) {
			const frame = (await next()) as Frame;
			if ("closed" in frame) throw new Error(`the socket closed with ${frame.closed}`);
			if (frame.type === type) return frame as EventOf<T>;
		}
	}
	async function closed(): Promise<{ code: number; types: string[] }> {
		const types: string[] = [];
		for (;;) {
			const frame = (await next()) as Frame;
			if ("closed" in frame) return { code: frame.closed, types };
			types.push(frame.type);
		}
	}
	return { hello, until, closed, send: (frame: unknown) => socket.send(JSON.stringify(frame)) };
}

const open = (actor: Actor, at = sheet) => connect(bearer(actor.key), at);
const status = async (headers: Record<string, string>) => (await upgradeDocSocket(sheet, headers)).status;
const write = (actor: Actor, cell: string, input: string) =>
	actor.call("sheets.update_cells", { ...sheet, cells: [{ cell, input }] });
const share = (actor: Actor, role: "viewer" | "editor", itemId = sheet.item_id) =>
	ada.call("drive.share_item", { item_id: itemId, principal_id: actor.id, role });

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	eve = await createActor(owner, {
		kind: "human",
		display_name: "Eve",
		address: "eve@dock.test",
		password: PASSWORD,
	});
	const { item } = await ada.call("sheets.create", { name: "Budget", cells: [{ cell: "A1", input: "1" }] });
	sheet = { space_id: ada.id, item_id: item.id };
	await share(eve, "editor");
	await share(bot, "editor");
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("the socket of a sheet", () => {
	it("tells each open page the revision after a change of a cell, a format or a tab", async () => {
		const mine = await open(ada);
		const other = await open(eve);
		expect(mine.hello).toMatchObject({ role: "editor", revision: 1 });
		const { revision } = await write(bot, "B1", "=A1+1");
		expect(revision).toBe(2);
		for (const page of [mine, other]) expect(await page.until("revision")).toEqual({ type: "revision", revision });
		await ada.call("sheets.format_cells", { ...sheet, formats: [{ range: "A1", format: { bold: true } }] });
		expect(await other.until("revision")).toMatchObject({ revision: 3 });
		await ada.call("sheets.add_tab", sheet);
		expect(await other.until("revision")).toMatchObject({ revision: 4 });
	});

	it("shows the selected cell of each editor to the others, also to a page that opens later", async () => {
		const mine = await open(ada);
		const other = await open(eve);
		mine.send({ type: "cursor", tab_id: "tab_1", cell: "B2" });
		const cursor = { type: "cursor", client_id: mine.hello.client_id, tab_id: "tab_1", cell: "B2" };
		expect(await other.until("cursor")).toEqual(cursor);
		await share(bot, "viewer");
		const viewer = await open(bot);
		expect(await viewer.until("cursor")).toEqual(cursor);
		// The cell of a viewer does not show. The next cursor that Eve gets is the one of Ada.
		viewer.send({ type: "cursor", tab_id: "tab_1", cell: "C3" });
		viewer.send({ type: "unknown" });
		await viewer.until("refused");
		await new Promise((resolve) => setTimeout(resolve, 450));
		mine.send({ type: "cursor", tab_id: "tab_1", cell: "D4" });
		expect(await other.until("cursor")).toMatchObject({ cell: "D4" });
	});

	it("takes no change and no frame of a doc", async () => {
		const mine = await open(ada);
		for (const frame of [
			{ type: "steps", client_id: mine.hello.client_id, base_revision: 1, steps: [{ stepType: "replace" }] },
			{ type: "cursor", revision: 1, anchor: 1, head: 1 },
			{ type: "cursor", tab_id: "tab_1", cell: "<b>" },
		]) {
			mine.send(frame);
			expect(await mine.until("refused")).toMatchObject({ code: "invalid" });
		}
		expect((await ada.call("sheets.get", sheet)).revision).toBe(1);
	});

	it("keeps the client id after a lost connection, and closes the lost socket", async () => {
		const lost = await open(eve);
		const again = await connect(bearer(eve.key), sheet, { resumeId: lost.hello.resume_id, revision: 1 });
		expect(again.hello.client_id).toBe(lost.hello.client_id);
		expect((await lost.closed()).code).toBe(DOC_SOCKET_CLOSE.replaced);
		// The sheet has no log of changes, and the page reads the cells with the operation.
		expect(await write(ada, "A1", "2")).toMatchObject({ revision: 2 });
		expect(await again.until("revision")).toMatchObject({ revision: 2 });
	});
});

describe("the access of the socket of a sheet", () => {
	it("needs what sheets.get needs, for each kind of caller", async () => {
		const cookie = await signIn(ada.address);
		expect(await status({ cookie, origin: ORIGIN })).toBe(101);
		expect(await status({ cookie, origin: "https://evil.example" })).toBe(403);
		expect(await status({})).toBe(401);
		expect(await status(bearer(bot.key))).toBe(101);
		expect(await status(bearer(owner.key))).toBe(404);

		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "CI",
			address: "ci@dock.test",
		});
		const { api_key } = await owner.call("account.create_api_key", {
			label: "ci",
			principal_id: principal.id,
		} as InputOf<"account.create_api_key">);
		expect(await status(bearer(api_key.secret))).toBe(404);
		await ada.call("drive.share_item", { item_id: sheet.item_id, principal_id: principal.id, role: "viewer" });
		expect((await connect(bearer(api_key.secret))).hello.role).toBe("viewer");

		const token = async (...scopes: InputOf<"account.create_api_key">["scopes"] & string[]) =>
			(await ada.call("account.create_api_key", { label: "part", scopes })).api_key.secret;
		expect(await status(bearer(await token("mail.read")))).toBe(403);
		expect((await connect(bearer(await token("drive.read")))).hello.role).toBe("viewer");
		expect((await connect(bearer(await token("drive.read", "drive.write")))).hello.role).toBe("editor");
	});

	it("follows a new role, and ends with the share, on the sheet and on a folder above it", async () => {
		const mine = await open(ada);
		const other = await open(eve);
		await share(eve, "viewer");
		expect(await other.until("role")).toMatchObject({ role: "viewer" });
		await ada.call("drive.unshare_item", { item_id: sheet.item_id, principal_id: eve.id });
		expect((await other.closed()).code).toBe(DOC_SOCKET_CLOSE.ended);

		const folder = (await ada.call("drive.create_folder", { name: "Team" })).item;
		await share(eve, "editor", folder.id);
		await ada.call("drive.move_items", { item_ids: [sheet.item_id], parent_id: folder.id });
		const back = await open(eve);
		await ada.call("drive.unshare_item", { item_id: folder.id, principal_id: eve.id });
		await write(ada, "A1", "2");
		const { code, types } = await back.closed();
		expect(code).toBe(DOC_SOCKET_CLOSE.ended);
		expect(types).not.toContain("revision");
		expect(await mine.until("revision")).toMatchObject({ revision: 2 });
	});

	it("finds a lost access by itself in a minute, before the next frame", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		await open(ada);
		const other = await open(eve);
		// The drive forgets that the sheet is open, so only the check of the object finds the change.
		await runInDurableObject(env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(ada.id)), (_instance, state) => {
			state.storage.sql.exec("DELETE FROM live_documents");
		});
		await ada.call("drive.unshare_item", { item_id: sheet.item_id, principal_id: eve.id });
		vi.setSystemTime(Date.now() + 60_000);
		await write(ada, "A1", "2");
		const { code, types } = await other.closed();
		expect(code).toBe(DOC_SOCKET_CLOSE.ended);
		expect(types).not.toContain("revision");
	});

	it("makes an agent a commenter of a public sheet, and an editor a viewer in the trash", async () => {
		const mine = await open(ada);
		const agent = await open(bot);
		await ada.call("drive.set_general_access", { item_id: sheet.item_id, audience: "public" });
		expect(await agent.until("role")).toMatchObject({ role: "commenter" });
		await ada.call("drive.trash_items", { item_ids: [sheet.item_id] });
		expect(await mine.until("role")).toMatchObject({ role: "viewer" });
		await ada.call("drive.delete_items", { item_ids: [sheet.item_id] });
		expect((await mine.closed()).code).toBe(DOC_SOCKET_CLOSE.ended);
	});

	it("tells the new drive after a move", async () => {
		const { shared_drive } = await owner.call("drive.create_shared_drive", {
			name: "Design",
			members: [{ principal_id: ada.id, role: "manager" }],
		});
		const folder = (await ada.call("drive.create_folder", { name: "Team" })).item.id;
		await ada.call("drive.move_items", { item_ids: [sheet.item_id], parent_id: folder });
		await ada.call("drive.upload_file", { name: "a.txt", content_base64: base64("bytes"), parent_id: folder });
		const mine = await open(ada);
		// Eve has only the share of the sheet, and is no member of the new drive.
		const other = await open(eve);
		// R2 does not copy the file, so the move takes a second run.
		const repair = await breakR2(ada.id);
		await ada.call("drive.move_to_drive", { item_ids: [folder], target_space_id: shared_drive.id });
		await repair();
		await runMoves(ada.id);
		for (const [actor, client] of [
			[ada, mine],
			[eve, other],
		] as const) {
			expect(await client.until("moved")).toEqual({ type: "moved", space_id: shared_drive.id });
			expect((await client.closed()).code).toBe(DOC_SOCKET_CLOSE.reconnect);
			expect((await open(actor, { ...sheet, space_id: shared_drive.id })).hello).toMatchObject({ role: "editor" });
		}
	});
});

describe("sheets.list_editors", () => {
	it("lists each principal one time, for a reader of the sheet only, on REST and MCP", async () => {
		await open(ada);
		await connect(
			bearer((await ada.call("account.create_api_key", { label: "r", scopes: ["drive.read"] })).api_key.secret),
		);
		await open(eve);
		await share(bot, "viewer");
		const editors = [
			{ principal_id: ada.id, kind: "human", display_name: "Ada Lovelace", role: "editor" },
			{ principal_id: eve.id, kind: "human", display_name: "Eve", role: "editor" },
		];
		expect(await ada.call("sheets.list_editors", sheet)).toEqual({ editors });
		expect(await callTool(bot.key, "sheets_list_editors", sheet)).toMatchObject({ structuredContent: { editors } });
		expect(await codeOf(owner.call("sheets.list_editors", sheet))).toBe("not_found");
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "CI",
			address: "ci@dock.test",
		});
		const { api_key } = await owner.call("account.create_api_key", {
			label: "ci",
			principal_id: principal.id,
		} as InputOf<"account.create_api_key">);
		expect(await codeOf(api(api_key.secret)("sheets.list_editors", sheet))).toBe("not_found");
		await ada.call("drive.share_item", { ...sheet, principal_id: principal.id, role: "viewer" });
		expect(await api(api_key.secret)("sheets.list_editors", sheet)).toEqual({ editors });
		const part = async (scope: "drive.read" | "mail.read") =>
			api((await ada.call("account.create_api_key", { label: "part", scopes: [scope] })).api_key.secret);
		expect(await (await part("drive.read"))("sheets.list_editors", sheet)).toEqual({ editors });
		expect(await codeOf((await part("mail.read"))("sheets.list_editors", sheet))).toBe("forbidden");
		const doc = (await ada.call("docs.create", { name: "Plan" })).item.id;
		expect(await codeOf(ada.call("sheets.list_editors", { item_id: doc }))).not.toBeNull();
	});
});

describe("many writers at the same time", () => {
	it("keeps each change of a cell, with no conflict", async () => {
		const cells = Array.from({ length: 8 }, (_, index) => `C${index + 1}`);
		const writers = [ada, eve, bot];
		await Promise.all(cells.map((cell, index) => write(writers[index % 3] as Actor, cell, String(index))));
		const { cells: stored, revision } = await ada.call("sheets.get", { ...sheet, range: `C1:C${SHEET_LIMITS.rows}` });
		expect(stored.map(({ cell }) => cell)).toEqual(cells);
		expect(revision).toBe(9);
	});
});
