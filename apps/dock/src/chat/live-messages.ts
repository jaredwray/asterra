import type { CallContext } from "../identity/index.ts";
import { OperationError } from "../platform/index.ts";
import type { RoomCall } from "./room.ts";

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
 * True when the caller of the room call can read the message, the message is not deleted, and it is the first
 * message of a thread (no parent). The room decides the read as for `chat.list_replies`: a member, or a reader of a
 * public room that is open to the caller. The assignments module asks this, because a job goes on a thread.
 */
export async function isLiveThreadRoot(env: Env, call: RoomCall, messageId: string): Promise<boolean> {
	const room = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(call.roomId));
	const res = await room.listReplies(call, messageId, { before: null, after: null, changedAfter: null, limit: 1 });
	return !("error" in res) && !res.parent.deleted;
}

/**
 * Checks that the caller of the room call can read the messages of the room, as for `chat.list_messages`: a member,
 * or a reader of a public room that is open to the caller. Throws the refusal of the room.
 */
export async function checkRoomRead(env: Env, call: RoomCall): Promise<void> {
	const room = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(call.roomId));
	const res = await room.canRead(call);
	if ("error" in res) throw new OperationError(res.error.code, res.error.message);
}
