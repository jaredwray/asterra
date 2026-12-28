import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	DOC_SOCKET_CLOSE,
	docSocketPath,
	EVENTS_SOCKET_PATH,
	type InputOf,
	meetCallPath,
	publicDocPath,
	SERVICES,
	type Service,
} from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hmacSha256 } from "../src/platform/index.ts";
import { DocClient } from "./doc-client.ts";
import {
	type Actor,
	api,
	base64,
	bearer,
	callTool,
	codeOf,
	createActor,
	inject,
	mcp,
	modern,
	PASSWORD,
	rawMessage,
	request,
	seedOrg,
	sessionApi,
	signIn,
} from "./helpers.ts";
import { fakeRealtime } from "./realtime-fake.ts";

// The core services of the organization: mail, calendar, chat, meet and drive. An owner or an admin turns each one on
// and off. A service that is off refuses each call of each caller with `service_disabled`, and it keeps its data.

let owner: Actor;
let ada: Actor;
let bot: Actor;

const ALL_ON = { mail: true, calendar: true, chat: true, meet: true, drive: true };

/** The result of a JSON-RPC answer. */
async function resultOf(answer: Promise<{ body: unknown }>): Promise<unknown> {
	return ((await answer).body as { result: unknown }).result;
}

const turn = (change: Partial<Record<Service, boolean>>) => owner.call("directory.update_service_settings", change);

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("the service settings of the organization", () => {
	it("are on at the start, and owners and admins change a part of them, by REST and by MCP, with an audit line", async () => {
		const admin = await createActor(owner, {
			kind: "human",
			display_name: "Alan Admin",
			address: "alan@dock.test",
			org_role: "admin",
			password: PASSWORD,
		});
		expect(await ada.call("directory.get_service_settings", {})).toEqual(ALL_ON);
		expect((await ada.call("account.whoami")).services).toEqual([...SERVICES]);

		const spy = vi.spyOn(console, "log");
		expect(await admin.call("directory.update_service_settings", { chat: false, meet: false })).toEqual({
			...ALL_ON,
			chat: false,
			meet: false,
		});
		const lines = spy.mock.calls.map(String).filter((line) => line.includes('"audit":true'));
		spy.mockRestore();
		expect(lines).toEqual([expect.stringContaining('"op":"directory.update_service_settings"')]);
		expect(lines[0]).toContain('"code":"chat=off,meet=off"');

		// The other services keep their value.
		const tool = await callTool(owner.key, "directory_update_service_settings", { chat: true });
		expect(tool.isError).toBeUndefined();
		expect(tool.structuredContent).toEqual({ ...ALL_ON, meet: false });
		expect((await callTool(ada.key, "directory_get_service_settings", {})).structuredContent).toEqual({
			...ALL_ON,
			meet: false,
		});
		for (const actor of [ada, bot]) {
			expect((await actor.call("account.whoami")).services).toEqual(["mail", "calendar", "chat", "drive"]);
		}
	});

	it("refuse a member, an agent, a service account, a key without each human scope, and wrong values", async () => {
		const change = { mail: false };
		const op = "directory.update_service_settings";
		expect(await codeOf(ada.call(op, change))).toBe("forbidden");
		expect(await codeOf(sessionApi(await signIn(ada.address))(op, change))).toBe("forbidden");
		expect(await codeOf(bot.call(op, change))).toBe("forbidden");
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "CI Pipeline",
			address: "ci@dock.test",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: service.id, label: "ci" });
		expect(await codeOf(api(api_key.secret)(op, change))).toBe("forbidden");
		const { api_key: narrow } = await owner.call("account.create_api_key", {
			principal_id: owner.id,
			label: "directory only",
			scopes: ["directory.read", "directory.write"],
		});
		expect(await codeOf(api(narrow.secret)(op, change))).toBe("forbidden");
		for (const input of [{}, { mail: "off" }, { mail: null }, { docs: false }]) {
			expect(await codeOf(owner.call(op, input as unknown as InputOf<typeof op>))).toBe("invalid");
		}
		expect(await ada.call("directory.get_service_settings", {})).toEqual(ALL_ON);
	});
});

describe("a service that is off", () => {
	it("refuses each caller by REST and by MCP, keeps its data, and does not change the other services", async () => {
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Launch", member_ids: [bot.id] });
		await ada.call("chat.post_message", { room_id: room.id, text: "Before" });
		const { item } = await ada.call("docs.create", { name: "Plan", markdown: "One.\n" });
		fakeRealtime();
		const { meeting } = await ada.call("meet.create_meeting", { title: "Sync" });
		const session = sessionApi(await signIn(ada.address));
		const { api_key: delegated } = await ada.call("account.create_api_key", {
			label: "reader",
			scopes: ["mail.read", "chat.read", "drive.read", "calendar.read", "meet.read"],
		});
		const callers = [ada.call, bot.call, session, api(delegated.secret)];
		const read: Record<Service, (call: Actor["call"]) => Promise<unknown>> = {
			mail: (call) => call("mail.list_threads"),
			calendar: (call) =>
				call("calendar.list_events", { time_min: "2030-01-01T00:00:00Z", time_max: "2030-01-02T00:00:00Z" }),
			chat: (call) => call("chat.list_messages", { room_id: room.id }),
			meet: (call) => call("meet.get_meeting", { code: meeting.code }),
			drive: (call) => call("drive.list_items"),
		};
		for (const service of SERVICES) {
			await turn({ [service]: false });
			for (const call of callers) {
				for (const other of SERVICES) {
					const refused = read[other](call).then(
						() => null,
						(error: { code?: string }) => error.code,
					);
					if (other === service) expect(await refused).toBe("service_disabled");
					else expect(await refused).not.toBe("service_disabled");
				}
			}
			await turn({ [service]: true });
		}

		await turn({ drive: false, chat: false });
		// Docs and Sheets are part of Drive.
		expect(await codeOf(ada.call("docs.get", { space_id: ada.id, item_id: item.id }))).toBe("service_disabled");
		expect(await codeOf(ada.call("sheets.create", { name: "Budget" }))).toBe("service_disabled");
		// A tool that a client kept from an earlier list gives the same code.
		const tool = await callTool(bot.key, "chat_list_messages", { room_id: room.id });
		expect(tool.isError).toBe(true);
		expect(JSON.stringify(tool)).toContain("service_disabled");
		// An admin sees and changes the settings of a service that is off.
		await owner.call("versions.get_settings");
		await owner.call("chat.get_push_settings");

		await turn({ drive: true, chat: true });
		expect((await ada.call("docs.get", { space_id: ada.id, item_id: item.id })).markdown).toBe("One.\n");
		expect((await ada.call("chat.list_messages", { room_id: room.id })).messages.map((m) => m.text)).toEqual([
			"Before",
		]);
	});

	it("is not in the tools, the resources, the events and the instructions of MCP", async () => {
		await turn({ mail: false, chat: false });
		const { tools } = (await resultOf(mcp(bot.key, "tools/list"))) as { tools: { name: string }[] };
		const names = tools.map((tool) => tool.name);
		expect(names).toContain("drive_list_items");
		expect(names).toContain("account_whoami");
		expect(names.filter((name) => /^(mail|chat)_/.test(name))).toEqual([
			"chat_get_notification_settings",
			"chat_set_notification_settings",
		]);

		const listed = (await resultOf(modern(bot.key, "resources/list"))) as { resources: { uri: string }[] };
		expect(listed.resources.filter(({ uri }) => /^asterra:\/\/(mail|chat)/.test(uri))).toEqual([]);
		const templates = await resultOf(modern(bot.key, "resources/templates/list"));
		expect(JSON.stringify(templates)).not.toMatch(/asterra:\/\/(mail|chat)/);

		const { events } = (await resultOf(mcp(ada.key, "events/list"))) as { events: { name: string }[] };
		expect(events.map((event) => event.name).filter((name) => /^(mail|chat)\./.test(name))).toEqual([]);
		expect(events.length).toBeGreaterThan(0);
		const refused = await mcp(ada.key, "events/subscribe", {
			name: "chat.message.created",
			arguments: {},
			delivery: { mode: "webhook", url: "https://hooks.example/a", secret: `whsec_${base64("k".repeat(32))}` },
		});
		expect(JSON.stringify(refused.body)).toContain("service_disabled");

		const { instructions } = (await resultOf(modern(bot.key, "server/discover"))) as { instructions: string };
		expect(instructions).toContain("calendar tools");
		expect(instructions).not.toContain("mail tools");
		expect(instructions).not.toContain("chat tools");
		expect(instructions).not.toContain("mail_list_threads");
	});
});

describe("the surfaces without an operation", () => {
	it("rejects inbound mail while Mail is off, and accepts it after that", async () => {
		await turn({ mail: false });
		const send = () => inject(rawMessage({ from: "a@sender.example", to: ada.address, subject: "Hi" }), ada.address);
		const refused = await send();
		expect(refused.rejected).toMatch(/^5\.3\.2 /);
		expect(refused.jobs).toEqual([]);
		await turn({ mail: true });
		expect((await send()).rejected).toBeNull();
		expect((await ada.call("mail.list_threads")).threads).toHaveLength(1);
	});

	it("closes a public doc and the open editors of a doc while Drive is off", async () => {
		const { item } = await ada.call("docs.create", { name: "Launch", markdown: "One.\n" });
		const doc = { space_id: ada.id, item_id: item.id };
		await ada.call("drive.set_general_access", { ...doc, audience: "public" });
		const path = publicDocPath(ada.id, item.id);
		expect((await request(path)).status).toBe(200);
		vi.useFakeTimers({ toFake: ["Date"] });
		const editor = await DocClient.open(doc, bearer(ada.key));

		await turn({ drive: false });
		expect((await request(path)).status).toBe(404);
		// A socket checks its access again after a minute. It then applies no change.
		vi.setSystemTime(Date.now() + 61_000);
		editor.type(0, " Late.").send();
		expect(await editor.closed()).toBe(DOC_SOCKET_CLOSE.ended);
		const socket = await request(docSocketPath(ada.id, item.id), {
			headers: { upgrade: "websocket", authorization: `Bearer ${ada.key}` },
		});
		expect(socket.status).toBe(403);
		expect(await socket.json()).toMatchObject({ code: "service_disabled" });

		await turn({ drive: true });
		expect((await request(path)).status).toBe(200);
		expect((await ada.call("docs.get", doc)).markdown).toBe("One.\n");
	});

	it("refuses an incoming webhook and a room socket while Chat is off, and holds a scheduled message", async () => {
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Alerts" });
		const hook = await ada.call("chat.create_incoming_webhook", { room_id: room.id, name: "Pager" });
		const body = JSON.stringify({ text: "CPU spike" });
		const deliver = async (secret: string) => {
			const time = String(Math.floor(Date.now() / 1000));
			const signature = await hmacSha256(new TextEncoder().encode(secret), `v0:${time}:${body}`);
			const hex = [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
			return request(hook.webhook.url_path, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-slack-request-timestamp": time,
					"x-slack-signature": `v0=${hex}`,
				},
				body,
			});
		};
		const { scheduled } = await ada.call("chat.schedule_message", {
			room_id: room.id,
			text: "Morning",
			send_at: new Date(Date.now() + 3_600_000).toISOString(),
		});
		const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(ada.id));
		const fire = async () => {
			await runInDurableObject(principal, async (_instance, state) => {
				state.storage.sql.exec("UPDATE chat_scheduled_messages SET send_at = ?", Date.now() - 1000);
				await state.storage.setAlarm(Date.now() + 60_000);
			});
			await runDurableObjectAlarm(principal);
		};

		await turn({ chat: false });
		expect(await (await deliver(hook.signing_secret)).json()).toMatchObject({ code: "service_disabled" });
		// A sender without the secret does not learn that Chat is off.
		expect((await deliver("whsec_wrong")).status).toBe(401);
		const upgrade = { headers: { upgrade: "websocket", authorization: `Bearer ${ada.key}` } };
		expect((await request(`/ws/chat/rooms/${room.id}`, upgrade)).status).toBe(403);
		// The events socket has the notifications of each product, so it opens.
		const events = await request(EVENTS_SOCKET_PATH, upgrade);
		expect(events.status).toBe(101);
		events.webSocket?.accept();
		events.webSocket?.close();
		await fire();
		// The next look at the due message is later, not at once.
		const alarm = await runInDurableObject(principal, (_instance, state) => state.storage.getAlarm());
		expect(alarm).toBeGreaterThan(Date.now() + 30 * 60_000);

		await turn({ chat: true });
		expect((await ada.call("chat.list_messages", { room_id: room.id })).messages).toEqual([]);
		await fire();
		expect((await ada.call("chat.list_messages", { room_id: room.id })).messages.map((m) => m.text)).toEqual([
			"Morning",
		]);
		expect((await ada.call("chat.list_scheduled_messages", { status: "sent" })).scheduled[0]?.id).toBe(scheduled.id);
		expect((await deliver(hook.signing_secret)).status).toBe(200);
	});

	it("lets nobody new into a call while Meet is off, and a guest reads no messages while Chat is off", async () => {
		fakeRealtime();
		const { meeting } = await ada.call("meet.create_meeting", { title: "Sync" });
		const call = (path: string, init: RequestInit = {}) => request(`${meetCallPath(meeting.code)}${path}`, init);
		const join = () =>
			call("/join", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ display_name: "Grace" }),
			});
		const guest = (await (await join()).json()) as { token: string };
		const token = { headers: { "x-asterra-meet-token": guest.token } };

		await turn({ meet: false });
		expect(await (await join()).json()).toMatchObject({ code: "service_disabled" });
		expect(await (await call("")).json()).toMatchObject({ code: "service_disabled" });
		// A participant from before the change stays in the call.
		expect((await call("/state", token)).status).toBe(200);
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Launch" });
		expect(await codeOf(ada.call("chat.start_call", { room_id: room.id }))).toBe("service_disabled");

		await turn({ meet: true, chat: false });
		expect(await (await call("/chat/messages", token)).json()).toMatchObject({ code: "service_disabled" });
		expect((await join()).status).toBe(201);
		// The host can still end a call that goes on, and nobody else can.
		await turn({ meet: false });
		expect(await codeOf(bot.call("meet.end_meeting", { code: meeting.code }))).not.toBe("service_disabled");
		await ada.call("meet.end_meeting", { code: meeting.code });
		await turn({ meet: true });
		expect((await ada.call("meet.get_meeting", { code: meeting.code })).meeting.status).toBe("ended");
	});
});

describe("a service that uses a different service", () => {
	it("refuses a Meet link, a new guest by mail and a file of Drive when that service is off", async () => {
		fakeRealtime();
		const base = {
			title: "Review",
			when: { kind: "timed", start: "2030-12-03T15:00:00Z", end: "2030-12-03T16:00:00Z", time_zone: "UTC" },
		} as const;
		const { event } = await ada.call("calendar.create_event", { ...base, attendee_emails: ["one@partner.example"] });
		const { item } = await ada.call("docs.create", { name: "Plan", markdown: "One.\n" });
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Launch" });
		await turn({ mail: false, meet: false, drive: false });

		expect(await codeOf(ada.call("calendar.create_event", { ...base, meet: "create" }))).toBe("service_disabled");
		expect(await codeOf(ada.call("calendar.create_event", { ...base, attendee_emails: ["b@partner.example"] }))).toBe(
			"service_disabled",
		);
		await ada.call("calendar.create_event", base);
		const emails = ["one@partner.example", "two@partner.example"];
		expect(await codeOf(ada.call("calendar.update_event", { event_id: event.id, attendee_emails: emails }))).toBe(
			"service_disabled",
		);
		// The guest of before the change stays, and gets the new title.
		const updated = await ada.call("calendar.update_event", {
			event_id: event.id,
			title: "Review 2",
			attendee_emails: emails.slice(0, 1),
		});
		expect(updated.event.external_attendees).toHaveLength(1);
		const files = { room_id: room.id, text: "See", file_ids: [item.id] };
		expect(await codeOf(ada.call("chat.post_message", files))).toBe("service_disabled");
		await ada.call("chat.post_message", { room_id: room.id, text: "See" });
	});

	it("shows no notification of a service that is off, and a due reminder of Calendar goes to nobody", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2030-10-01T12:00:00Z"));
		const at = (start: string) =>
			({
				title: start,
				when: { kind: "timed", start, end: "2030-10-01T18:00:00Z", time_zone: "UTC" },
				reminder_minutes: 10,
			}) as const;
		await ada.call("calendar.create_event", at("2030-10-01T13:00:00Z"));
		await ada.call("calendar.create_event", at("2030-10-01T14:00:00Z"));
		const calendar = env.CALENDAR.get(env.CALENDAR.idFromName(ada.id));
		const fireAt = async (time: string) => {
			vi.setSystemTime(new Date(time));
			for (let round = 0; round < 3; round++) await runDurableObjectAlarm(calendar);
		};
		const titles = async () => (await ada.call("notifications.list")).items.length;

		await fireAt("2030-10-01T12:50:00Z");
		expect(await titles()).toBe(1);
		await turn({ calendar: false });
		const hidden = await ada.call("notifications.list");
		expect(hidden).toMatchObject({ items: [], unread_count: 0 });
		await fireAt("2030-10-01T13:50:00Z");
		// The alarm does not come back at once for the reminder that went to nobody.
		expect(await runInDurableObject(calendar, (_instance, state) => state.storage.getAlarm())).toBeNull();
		await turn({ calendar: true });
		// Only the reminder of before the change shows. The second one does not come late.
		expect(await titles()).toBe(1);
		await fireAt("2030-10-01T13:55:00Z");
		expect(await titles()).toBe(1);
	});
});
