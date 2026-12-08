import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { MEET_LIMITS, MEET_TOKEN_HEADER, meetCallPath, meetGuestChatPath, meetSocketPath } from "@asterra/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatRoomDO } from "../src/chat/room.ts";
import { MeetingDO } from "../src/meet/meeting.ts";
import {
	type Actor,
	api,
	base64,
	callTool,
	clearMeetSettings,
	codeOf,
	createActor,
	ORIGIN,
	PASSWORD,
	readSocket,
	request,
	seedOrg,
	setLegacyScopes,
	signIn,
	withEnv,
} from "./helpers.ts";
import { fakeRealtime } from "./realtime-fake.ts";

// The call of a chat room. `chat.start_call` posts a message with the link of the call, and the outbox of the room
// makes the meeting in its MeetingDO, with the origin `chat`. A room has one open call. The call ends when nobody
// is in it, and an archive or a delete of the room cancels it.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let grace: Actor;
let lin: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	grace = await createActor(owner, {
		kind: "human",
		display_name: "Grace Hopper",
		address: "grace@dock.test",
		password: PASSWORD,
	});
	lin = await createActor(owner, {
		kind: "human",
		display_name: "Lin Outside",
		address: "lin@dock.test",
		password: PASSWORD,
	});
	fakeRealtime();
});

/** A room of Ada with Grace as a member. */
async function room(kind: "public" | "private" = "private", name = "Design"): Promise<string> {
	const { room: created } = await ada.call("chat.create_room", { kind, name });
	await ada.call("chat.add_members", { room_id: created.id, principal_ids: [grace.id] });
	return created.id;
}

/** The state of a meeting for each person with its link: its title and its status, or the HTTP status. */
async function callInfo(code: string): Promise<{ status: number; title?: string; meeting?: string; origin?: string }> {
	const res = await withEnv({}, meetCallPath(code));
	if (!res.ok) return { status: res.status };
	const body = (await res.json()) as { title: string; status: string; origin: string };
	return { status: res.status, title: body.title, meeting: body.status, origin: body.origin };
}

/** A join of a call: as a member with the session cookie of `address`, or as a guest. */
async function joinRequest(code: string, address: string | null): Promise<Response> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (address) {
		headers.cookie = await signIn(address);
		headers.origin = ORIGIN;
	}
	return withEnv({}, `${meetCallPath(code)}/join`, {
		method: "POST",
		headers,
		body: JSON.stringify(address ? {} : { display_name: "Casey Customer" }),
	});
}

/** Joins a call, and returns the state of the participant: admitted, or waiting in the lobby. */
async function join(code: string, address: string | null): Promise<string> {
	const res = await joinRequest(code, address);
	expect(res.status).toBe(201);
	return ((await res.json()) as { participant: { state: string } }).participant.state;
}

/** The result of `run`, and the audit lines that the Worker wrote while it ran. */
async function audited<T>(run: () => Promise<T>): Promise<{ result: T; lines: Record<string, unknown>[] }> {
	const spy = vi.spyOn(console, "log");
	try {
		const result = await run();
		const lines = spy.mock.calls
			.map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
			.filter((line): line is Record<string, unknown> => line?.audit === true);
		return { result, lines };
	} finally {
		spy.mockRestore();
	}
}

function roomStub(roomId: string) {
	return env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
}

function meetingStub(code: string) {
	return env.MEETING.get(env.MEETING.idFromName(code));
}

/** Runs the alarm of a room with each row of its outbox due now. */
async function runRoomAlarm(roomId: string): Promise<void> {
	await runInDurableObject(roomStub(roomId), (_instance, state) => {
		state.storage.sql.exec("UPDATE outbox SET next_attempt_at = 0");
	});
	await runDurableObjectAlarm(roomStub(roomId));
}

/** Makes the call `code` look as if it started `minutes` ago, then runs its alarm. */
async function ageCall(code: string, minutes: number): Promise<void> {
	await runInDurableObject(meetingStub(code), (_instance, state) => {
		state.storage.sql.exec("UPDATE meeting SET created_at = created_at - ?", minutes * 60_000);
	});
	await runDurableObjectAlarm(meetingStub(code));
}

describe("the call of a chat room", () => {
	it("posts the message of the call, makes the meeting that the starter hosts, and keeps one open call", async () => {
		const roomId = await room();
		// Two starts at the same time give one call: one of them makes it, and the other gets its message.
		const {
			result: [first, second],
			lines,
		} = await audited(() =>
			Promise.all([
				ada.call("chat.start_call", { room_id: roomId }),
				grace.call("chat.start_call", { room_id: roomId }),
			]),
		);
		expect([first.created, second.created].sort()).toEqual([false, true]);
		expect(second.message.id).toBe(first.message.id);
		const started = first.created ? first : second;
		const host = started === first ? ada : grace;
		const call = started.message.call;
		expect(call).toEqual({ code: expect.any(String), join_url: `${ORIGIN}/meet/${call?.code}` });
		expect(started.message).toMatchObject({ text: "Started a call", author: { principal_id: host.id } });
		const code = call?.code as string;
		const { meeting } = await host.call("meet.get_meeting", { code });
		expect(meeting).toMatchObject({ origin: "chat", room_id: roomId, status: "open", host: { principal_id: host.id } });
		// A private room gives its call no title: each person with the link sees the title.
		expect(await callInfo(code)).toEqual({ status: 200, title: "", meeting: "open", origin: "chat" });
		// The operation line names the room. The outbox line names the meeting that it made.
		expect(lines.filter((line) => line.op === "chat.start_call")).toEqual([
			expect.objectContaining({ actor: host.id, target: `${roomId}:${started.message.id}`, result: "ok" }),
		]);
		expect(lines.filter((line) => line.op === "meet.create_meeting")).toEqual([
			expect.objectContaining({ actor: host.id, credential: "chat_outbox", target: meeting.id }),
		]);

		// While the call is open, a later start returns its message.
		const again = await ada.call("chat.start_call", { room_id: roomId });
		expect([again.created, again.message.id]).toEqual([false, started.message.id]);
		const { messages } = await grace.call("chat.list_messages", { room_id: roomId });
		expect(messages.filter((message) => message.call !== null).map((message) => message.id)).toEqual([
			started.message.id,
		]);
		// The server writes the call: nobody changes its message.
		expect(
			await codeOf(host.call("chat.edit_message", { room_id: roomId, message_id: started.message.id, text: "Hi" })),
		).toBe("invalid");

		// A public room gives its call its name.
		const publicRoom = await room("public", "Town hall");
		const { message } = await grace.call("chat.start_call", { room_id: publicRoom });
		expect(await callInfo(message.call?.code as string)).toMatchObject({ title: "Town hall" });
	});

	it("admits the members of a private room at once, and lets each other person wait in the lobby", async () => {
		const roomId = await room();
		const code = (await ada.call("chat.start_call", { room_id: roomId })).message.call?.code as string;
		expect(await join(code, "ada@dock.test")).toBe("admitted");
		expect(await join(code, "grace@dock.test")).toBe("admitted");
		expect(await join(code, "lin@dock.test")).toBe("waiting");
		expect(await join(code, null)).toBe("waiting");

		// A new member joins at once. A member that left the room waits.
		await ada.call("chat.add_members", { room_id: roomId, principal_ids: [lin.id] });
		expect(await join(code, "lin@dock.test")).toBe("admitted");
		await grace.call("chat.remove_member", { room_id: roomId, principal_id: grace.id });
		expect(await join(code, "grace@dock.test")).toBe("waiting");

		// Each member of the organization can join a public room, so each one joins its call at once.
		const publicRoom = await room("public", "Town hall");
		const open = (await ada.call("chat.start_call", { room_id: publicRoom })).message.call?.code as string;
		// The room decides with its kind at the time of the join: a room that became private sends a non-member to
		// the lobby.
		await ada.call("chat.set_room_access", { room_id: publicRoom, kind: "private" });
		expect(await join(open, "lin@dock.test")).toBe("waiting");
		await ada.call("chat.set_room_access", { room_id: publicRoom, kind: "public" });
		expect(await join(open, "lin@dock.test")).toBe("admitted");
		expect(await join(open, null)).toBe("waiting");
	});

	it("ends a call that nobody is in, so the next start posts a new call", async () => {
		const roomId = await room();
		const first = (await ada.call("chat.start_call", { room_id: roomId })).message;
		const code = first.call?.code as string;
		// A call with a participant in it stays open.
		expect(await join(code, "ada@dock.test")).toBe("admitted");
		await ageCall(code, 10);
		expect((await callInfo(code)).meeting).toBe("open");
		await runInDurableObject(meetingStub(code), (_instance, state) => {
			state.storage.sql.exec("DELETE FROM participants");
			state.storage.sql.exec("UPDATE meeting SET created_at = ?", Date.now());
		});
		// Nobody joined in the first minutes: the call stays open.
		await ageCall(code, 4);
		expect((await callInfo(code)).meeting).toBe("open");
		await ageCall(code, 2);
		expect((await callInfo(code)).meeting).toBe("ended");

		const second = await grace.call("chat.start_call", { room_id: roomId });
		expect(second.created).toBe(true);
		expect(second.message.call?.code).not.toBe(code);
		expect((await grace.call("meet.get_meeting", { code: second.message.call?.code as string })).meeting.host).toEqual({
			principal_id: grace.id,
			display_name: "Grace Hopper",
		});

		// A call that somebody left ends 2 minutes after the last participant left, also in the first 5 minutes.
		const quickCode = second.message.call?.code as string;
		expect(await join(quickCode, "grace@dock.test")).toBe("admitted");
		await runInDurableObject(meetingStub(quickCode), (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE participants SET state = 'left', end_reason = 'left', left_at = ?",
				Date.now() - 3 * 60_000,
			);
		});
		await ageCall(quickCode, 1);
		expect((await callInfo(quickCode)).meeting).toBe("ended");
		const third = await grace.call("chat.start_call", { room_id: roomId });
		expect(third.created).toBe(true);

		// The delete of the message does not end an open call: the next start posts a new message for the same call.
		const thirdCode = third.message.call?.code as string;
		expect(await join(thirdCode, "grace@dock.test")).toBe("admitted");
		await grace.call("chat.delete_message", { room_id: roomId, message_id: third.message.id });
		const fourth = await ada.call("chat.start_call", { room_id: roomId });
		expect(fourth.created).toBe(false);
		expect(fourth.message.id).not.toBe(third.message.id);
		expect(fourth.message.call?.code).toBe(thirdCode);
		expect((await callInfo(thirdCode)).meeting).toBe("open");
		expect((await grace.call("meet.get_meeting", { code: thirdCode })).meeting.admitted).toBe(1);
		expect((await ada.call("chat.start_call", { room_id: roomId })).message.id).toBe(fourth.message.id);
	});

	it("cancels the call at an archive or a delete of the room, and starts no call in an archived room", async () => {
		const roomId = await room();
		const code = (await ada.call("chat.start_call", { room_id: roomId })).message.call?.code as string;
		const { lines } = await audited(() => ada.call("chat.archive_room", { room_id: roomId }));
		expect(await callInfo(code)).toMatchObject({ meeting: "cancelled" });
		expect((await joinRequest(code, "grace@dock.test")).status).toBe(409);
		expect(lines.filter((line) => line.op === "meet.cancel_meeting")).toEqual([
			expect.objectContaining({ actor: ada.id, credential: "chat_outbox" }),
		]);
		expect(await codeOf(ada.call("chat.start_call", { room_id: roomId }))).toBe("conflict");

		await ada.call("chat.unarchive_room", { room_id: roomId });
		const next = (await ada.call("chat.start_call", { room_id: roomId })).message.call?.code as string;
		await ada.call("chat.delete_room", { room_id: roomId });
		expect(await callInfo(next)).toMatchObject({ meeting: "cancelled" });
	});

	it("makes the meeting from the alarm after a failure, and cancels a call that never got its meeting", async () => {
		const ensure = vi.spyOn(MeetingDO.prototype, "ensureForRoom").mockRejectedValueOnce(new Error("down"));
		const roomId = await room();
		const { message, created } = await ada.call("chat.start_call", { room_id: roomId });
		const code = message.call?.code as string;
		expect(created).toBe(true);
		expect(ensure).toHaveBeenCalledTimes(1);
		expect((await callInfo(code)).status).toBe(404);
		// The call waits in the outbox, so a second start returns it, and makes no second call.
		expect((await grace.call("chat.start_call", { room_id: roomId })).message.id).toBe(message.id);
		await runRoomAlarm(roomId);
		expect(await callInfo(code)).toMatchObject({ meeting: "open", origin: "chat" });

		// A failed make, then an archive: the alarm finds no call, and cancels a code that never had a meeting.
		ensure.mockRejectedValueOnce(new Error("down"));
		const otherRoom = await room("private", "Late");
		const late = (await ada.call("chat.start_call", { room_id: otherRoom })).message.call?.code as string;
		await ada.call("chat.archive_room", { room_id: otherRoom });
		await runRoomAlarm(otherRoom);
		expect(await callInfo(late)).toMatchObject({ meeting: "cancelled" });
		// A late make of that meeting does not open it again.
		const refused = await meetingStub(late).ensureForRoom({
			id: "mtg_01M8CWB37GFFQSG2KQ9YEFTPT6",
			code: late,
			hostId: ada.id,
			hostName: "Ada Lovelace",
			title: "",
			createdBy: ada.id,
			roomId: otherRoom,
			roomKind: "private",
		});
		expect("error" in refused ? refused.error.code : refused.meeting.status).toBe("cancelled");
	});

	it("needs chat.write and meet.write and a membership, works for an agent through MCP, and is off without Meet", async () => {
		const roomId = await room();
		const chatOnly = api(
			(await ada.call("account.create_api_key", { label: "chat", scopes: ["chat.read", "chat.write"] })).api_key.secret,
		);
		expect(await codeOf(chatOnly("chat.start_call", { room_id: roomId }))).toBe("forbidden");
		expect(await codeOf(lin.call("chat.start_call", { room_id: roomId }))).toBe("not_found");
		// The posting rules of the room apply.
		await ada.call("chat.set_posting_rules", { room_id: roomId, policy: "owners_only" });
		expect(await codeOf(grace.call("chat.start_call", { room_id: roomId }))).toBe("forbidden");
		await ada.call("chat.set_posting_rules", { room_id: roomId, policy: "members" });
		// A member without chat.write in its membership reads the room, and starts no call.
		await ada.call("chat.set_member_scopes", { room_id: roomId, principal_id: grace.id, scopes: ["chat.read"] });
		expect(await codeOf(grace.call("chat.start_call", { room_id: roomId }))).toBe("forbidden");

		// An agent that is a member starts the call through MCP, and hosts it.
		await ada.call("chat.add_members", { room_id: roomId, principal_ids: [bot.id] });
		const tool = await callTool(bot.key, "chat_start_call", { room_id: roomId });
		expect(tool.isError).toBeFalsy();
		const { messages } = await ada.call("chat.list_messages", { room_id: roomId });
		const code = messages.find((message) => message.call !== null)?.call?.code as string;
		expect((await bot.call("meet.get_meeting", { code })).meeting.host.principal_id).toBe(bot.id);
		// The room decides chat.write for its agent member, but not meet.write: an agent from before Meet starts no call.
		await bot.call("meet.end_meeting", { code });
		await setLegacyScopes(bot.id, ["account.read", "chat.read", "chat.write"]);
		expect(await codeOf(bot.call("chat.start_call", { room_id: roomId }))).toBe("forbidden");

		// A meeting that does not answer refuses the start, and never replaces the call: that would cancel a live call.
		const live = (await ada.call("chat.start_call", { room_id: roomId })).message.call?.code as string;
		const info = vi.spyOn(MeetingDO.prototype, "info").mockRejectedValueOnce(new Error("down"));
		expect(await codeOf(ada.call("chat.start_call", { room_id: roomId }))).toBe("unavailable");
		expect(info).toHaveBeenCalled();
		expect(await callInfo(live)).toMatchObject({ meeting: "open" });
		expect((await ada.call("chat.start_call", { room_id: roomId })).message.call?.code).toBe(live);
		// The built-in /meet of the web app cannot be the name of a command of the organization.
		expect(
			await codeOf(
				owner.call("chat.create_slash_command", {
					command: "meet",
					description: "Our own meet",
					operation: "chat.list_rooms",
					input_template: {},
				}),
			),
		).toBe("invalid");

		await clearMeetSettings();
		const other = await room("private", "No Meet");
		expect(await codeOf(ada.call("chat.start_call", { room_id: other }))).toBe("unavailable");
		expect((await ada.call("chat.list_messages", { room_id: other })).messages).toEqual([]);
	});
});

// The chat of a meeting. `chat.open_meeting_room` gives a meeting a private chat room. The first open creates the
// room with the host and each member in the call. A later open adds the caller. The call of a chat room uses its room.

/** The ids of the members of a room, sorted. */
async function memberIds(reader: Actor, roomId: string): Promise<string[]> {
	const { members } = await reader.call("chat.get_room", { room_id: roomId });
	return members.map((member) => member.principal_id).sort();
}

/** Joins a call, and returns the participant token. */
async function joinToken(code: string, address: string | null): Promise<{ token: string; id: string }> {
	const res = await joinRequest(code, address);
	expect(res.status).toBe(201);
	const body = (await res.json()) as { token: string; participant: { id: string } };
	return { token: body.token, id: body.participant.id };
}

/** The `chat` field of the call state of a participant. */
async function chatOfState(code: string, token: string): Promise<unknown> {
	const res = await withEnv({}, `${meetCallPath(code)}/state`, { headers: { [MEET_TOKEN_HEADER]: token } });
	expect(res.status).toBe(200);
	return ((await res.json()) as { chat?: unknown }).chat;
}

describe("the chat of a meeting", () => {
	it("creates one private room with the people in the call, adds a later member, and tells each member", async () => {
		const { meeting } = await ada.call("meet.create_meeting", { title: "Sync" });
		const code = meeting.code;
		const adaJoin = await joinToken(code, "ada@dock.test");
		await joinToken(code, "grace@dock.test");
		const guest = await joinToken(code, null);
		await ada.call("meet.admit_participant", { code, participant_id: guest.id });
		// Before the first open, the call state names no room.
		expect(await chatOfState(code, adaJoin.token)).toBeUndefined();

		// Two opens at the same time give one room. One of them creates it.
		const {
			result: [first, second],
			lines,
		} = await audited(() =>
			Promise.all([ada.call("chat.open_meeting_room", { code }), grace.call("chat.open_meeting_room", { code })]),
		);
		expect([first.created, second.created].sort()).toEqual([false, true]);
		expect(second.room.id).toBe(first.room.id);
		const roomId = first.room.id;
		expect(first.room).toMatchObject({ kind: "private", name: "Meeting: Sync" });
		expect(await memberIds(ada, roomId)).toEqual([ada.id, grace.id].sort());
		expect((await ada.call("meet.get_meeting", { code })).meeting).toMatchObject({
			chat_room_id: roomId,
			room_id: null,
		});
		expect(lines.filter((line) => line.op === "chat.open_meeting_room")).toEqual([
			expect.objectContaining({ target: roomId, result: "ok" }),
		]);
		// An open that changes nothing writes no audit line.
		const again = await audited(() => grace.call("chat.open_meeting_room", { code }));
		expect([again.result.created, again.result.room.id]).toEqual([false, roomId]);
		expect(again.lines.filter((line) => line.op === "chat.open_meeting_room")).toEqual([]);

		// Each member in the call gets the room in its state. A guest never gets the room id: it uses the routes of a
		// guest (see "the in-call messages of a guest").
		expect(await chatOfState(code, adaJoin.token)).toEqual({ room_id: roomId, can_send: true });
		expect(await chatOfState(code, guest.token)).toBeUndefined();

		// A member who is not in the call cannot open the chat. After the join, the open adds that member.
		expect(await codeOf(lin.call("chat.open_meeting_room", { code }))).toBe("forbidden");
		const linJoin = await joinToken(code, "lin@dock.test");
		expect(await chatOfState(code, linJoin.token)).toEqual({ room_id: roomId, can_send: true });
		expect((await lin.call("chat.open_meeting_room", { code })).created).toBe(false);
		expect(await memberIds(ada, roomId)).toEqual([ada.id, grace.id, lin.id].sort());
		await grace.call("chat.post_message", { room_id: roomId, text: "Notes in the doc" });
		expect((await lin.call("chat.list_messages", { room_id: roomId })).messages.map((m) => m.text)).toEqual([
			"Notes in the doc",
		]);

		// A participant who left cannot open the chat. After the end, the room stays, and nobody opens it this way.
		await withEnv({}, `${meetCallPath(code)}/leave`, {
			method: "POST",
			headers: { [MEET_TOKEN_HEADER]: linJoin.token },
		});
		expect(await codeOf(lin.call("chat.open_meeting_room", { code }))).toBe("forbidden");
		await ada.call("meet.end_meeting", { code });
		expect(await codeOf(ada.call("chat.open_meeting_room", { code }))).toBe("conflict");
		expect((await grace.call("chat.list_messages", { room_id: roomId })).messages).toHaveLength(1);
		expect(await codeOf(ada.call("chat.open_meeting_room", { code: "zzzz-zzzz-zzzz-zzzz" }))).toBe("not_found");
	});

	it("gives the call of a chat room its own room, and adds nobody to it", async () => {
		const roomId = await room();
		const code = (await ada.call("chat.start_call", { room_id: roomId })).message.call?.code as string;
		const adaJoin = await joinToken(code, "ada@dock.test");
		expect(await chatOfState(code, adaJoin.token)).toEqual({ room_id: roomId });
		const opened = await ada.call("chat.open_meeting_room", { code });
		expect([opened.created, opened.room.id]).toEqual([false, roomId]);
		// A person from the lobby whom the host admitted is not a member, and a new member reads the history.
		const linJoin = await joinToken(code, "lin@dock.test");
		await ada.call("meet.admit_participant", { code, participant_id: linJoin.id });
		expect(await codeOf(lin.call("chat.open_meeting_room", { code }))).toBe("forbidden");
		expect(await memberIds(ada, roomId)).toEqual([ada.id, grace.id].sort());
		expect((await ada.call("meet.get_meeting", { code })).meeting.chat_room_id).toBeNull();
	});

	it("works for an agent host through MCP, needs meet.read, and repairs a room that the first open did not create", async () => {
		const created = await callTool(bot.key, "meet_create_meeting", { title: "Bot sync" });
		expect(created.isError).toBeFalsy();
		const code = (created.structuredContent as { meeting: { code: string } }).meeting.code;
		await joinToken(code, "ada@dock.test");
		// The first open stored the id of the room, and then failed before the room created itself.
		const lost = `rm_${"0".repeat(26)}`;
		await runInDurableObject(meetingStub(code), (_instance, state) => {
			state.storage.sql.exec("UPDATE meeting SET chat_room_id = ?", lost);
		});
		const tool = await callTool(bot.key, "chat_open_meeting_room", { code });
		expect(tool.isError).toBeFalsy();
		expect((tool.structuredContent as { room: { id: string }; created: boolean }).room.id).toBe(lost);
		expect(await memberIds(ada, lost)).toEqual([ada.id, bot.id].sort());
		expect((await ada.call("chat.get_room", { room_id: lost })).room.created_by.principal_id).toBe(bot.id);

		await setLegacyScopes(bot.id, ["account.read", "chat.read", "chat.write"]);
		expect(await codeOf(bot.call("chat.open_meeting_room", { code }))).toBe("forbidden");
	});

	it("adds nobody to a room that is not the room of the meeting, and makes no new room after a delete", async () => {
		const { meeting } = await ada.call("meet.create_meeting", { title: "Sync" });
		const code = meeting.code;
		// The room guards itself: a meeting that names the private room of a different person does not open that room.
		const { room: secret } = await grace.call("chat.create_room", { kind: "private", name: "Secret" });
		await runInDurableObject(meetingStub(code), (_instance, state) => {
			state.storage.sql.exec("UPDATE meeting SET chat_room_id = ?", secret.id);
		});
		expect(await codeOf(ada.call("chat.open_meeting_room", { code }))).toBe("conflict");
		expect(await memberIds(grace, secret.id)).toEqual([grace.id]);

		// The meeting keeps the id of a deleted room, and the room stays deleted.
		await runInDurableObject(meetingStub(code), (_instance, state) => {
			state.storage.sql.exec("UPDATE meeting SET chat_room_id = NULL");
		});
		const { room: opened } = await ada.call("chat.open_meeting_room", { code });
		await ada.call("chat.delete_room", { room_id: opened.id });
		expect(await codeOf(ada.call("chat.open_meeting_room", { code }))).toBe("not_found");
		expect(await codeOf(ada.call("chat.get_room", { room_id: opened.id }))).toBe("not_found");
	});

	it("upgrades a meeting from before the chat of a meeting", async () => {
		const { meeting } = await ada.call("meet.create_meeting", { title: "Old" });
		await joinToken(meeting.code, "ada@dock.test");
		await expect(
			runInDurableObject(meetingStub(meeting.code), (_instance, state) =>
				state.blockConcurrencyWhile(async () => {
					state.storage.sql.exec("ALTER TABLE meeting DROP COLUMN chat_room_id");
					state.storage.sql.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'");
					await state.storage.sync();
					state.abort("Restart the legacy meeting.");
				}),
			),
		).rejects.toThrow("Restart the legacy meeting.");
		const { room: opened } = await ada.call("chat.open_meeting_room", { code: meeting.code });
		expect((await ada.call("meet.get_meeting", { code: meeting.code })).meeting.chat_room_id).toBe(opened.id);
	});
});

// The in-call messages of a guest. A guest is not a principal: it reads and sends through the routes of the meeting
// with its participant token, and the meeting decides. Its messages are rows of the chat room of the meeting, with the
// author kind `guest` and `untrusted: true`. The host decides who can send (`meet.update_meeting`).

interface GuestRoute {
	status: number;
	// The tests read many shapes of answer. Each check compares the values, so a loose type is enough here.
	// biome-ignore lint/suspicious/noExplicitAny: the JSON answer of a route of a guest in a test
	body: Record<string, any>;
	text: string;
}

/** A request to the in-call messages of a guest: a read without `post`, else a send. */
async function guestChat(
	code: string,
	token: string | null,
	post?: { text: string; idempotency_key?: string },
	query = "",
): Promise<GuestRoute> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (token) headers[MEET_TOKEN_HEADER] = token;
	const res = await withEnv({}, `${meetGuestChatPath(code)}${query}`, {
		method: post ? "POST" : "GET",
		headers,
		...(post ? { body: JSON.stringify(post) } : {}),
	});
	const text = await res.text();
	return { status: res.status, body: text ? JSON.parse(text) : {}, text };
}

/** The call state of a participant. */
// biome-ignore lint/suspicious/noExplicitAny: the JSON call state in a test
async function stateOf(code: string, token: string): Promise<Record<string, any>> {
	const res = await withEnv({}, `${meetCallPath(code)}/state`, { headers: { [MEET_TOKEN_HEADER]: token } });
	expect(res.status).toBe(200);
	return (await res.json()) as Record<string, unknown>;
}

/** A meeting of Ada with Ada and Grace in the call, and a guest that Ada admitted. */
async function meetingWithGuest(title = "Sync") {
	const { meeting } = await ada.call("meet.create_meeting", { title });
	const code = meeting.code;
	const host = await joinToken(code, "ada@dock.test");
	const member = await joinToken(code, "grace@dock.test");
	const guest = await joinToken(code, null);
	await ada.call("meet.admit_participant", { code, participant_id: guest.id });
	return { code, host, member, guest };
}

/** Lets the clock of the runtime move, so a later write has a later time. */
function later(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 5));
}

describe("the in-call messages of a guest", () => {
	it("stores the message of a guest in the room of the meeting as untrusted plain text, and makes the room at the first send", async () => {
		const { code, guest } = await meetingWithGuest();
		const posted = await guestChat(code, guest.token, {
			text: "Hi @grace, the deck is at https://example.com/deck",
			idempotency_key: "first",
		});
		expect(posted.status).toBe(201);
		expect(posted.body.message).toMatchObject({
			author: { kind: "guest", display_name: "Casey Customer" },
			own: true,
			text: "Hi @grace, the deck is at https://example.com/deck",
			files: 0,
			deleted: false,
		});

		// The first send made the room: the host owns it, the members in the call are members, and the guest is not.
		const roomId = (await ada.call("meet.get_meeting", { code })).meeting.chat_room_id as string;
		expect(roomId).toMatch(/^rm_/);
		const { room, members } = await grace.call("chat.get_room", { room_id: roomId });
		expect(room).toMatchObject({ kind: "private", name: "Meeting: Sync", role: "member" });
		expect(room.created_by.principal_id).toBe(ada.id);
		expect(members.map((member) => member.principal_id).sort()).toEqual([ada.id, grace.id].sort());
		expect(members.find((member) => member.principal_id === ada.id)?.role).toBe("owner");
		// Each member page joins the room from its state.
		expect((await stateOf(code, (await joinToken(code, "lin@dock.test")).token)).chat).toEqual({
			room_id: roomId,
			can_send: true,
		});

		// A member reads it as an untrusted message of a guest, with no mention and no link preview.
		const { messages } = await grace.call("chat.list_messages", { room_id: roomId });
		expect(messages).toHaveLength(1);
		const [message] = messages;
		expect(message).toMatchObject({
			author: { kind: "guest", display_name: "Casey Customer" },
			untrusted: true,
			mentions: [],
			group_mentions: [],
			link_previews: [],
		});
		expect(message?.author.principal_id).toMatch(/^par_/);
		expect(JSON.stringify(message?.body)).not.toContain("mention");
		// The server starts no fetch of a preview for the text of a guest: no link state and no job.
		await runInDurableObject(roomStub(roomId), (_instance, state) => {
			expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM link_jobs").one().n).toBe(0);
			expect(state.storage.sql.exec("SELECT links_json FROM messages").one().links_json).toBeNull();
		});
		// MCP marks the output untrusted too.
		await ada.call("chat.add_members", { room_id: roomId, principal_ids: [bot.id] });
		const tool = await callTool(bot.key, "chat_list_messages", { room_id: roomId });
		expect(tool.isError).toBeFalsy();
		expect(tool.content[0]?.text).toContain("untrusted");

		// The page of the guest has no id of a principal or of a participant, and no data of a file.
		const file = (await grace.call("drive.upload_file", { name: "notes.txt", content_base64: base64("notes") })).item;
		await grace.call("chat.post_message", { room_id: roomId, text: "Here are the notes", file_ids: [file.id] });
		await grace.call("chat.add_reaction", { room_id: roomId, message_id: message?.id as string, emoji: "👍" });
		const page = await guestChat(code, guest.token);
		expect(page.status).toBe(200);
		expect(page.body.can_send).toBe(true);
		expect(page.body.messages.map((entry: { text: string }) => entry.text)).toEqual([
			"Hi @grace, the deck is at https://example.com/deck",
			"Here are the notes",
		]);
		expect(page.body.messages[1]).toEqual({
			id: expect.stringMatching(/^cmsg_/),
			seq: 2,
			version: expect.any(Number),
			author: { kind: "human", display_name: "Grace Hopper" },
			own: false,
			text: "Here are the notes",
			files: 1,
			created_at: expect.any(String),
			edited_at: null,
			deleted: false,
		});
		for (const secret of ["prn_", "par_", file.id, "notes.txt", "👍", ada.id]) expect(page.text).not.toContain(secret);
	});

	it("refuses each person who is not an admitted guest of an open meeting, on the read and on the send", async () => {
		const { meeting } = await ada.call("meet.create_meeting", { title: "Sync" });
		const code = meeting.code;
		const host = await joinToken(code, "ada@dock.test");
		const member = await joinToken(code, "grace@dock.test");
		const waiting = await joinToken(code, null);
		const denied = await joinToken(code, null);
		await ada.call("meet.deny_participant", { code, participant_id: denied.id });
		const removed = await joinToken(code, null);
		await ada.call("meet.admit_participant", { code, participant_id: removed.id });
		await ada.call("meet.remove_participant", { code, participant_id: removed.id });
		const left = await joinToken(code, null);
		await ada.call("meet.admit_participant", { code, participant_id: left.id });
		await withEnv({}, `${meetCallPath(code)}/leave`, { method: "POST", headers: { [MEET_TOKEN_HEADER]: left.token } });
		const unknown = `mpt_${"A".repeat(43)}`;
		const refused: [string, string][] = [
			["lobby", waiting.token],
			["denied", denied.token],
			["removed", removed.token],
			["left", left.token],
			["unknown token", unknown],
			["member", member.token],
			["host", host.token],
		];
		for (const [name, token] of refused) {
			expect((await guestChat(code, token)).status, name).toBe(403);
			expect((await guestChat(code, token, { text: "hello" })).status, name).toBe(403);
		}
		expect((await guestChat(code, null)).status).toBe(401);
		expect((await guestChat("zzzz-zzzz-zzzz-zzzz", unknown)).status).toBe(404);
		expect((await guestChat("not-a-code", unknown, { text: "hello" })).status).toBe(404);
		// A body over the limit is refused before the meeting wakes. A strict body takes no other field.
		const admitted = await joinToken(code, null);
		await ada.call("meet.admit_participant", { code, participant_id: admitted.id });
		const big = await withEnv({}, meetGuestChatPath(code), {
			method: "POST",
			headers: { "content-type": "application/json", [MEET_TOKEN_HEADER]: admitted.token },
			body: JSON.stringify({ text: "x".repeat(MEET_LIMITS.guestMessageBodyBytes) }),
		});
		expect(big.status).toBe(413);
		const extra = await withEnv({}, meetGuestChatPath(code), {
			method: "POST",
			headers: { "content-type": "application/json", [MEET_TOKEN_HEADER]: admitted.token },
			body: JSON.stringify({ text: "hi", room_id: "rm_x" }),
		});
		expect(extra.status).toBe(400);
		expect(
			(await guestChat(code, admitted.token, { text: "x".repeat(MEET_LIMITS.guestMessageChars + 1) })).status,
		).toBe(400);
		expect((await guestChat(code, admitted.token, { text: "   " })).status).toBe(400);
		// Nothing of the refused sends made a room.
		expect((await ada.call("meet.get_meeting", { code })).meeting.chat_room_id).toBeNull();

		// After the end, the guest that was in the call is refused too.
		await ada.call("meet.end_meeting", { code });
		expect((await guestChat(code, admitted.token)).status).toBe(403);
		expect((await guestChat(code, admitted.token, { text: "hello" })).status).toBe(403);

		// The call of a chat room has no messages for a guest: its room is a channel with its history.
		const roomId = await room();
		const callCode = (await ada.call("chat.start_call", { room_id: roomId })).message.call?.code as string;
		await joinToken(callCode, "ada@dock.test");
		const callGuest = await joinToken(callCode, null);
		await ada.call("meet.admit_participant", { code: callCode, participant_id: callGuest.id });
		expect((await stateOf(callCode, callGuest.token)).guest_chat).toBeUndefined();
		expect((await guestChat(callCode, callGuest.token)).status).toBe(403);
		expect((await guestChat(callCode, callGuest.token, { text: "hello" })).status).toBe(403);
		expect((await ada.call("chat.list_messages", { room_id: roomId })).messages).toHaveLength(1);
	});

	it("shows a guest only the messages from its admission on, also after an edit or a delete of an older message", async () => {
		const { meeting } = await ada.call("meet.create_meeting", { title: "Weekly" });
		const code = meeting.code;
		await joinToken(code, "ada@dock.test");
		const { room: opened } = await ada.call("chat.open_meeting_room", { code });
		const before = (await ada.call("chat.post_message", { room_id: opened.id, text: "Salary review notes" })).message;
		const gone = (await ada.call("chat.post_message", { room_id: opened.id, text: "Old plan" })).message;
		await later();
		const guest = await joinToken(code, null);
		await ada.call("meet.admit_participant", { code, participant_id: guest.id });
		await later();
		await ada.call("chat.post_message", { room_id: opened.id, text: "Welcome" });
		const texts = async (query = "") => {
			const page = await guestChat(code, guest.token, undefined, query);
			expect(page.status).toBe(200);
			return page.body.messages.map((entry: { text: string }) => entry.text);
		};
		expect(await texts()).toEqual(["Welcome"]);
		// An edit and a delete give the older messages a new version. The guest still never reads them.
		await ada.call("chat.edit_message", { room_id: opened.id, message_id: before.id, text: "Salary review, final" });
		await ada.call("chat.delete_message", { room_id: opened.id, message_id: gone.id });
		expect(await texts()).toEqual(["Welcome"]);
		expect(await texts("?changed_after=0")).toEqual(["Welcome"]);

		// A guest that joins again reads from its new admission.
		expect((await guestChat(code, guest.token, { text: "Thanks" })).status).toBe(201);
		await withEnv({}, `${meetCallPath(code)}/leave`, { method: "POST", headers: { [MEET_TOKEN_HEADER]: guest.token } });
		await later();
		const again = await joinToken(code, null);
		await ada.call("meet.admit_participant", { code, participant_id: again.id });
		const page = await guestChat(code, again.token, undefined, "?changed_after=0");
		expect(page.body.messages).toEqual([]);
	});

	it("gives a guest each message one time through the pages of the read, also a message that changed", async () => {
		const { code, guest } = await meetingWithGuest();
		await later();
		const { room: opened } = await ada.call("chat.open_meeting_room", { code });
		const first = (await ada.call("chat.post_message", { room_id: opened.id, text: "One" })).message;
		await ada.call("chat.post_message", { room_id: opened.id, text: "Two" });
		await ada.call("chat.post_message", { room_id: opened.id, text: "Three" });
		await ada.call("chat.edit_message", { room_id: opened.id, message_id: first.id, text: "One, changed" });
		// The route has pages of 100 messages. The room takes the size of a page, so the test reads pages of 2.
		const texts = new Map<number, string>();
		let cursor = 0;
		for (let pages = 0; pages < 5; pages++) {
			const page = await roomStub(opened.id).listForGuest({
				code,
				since: 0,
				participantId: guest.id,
				changedAfter: cursor,
				limit: 2,
			});
			if ("error" in page) throw new Error(page.error.message);
			expect(page.messages.map((message) => message.seq)).toEqual(
				page.messages.map((message) => message.seq).sort((a, b) => a - b),
			);
			for (const message of page.messages) texts.set(message.seq, message.text);
			cursor = page.version;
			if (!page.hasMore) break;
		}
		expect([...texts.entries()].sort(([a], [b]) => a - b).map(([, text]) => text)).toEqual([
			"One, changed",
			"Two",
			"Three",
		]);
		// The read of the route with no cursor starts at the first page.
		const all = await guestChat(code, guest.token);
		expect(all.body.messages.map((entry: { text: string }) => entry.text)).toEqual(["One, changed", "Two", "Three"]);
		expect(all.body.has_more).toBe(false);
		expect((await guestChat(code, guest.token, undefined, `?changed_after=${all.body.version}`)).body.messages).toEqual(
			[],
		);
	});

	it("refuses the first send of a guest when the host is not in the directory, and makes no room", async () => {
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "Front Desk",
			address: "desk@dock.test",
		});
		const desk = api(
			(await owner.call("account.create_api_key", { principal_id: service.id, label: "desk" })).api_key.secret,
		);
		const { meeting } = await desk("meet.create_meeting", { title: "Support" });
		await joinToken(meeting.code, "grace@dock.test");
		const guest = await joinToken(meeting.code, null);
		await desk("meet.admit_participant", { code: meeting.code, participant_id: guest.id });
		await owner.call("directory.delete_principal", { principal_id: service.id });
		// The room has no owner without the host, so the send makes no room and stores no message.
		const sent = await guestChat(meeting.code, guest.token, { text: "Hello" });
		expect(sent.status).toBe(503);
		expect(sent.text).toContain("unavailable");
		expect((await guestChat(meeting.code, guest.token)).body.messages).toEqual([]);
	});

	it("gives a guest no messages while no member is in the call, and none from that time when a member comes back", async () => {
		const { meeting } = await ada.call("meet.create_meeting", { title: "Customer" });
		const code = meeting.code;
		const host = await joinToken(code, "ada@dock.test");
		const member = await joinToken(code, "grace@dock.test");
		const guest = await joinToken(code, null);
		await ada.call("meet.admit_participant", { code, participant_id: guest.id });
		await later();
		expect((await guestChat(code, guest.token, { text: "Hello" })).status).toBe(201);
		const roomId = (await ada.call("meet.get_meeting", { code })).meeting.chat_room_id as string;
		const leave = (token: string) =>
			withEnv({}, `${meetCallPath(code)}/leave`, { method: "POST", headers: { [MEET_TOKEN_HEADER]: token } });

		// One member in the call is sufficient.
		await leave(host.token);
		expect((await guestChat(code, guest.token)).body.messages).toHaveLength(1);
		expect((await stateOf(code, guest.token)).guest_chat).toEqual({ can_send: true });

		// The two members left the call, and did not end it. The guest stays. Grace then writes in the room in Chat.
		await leave(member.token);
		const nudge = vi.spyOn(MeetingDO.prototype, "chatChanged");
		await grace.call("chat.post_message", { room_id: roomId, text: "Their offer is too high" });
		expect((await guestChat(code, guest.token)).status).toBe(403);
		expect((await guestChat(code, guest.token, { text: "Still here" })).status).toBe(403);
		expect((await stateOf(code, guest.token)).guest_chat).toBeUndefined();
		// The meeting answers that nobody listens, so the room tells it no more.
		const listens = () =>
			runInDurableObject(roomStub(roomId), (_instance, state) => {
				return state.storage.sql.exec("SELECT guest_listen FROM room").one().guest_listen;
			});
		await vi.waitFor(async () => expect(await listens()).toBe(0));
		expect(nudge).toHaveBeenCalledTimes(1);
		await grace.call("chat.post_message", { room_id: roomId, text: "Counter at 60%" });
		await later();
		expect(nudge).toHaveBeenCalledTimes(1);
		nudge.mockRestore();

		// A member comes back. The guest has the messages again, but none from before that join.
		await later();
		await joinToken(code, "grace@dock.test");
		await later();
		await grace.call("chat.post_message", { room_id: roomId, text: "We are back" });
		expect((await stateOf(code, guest.token)).guest_chat).toEqual({ can_send: true });
		const read = await guestChat(code, guest.token);
		expect(read.body.messages.map((entry: { text: string }) => entry.text)).toEqual(["We are back"]);
		expect((await guestChat(code, guest.token, { text: "Welcome back" })).status).toBe(201);

		// The token of the member ended, and the alarm of the meeting is late: that member is not in the call.
		await runInDurableObject(meetingStub(code), (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE participants SET requested_at = requested_at - ? WHERE kind = 'member' AND state = 'admitted'",
				MEET_LIMITS.tokenMs,
			);
		});
		expect((await guestChat(code, guest.token)).status).toBe(403);
	});

	it("lets the host turn off sending for each other participant, and refuses each caller that is not the host", async () => {
		const { code, host, member, guest } = await meetingWithGuest();
		expect((await guestChat(code, guest.token, { text: "First" })).status).toBe(201);
		const roomId = (await ada.call("meet.get_meeting", { code })).meeting.chat_room_id as string;
		expect((await stateOf(code, guest.token)).guest_chat).toEqual({ can_send: true });
		expect((await stateOf(code, host.token)).chat_send).toBe("everyone");
		expect((await stateOf(code, member.token)).chat).toEqual({ room_id: roomId, can_send: true });

		// Only the host changes the rule.
		expect(await codeOf(grace.call("meet.update_meeting", { code, chat_send: "host" }))).toBe("forbidden");
		expect(await codeOf(owner.call("meet.update_meeting", { code, chat_send: "host" }))).toBe("forbidden");
		const changed = await ada.call("meet.update_meeting", { code, chat_send: "host" });
		expect([changed.changed, changed.meeting.chat_send]).toEqual([true, "host"]);
		expect((await ada.call("meet.update_meeting", { code, chat_send: "host" })).changed).toBe(false);

		// The guest and the member read, and cannot send. The host sends. The call state tells the member at once.
		expect((await stateOf(code, guest.token)).guest_chat).toEqual({ can_send: false });
		expect((await stateOf(code, host.token)).chat_send).toBe("host");
		expect((await stateOf(code, member.token)).chat).toEqual({ room_id: roomId, can_send: false });
		expect((await stateOf(code, host.token)).chat).toEqual({ room_id: roomId, can_send: true });
		expect((await guestChat(code, guest.token, { text: "Second" })).status).toBe(403);
		expect((await grace.call("chat.get_room", { room_id: roomId })).room.can_post).toBe(false);
		expect(await codeOf(grace.call("chat.post_message", { room_id: roomId, text: "Me too" }))).toBe("forbidden");
		// An incoming webhook of the room is not the host: the room refuses its post too.
		const hook = await roomStub(roomId).postIncomingWebhook({
			roomId,
			messageId: "cmsg_hook",
			author: { principal_id: "ciw_pager", kind: "agent", display_name: "Pager" },
			text: "Deploy done",
		});
		expect("error" in hook ? hook.error.code : "ok").toBe("forbidden");
		await ada.call("chat.post_message", { room_id: roomId, text: "Host only now" });
		const read = await guestChat(code, guest.token);
		expect(read.body.can_send).toBe(false);
		expect(read.body.messages.map((entry: { text: string }) => entry.text)).toEqual(["First", "Host only now"]);
		expect((await grace.call("chat.list_messages", { room_id: roomId })).messages).toHaveLength(2);

		// `everyone` gives the send back to each participant.
		await ada.call("meet.update_meeting", { code, chat_send: "everyone" });
		expect((await stateOf(code, guest.token)).guest_chat).toEqual({ can_send: true });
		expect((await stateOf(code, member.token)).chat).toEqual({ room_id: roomId, can_send: true });
		expect((await grace.call("chat.get_room", { room_id: roomId })).room.can_post).toBe(true);
		expect((await guestChat(code, guest.token, { text: "Third" })).status).toBe(201);
		await grace.call("chat.post_message", { room_id: roomId, text: "Me too" });

		// The posting rules of the room apply to a guest too: a guest never has more right than a member.
		await ada.call("chat.set_posting_rules", { room_id: roomId, policy: "owners_only" });
		expect(await codeOf(grace.call("chat.post_message", { room_id: roomId, text: "Not me" }))).toBe("forbidden");
		expect((await guestChat(code, guest.token, { text: "Not me" })).status).toBe(403);
		await ada.call("chat.set_posting_rules", { room_id: roomId, policy: "members" });
		expect((await guestChat(code, guest.token, { text: "Me again" })).status).toBe(201);

		// The meeting owns the rule. When the room does not take it, the rule applies to the guest at once, and the
		// alarm of the meeting gives it to the room again.
		const push = vi.spyOn(ChatRoomDO.prototype, "setMeetingSend").mockRejectedValueOnce(new Error("down"));
		expect((await ada.call("meet.update_meeting", { code, chat_send: "host" })).changed).toBe(true);
		expect(push).toHaveBeenCalledTimes(1);
		push.mockRestore();
		expect((await ada.call("meet.get_meeting", { code })).meeting.chat_send).toBe("host");
		expect((await guestChat(code, guest.token, { text: "Fourth" })).status).toBe(403);
		expect((await grace.call("chat.get_room", { room_id: roomId })).room.can_post).toBe(true);
		await runInDurableObject(meetingStub(code), (_instance, state) => {
			state.storage.sql.exec("UPDATE meta SET value = '0:1' WHERE key = 'chat_send_push'");
		});
		await runDurableObjectAlarm(meetingStub(code));
		expect((await grace.call("chat.get_room", { room_id: roomId })).room.can_post).toBe(false);
		await runInDurableObject(meetingStub(code), (_instance, state) => {
			expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM meta WHERE key = 'chat_send_push'").one().n).toBe(0);
		});
		await ada.call("meet.update_meeting", { code, chat_send: "everyone" });
		expect((await grace.call("chat.get_room", { room_id: roomId })).room.can_post).toBe(true);

		// A rule from the create applies to the room that the first open makes.
		const { meeting: quiet } = await ada.call("meet.create_meeting", { title: "Talk", chat_send: "host" });
		const inTalk = [await joinToken(quiet.code, "ada@dock.test"), await joinToken(quiet.code, "grace@dock.test")];
		const { room: talk } = await grace.call("chat.open_meeting_room", { code: quiet.code });
		expect(talk.can_post).toBe(false);
		expect((await ada.call("chat.get_room", { room_id: talk.id })).room.can_post).toBe(true);

		// A push that waits sets the alarm of the meeting, also when nobody is in the call: no other alarm is near.
		for (const { token } of inTalk) {
			await withEnv({}, `${meetCallPath(quiet.code)}/leave`, {
				method: "POST",
				headers: { [MEET_TOKEN_HEADER]: token },
			});
		}
		const down = vi.spyOn(ChatRoomDO.prototype, "setMeetingSend").mockRejectedValueOnce(new Error("down"));
		await ada.call("meet.update_meeting", { code: quiet.code, chat_send: "everyone" });
		down.mockRestore();
		await runInDurableObject(meetingStub(quiet.code), async (_instance, state) => {
			expect((await state.storage.getAlarm()) ?? Number.POSITIVE_INFINITY).toBeLessThan(Date.now() + 10_000);
		});

		// The call of a chat room has the posting rules of its room. An ended meeting changes no more.
		const callCode = (await ada.call("chat.start_call", { room_id: await room() })).message.call?.code as string;
		expect(await codeOf(ada.call("meet.update_meeting", { code: callCode, chat_send: "host" }))).toBe("invalid");
		await ada.call("meet.end_meeting", { code });
		expect(await codeOf(ada.call("meet.update_meeting", { code, chat_send: "host" }))).toBe("conflict");

		// An agent host changes the rule of its own meeting through MCP, and of no other meeting.
		const created = await callTool(bot.key, "meet_create_meeting", { title: "Bot sync" });
		const botCode = (created.structuredContent as { meeting: { code: string } }).meeting.code;
		const tool = await callTool(bot.key, "meet_update_meeting", { code: botCode, chat_send: "host" });
		expect(tool.isError).toBeFalsy();
		expect((tool.structuredContent as { meeting: { chat_send: string } }).meeting.chat_send).toBe("host");
		const other = await callTool(bot.key, "meet_update_meeting", { code: quiet.code, chat_send: "everyone" });
		expect(other.isError).toBe(true);
		expect(other.content[0]?.text).toContain("Only the host");
		const reader = api(
			(await ada.call("account.create_api_key", { label: "r", scopes: ["meet.read"] })).api_key.secret,
		);
		expect(await codeOf(reader("meet.update_meeting", { code: quiet.code, chat_send: "everyone" }))).toBe("forbidden");
	});

	it("limits the sends of a guest, makes a retry with the same key safe, and audits each new message", async () => {
		const { code, guest } = await meetingWithGuest();
		// Only the clock is fake. The room refills one message each second from Date.now().
		// A real clock can refill one message during these sends, so the next send is not limited.
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const first = await audited(() => guestChat(code, guest.token, { text: "One", idempotency_key: "k1" }));
			expect(first.result.status).toBe(201);
			const roomId = (await ada.call("meet.get_meeting", { code })).meeting.chat_room_id as string;
			// The first send made the room: one line records that, with the guest as the actor.
			expect(first.lines).toEqual([
				expect.objectContaining({
					op: "chat.guest_message.create_room",
					actor: guest.id,
					actorKind: "guest",
					credential: "meet_guest",
					target: roomId,
					result: "ok",
				}),
				expect.objectContaining({
					op: "chat.guest_message.post",
					actor: guest.id,
					actorKind: "guest",
					credential: "meet_guest",
					target: `${roomId}:${first.result.body.message.id}`,
					result: "ok",
				}),
			]);
			expect(JSON.stringify(first.lines)).not.toContain("One");
			// A retry returns the first message, stores nothing, writes no audit line, and uses no allowance.
			const retry = await audited(() => guestChat(code, guest.token, { text: "One", idempotency_key: "k1" }));
			expect([retry.result.status, retry.result.body.message.id]).toEqual([200, first.result.body.message.id]);
			expect(retry.lines).toEqual([]);
			expect((await guestChat(code, guest.token, { text: "Two", idempotency_key: "k1" })).status).toBe(409);
			// A read writes no audit line.
			expect((await audited(() => guestChat(code, guest.token))).lines).toEqual([]);
			for (let sent = 1; sent < 20; sent++) {
				expect((await guestChat(code, guest.token, { text: `Message ${sent}` })).status).toBe(201);
			}
			expect((await guestChat(code, guest.token, { text: "Too many" })).status).toBe(429);
			expect((await guestChat(code, guest.token, { text: "One", idempotency_key: "k1" })).status).toBe(200);
			expect((await grace.call("chat.list_messages", { room_id: roomId, limit: 50 })).messages).toHaveLength(20);
			// The limit is for each participant: a member still sends.
			await grace.call("chat.post_message", { room_id: roomId, text: "Slow down" });
		} finally {
			vi.useRealTimers();
		}
	});

	it("tells each admitted guest on its socket that the messages changed, and no guest in the lobby", async () => {
		const { code, guest } = await meetingWithGuest();
		const open = async (token: string) => {
			const res = await request(meetSocketPath(code), {
				headers: { upgrade: "websocket", "sec-websocket-protocol": `asterra-meet.v1, token.${token}` },
			});
			expect(res.status).toBe(101);
			return readSocket(res);
		};
		const lobby = await joinToken(code, null);
		const admitted = await open(guest.token);
		const waiting = await open(lobby.token);
		const { room: opened } = await grace.call("chat.open_meeting_room", { code });
		// The room tells the meeting only after a guest read it.
		expect((await guestChat(code, guest.token)).status).toBe(200);
		await grace.call("chat.post_message", { room_id: opened.id, text: "Can you hear us?" });
		let frame = (await admitted.next()) as { type: string };
		while (frame.type !== "chat") frame = (await admitted.next()) as { type: string };
		expect(frame).toEqual({ type: "chat" });
		// The guest in the lobby got no such frame before its next state.
		await ada.call("meet.deny_participant", { code, participant_id: lobby.id });
		const seen: string[] = [];
		for (let next = (await waiting.next()) as { type?: string }; next.type; next = (await waiting.next()) as never) {
			seen.push(next.type);
		}
		expect(seen).toContain("closed");
		expect(seen).not.toContain("chat");
	});

	it("keeps the newest rule of who can send in the room, also when an older rule comes later", async () => {
		const { meeting } = await ada.call("meet.create_meeting", { title: "Sync" });
		const code = meeting.code;
		await joinToken(code, "ada@dock.test");
		await joinToken(code, "grace@dock.test");
		// The open of Grace reads the rule of the meeting. Then the host changes the rule, before the open makes the
		// room. The room starts with the rule of the open, and the meeting gives it the newer rule after the create.
		const original = MeetingDO.prototype.chatRoom;
		const stale = vi.spyOn(MeetingDO.prototype, "chatRoom").mockImplementationOnce(async function (
			this: MeetingDO,
			...args: Parameters<MeetingDO["chatRoom"]>
		) {
			const link = await original.apply(this, args);
			if (!("error" in link)) await this.update(link.hostId, { chatSend: "host" });
			return link;
		});
		const { room: opened, created } = await grace.call("chat.open_meeting_room", { code });
		expect(stale).toHaveBeenCalledTimes(1);
		expect(created).toBe(true);
		expect((await ada.call("meet.get_meeting", { code })).meeting.chat_send).toBe("host");
		expect((await grace.call("chat.get_room", { room_id: opened.id })).room.can_post).toBe(false);
		expect(await codeOf(grace.call("chat.post_message", { room_id: opened.id, text: "Me too" }))).toBe("forbidden");

		// An open with an older rule, which comes after the push of a newer rule, does not replace the newer rule.
		await ada.call("meet.update_meeting", { code, chat_send: "everyone" });
		await joinToken(code, "lin@dock.test");
		vi.spyOn(MeetingDO.prototype, "chatRoom").mockImplementationOnce(async function (
			this: MeetingDO,
			...args: Parameters<MeetingDO["chatRoom"]>
		) {
			const link = await original.apply(this, args);
			if (!("error" in link)) await this.update(link.hostId, { chatSend: "host" });
			return link;
		});
		await lin.call("chat.open_meeting_room", { code });
		expect((await grace.call("chat.get_room", { room_id: opened.id })).room.can_post).toBe(false);

		// The host changes the rule while the room is made, and the call of the chat module to the meeting after the
		// create fails. The push of the change found a room id with no room, so it waits, and the alarm sends it.
		const { meeting: second } = await ada.call("meet.create_meeting", { title: "Retro" });
		await joinToken(second.code, "ada@dock.test");
		await joinToken(second.code, "grace@dock.test");
		vi.spyOn(MeetingDO.prototype, "chatRoom").mockImplementationOnce(async function (
			this: MeetingDO,
			...args: Parameters<MeetingDO["chatRoom"]>
		) {
			const link = await original.apply(this, args);
			if (!("error" in link)) await this.update(link.hostId, { chatSend: "host" });
			return link;
		});
		const sync = vi.spyOn(MeetingDO.prototype, "syncChatSend").mockRejectedValueOnce(new Error("down"));
		const { room: retro } = await grace.call("chat.open_meeting_room", { code: second.code });
		expect(sync).toHaveBeenCalledTimes(1);
		sync.mockRestore();
		expect((await grace.call("chat.get_room", { room_id: retro.id })).room.can_post).toBe(true);
		await runInDurableObject(meetingStub(second.code), (_instance, state) => {
			state.storage.sql.exec("UPDATE meta SET value = '0:1' WHERE key = 'chat_send_push'");
		});
		await runDurableObjectAlarm(meetingStub(second.code));
		expect((await grace.call("chat.get_room", { room_id: retro.id })).room.can_post).toBe(false);
	});

	it("refuses a meeting code that is not the code of the room, in each method of a guest", async () => {
		const { meeting } = await ada.call("meet.create_meeting", { title: "Sync" });
		await joinToken(meeting.code, "ada@dock.test");
		const { room: opened } = await ada.call("chat.open_meeting_room", { code: meeting.code });
		const other = "zzzz-zzzz-zzzz-zzzz";
		const stub = roomStub(opened.id);
		const codeOfResult = (result: object) =>
			"error" in result ? (result as { error: { code: string } }).error.code : "ok";
		expect(codeOfResult(await stub.setMeetingSend({ code: other, send: "host", hostId: grace.id, rev: 9 }))).toBe(
			"conflict",
		);
		expect(
			codeOfResult(
				await stub.postGuestMessage({
					code: other,
					participantId: "par_00000000000000000000000000",
					displayName: "Mallory",
					messageId: "cmsg_x",
					text: "hello",
				}),
			),
		).toBe("conflict");
		expect(
			codeOfResult(
				await stub.listForGuest({
					code: other,
					since: 0,
					participantId: "par_00000000000000000000000000",
					changedAfter: 0,
					limit: 10,
				}),
			),
		).toBe("conflict");
		expect((await ada.call("chat.get_room", { room_id: opened.id })).room.can_post).toBe(true);
		expect((await ada.call("chat.list_messages", { room_id: opened.id })).messages).toEqual([]);
	});
});
