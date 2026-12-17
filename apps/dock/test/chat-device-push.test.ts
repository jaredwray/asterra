import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createECDH, randomBytes } from "node:crypto";
import { EVENTS_SOCKET_PATH } from "@asterra/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { CHAT_PUSH_QUEUE, type ChatPushJob } from "../src/chat/push.ts";
import { type ChatPushFanout, fanOutPush } from "../src/chat/push-fanout.ts";
import { PUSH_DEVICE_KIND_MIGRATION } from "../src/identity/notifications.ts";
import worker from "../src/index.ts";
import {
	type Actor,
	bearer,
	callTool,
	codeOf,
	ORIGIN,
	readSocket,
	request,
	type SocketReader,
	seedOrg,
	sessionApi,
	signIn,
} from "./helpers.ts";

// The socket transport of the Asterra app on the desktop (apps/client/README.md › Desktop notifications): the app
// registers a device id with its session, and the push queue sends chat.device_push to the events sockets of that
// session. Nothing leaves the instance, so it works while Web Push is off.

afterEach(() => vi.restoreAllMocks());

const DEVICE = "0123456789abcdef0123456789abcdef";

async function membership(roomId: string, principalId: string): Promise<string> {
	const state = await env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId)).stateFor(principalId);
	if (!state?.membership_id) throw new Error("Expected a joined member.");
	return state.membership_id;
}

/** Opens an events socket with the session cookie, as the web app in the Asterra app does. */
async function openSocket(cookie: string): Promise<SocketReader> {
	const reader = readSocket(
		await request(EVENTS_SOCKET_PATH, { headers: { upgrade: "websocket", cookie, origin: ORIGIN } }),
	);
	expect(await reader.next()).toMatchObject({ type: "hello" });
	return reader;
}

/** Reads events until one of `type`. */
async function nextOfType(reader: SocketReader, type: string): Promise<Record<string, unknown>> {
	for (;;) {
		const event = (await reader.next()) as Record<string, unknown>;
		if (event.type === type) return event;
	}
}

/** A person with a socket device, and a room where the owner can mention them. */
async function setup() {
	const { owner, ada, bot } = await seedOrg();
	const cookie = await signIn(ada.address);
	const session = sessionApi(cookie);
	expect(await session("chat.subscribe_push", { transport: "socket", device_id: DEVICE })).toEqual({
		subscribed: true,
	});
	const { room } = await owner.call("chat.create_room", { kind: "private", name: "Launch", member_ids: [ada.id] });
	return { owner, ada, bot, cookie, session, room };
}

/** The delivery jobs of one post to `ada`, from the fan-out of the queue. */
async function jobsFor(owner: Actor, ada: Actor, roomId: string, text: string, deliverWebPush: boolean) {
	const { message } = await owner.call("chat.post_message", { room_id: roomId, text });
	const fanout: ChatPushFanout = {
		v: 1,
		kind: "recipients",
		roomId,
		messageId: message.id,
		occurredAt: Date.now(),
		recipients: [{ id: ada.id, reason: "mention", membershipId: await membership(roomId, ada.id) }],
	};
	const jobs: ChatPushJob[] = [];
	const queue = { sendBatch: async (batch: { body: ChatPushJob }[]) => jobs.push(...batch.map((m) => m.body)) };
	await fanOutPush(fanout, { ...env, CHAT_PUSH: queue } as unknown as Env, deliverWebPush);
	return { message, jobs };
}

async function consume(bodies: unknown[], attempts = 1) {
	const batch = createMessageBatch(
		`asterra-rivus-${CHAT_PUSH_QUEUE}`,
		bodies.map((body, index) => ({ id: String(index), timestamp: new Date(), attempts, body })),
	);
	const context = createExecutionContext();
	await worker.queue(batch, env as Env);
	return getQueueResult(batch, context);
}

/**
 * The wait that the consumer asks the queue for when it tries a job again. The test harness does not report the
 * wait of a retry, so this batch is made by hand.
 */
async function retryWait(body: unknown, attempts: number): Promise<number | undefined> {
	let wait: number | undefined;
	const message = {
		id: "0",
		timestamp: new Date(),
		attempts,
		body,
		ack: () => {},
		retry: (options?: { delaySeconds?: number }) => {
			wait = options?.delaySeconds;
		},
	};
	const batch = {
		queue: `asterra-rivus-${CHAT_PUSH_QUEUE}`,
		messages: [message],
		ackAll: () => {},
		retryAll: () => {},
	};
	await worker.queue(batch as unknown as MessageBatch<unknown>, env as Env);
	return wait;
}

it("delivers chat.device_push to the socket of the session while Web Push is off, and sends nothing out", async () => {
	const { owner, ada, cookie, room } = await setup();
	// The same person also has a browser device. Web Push is off, so only the socket device gets a job.
	await ada.call("chat.subscribe_push", {
		endpoint: "https://push.example.com/ada",
		keys: {
			auth: randomBytes(16).toString("base64url"),
			p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
		},
	});
	const socket = await openSocket(cookie);
	const outbound = vi.spyOn(globalThis, "fetch");
	const { message, jobs } = await jobsFor(owner, ada, room.id, "@ada the release is out", false);
	expect(jobs).toEqual([expect.objectContaining({ transport: "socket", messageId: message.id })]);

	const result = await consume(jobs);
	expect(result.explicitAcks).toEqual(["0"]);
	expect(await nextOfType(socket, "chat.device_push")).toEqual({
		type: "chat.device_push",
		device_id: DEVICE,
		room_id: room.id,
		message_id: message.id,
		seq: message.seq,
		parent_seq: null,
		unread_count: expect.any(Number),
		sound: true,
	});
	expect(outbound).not.toHaveBeenCalled();

	// With Web Push on, the browser device gets its own job, and the socket device keeps its job.
	const both = await jobsFor(owner, ada, room.id, "@ada and again", true);
	expect(both.jobs.map((job) => job.transport ?? "web_push").sort()).toEqual(["socket", "web_push"]);
});

it("obeys the levels, the quiet hours and the room in view", async () => {
	const { owner, ada, cookie, room } = await setup();
	const socket = await openSocket(cookie);
	const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(ada.id));
	const membershipId = await membership(room.id, ada.id);
	const { message } = await owner.call("chat.post_message", { room_id: room.id, text: "@ada hello" });
	// The id of the device row.
	const deviceId = await runInDurableObject(principal, (_instance, state) => {
		return state.storage.sql.exec<{ id: string }>("SELECT id FROM chat_push_devices WHERE kind = 'socket'").one().id;
	});
	const attempt = (reason = "mention") =>
		principal.deliverDevicePush(deviceId, room.id, reason, Date.now(), 1, membershipId, {
			id: message.id,
			seq: message.seq,
			parent_seq: null,
		});
	expect(await attempt()).toBe("sent");

	await ada.call("chat.set_room_notification_level", { room_id: room.id, level: "none" });
	expect(await attempt()).toBe("skip");
	await ada.call("chat.set_room_notification_level", { room_id: room.id, level: "mentions" });
	expect(await attempt("room")).toBe("skip");
	expect(await attempt("mention")).toBe("sent");

	await ada.call("chat.set_notification_settings", { dnd: { start: "00:00", end: "00:00", time_zone: "UTC" } });
	expect(await attempt()).toBe("skip");
	await ada.call("chat.set_notification_settings", { dnd: null });

	// The app shows the room, focused and active: no notification (acceptance criterion 11).
	socket.socket.send(JSON.stringify({ type: "chat.activity", active: true, room_id: room.id }));
	await vi.waitFor(async () => expect(await attempt()).toBe("skip"));
	socket.socket.send(JSON.stringify({ type: "chat.activity", active: false, room_id: room.id }));
	await vi.waitFor(async () => expect(await attempt()).toBe("sent"));
});

it("tries again later while no socket of the session is open", async () => {
	const { owner, ada, cookie, room } = await setup();
	const { message, jobs } = await jobsFor(owner, ada, room.id, "@ada are you there?", false);
	// A socket of a different credential of the same person does not count.
	const other = readSocket(
		await request(EVENTS_SOCKET_PATH, { headers: { upgrade: "websocket", ...bearer(ada.key) } }),
	);
	expect(await other.next()).toMatchObject({ type: "hello" });

	const first = await consume(jobs);
	expect(first.explicitAcks).toEqual([]);
	expect(first.retryMessages).toMatchObject([{ msgId: "0" }]);
	// The waits get longer, so the 5 tries of the queue cover about 13 minutes (apps/client/README.md, F8).
	const waits: (number | undefined)[] = [];
	for (const attempts of [1, 2, 3, 4, 5]) waits.push(await retryWait(jobs[0], attempts));
	expect(waits).toEqual([30, 60, 120, 240, 300]);

	const socket = await openSocket(cookie);
	expect((await consume(jobs, 4)).explicitAcks).toEqual(["0"]);
	expect(await nextOfType(socket, "chat.device_push")).toMatchObject({ message_id: message.id, device_id: DEVICE });
});

it("stops after the sign-out of the session, and removes the device", async () => {
	const { owner, ada, cookie, room } = await setup();
	const { jobs } = await jobsFor(owner, ada, room.id, "@ada one more thing", false);
	await request("/auth/sign-out", { method: "POST", headers: { cookie, origin: ORIGIN } });
	expect((await consume(jobs)).explicitAcks).toEqual(["0"]);
	const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(ada.id));
	const rows = await runInDurableObject(principal, (_instance, state) =>
		state.storage.sql.exec("SELECT 1 FROM chat_push_devices").toArray(),
	);
	expect(rows).toHaveLength(0);
});

it("refuses the socket transport to a bearer token, an agent and MCP, and accepts the session", async () => {
	const { ada, bot, session } = await setup();
	const input = { transport: "socket", device_id: DEVICE } as const;
	expect(await codeOf(ada.call("chat.subscribe_push", input))).toBe("forbidden");
	expect(await codeOf(ada.call("chat.unsubscribe_push", input))).toBe("forbidden");
	expect(await codeOf(bot.call("chat.subscribe_push", input))).toBe("forbidden");
	const tool = await callTool(ada.key, "chat_subscribe_push", input);
	expect(JSON.stringify(tool)).toContain("forbidden");
	expect(await session("chat.unsubscribe_push", input)).toEqual({ deleted: true });
	expect(await session("chat.unsubscribe_push", input)).toEqual({ deleted: false });
});

// The app registers its device at each `hello` of the events socket. A line for each connect hides the real
// changes in the audit log.
it("writes an audit line for a new socket device, and none when the registration changes nothing", async () => {
	const { session } = await setup();
	const log = vi.spyOn(console, "log");
	const lines = () =>
		log.mock.calls
			.map((args) => String(args[0]))
			.filter((line) => line.includes('"audit":true') && line.includes('"chat.subscribe_push"')).length;
	expect(await session("chat.subscribe_push", { transport: "socket", device_id: DEVICE })).toEqual({
		subscribed: true,
	});
	expect(lines()).toBe(0);
	const other = "f".repeat(32);
	expect(await session("chat.subscribe_push", { transport: "socket", device_id: other })).toEqual({
		subscribed: true,
	});
	expect(lines()).toBe(1);
});

// The server sends the reminder to each open socket, also during the quiet hours: the web app shows it in the
// page. The Asterra app shows a native notification for the same event, so the event tells the quiet hours.
it("marks a calendar reminder on the events socket as quiet during the quiet hours", async () => {
	const { ada, cookie } = await setup();
	const socket = await openSocket(cookie);
	const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(ada.id));
	const remind = (id: string) =>
		principal.recordCalendarReminder({
			id,
			event_id: "evt_01HZX3A6B7C8D9E0F1G2H3J4K5",
			occurrence_id: null,
			title: "Standup",
			start_at: Date.now() + 600_000,
			minutes: 10,
			actor: null,
		} as unknown as Parameters<typeof principal.recordCalendarReminder>[0]);
	await remind("calrem:evt_1:x:1");
	expect(await nextOfType(socket, "calendar.reminder")).toMatchObject({ title: "Standup", quiet: false });
	await ada.call("chat.set_notification_settings", { dnd: { start: "00:00", end: "00:00", time_zone: "UTC" } });
	await remind("calrem:evt_1:x:2");
	expect(await nextOfType(socket, "calendar.reminder")).toMatchObject({ title: "Standup", quiet: true });
});

it("gives no Web Push job for a calendar reminder to a socket device", async () => {
	const { ada } = await setup();
	await ada.call("chat.subscribe_push", {
		endpoint: "https://push.example.com/ada",
		keys: {
			auth: randomBytes(16).toString("base64url"),
			p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
		},
	});
	const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(ada.id));
	const devices = await principal.recordCalendarReminder({
		id: "calrem:evt_1:x:1",
		event_id: "evt_01HZX3A6B7C8D9E0F1G2H3J4K5",
		occurrence_id: null,
		title: "Standup",
		start_at: Date.now() + 600_000,
		minutes: 10,
		actor: null,
	} as unknown as Parameters<typeof principal.recordCalendarReminder>[0]);
	const kinds = await runInDurableObject(principal, (_instance, state) =>
		devices.map(
			(id) =>
				state.storage.sql.exec<{ kind: string }>("SELECT kind FROM chat_push_devices WHERE id = ?", id).one().kind,
		),
	);
	expect(kinds).toEqual(["web_push"]);
});

it("keeps a device from before the migration as a Web Push device", async () => {
	const { ada } = await seedOrg();
	const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(ada.id));
	const row = await runInDurableObject(principal, (_instance, state) => {
		const sql = state.storage.sql;
		sql.exec("DROP TABLE chat_push_devices");
		sql.exec(`CREATE TABLE chat_push_devices (
			id TEXT PRIMARY KEY, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
			credential TEXT NOT NULL, registered_at INTEGER NOT NULL
		) WITHOUT ROWID`);
		sql.exec("INSERT INTO chat_push_devices VALUES ('d1', 'https://push.example.com/x', 'p', 'a', '{}', 1)");
		for (const statement of PUSH_DEVICE_KIND_MIGRATION) sql.exec(statement);
		return sql.exec("SELECT * FROM chat_push_devices").one();
	});
	expect(row).toEqual({
		id: "d1",
		endpoint: "https://push.example.com/x",
		kind: "web_push",
		p256dh: "p",
		auth: "a",
		credential: "{}",
		registered_at: 1,
	});
});

// A person has at most 32 devices. A socket device is one of them, as a Web Push device is: without this, each
// app start with a new device id adds a row with no end.
it("counts the socket devices and the Web Push devices together in the limit of 32 devices", async () => {
	const { ada, session } = await setup();
	await ada.call("chat.subscribe_push", {
		endpoint: "https://push.example.com/ada",
		keys: {
			auth: randomBytes(16).toString("base64url"),
			p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
		},
	});
	// `setup` saved one socket device. With the Web Push device, 30 more reach the limit.
	for (let index = 1; index <= 30; index += 1) {
		const device_id = index.toString(16).padStart(32, "0");
		expect(await session("chat.subscribe_push", { transport: "socket", device_id })).toEqual({ subscribed: true });
	}
	const input = { transport: "socket", device_id: "f".repeat(32) } as const;
	expect(await codeOf(session("chat.subscribe_push", input))).toBe("conflict");
	// A device that the person has already is not a new row, so it stays accepted.
	expect(await session("chat.subscribe_push", { transport: "socket", device_id: DEVICE })).toEqual({
		subscribed: true,
	});
	expect(await session("chat.unsubscribe_push", { transport: "socket", device_id: DEVICE })).toEqual({ deleted: true });
	expect(await session("chat.subscribe_push", input)).toEqual({ subscribed: true });
});
