import { Emoji } from "./chat.ts";
import { prefixedId, RoomId, Timestamp } from "./common.ts";
import { defineOperation } from "./operation.ts";
import { z } from "./zod.ts";

const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;
const CHANGE = { readOnly: false, destructive: false, idempotent: true, openWorld: false } as const;
const PrincipalId = prefixedId("prn");

export const ChatNotificationLevel = z.enum(["all", "mentions", "none"]);
export type ChatNotificationLevel = z.infer<typeof ChatNotificationLevel>;

const ClockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM in 24-hour time.");
const TimeZone = z
	.string()
	.min(1)
	.max(100)
	.refine((zone) => {
		try {
			new Intl.DateTimeFormat("en", { timeZone: zone });
			return true;
		} catch {
			return false;
		}
	}, "Use a time zone such as America/New_York.");

/** Quiet hours start at the first time and stop at the second time in this zone. */
export const ChatDndSchedule = z.strictObject({ start: ClockTime, end: ClockTime, time_zone: TimeZone });
export type ChatDndSchedule = z.infer<typeof ChatDndSchedule>;

export const ChatNotificationSettings = z.object({
	default_level: ChatNotificationLevel,
	sound: z.boolean(),
	dnd: ChatDndSchedule.nullable(),
	room_levels: z.record(RoomId, ChatNotificationLevel),
});
export type ChatNotificationSettings = z.infer<typeof ChatNotificationSettings>;

const Endpoint = z.url({ protocol: /^https$/ }).max(2048);

const ExpectedPrincipal = PrincipalId.optional().describe(
	"The account that the device shows. A different signed-in account causes a conflict.",
);

/** A browser supplies the P-256 public key and the 16-byte secret in unpadded base64url. */
export const ChatPushSubscription = z.strictObject({
	endpoint: Endpoint,
	keys: z.strictObject({
		p256dh: z.string().regex(/^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$/, "Use an uncompressed P-256 public key."),
		auth: z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/, "Use a 16-byte authentication secret."),
	}),
});
export type ChatPushSubscription = z.infer<typeof ChatPushSubscription>;

/** The id that the Asterra app makes for each workspace on a device: 32 lowercase hex characters. */
export const ChatSocketDeviceId = z
	.string()
	.regex(/^[0-9a-f]{32}$/, "Use the 32 hex characters that the Asterra app gives.");

/**
 * The transports of a push device:
 * - `web_push`: a browser or a push relay gets encrypted Web Push (RFC 8291) at `endpoint`.
 * - `socket`: the Asterra app gets the event `chat.device_push` on the events sockets of the same session. Nothing
 *   leaves the instance. Only a session cookie can register it, never a bearer token.
 */
export const ChatPushTransport = z.enum(["web_push", "socket"]);
export type ChatPushTransport = z.infer<typeof ChatPushTransport>;

/**
 * The text of each notification on each transport. `location` shows no sender and no message text. `preview`
 * lets the Asterra app show the sender and the text, after it reads them with its own session.
 */
export const ChatPushContent = z.enum(["location", "preview"]);
export type ChatPushContent = z.infer<typeof ChatPushContent>;

const PushDeviceFields = {
	transport: ChatPushTransport.optional().describe("web_push (the default) or socket (the Asterra app only)."),
	device_id: ChatSocketDeviceId.optional().describe("The device id of the Asterra app. Only for transport socket."),
};

/** One rule for both push operations: a socket device has a device id and nothing else. */
function checkTransport(
	device: { transport?: ChatPushTransport | undefined; device_id?: string | undefined } & Record<string, unknown>,
	ctx: z.RefinementCtx,
	webPushFields: readonly string[],
): void {
	if (device.transport === "socket") {
		if (device.device_id === undefined)
			ctx.addIssue({ code: "custom", message: "Set device_id for transport socket." });
		for (const field of webPushFields) {
			if (device[field] !== undefined) ctx.addIssue({ code: "custom", message: `Omit ${field} for transport socket.` });
		}
		return;
	}
	if (device.device_id !== undefined) ctx.addIssue({ code: "custom", message: "Set transport socket with device_id." });
	for (const field of webPushFields) {
		if (device[field] === undefined) ctx.addIssue({ code: "custom", message: `Set ${field} for transport web_push.` });
	}
}

export const CHAT_PRESENCE_LIMITS = { batch: 50, refreshMs: 10_000, heartbeatMs: 30_000 } as const;

export const ChatStatus = z
	.strictObject({
		text: z
			.string()
			.trim()
			.max(100)
			.refine((text) => !/\p{Cc}/u.test(text), "Use text without control characters."),
		emoji: z.union([z.literal(""), Emoji]),
		expires_at: Timestamp.nullable(),
	})
	.refine(({ text, emoji }) => text !== "" || emoji !== "", "Set a status text or an emoji.");
export type ChatStatus = z.infer<typeof ChatStatus>;

export const ChatPresence = z.object({
	principal_id: PrincipalId,
	availability: z.enum(["active", "away", "offline"]),
	status: ChatStatus.nullable(),
});
export type ChatPresence = z.infer<typeof ChatPresence>;

/** One device reports the room it shows. A hidden device sends active: false. */
export const ChatActivity = z.strictObject({
	type: z.literal("chat.activity"),
	active: z.boolean(),
	room_id: RoomId.nullable(),
});
export type ChatActivity = z.infer<typeof ChatActivity>;

/** The contact address in each VAPID token (RFC 8292): a mailto: address or an https: URL. */
export const ChatPushSubject = z
	.string()
	.trim()
	.max(200)
	.regex(/^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/, "Enter a mailto: address or an https: URL.");

/** The Web Push settings of the organization. No answer contains the private key. */
export const ChatPushSettings = z.object({
	enabled: z.boolean(),
	subject: z.string().nullable(),
	public_key: z.string().nullable().describe("The public VAPID key in unpadded base64url, or null."),
	key_source: z
		.enum(["settings", "secret"])
		.nullable()
		.describe(
			"settings: the database keeps the key pair. secret: the deprecated Worker secrets VAPID_* supply it. null: no key pair.",
		),
	keys_created_at: Timestamp.nullable().describe("The time of the key pair in the database. null for a secret."),
	content: ChatPushContent.describe(
		"The text of each notification. location: no sender and no message text. preview: the Asterra app shows the sender and the text.",
	),
});
export type ChatPushSettings = z.infer<typeof ChatPushSettings>;

const ADMIN_ONLY = "Owners and admins of the organization only.";

export const chatNotificationOperations = {
	"chat.get_notification_settings": defineOperation({
		name: "chat.get_notification_settings",
		summary: "Read your notification settings and unread count",
		description:
			"Returns your default level, room overrides, sound setting and quiet hours. The public VAPID key is null when an admin did not turn on Web Push. content tells which text a notification can show.",
		http: { method: "GET", path: "/api/v1/chat/notifications" },
		scopes: ["chat.read"],
		callers: ["human", "agent"],
		annotations: READ,
		input: z.strictObject({}),
		output: z.object({
			settings: ChatNotificationSettings,
			vapid_public_key: z.string().nullable(),
			unread_count: z.number().int().nonnegative(),
			unread_complete: z
				.boolean()
				.describe("False until this account reads the counts from all its older rooms. Call again to continue."),
			content: ChatPushContent,
		}),
		errors: [],
	}),
	"chat.set_notification_settings": defineOperation({
		name: "chat.set_notification_settings",
		summary: "Change your notification settings",
		description:
			"Set one or more fields. Quiet hours repeat daily in the time zone you select. An end before the start means the schedule crosses midnight. Equal times mean all day. Set dnd to null to remove the schedule.",
		http: { method: "POST", path: "/api/v1/chat/notifications" },
		scopes: ["chat.write"],
		callers: ["human", "agent"],
		annotations: CHANGE,
		input: z
			.strictObject({
				default_level: ChatNotificationLevel.optional(),
				sound: z.boolean().optional(),
				dnd: ChatDndSchedule.nullable().optional(),
			})
			.refine((patch) => Object.keys(patch).length > 0, "Set at least one field."),
		output: z.object({ settings: ChatNotificationSettings }),
		errors: [],
	}),
	"chat.set_room_notification_level": defineOperation({
		name: "chat.set_room_notification_level",
		summary: "Set your notification level for a room",
		description:
			"Choose all messages, mentions, or no messages for a room you belong to. Set level to null to use your default level.",
		http: { method: "POST", path: "/api/v1/chat/rooms/{room_id}/notifications" },
		scopes: ["chat.write"],
		callers: ["human", "agent"],
		annotations: CHANGE,
		input: z.strictObject({ room_id: RoomId, level: ChatNotificationLevel.nullable() }),
		output: z.object({ level: ChatNotificationLevel.nullable() }),
		errors: ["not_found"],
	}),
	"chat.subscribe_push": defineOperation({
		name: "chat.subscribe_push",
		summary: "Send chat notifications to your device",
		description:
			"For a browser (transport web_push, the default): register the endpoint and keys of its PushSubscription. The endpoint gets encrypted notifications for this account. For the Asterra app (transport socket): register its device_id. The app then gets chat.device_push on the events sockets of the same session. Only a session cookie can register a socket device. A bearer token gets forbidden.",
		http: { method: "POST", path: "/api/v1/chat/push-subscriptions" },
		scopes: ["chat.read", "chat.webhooks"],
		callers: ["human"],
		annotations: { ...CHANGE, openWorld: true },
		input: z
			.strictObject({
				...PushDeviceFields,
				endpoint: Endpoint.optional(),
				keys: ChatPushSubscription.shape.keys.optional(),
				expected_principal_id: ExpectedPrincipal,
			})
			.superRefine((device, ctx) => checkTransport(device, ctx, ["endpoint", "keys"])),
		output: z.object({ subscribed: z.boolean() }),
		errors: ["invalid", "conflict", "forbidden"],
	}),
	"chat.unsubscribe_push": defineOperation({
		name: "chat.unsubscribe_push",
		summary: "Stop chat notifications on your device",
		description:
			"Remove a push device from your account: the endpoint of a browser, or the device_id of the Asterra app with transport socket.",
		http: { method: "POST", path: "/api/v1/chat/push-subscriptions/remove" },
		scopes: ["chat.webhooks"],
		callers: ["human"],
		annotations: { ...CHANGE, destructive: true },
		input: z
			.strictObject({ ...PushDeviceFields, endpoint: Endpoint.optional(), expected_principal_id: ExpectedPrincipal })
			.superRefine((device, ctx) => checkTransport(device, ctx, ["endpoint"])),
		output: z.object({ deleted: z.boolean() }),
		errors: ["conflict", "forbidden"],
	}),
	"chat.get_presence": defineOperation({
		name: "chat.get_presence",
		summary: "Read the presence of the people and agents you show",
		description:
			"Pass up to 50 principal ids with a comma between them. The result gives availability and custom status for those principals in your organization.",
		http: { method: "GET", path: "/api/v1/chat/presence" },
		scopes: ["chat.read", "directory.read"],
		callers: ["human", "agent", "service"],
		annotations: READ,
		input: z.strictObject({
			principal_ids: z
				.string()
				.min(1)
				.max(2048)
				.refine((value) => {
					const ids = value.split(",");
					return (
						ids.length <= CHAT_PRESENCE_LIMITS.batch && ids.every((id) => PrincipalId.safeParse(id.trim()).success)
					);
				}, "Use between 1 and 50 principal ids with a comma between them."),
		}),
		output: z.object({ principals: z.array(ChatPresence) }),
		errors: [],
	}),
	"chat.set_status": defineOperation({
		name: "chat.set_status",
		summary: "Set your status",
		description:
			"Set a status text, an emoji, or both. Set expires_at to a UTC timestamp or null for no end time. Set status to null to clear it.",
		http: { method: "POST", path: "/api/v1/chat/status" },
		scopes: ["chat.write"],
		callers: ["human", "agent"],
		annotations: CHANGE,
		input: z.strictObject({ status: ChatStatus.nullable() }),
		output: z.object({ status: ChatStatus.nullable() }),
		errors: [],
	}),
	"chat.get_push_settings": defineOperation({
		name: "chat.get_push_settings",
		summary: "Read the Web Push settings of the organization",
		description: `${ADMIN_ONLY} Returns whether chat notifications go to the devices of the members, the contact address, the public VAPID key and where the key pair comes from. No answer contains the private key.`,
		http: { method: "GET", path: "/api/v1/chat/admin/push" },
		scopes: ["directory.read"],
		callers: ["human"],
		annotations: READ,
		auditDenied: true,
		input: z.strictObject({}),
		output: ChatPushSettings,
		errors: [],
	}),
	"chat.update_push_settings": defineOperation({
		name: "chat.update_push_settings",
		summary: "Turn on, turn off or change Web Push for the organization",
		description: `${ADMIN_ONLY} Changes the settings that the request names and keeps the others. To turn on Web Push, set a contact address. The first change makes a VAPID key pair and keeps it in the database. If the deprecated Worker secrets VAPID_* are set, the first change copies their key pair, so the devices stay subscribed. content sets the text of each notification on each transport, also while Web Push is off. No answer contains the private key.`,
		http: { method: "POST", path: "/api/v1/chat/admin/push" },
		scopes: ["directory.write"],
		callers: ["human"],
		annotations: CHANGE,
		auditDenied: true,
		input: z
			.strictObject({
				enabled: z.boolean().optional(),
				subject: ChatPushSubject.optional(),
				content: ChatPushContent.optional(),
			})
			.refine((patch) => Object.keys(patch).length > 0, "Set at least one field."),
		output: ChatPushSettings,
		errors: ["invalid"],
	}),
	"chat.rotate_push_keys": defineOperation({
		name: "chat.rotate_push_keys",
		summary: "Replace the VAPID key pair of the organization",
		description: `${ADMIN_ONLY} Makes a new VAPID key pair and keeps it in the database. The previous key pair stops at once. Each browser subscribes again with the new key at its next start, and until then it gets no notifications. No answer contains the private key.`,
		http: { method: "POST", path: "/api/v1/chat/admin/push/rotate" },
		scopes: ["directory.write"],
		callers: ["human"],
		annotations: { readOnly: false, destructive: true, idempotent: false, openWorld: false },
		auditDenied: true,
		input: z.strictObject({}),
		output: ChatPushSettings,
		errors: ["invalid"],
	}),
} as const;
