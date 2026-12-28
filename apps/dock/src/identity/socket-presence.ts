import { CHAT_PRESENCE_LIMITS, ChatActivity, type NotificationSource } from "@asterra/contracts";
import type { CredentialRef } from "./access.ts";

/** The attachment stays with its socket while the object sleeps. Older sockets have no activity. */
export interface EventsSocketState {
	credential: CredentialRef;
	feed: boolean;
	/** True when the credential held `calendar.read` at the open. Older sockets do not have it. */
	calendar?: boolean;
	/**
	 * The products whose notifications the credential could see at the open: it held their read scope. Older
	 * sockets do not have it: they see Chat, and Calendar when `calendar` is true.
	 */
	sources?: NotificationSource[];
	/**
	 * The counts of the last `notifications.changed` of the socket, or of the open, as "unread,decisions". The
	 * object sends the event only when the counts of the sources of the socket change. So a change of a product
	 * that the credential cannot see sends nothing to the socket.
	 */
	notified?: string;
	/** The id of the send that last changed `notified`. Only the sockets with that id get the send. */
	notifiedSend?: string;
	openedAt: number;
	checkedAt: number;
	activity?: { active: boolean; room_id: string | null; at: number };
	/** The services that were on at the open (`EventsSocketOpen.services`). A socket from before this field has none. */
	services?: string;
}

const LEASE_MS = 3 * CHAT_PRESENCE_LIMITS.heartbeatMs;
const RENEW_MS = 2 * CHAT_PRESENCE_LIMITS.heartbeatMs;

export function readActivity(message: string | ArrayBuffer): ChatActivity | null {
	if (typeof message !== "string" || message.length > 512) return null;
	try {
		return ChatActivity.safeParse(JSON.parse(message)).data ?? null;
	} catch {
		return null;
	}
}

function openSockets(ctx: DurableObjectState): EventsSocketState[] {
	return ctx.getWebSockets().flatMap((socket) => {
		if (socket.readyState !== WebSocket.OPEN) return [];
		const state = socket.deserializeAttachment() as EventsSocketState | null;
		return state?.checkedAt ? [state] : [];
	});
}

function activeDevice(state: EventsSocketState, now: number): boolean {
	const activity = state.activity;
	return !state.feed && activity?.active === true && activity.at + LEASE_MS > now;
}

/** Only a device that was connected at the post can play its live sound. */
export function listensForSound(state: EventsSocketState, occurredAt: number, now: number): boolean {
	return state.openedAt <= occurredAt && activeDevice(state, now);
}

export function soundListeners(ctx: DurableObjectState, occurredAt: number, now: number): EventsSocketState[] {
	return openSockets(ctx).filter((state) => listensForSound(state, occurredAt, now));
}

/** Read the current attachments. The directory projection can be behind a tab that just changed rooms. */
export function viewsRoom(ctx: DurableObjectState, roomId: string): boolean {
	const now = Date.now();
	return openSockets(ctx).some((state) => state.activity?.room_id === roomId && activeDevice(state, now));
}

/** Keep the earliest alarm. Device changes in one interval produce one directory write. */
export async function schedulePresence(
	ctx: DurableObjectState,
	delay: number = CHAT_PRESENCE_LIMITS.refreshMs,
): Promise<void> {
	const due = Date.now() + delay;
	const alarm = await ctx.storage.getAlarm();
	if (alarm === null || due < alarm) await ctx.storage.setAlarm(due);
}

/** Renew the lease only while a socket is open. A lost update expires on read. */
export async function publishPresence(ctx: DurableObjectState, db: D1Database): Promise<void> {
	const sockets = openSockets(ctx);
	const now = Date.now();
	const onlineUntil = sockets.length ? now + LEASE_MS : 0;
	const activeUntil = Math.max(0, ...sockets.map(({ activity }) => (activity?.active ? activity.at + LEASE_MS : 0)));
	const owner = ctx.storage.sql
		.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'presence_principal'")
		.toArray()[0];
	if (!owner) return;
	if (sockets.length) await schedulePresence(ctx, RENEW_MS);
	await db
		.prepare("UPDATE principals SET chat_online_until = ?, chat_active_until = ? WHERE id = ?")
		.bind(onlineUntil, activeUntil, owner.value)
		.run();
}
