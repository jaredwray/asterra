import { CHAT_EVENT_REASONS, type ChatEventReason } from "@asterra/contracts";
import type { ChatPushJob } from "./push.ts";

/** Each queue message asks a bounded set of principals for their eligible devices. */
const FANOUT_SIZE = 10;

export interface ChatPushFanout {
	v: 1;
	kind: "recipients";
	roomId: string;
	messageId: string;
	parentId?: string;
	occurredAt: number;
	recipients: { id: string; membershipId: string; reason: ChatEventReason }[];
}

export function isChatPushFanout(body: unknown): body is ChatPushFanout {
	if (typeof body !== "object" || body === null) return false;
	const job = body as Partial<ChatPushFanout>;
	return (
		job.v === 1 &&
		job.kind === "recipients" &&
		typeof job.roomId === "string" &&
		typeof job.messageId === "string" &&
		(job.parentId === undefined || typeof job.parentId === "string") &&
		Number.isSafeInteger(job.occurredAt) &&
		Array.isArray(job.recipients) &&
		job.recipients.length <= FANOUT_SIZE &&
		job.recipients.every(
			(m) =>
				m && typeof m.id === "string" && typeof m.membershipId === "string" && CHAT_EVENT_REASONS.includes(m.reason),
		)
	);
}

/** A room has at most 500 members, so all parts of this event fit one queue batch. */
export async function enqueuePushFanout(env: Env, event: ChatPushFanout): Promise<void> {
	const messages = [];
	for (let i = 0; i < event.recipients.length; i += FANOUT_SIZE) {
		messages.push({ body: { ...event, recipients: event.recipients.slice(i, i + FANOUT_SIZE) } });
	}
	await env.CHAT_PUSH.sendBatch(messages);
}

/**
 * Asks each recipient for its eligible devices. The question also sends the live sound to the open tabs of
 * the recipient, so it occurs also while push is off. `deliverWebPush` is false while Web Push is off: then no
 * Web Push device gets a delivery job. A socket device of the Asterra app always gets its job, because its
 * delivery does not leave the instance.
 */
export async function fanOutPush(job: ChatPushFanout, env: Env, deliverWebPush: boolean): Promise<void> {
	const devices = await Promise.all(
		job.recipients.map(async (member): Promise<ChatPushJob[]> => {
			const principal = env.PRINCIPAL.get(env.PRINCIPAL.idFromName(member.id));
			const event = {
				principalId: member.id,
				membershipId: member.membershipId,
				reason: member.reason,
				roomId: job.roomId,
				messageId: job.messageId,
				occurredAt: job.occurredAt,
			};
			const found = await principal.chatNotificationDevices({ ...event, parentId: job.parentId ?? null });
			return found.flatMap(({ id, kind }): ChatPushJob[] => {
				if (kind === "socket") return [{ v: 1, ...event, subscriptionId: id, transport: "socket" }];
				return deliverWebPush ? [{ v: 1, ...event, subscriptionId: id }] : [];
			});
		}),
	);
	const messages = devices.flat().map((body) => ({ body }));
	for (let offset = 0; offset < messages.length; offset += 100) {
		await env.CHAT_PUSH.sendBatch(messages.slice(offset, offset + 100));
	}
}
