import type { CallContext } from "../identity/index.ts";

// Which messages of an activity item still exist for the caller. The notifications module asks this for the
// chat kinds of the feed, so a preview of a left room or of a deleted message never shows.

/**
 * The ids of each room that are live messages that the caller can still read: the caller is a member, and
 * the message is not deleted or pruned. A room that refuses the caller gives no ids.
 */
export async function liveRoomMessageIds(
	call: CallContext,
	byRoom: ReadonlyMap<string, readonly string[]>,
): Promise<Map<string, Set<string>>> {
	const { principal } = call.caller;
	const actor = { principal_id: principal.id, kind: principal.kind, display_name: principal.display_name };
	const live = new Map<string, Set<string>>();
	await Promise.all(
		[...byRoom.entries()].map(async ([roomId, ids]) => {
			const room = call.env.CHAT_ROOM.get(call.env.CHAT_ROOM.idFromName(roomId));
			const res = await room.getMessagesByIds({ roomId, actor }, [...new Set(ids)]);
			if (!("error" in res)) live.set(roomId, new Set(res.messages.map((message) => message.id)));
		}),
	);
	return live;
}

/**
 * True when the message is a live message that the caller can read, and the first message of a thread (no parent).
 * The assignments module asks this, because a job goes on a thread and not on a reply.
 */
export async function isLiveThreadRoot(call: CallContext, roomId: string, messageId: string): Promise<boolean> {
	const { principal } = call.caller;
	const actor = { principal_id: principal.id, kind: principal.kind, display_name: principal.display_name };
	const room = call.env.CHAT_ROOM.get(call.env.CHAT_ROOM.idFromName(roomId));
	const res = await room.getMessagesByIds({ roomId, actor }, [messageId]);
	if ("error" in res) return false;
	return res.messages.some((message) => message.id === messageId && message.parent_id === null);
}
