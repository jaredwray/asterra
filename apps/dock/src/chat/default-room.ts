import { type CallContext, isAdmin } from "../identity/index.ts";
import { audit, type HandlerMap, OperationError } from "../platform/index.ts";

// The default room of the organization: one row in the D1 table `chat_settings` (migration 0054). Chat opens
// the default room when a person opens Chat without a room. The row keeps only an id. A read accepts it only
// while the room index (`chat_rooms`) has the room as a public room that is not archived. Thus a room that
// becomes archived, private or deleted stops being the default room, and no other change writes this row.

/** The condition that the default room in `chat_settings` is a public room that is not archived. */
const VALID_DEFAULT = `EXISTS (SELECT 1 FROM chat_rooms r WHERE r.id = chat_settings.default_room_id
	AND r.kind = 'public' AND r.archived_at IS NULL)`;

/** The id of the default room, or null when the organization has no default room that is valid. */
export async function defaultRoomId(db: D1Database): Promise<string | null> {
	const row = await db
		.prepare(`SELECT default_room_id FROM chat_settings WHERE id = 1 AND ${VALID_DEFAULT}`)
		.first<{ default_room_id: string }>();
	return row?.default_room_id ?? null;
}

/**
 * Makes `roomId` the default room. With `replace` false, the change occurs only when the organization has no
 * valid default room. One statement checks and writes, so two new rooms at the same time cannot both become the
 * default room. The change also occurs only when the index has `roomId` as a public room that is not archived. A
 * room object answers also when its index write failed, and a later read must not refuse the stored id. Returns
 * true when `roomId` is the default room after the call.
 */
export async function writeDefaultRoom(db: D1Database, roomId: string, replace: boolean): Promise<boolean> {
	const result = await db
		.prepare(
			`UPDATE chat_settings SET default_room_id = ?1, updated_at = ?2 WHERE id = 1
				AND EXISTS (SELECT 1 FROM chat_rooms r WHERE r.id = ?1 AND r.kind = 'public' AND r.archived_at IS NULL)${replace ? "" : ` AND NOT ${VALID_DEFAULT}`}`,
		)
		.bind(roomId, Date.now())
		.run();
	return result.meta.changes === 1;
}

function auditOk(call: CallContext, op: string, target: string): void {
	audit({
		op,
		actor: call.caller.id,
		actorKind: call.caller.kind,
		credential: call.caller.credential,
		target,
		result: "ok",
		requestId: call.requestId,
	});
}

export const chatDefaultRoomHandlers: Pick<
	HandlerMap<CallContext>,
	"chat.get_default_room" | "chat.set_default_room"
> = {
	async "chat.get_default_room"(call) {
		return { room_id: await defaultRoomId(call.env.DIRECTORY) };
	},

	async "chat.set_default_room"(call, input) {
		if (!isAdmin(call.caller)) {
			throw new OperationError("forbidden", "Only organization owners and admins can set the default room.");
		}
		const db = call.env.DIRECTORY;
		if (input.room_id === null) {
			await db
				.prepare("UPDATE chat_settings SET default_room_id = NULL, updated_at = ? WHERE id = 1")
				.bind(Date.now())
				.run();
			auditOk(call, "chat.set_default_room", "none");
			return { room_id: null };
		}
		const room = await db
			.prepare("SELECT kind, archived_at FROM chat_rooms WHERE id = ?")
			.bind(input.room_id)
			.first<{ kind: string; archived_at: number | null }>();
		if (!room) throw new OperationError("not_found", "No room has this id.");
		if (room.kind !== "public") throw new OperationError("invalid", "Only a public room can be the default room.");
		if (room.archived_at !== null) {
			throw new OperationError("invalid", "The room is archived. Unarchive it, or choose a different room.");
		}
		// The room can change between the read and the write. The write checks the room again.
		if (!(await writeDefaultRoom(db, input.room_id, true))) {
			throw new OperationError("invalid", "The room changed. Read the rooms again, and choose a room.");
		}
		auditOk(call, "chat.set_default_room", input.room_id);
		return { room_id: input.room_id };
	},
};
