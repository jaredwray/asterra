import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Actor, callTool, codeOf, createActor, PASSWORD, seedOrg } from "./helpers.ts";

// The default room of the organization: Chat opens it when a person opens Chat without a room. Each caller can
// make the first default room when it creates a public room. Only an owner or an admin replaces it or sets it in
// Admin › Chat. A room that is archived, private or deleted is not the default room.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let admin: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	admin = await createActor(owner, {
		kind: "human",
		display_name: "Alan Admin",
		address: "alan@dock.test",
		org_role: "admin",
		password: PASSWORD,
	});
});

afterEach(() => vi.restoreAllMocks());

const publicRoom = async (actor: Actor, name: string, make_default?: boolean) =>
	await actor.call("chat.create_room", {
		kind: "public",
		name,
		...(make_default === undefined ? {} : { make_default }),
	});

const defaultRoom = async (actor: Actor) => (await actor.call("chat.get_default_room")).room_id;

describe("chat.create_room with make_default", () => {
	it("makes the first public room the default room, and only an owner or an admin replaces it", async () => {
		expect(await defaultRoom(ada)).toBeNull();

		// A room without make_default does not become the default room.
		expect((await publicRoom(ada, "Lobby")).default_room).toBe(false);
		expect(await defaultRoom(ada)).toBeNull();

		// A member makes the first default room.
		const general = await publicRoom(ada, "General", true);
		expect(general.default_room).toBe(true);
		expect(await defaultRoom(owner)).toBe(general.room.id);

		// A member cannot replace it. The room is created all the same.
		const random = await publicRoom(ada, "Random", true);
		expect(random.default_room).toBe(false);
		expect(random.room.name).toBe("Random");
		expect(await defaultRoom(ada)).toBe(general.room.id);

		// An admin replaces it.
		const news = await publicRoom(admin, "News", true);
		expect(news.default_room).toBe(true);
		expect(await defaultRoom(ada)).toBe(news.room.id);
	});

	it("refuses make_default for a private room and creates no room", async () => {
		expect(await codeOf(ada.call("chat.create_room", { kind: "private", name: "Secret", make_default: true }))).toBe(
			"invalid",
		);
		expect((await ada.call("chat.list_rooms")).rooms).toEqual([]);
		expect(await defaultRoom(ada)).toBeNull();
	});

	it("lets a member make a new default room when the default room is archived", async () => {
		const general = await publicRoom(ada, "General", true);
		await ada.call("chat.archive_room", { room_id: general.room.id });
		expect(await defaultRoom(ada)).toBeNull();

		const next = await publicRoom(ada, "Next", true);
		expect(next.default_room).toBe(true);
		expect(await defaultRoom(ada)).toBe(next.room.id);
	});
});

describe("chat.set_default_room", () => {
	it("lets an owner or an admin set and remove the default room", async () => {
		const general = (await publicRoom(ada, "General")).room;
		const news = (await publicRoom(ada, "News")).room;

		expect(await owner.call("chat.set_default_room", { room_id: general.id })).toEqual({ room_id: general.id });
		expect(await defaultRoom(ada)).toBe(general.id);
		expect(await admin.call("chat.set_default_room", { room_id: news.id })).toEqual({ room_id: news.id });
		expect(await defaultRoom(ada)).toBe(news.id);

		expect(await admin.call("chat.set_default_room", { room_id: null })).toEqual({ room_id: null });
		expect(await defaultRoom(ada)).toBeNull();
	});

	it("refuses a member and an agent", async () => {
		const general = (await publicRoom(ada, "General")).room;
		expect(await codeOf(ada.call("chat.set_default_room", { room_id: general.id }))).toBe("forbidden");
		expect(await codeOf(bot.call("chat.set_default_room", { room_id: general.id }))).toBe("forbidden");
		expect(await defaultRoom(ada)).toBeNull();
	});

	it("accepts only a public room that is not archived", async () => {
		const secret = (await ada.call("chat.create_room", { kind: "private", name: "Secret" })).room;
		expect(await codeOf(owner.call("chat.set_default_room", { room_id: secret.id }))).toBe("invalid");

		const old = (await publicRoom(ada, "Old")).room;
		await ada.call("chat.archive_room", { room_id: old.id });
		expect(await codeOf(owner.call("chat.set_default_room", { room_id: old.id }))).toBe("invalid");

		expect(await codeOf(owner.call("chat.set_default_room", { room_id: "rm_00000000000000000000000000" }))).toBe(
			"not_found",
		);
		expect(await defaultRoom(ada)).toBeNull();
	});

	it("refuses a room that an admin archives between the read and the write", async () => {
		const general = (await publicRoom(ada, "General")).room;
		const news = (await publicRoom(ada, "News")).room;
		await owner.call("chat.set_default_room", { room_id: general.id });
		await ada.call("chat.archive_room", { room_id: news.id });
		// The read of the handler gets the room from before the archive.
		const prepare = env.DIRECTORY.prepare.bind(env.DIRECTORY);
		vi.spyOn(env.DIRECTORY, "prepare").mockImplementation((query: string) =>
			query.startsWith("SELECT kind, archived_at FROM chat_rooms")
				? prepare("SELECT kind, NULL AS archived_at FROM chat_rooms WHERE id = ?")
				: prepare(query),
		);
		expect(await codeOf(owner.call("chat.set_default_room", { room_id: news.id }))).toBe("invalid");
		vi.restoreAllMocks();
		// The default room from before stays.
		expect(await defaultRoom(ada)).toBe(general.id);
	});

	it("stops naming a room that is deleted", async () => {
		const general = (await publicRoom(ada, "General")).room;
		await owner.call("chat.set_default_room", { room_id: general.id });
		await owner.call("chat.delete_room", { room_id: general.id });
		expect(await defaultRoom(ada)).toBeNull();
	});
});

it("gives the default room to an agent through MCP", async () => {
	const general = (await publicRoom(ada, "General", true)).room;
	const result = await callTool(bot.key, "chat_get_default_room");
	expect(result.isError).not.toBe(true);
	expect(result.structuredContent).toEqual({ room_id: general.id });
});
