import type { NotificationKind } from "@asterra/contracts";
import { liveMemberRequestIds, liveRoomMessageIds } from "../chat/index.ts";
import { liveComments } from "../comments/index.ts";
import { liveShareRequestIds } from "../drive/index.ts";
import { type ActivityCommentRef, type CallContext, isAdmin } from "../identity/index.ts";
import { liveDraftApprovalIds } from "../mail/index.ts";
import { type CommentDocument, type Liveness, SERVER_KINDS } from "./registry.ts";

// The check that an item of the feed is still live. The feed never shows a preview of a room that the caller
// left or of a deleted message, and it shows an item of a decision only while its request or draft waits.

/** The fields of a row that the check reads. */
export interface FeedRef {
	id: string;
	kind: NotificationKind;
	room_id?: string;
	/** The id of the message, or the id of the request or the draft of a decision kind. */
	message_id: string;
	/** The comment of an item of the kind `document_comment`. */
	comment?: ActivityCommentRef | null;
}

/** The rows after the check. A live row about a comment has its doc. */
export interface CheckedRows<R> {
	live: (R & { document?: CommentDocument })[];
	staleIds: string[];
	/** The rows that the feed keeps and does not show now. */
	hiddenIds: string[];
}

type DirectoryCheck = (
	db: D1Database,
	ids: readonly string[],
	person: { id: string; admin: boolean },
) => Promise<Set<string>>;

/** The check in the directory of each decision group: the ids that still wait for a decision of the person. */
const DIRECTORY_CHECKS: Record<Exclude<Liveness, "room_message" | "comment" | "always">, DirectoryCheck> = {
	member_request: liveMemberRequestIds,
	share_request: liveShareRequestIds,
	mail_draft: liveDraftApprovalIds,
};

/**
 * Splits the rows into the live rows, the ids of the stale rows and the ids of the hidden rows, in the order of `refs`.
 * A room check needs `room_id`: a row of the group `room_message` without it is stale.
 */
export async function splitLive<R extends FeedRef>(call: CallContext, refs: readonly R[]): Promise<CheckedRows<R>> {
	const person = { id: call.caller.id, admin: call.caller.kind === "human" && isAdmin(call.caller) };
	const groups = new Map<Liveness, R[]>();
	for (const ref of refs) {
		const live = SERVER_KINDS[ref.kind].live;
		const list = groups.get(live);
		if (list) list.push(ref);
		else groups.set(live, [ref]);
	}
	const liveIds = new Map<Liveness, Set<string>>();
	const byRoom = new Map<string, string[]>();
	for (const ref of groups.get("room_message") ?? []) {
		if (ref.room_id === undefined) continue;
		const list = byRoom.get(ref.room_id);
		if (list) list.push(ref.message_id);
		else byRoom.set(ref.room_id, [ref.message_id]);
	}
	const comments = (groups.get("comment") ?? []).flatMap((ref) => (ref.comment ? [ref.comment] : []));
	const [rooms, commentStates] = await Promise.all([
		liveRoomMessageIds(call, byRoom),
		liveComments(call, comments),
		...Object.entries(DIRECTORY_CHECKS).map(async ([group, check]) => {
			const ids = (groups.get(group as Liveness) ?? []).map((ref) => ref.message_id);
			liveIds.set(group as Liveness, await check(call.env.DIRECTORY, ids, person));
		}),
	]);
	const live: CheckedRows<R>["live"] = [];
	const staleIds: string[] = [];
	const hiddenIds: string[] = [];
	for (const ref of refs) {
		const group = SERVER_KINDS[ref.kind].live;
		if (group === "comment") {
			const now = ref.comment ? commentStates.get(ref.comment.comment_id) : undefined;
			if (now?.state === "live") live.push({ ...ref, document: now.document });
			else (now?.state === "hidden" ? hiddenIds : staleIds).push(ref.id);
			continue;
		}
		const alive =
			group === "always" ||
			(group === "room_message"
				? ref.room_id !== undefined && rooms.get(ref.room_id)?.has(ref.message_id) === true
				: liveIds.get(group)?.has(ref.message_id) === true);
		if (alive) live.push(ref);
		else staleIds.push(ref.id);
	}
	return { live, staleIds, hiddenIds };
}
