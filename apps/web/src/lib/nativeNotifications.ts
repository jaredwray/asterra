import {
	type ChatMessage,
	type ChatPushContent,
	type createClient,
	isDesktopPlatform,
	type NativeInfo,
	type PrincipalEvent,
} from "@asterra/contracts";
import { calendarPath, chatPath } from "../routes.ts";
import type { NativeBridge } from "./nativeBridge.ts";

/** The key in localStorage that turns off desktop notifications of the app on this device. */
export const NATIVE_NOTIFICATIONS_KEY = "asterra.native.notifications";
/** The longest message text in a preview. */
export const PREVIEW_CHARS = 140;

type Call = ReturnType<typeof createClient>["call"];
type DevicePush = Extract<PrincipalEvent, { type: "chat.device_push" }>;
type Reminder = Extract<PrincipalEvent, { type: "calendar.reminder" }>;

export interface NativeNotificationsOptions {
	bridge: NativeBridge;
	/** The id of the signed-in principal. */
	account: string;
	/** The API client of the web app, with the session of the webview. */
	call: Call;
	/** Subscribes to the events of the events socket. */
	onEvent(listener: (event: PrincipalEvent) => void): () => void;
	/** True when the person turned off desktop notifications on this device. */
	disabled(): boolean;
}

/** The sender and the text of a message, read with the session of the app, or null. */
export async function readPreview(call: Call, event: DevicePush): Promise<{ title: string; body: string } | null> {
	const top = event.parent_seq ?? event.seq;
	const list = await call("chat.list_messages", { room_id: event.room_id, after: top - 1, limit: 1 });
	let message: ChatMessage | undefined = list.messages.find((m) => m.seq === top);
	if (message && event.parent_seq !== null) {
		const thread = await call("chat.list_replies", {
			room_id: event.room_id,
			message_id: message.id,
			after: event.seq - 1,
			limit: 1,
		});
		message = thread.replies.find((m) => m.seq === event.seq);
	}
	if (!message || message.id !== event.message_id || message.deleted || !message.text) return null;
	const text = message.text.replace(/\s+/g, " ").trim();
	return {
		title: message.author.display_name,
		body: text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text,
	};
}

function timeOf(start: number): string {
	return new Date(start).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/**
 * Shows desktop notifications of the Asterra app (`apps/client/README.md` › Desktop notifications).
 *
 * - At each `hello`, it registers the socket device of this workspace (`chat.subscribe_push` with transport socket),
 *   and reads the content setting of the organization.
 * - For `chat.device_push` to this device, and for `calendar.reminder`, it calls `notify()`. Only when the content
 *   setting is `preview` and the app is not locked, it shows the sender and the text, or the title of an event from
 *   the organization. It reads the setting again before each notification with text.
 *   Otherwise it shows fixed text. The app puts the name of the workspace in front of the title.
 * - It shows no reminder during the quiet hours of the person (`quiet` of the event).
 *
 * It does nothing on a mobile platform: a phone gets its notifications from push in a later phase.
 */
export function startNativeNotifications(options: NativeNotificationsOptions): () => void {
	const { bridge, account, call } = options;
	let stopped = false;
	let device: NativeInfo | null = null;
	let content: ChatPushContent = "location";

	async function onHello(): Promise<void> {
		const info = await bridge.info();
		if (stopped || !isDesktopPlatform(info.platform)) return;
		device = info;
		content = (await call("chat.get_notification_settings", {})).content;
		if (stopped || options.disabled()) return;
		await call("chat.subscribe_push", {
			transport: "socket",
			device_id: info.device_id,
			expected_principal_id: account,
		});
	}

	async function preview(): Promise<boolean> {
		if (content !== "preview") return false;
		// An admin can change the setting to `location` while the socket is open. Read it again before each
		// notification with text. When the read fails, show no text.
		content = await call("chat.get_notification_settings", {}).then(
			(settings) => settings.content,
			() => "location" as const,
		);
		if (content !== "preview") return false;
		return !(await bridge.info()).locked;
	}

	async function onDevicePush(event: DevicePush): Promise<void> {
		if (!device || event.device_id !== device.device_id || options.disabled()) return;
		let text = { title: "New chat message", body: "Open the message in Asterra." };
		if (await preview()) {
			text = (await readPreview(call, event).catch(() => null)) ?? text;
		}
		await bridge.notify({
			tag: event.message_id,
			...text,
			path:
				event.parent_seq === null
					? chatPath(event.room_id, event.seq)
					: chatPath(event.room_id, event.parent_seq, event.seq),
		});
	}

	async function onReminder(event: Reminder): Promise<void> {
		// The server sends the reminder to each open socket, also during the quiet hours. The app shows nothing then.
		if (!device || options.disabled() || event.quiet) return;
		const start = Date.parse(event.start);
		if (Number.isNaN(start)) return;
		const date = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(start);
		// A title from outside the organization (a meeting by mail) is untrusted. It never goes in a notification.
		const show = !event.untrusted && (await preview());
		await bridge.notify({
			tag: `cal:${event.event_id}:${event.start}`,
			title: show ? event.title : "Event reminder",
			body: show ? `Starts at ${timeOf(start)}.` : `An event starts at ${timeOf(start)}.`,
			path: calendarPath("week", date),
		});
	}

	const unsubscribe = options.onEvent((event) => {
		const work =
			event.type === "hello"
				? onHello()
				: event.type === "chat.device_push"
					? onDevicePush(event)
					: event.type === "calendar.reminder"
						? onReminder(event)
						: null;
		void work?.catch(() => {});
	});
	return () => {
		stopped = true;
		unsubscribe();
	};
}
