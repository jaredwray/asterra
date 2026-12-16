import type { NativeInfo, NativeNotify, PrincipalEvent } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import type { NativeBridge } from "../src/lib/nativeBridge.ts";
import { PREVIEW_CHARS, startNativeNotifications } from "../src/lib/nativeNotifications.ts";

const DEVICE = "d".repeat(32);
const ACCOUNT = "pr_me";
const ROOM = "rm_01JD0000000000000000000001";

function message(seq: number, id: string, text: string, deleted = false) {
	return { id, seq, text, deleted, author: { principal_id: "pr_ann", kind: "human", display_name: "Ann" } };
}

/** The app, the API and the events socket, as fakes. */
function harness(options: { platform?: NativeInfo["platform"]; content?: "location" | "preview"; off?: boolean } = {}) {
	const shown: NativeNotify[] = [];
	const calls: [string, unknown][] = [];
	let listener: ((event: PrincipalEvent) => void) | null = null;
	const state = { locked: false, off: options.off ?? false, content: options.content ?? "location" };
	const bridge: NativeBridge = {
		info: async () => ({
			bridge: 1,
			version: "0.1.0",
			platform: options.platform ?? "macos",
			locked: state.locked,
			device_id: DEVICE,
		}),
		setBadge: async () => {},
		notify: async (input) => {
			shown.push(input);
			return "show";
		},
		showWorkspaces: async () => {},
		workspaces: async () => [],
		switchWorkspace: async () => {},
		offline: {
			get: async () => ({ state: "off" }),
			set: async () => ({ state: "off" }),
		},
	};
	const call = (async (name: string, input: Record<string, unknown>) => {
		calls.push([name, input]);
		if (name === "chat.get_notification_settings") return { content: state.content };
		if (name === "chat.list_messages") {
			return { messages: input.after === 4 ? [message(5, "msg_parent", "Parent")] : [message(9, "msg_9", "x")] };
		}
		if (name === "chat.list_replies") return { replies: [message(6, "msg_reply", `${"word ".repeat(60)}end`)] };
		return {};
	}) as never;
	const stop = startNativeNotifications({
		bridge,
		account: ACCOUNT,
		call,
		onEvent: (next) => {
			listener = next;
			return () => {
				listener = null;
			};
		},
		disabled: () => state.off,
	});
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	return {
		shown,
		calls,
		state,
		stop,
		async send(event: PrincipalEvent) {
			listener?.(event);
			for (let index = 0; index < 5; index += 1) await settle();
		},
		listening: () => listener !== null,
	};
}

const HELLO: PrincipalEvent = { type: "hello", protocol: 1 };
function push(fields: Partial<Extract<PrincipalEvent, { type: "chat.device_push" }>> = {}): PrincipalEvent {
	return {
		type: "chat.device_push",
		device_id: DEVICE,
		room_id: ROOM,
		message_id: "msg_reply",
		seq: 6,
		parent_seq: 5,
		unread_count: 1,
		sound: true,
		...fields,
	};
}
const REMINDER: PrincipalEvent = {
	type: "calendar.reminder",
	event_id: "ev_1",
	occurrence_id: null,
	title: "Design review",
	start: "2026-12-07T15:00:00.000Z",
	minutes: 10,
	untrusted: false,
	quiet: false,
};

describe("the desktop notifications of the Asterra app", () => {
	// The device row must exist for the server to send chat.device_push. A row on a phone would get pushes that
	// nothing shows, so a phone registers nothing in this release.
	it("registers the socket device at each hello on a desktop, and not on a phone or when turned off", async () => {
		const desktop = harness();
		await desktop.send(HELLO);
		await desktop.send(HELLO);
		const subscribe = desktop.calls.filter(([name]) => name === "chat.subscribe_push");
		expect(subscribe).toEqual([
			["chat.subscribe_push", { transport: "socket", device_id: DEVICE, expected_principal_id: ACCOUNT }],
			["chat.subscribe_push", { transport: "socket", device_id: DEVICE, expected_principal_id: ACCOUNT }],
		]);
		for (const other of [harness({ platform: "ios" }), harness({ off: true })]) {
			await other.send(HELLO);
			expect(other.calls.filter(([name]) => name === "chat.subscribe_push")).toEqual([]);
		}
	});

	// The location setting is the default: no sender and no text leave the server in the event, and the page
	// must not read them either.
	it("shows fixed text with the location setting, and reads no message", async () => {
		const app = harness();
		await app.send(HELLO);
		await app.send(push());
		await app.send(push({ device_id: "e".repeat(32) }));
		expect(app.shown).toEqual([
			{
				tag: "msg_reply",
				title: "New chat message",
				body: "Open the message in Asterra.",
				path: `/chat/${ROOM}/5/6`,
			},
		]);
		expect(app.calls.some(([name]) => name.startsWith("chat.list_"))).toBe(false);
	});

	it("shows the sender and the cut text of a reply with the preview setting, and fixed text while locked", async () => {
		const app = harness({ content: "preview" });
		await app.send(HELLO);
		await app.send(push());
		const [shown] = app.shown;
		expect(shown?.title).toBe("Ann");
		expect(shown?.body).toHaveLength(PREVIEW_CHARS);
		expect(shown?.body.endsWith("…")).toBe(true);
		app.state.locked = true;
		await app.send(push());
		expect(app.shown[1]?.title).toBe("New chat message");
		// A message id that does not agree with the event gives fixed text, not a different message.
		app.state.locked = false;
		await app.send(push({ seq: 9, parent_seq: null, message_id: "msg_other" }));
		expect(app.shown[2]).toMatchObject({ title: "New chat message", path: `/chat/${ROOM}/9` });
	});

	// A meeting by mail has a title from outside the organization. It stays out of the notification.
	it("shows the title of a reminder only with preview, and never an untrusted title", async () => {
		const location = harness();
		await location.send(HELLO);
		await location.send(REMINDER);
		expect(location.shown[0]).toMatchObject({
			tag: "cal:ev_1:2026-12-07T15:00:00.000Z",
			title: "Event reminder",
			path: "/calendar/week/2026-12-07",
		});
		const preview = harness({ content: "preview" });
		await preview.send(HELLO);
		await preview.send(REMINDER);
		await preview.send({ ...REMINDER, untrusted: true });
		expect(preview.shown.map((shown) => shown.title)).toEqual(["Design review", "Event reminder"]);
	});

	// An admin changes the setting to location while the socket of the app is open. The next notification must
	// not show a sender, a text or a title, and the page must not read the message.
	it("stops the preview at once when the content setting changes to location", async () => {
		const app = harness({ content: "preview" });
		await app.send(HELLO);
		app.state.content = "location";
		const before = app.calls.length;
		await app.send(push());
		await app.send(REMINDER);
		expect(app.shown.map((shown) => shown.title)).toEqual(["New chat message", "Event reminder"]);
		expect(app.calls.slice(before).some(([name]) => name.startsWith("chat.list_"))).toBe(false);
	});

	// The server sends the reminder event also during the quiet hours, and marks it.
	it("shows no reminder during the quiet hours", async () => {
		const app = harness();
		await app.send(HELLO);
		await app.send({ ...REMINDER, quiet: true });
		expect(app.shown).toEqual([]);
	});

	it("shows nothing before the first hello, while turned off, or after stop", async () => {
		const app = harness();
		await app.send(push());
		await app.send(HELLO);
		app.state.off = true;
		await app.send(push());
		app.state.off = false;
		app.stop();
		expect(app.listening()).toBe(false);
		expect(app.shown).toEqual([]);
	});
});
