import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { MEET_TOKEN_HEADER, meetCallPath } from "@asterra/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MeetingDO } from "../src/meet/meeting.ts";
import {
	type Actor,
	api,
	callTool,
	clearMeetSettings,
	codeOf,
	createActor,
	ORIGIN,
	PASSWORD,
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

		// Each member in the call gets the room in its state. A guest has no chat.
		expect(await chatOfState(code, adaJoin.token)).toEqual({ room_id: roomId });
		expect(await chatOfState(code, guest.token)).toBeUndefined();

		// A member who is not in the call cannot open the chat. After the join, the open adds that member.
		expect(await codeOf(lin.call("chat.open_meeting_room", { code }))).toBe("forbidden");
		const linJoin = await joinToken(code, "lin@dock.test");
		expect(await chatOfState(code, linJoin.token)).toEqual({ room_id: roomId });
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
