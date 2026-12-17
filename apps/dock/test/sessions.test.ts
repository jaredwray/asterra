import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createECDH, randomBytes } from "node:crypto";
import { EVENTS_SOCKET_CLOSE, EVENTS_SOCKET_PATH, EVENTS_SOCKET_PROTOCOL, type InputOf } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMBER_DELAY_MS } from "../src/chat/room.ts";
import { EVENTS_SOCKET_RECHECK_MS } from "../src/identity/principal.ts";
import {
	type Actor,
	api,
	callTool,
	codeOf,
	cookieOf,
	createActor,
	ORIGIN,
	PASSWORD,
	readSocket,
	request,
	seedOrg,
	sessionApi,
	signIn,
	submitSignIn,
} from "./helpers.ts";

// The lifetime of a browser session. A session ends 30 days after its last use, and each use moves that end, at
// most one time in a day. An owner or an admin can set an absolute limit in days from the sign-in. Only an HTTP
// request with the cookie is a use: the delivery of an event to an open socket is not.

const DAY = 24 * 60 * 60 * 1000;
const IDLE_SECONDS = 30 * 24 * 60 * 60;

let owner: Actor;
let ada: Actor;
let bot: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const iso = (ms: number) => new Date(ms).toISOString();

/** The SHA-256 of the value of a session cookie: the key of the row of the session. */
async function hashOf(cookie: string): Promise<string> {
	const token = cookie.slice(cookie.indexOf("=") + 1);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The stored times of the session of a cookie, in milliseconds, or null when the row is gone. */
async function sessionOf(cookie: string): Promise<{ createdAt: number; expiresAt: number } | null> {
	const row = await env.DIRECTORY.prepare("SELECT created_at, expires_at FROM sessions WHERE token_hash = ?")
		.bind(await hashOf(cookie))
		.first<{ created_at: string; expires_at: string }>();
	return row ? { createdAt: Date.parse(row.created_at), expiresAt: Date.parse(row.expires_at) } : null;
}

/** Sets the stored times of the session of a cookie, as if time passed after the sign-in. */
async function age(cookie: string, times: { createdAt?: number; expiresAt: number }): Promise<void> {
	await env.DIRECTORY.prepare(
		"UPDATE sessions SET expires_at = ?1, created_at = COALESCE(?2, created_at) WHERE token_hash = ?3",
	)
		.bind(iso(times.expiresAt), times.createdAt === undefined ? null : iso(times.createdAt), await hashOf(cookie))
		.run();
}

/** A read of the web app: a browser tells that the request comes from this origin. */
const whoami = (cookie: string, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) =>
	request("/api/v1/account", { headers: { cookie, ...headers } });

/** The `Max-Age` of the session cookie that a response sets, or null when it sets no cookie. */
function maxAgeOf(res: Response, cookie: string): number | null {
	const header = res.headers.get("set-cookie");
	if (header === null) return null;
	expect(header).toMatch(
		/^__Host-soldock_session=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/,
	);
	// The renewal keeps the value of the cookie: the session is the same one.
	expect(cookieOf(res)).toBe(cookie);
	return Number(/Max-Age=(\d+)$/.exec(header)?.[1]);
}

/** True when `value` is at most five seconds before `target`, and not after it. */
const justBefore = (value: number, target: number) => value <= target && value > target - 5000;

describe("the idle limit of a session", () => {
	it("moves the end to 30 days from a use, sends the cookie again, and writes one time in a day", async () => {
		const cookie = await signIn(ada.address);
		// A new session has its full time. A use changes nothing.
		const fresh = await sessionOf(cookie);
		const first = await whoami(cookie);
		expect(first.status).toBe(200);
		expect(first.headers.get("set-cookie")).toBeNull();
		expect(await sessionOf(cookie)).toEqual(fresh);

		// 23 hours after the last write, a use still changes nothing.
		await age(cookie, { expiresAt: Date.now() + 30 * DAY - 23 * 60 * 60 * 1000 });
		const sameDay = await sessionOf(cookie);
		expect((await whoami(cookie)).headers.get("set-cookie")).toBeNull();
		expect(await sessionOf(cookie)).toEqual(sameDay);

		// Two days after the last write, a use moves the end, and the response has the cookie with the new time.
		await age(cookie, { expiresAt: Date.now() + 28 * DAY });
		const used = await whoami(cookie);
		const after = Date.now();
		expect(used.status).toBe(200);
		const maxAge = maxAgeOf(used, cookie);
		expect(maxAge).toBe(IDLE_SECONDS);
		const renewed = await sessionOf(cookie);
		expect(justBefore(renewed?.expiresAt ?? 0, after + 30 * DAY)).toBe(true);
		expect(renewed?.createdAt).toBe(fresh?.createdAt);

		// A second use on the same day writes nothing and sends no cookie.
		const again = await whoami(cookie);
		expect(again.status).toBe(200);
		expect(again.headers.get("set-cookie")).toBeNull();
		expect(await sessionOf(cookie)).toEqual(renewed);
	});

	it("refuses a session that nobody used for 30 days, and does not bring it back", async () => {
		const cookie = await signIn(ada.address);
		await age(cookie, { expiresAt: Date.now() - 1000 });
		const ended = await sessionOf(cookie);
		const res = await whoami(cookie);
		expect(res.status).toBe(401);
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(await sessionOf(cookie)).toEqual(ended);
	});

	// SameSite=Lax sends the cookie with a link or an image of a different site. That request gets its answer,
	// but it must not keep a session alive.
	it("does not count a request that does not come from this origin", async () => {
		const cookie = await signIn(ada.address);
		await age(cookie, { expiresAt: Date.now() + 28 * DAY });
		const stale = await sessionOf(cookie);
		for (const headers of [
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "same-site" },
			// The value of the browser wins over an Origin header.
			{ "sec-fetch-site": "cross-site", origin: ORIGIN },
			// A client that tells nothing about its origin.
			{},
			{ origin: "https://elsewhere.example" },
		]) {
			const res = await whoami(cookie, headers);
			expect(res.status).toBe(200);
			expect(res.headers.get("set-cookie")).toBeNull();
		}
		expect(await sessionOf(cookie)).toEqual(stale);
		// The person opens the address in the browser, or a client sends the Origin of this host: a use.
		expect(maxAgeOf(await whoami(cookie, { "sec-fetch-site": "none" }), cookie)).toBe(IDLE_SECONDS);
		await age(cookie, { expiresAt: Date.now() + 28 * DAY });
		expect(maxAgeOf(await whoami(cookie, { origin: ORIGIN }), cookie)).toBe(IDLE_SECONDS);
	});
});

describe("the absolute limit of a session", () => {
	it("stops the renewal at the limit from the sign-in", async () => {
		await owner.call("directory.update_session_settings", { max_days: 40 });
		const cookie = await signIn(ada.address);
		// The person signed in 10.5 days before now, and used the session two days before now. The idle limit
		// gives 30 days from now. The absolute limit gives 29.5 days from now, and it wins.
		const createdAt = Date.now() - 10.5 * DAY;
		await age(cookie, { createdAt, expiresAt: Date.now() + 28 * DAY });
		const used = await whoami(cookie);
		const after = Date.now();
		expect(used.status).toBe(200);
		expect((await sessionOf(cookie))?.expiresAt).toBe(createdAt + 40 * DAY);
		// The cookie ends with the session: Max-Age is in whole seconds, not before the end of the session.
		const cookieEnd = after + (maxAgeOf(used, cookie) ?? 0) * 1000;
		expect(justBefore(createdAt + 40 * DAY, cookieEnd + 1)).toBe(true);
		// The end is at the limit now, so a later use moves nothing.
		expect((await whoami(cookie)).headers.get("set-cookie")).toBeNull();

		// When the session reaches the limit, it ends, although its idle time did not.
		await age(cookie, { createdAt: Date.now() - 40 * DAY - 1000, expiresAt: Date.now() + 20 * DAY });
		expect((await whoami(cookie)).status).toBe(401);
	});

	// With a limit of 31 days, the end of a new session is day 30. The step to day 31 is one day or less, so the
	// rule of one write in a day must not stop it.
	it("moves the end to a limit that is less than one day after the stored end", async () => {
		await owner.call("directory.update_session_settings", { max_days: 31 });
		const cookie = await signIn(ada.address);
		const createdAt = Date.now() - 2 * DAY;
		await age(cookie, { createdAt, expiresAt: createdAt + 30 * DAY });
		const used = await whoami(cookie);
		const after = Date.now();
		expect((await sessionOf(cookie))?.expiresAt).toBe(createdAt + 31 * DAY);
		const cookieEnd = after + (maxAgeOf(used, cookie) ?? 0) * 1000;
		expect(justBefore(createdAt + 31 * DAY, cookieEnd + 1)).toBe(true);
		expect((await whoami(cookie)).headers.get("set-cookie")).toBeNull();
	});

	it("gives a new session the limit as its end and as the time of its cookie, at a sign-in and at an invite", async () => {
		await owner.call("directory.update_session_settings", { max_days: 7 });
		const signedIn = await submitSignIn(ada.address, PASSWORD);
		const cookie = cookieOf(signedIn);
		expect(maxAgeOf(signedIn, cookie)).toBe(7 * 24 * 60 * 60);
		const session = await sessionOf(cookie);
		expect((session?.expiresAt ?? 0) - (session?.createdAt ?? 0)).toBe(7 * DAY);

		const created = await owner.call("directory.create_principal", {
			kind: "human",
			display_name: "Grace Hopper",
			address: "grace@dock.test",
		});
		const accepted = await request("/auth/invite/accept", {
			method: "POST",
			headers: { origin: ORIGIN, "content-type": "application/json" },
			body: JSON.stringify({ token: created.invite?.url.split("#")[1], password: "grace's own long password" }),
		});
		expect(accepted.status).toBe(200);
		const invited = cookieOf(accepted);
		expect(maxAgeOf(accepted, invited)).toBe(7 * 24 * 60 * 60);
		const first = await sessionOf(invited);
		expect((first?.expiresAt ?? 0) - (first?.createdAt ?? 0)).toBe(7 * DAY);
	});

	it("ends each session that is older than a lower limit at once, and a higher limit does not bring it back", async () => {
		const old = await signIn(ada.address);
		await age(old, { createdAt: Date.now() - 8 * DAY, expiresAt: Date.now() + 30 * DAY });
		const admin = await createActor(owner, {
			kind: "human",
			display_name: "Alan Admin",
			address: "alan@dock.test",
			org_role: "admin",
			password: PASSWORD,
		});
		const young = await signIn(admin.address);
		expect((await whoami(old)).status).toBe(200);

		// The admin makes the change in a session. That session is younger than the limit, so it stays.
		expect(await sessionApi(young)("directory.update_session_settings", { max_days: 7 })).toEqual({ max_days: 7 });
		expect((await whoami(old)).status).toBe(401);
		expect((await whoami(young)).status).toBe(200);
		expect(await sessionOf(old)).toBeNull();

		// The session of the admin was younger than the limit at the change, so its row stayed. Now it passes the
		// limit of 7 days. Its idle end is far, so only the limit ends it, and nothing deleted its row.
		await age(young, { createdAt: Date.now() - 8 * DAY, expiresAt: Date.now() + 20 * DAY });
		expect((await whoami(young)).status).toBe(401);
		// The removal of the limit must not make the cookie of that session work again.
		expect(await owner.call("directory.update_session_settings", { max_days: null })).toEqual({ max_days: null });
		expect((await whoami(young)).status).toBe(401);
		expect(await sessionOf(young)).toBeNull();
		expect((await whoami(old)).status).toBe(401);
	});

	it("deletes the sessions past the limit of a person at the next sign-in of that person", async () => {
		await owner.call("directory.update_session_settings", { max_days: 7 });
		const old = await signIn(ada.address);
		await age(old, { createdAt: Date.now() - 8 * DAY, expiresAt: Date.now() + 20 * DAY });
		const cookie = await signIn(ada.address);
		expect(await sessionOf(old)).toBeNull();
		expect((await whoami(cookie)).status).toBe(200);
	});
});

describe("the end of a session in account.whoami", () => {
	it("gives the stored idle end, the absolute limit when it is first, and null for a token", async () => {
		const cookie = await signIn(ada.address);
		const read = async () =>
			((await (await whoami(cookie)).json()) as { session_ends_at: string | null }).session_ends_at;
		const fresh = await sessionOf(cookie);
		expect(await read()).toBe(iso(fresh?.expiresAt ?? 0));

		// A lower limit does not write the row again, so the answer applies the limit itself.
		await owner.call("directory.update_session_settings", { max_days: 7 });
		const createdAt = Date.now() - 2 * DAY;
		await age(cookie, { createdAt, expiresAt: Date.now() + 29 * DAY });
		expect(await read()).toBe(iso(createdAt + 7 * DAY));

		expect((await ada.call("account.whoami")).session_ends_at).toBeNull();
		const tool = await callTool(bot.key, "account_whoami");
		expect(tool.structuredContent?.session_ends_at).toBeNull();
	});
});

describe("the events socket and the lifetime of a session", () => {
	const upgrade = (headers: Record<string, string>) =>
		request(EVENTS_SOCKET_PATH, { headers: { upgrade: "websocket", ...headers } });

	/** Moves the clock past the wait of the room, and runs its alarm, so the members get the state of the room. */
	async function sendToMembers(roomId: string): Promise<void> {
		vi.setSystemTime(Date.now() + MEMBER_DELAY_MS);
		const room = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
		await vi.waitFor(async () => {
			await runDurableObjectAlarm(room);
			const due = await runInDurableObject(
				room,
				(_instance, state) =>
					state.storage.sql
						.exec<{ n: number }>(
							"SELECT COUNT(*) AS n FROM outbox WHERE target LIKE 'principal:%' AND next_attempt_at <= ?",
							Date.now(),
						)
						.one().n,
			);
			expect(due).toBe(0);
		});
	}

	const checkedSockets = (principalId: string) =>
		runInDurableObject(
			env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalId)),
			(_instance, state) =>
				state
					.getWebSockets()
					.filter((socket) => (socket.deserializeAttachment() as { checkedAt: number }).checkedAt > 0).length,
		);

	it("counts the upgrade request as a use, and not an event that the socket gets", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { room } = await owner.call("chat.create_room", { kind: "private", name: "Launch", member_ids: [ada.id] });
		await sendToMembers(room.id);
		const cookie = await signIn(ada.address);

		// The upgrade is an HTTP request with the cookie. Its 101 response has the new cookie and the socket.
		await age(cookie, { expiresAt: Date.now() + 28 * DAY });
		const opened = await upgrade({ cookie, origin: ORIGIN });
		expect(opened.status).toBe(101);
		expect(maxAgeOf(opened, cookie)).toBe(IDLE_SECONDS);
		expect((await sessionOf(cookie))?.expiresAt).toBe(Date.now() + 30 * DAY);
		const socket = readSocket(opened);
		expect(await socket.next()).toEqual({ type: "hello", protocol: EVENTS_SOCKET_PROTOCOL });
		await vi.waitFor(async () => expect(await checkedSockets(ada.id)).toBe(1));

		// The session is two days after its last write again. The object checks the credential, and sends the
		// event. Neither the check nor the delivery moves the end.
		await age(cookie, { expiresAt: Date.now() + 28 * DAY });
		const stale = await sessionOf(cookie);
		vi.setSystemTime(Date.now() + EVENTS_SOCKET_RECHECK_MS);
		await owner.call("chat.post_message", { room_id: room.id, text: "Who is here?" });
		await sendToMembers(room.id);
		expect(await socket.next()).toMatchObject({ type: "chat.room", room: { id: room.id } });
		expect(await sessionOf(cookie)).toEqual(stale);
	});

	// The socket of a session must not get events after the session reaches the limit.
	it("closes the socket of a session when the session reaches the absolute limit", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { room } = await owner.call("chat.create_room", { kind: "private", name: "Launch", member_ids: [ada.id] });
		await sendToMembers(room.id);
		await owner.call("directory.update_session_settings", { max_days: 1 });
		const cookie = await signIn(ada.address);
		// The session reaches the limit of one day in three checks from now.
		await age(cookie, {
			createdAt: Date.now() - DAY + 3 * EVENTS_SOCKET_RECHECK_MS,
			expiresAt: Date.now() + 3 * EVENTS_SOCKET_RECHECK_MS,
		});
		const socket = readSocket(await upgrade({ cookie, origin: ORIGIN }));
		expect(await socket.next()).toEqual({ type: "hello", protocol: EVENTS_SOCKET_PROTOCOL });
		await vi.waitFor(async () => expect(await checkedSockets(ada.id)).toBe(1));

		// Before the limit, the check passes. The idle end is far, so only the limit can end the session.
		await age(cookie, { expiresAt: Date.now() + 20 * DAY });
		vi.setSystemTime(Date.now() + EVENTS_SOCKET_RECHECK_MS);
		await owner.call("chat.post_message", { room_id: room.id, text: "Before the limit." });
		await sendToMembers(room.id);
		expect(await socket.next()).toMatchObject({ type: "chat.room", room: { id: room.id } });

		vi.setSystemTime(Date.now() + 2 * EVENTS_SOCKET_RECHECK_MS);
		await owner.call("chat.post_message", { room_id: room.id, text: "After the limit." });
		await sendToMembers(room.id);
		expect(await socket.next()).toEqual({ closed: EVENTS_SOCKET_CLOSE.ended });
		expect((await whoami(cookie)).status).toBe(401);
	});
});

describe("a push device and the lifetime of a session", () => {
	// A device has the credential that registered it. Before each push, the object checks that credential. The
	// check must apply the absolute limit, or the notifications of a browser continue after its session ends.
	it("removes the device of a session that reached the absolute limit, at the check before a push", async () => {
		await owner.call("chat.update_push_settings", { enabled: true, subject: "mailto:admin@example.com" });
		await owner.call("directory.update_session_settings", { max_days: 7 });
		const cookie = await signIn(ada.address);
		const receiver = createECDH("prime256v1");
		await sessionApi(cookie)("chat.subscribe_push", {
			endpoint: "https://push.example.com/browser",
			keys: { p256dh: receiver.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") },
		});
		const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(ada.id));
		const deviceIds = () =>
			runInDurableObject(principal, (_instance, state) =>
				state.storage.sql
					.exec<{ id: string }>("SELECT id FROM chat_push_devices")
					.toArray()
					.map((row) => row.id),
			);
		const [id] = await deviceIds();
		if (!id) throw new Error("The device is not registered.");

		// The session is live: the check keeps the device. No reminder has that id, so no push goes.
		expect(await principal.calendarPushTarget(id, "none")).toBeNull();
		expect(await deviceIds()).toEqual([id]);

		// The session is past the limit of 7 days. Its idle end is far, so only the limit can end it.
		await age(cookie, { createdAt: Date.now() - 7 * DAY - 1000, expiresAt: Date.now() + 20 * DAY });
		expect(await principal.calendarPushTarget(id, "none")).toBeNull();
		expect(await deviceIds()).toEqual([]);
	});
});

describe("the session settings of the organization", () => {
	/** The audit lines that the Worker wrote while `run` ran, as text. */
	async function auditText(run: () => Promise<unknown>): Promise<string[]> {
		const spy = vi.spyOn(console, "log");
		try {
			await run();
			return spy.mock.calls
				.map((args) => args.map(String).join(" "))
				.filter((line) => line.startsWith("{") && line.includes('"audit":true'));
		} finally {
			spy.mockRestore();
		}
	}

	const stored = () => env.DIRECTORY.prepare("SELECT max_days FROM session_settings").all();

	it("have no limit at the start, and owners and admins change them, by REST and by MCP, with an audit line", async () => {
		const admin = await createActor(owner, {
			kind: "human",
			display_name: "Alan Admin",
			address: "alan@dock.test",
			org_role: "admin",
			password: PASSWORD,
		});
		expect(await ada.call("directory.get_session_settings", {})).toEqual({ max_days: null });

		const lines = await auditText(async () => {
			expect(await admin.call("directory.update_session_settings", { max_days: 90 })).toEqual({ max_days: 90 });
		});
		expect(lines).toEqual([expect.stringContaining('"op":"directory.update_session_settings"')]);
		expect(lines[0]).toContain('"code":"90"');
		expect(await ada.call("directory.get_session_settings", {})).toEqual({ max_days: 90 });

		const tool = await callTool(owner.key, "directory_update_session_settings", { max_days: null });
		expect(tool.isError).toBeUndefined();
		expect(tool.structuredContent).toEqual({ max_days: null });
		expect((await callTool(ada.key, "directory_get_session_settings", {})).structuredContent).toEqual({
			max_days: null,
		});
		expect((await stored()).results).toEqual([{ max_days: null }]);
	});

	it("refuse a member, an agent, a service account and a key without directory.write, and wrong values", async () => {
		const change = { max_days: 1 };
		expect(await codeOf(ada.call("directory.update_session_settings", change))).toBe("forbidden");
		expect(await codeOf(sessionApi(await signIn(ada.address))("directory.update_session_settings", change))).toBe(
			"forbidden",
		);
		// An agent has no browser session. It does not read or change the settings.
		expect(await codeOf(bot.call("directory.update_session_settings", change))).toBe("forbidden");
		expect(await codeOf(bot.call("directory.get_session_settings", {}))).toBe("forbidden");
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "CI Pipeline",
			address: "ci@dock.test",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: service.id, label: "ci" });
		expect(await codeOf(api(api_key.secret)("directory.update_session_settings", change))).toBe("forbidden");
		// A token of the owner with a part of the scopes: the delegated credential of a person. The change can end
		// the sessions of each person, so `directory.write` is not sufficient. The read needs `directory.read` only.
		const { api_key: narrow } = await owner.call("account.create_api_key", {
			principal_id: owner.id,
			label: "directory only",
			scopes: ["directory.read", "directory.write"],
		});
		expect(await codeOf(api(narrow.secret)("directory.update_session_settings", change))).toBe("forbidden");
		expect(await api(narrow.secret)("directory.get_session_settings", {})).toEqual({ max_days: null });

		for (const max_days of [0, 366, 1.5, -1]) {
			expect(await codeOf(owner.call("directory.update_session_settings", { max_days }))).toBe("invalid");
		}
		const empty = {} as InputOf<"directory.update_session_settings">;
		expect(await codeOf(owner.call("directory.update_session_settings", empty))).toBe("invalid");
		expect((await stored()).results).toEqual([{ max_days: null }]);
	});
});
