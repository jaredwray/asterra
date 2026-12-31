import { type DocumentKind, documentStub } from "../collab/index.ts";
import { type CommentDoc, spaceOf } from "../drive/index.ts";
import type { ActivityCommentRef, CallContext } from "../identity/index.ts";

// The check that a notification about a comment still shows. The drive decides about the doc, and the object of the doc
// knows if the comment exists.

/** The drives that a search for a moved doc asks at most, as in the drive module. */
const MOVED_HOPS = 10;

export type CommentRef = Pick<ActivityCommentRef, "space_id" | "item_id" | "comment_id">;

/**
 * What the feed does with a notification:
 * - `live`: it shows the notification, with the drive and the name that the doc has now.
 * - `hidden`: the doc is in the trash or in a move, or the search for its new drive stopped at the limit. The feed keeps the notification and does not show it.
 * - `gone`: the comment does not exist, or the caller cannot read the threads now.
 */
export type LiveComment =
	| { state: "live"; document: { space_id: string; item_id: string; kind: DocumentKind; name: string } }
	| { state: "hidden" }
	| { state: "gone" };

/** The drive and the state of each doc. It follows a doc to its new drive. */
async function docsNow(
	call: CallContext,
	refs: readonly CommentRef[],
): Promise<Map<string, { spaceId: string; doc: CommentDoc }>> {
	const found = new Map<string, { spaceId: string; doc: CommentDoc }>();
	let open = new Map(refs.map((ref) => [ref.item_id, ref.space_id]));
	for (let hop = 0; hop < MOVED_HOPS && open.size > 0; hop++) {
		const bySpace = new Map<string, string[]>();
		for (const [itemId, spaceId] of open) bySpace.set(spaceId, [...(bySpace.get(spaceId) ?? []), itemId]);
		// Not `openSpace`: a shared drive has no items at its delete, and its object still knows the new drive of a doc.
		const next = new Map<string, string>();
		await Promise.all(
			[...bySpace].map(async ([spaceId, itemIds]) => {
				const { space, ctx } = spaceOf(call, spaceId);
				for (const [itemId, doc] of Object.entries(await space.commentDocs(ctx, itemIds))) {
					if (doc.state === "moved") next.set(itemId, doc.target);
					else found.set(itemId, { spaceId, doc });
				}
			}),
		);
		open = next;
	}
	// The doc can exist in a drive that the search did not ask, so the feed must not delete the notification.
	for (const [itemId, spaceId] of open) found.set(itemId, { spaceId, doc: { state: "hidden" } });
	return found;
}

/** The answer for each comment, by comment id. It makes one call for each drive, then one for each doc. */
export async function liveComments(call: CallContext, refs: readonly CommentRef[]): Promise<Map<string, LiveComment>> {
	const docs = await docsNow(call, refs);
	const byDoc = new Map<string, string[]>();
	for (const ref of refs) {
		if (docs.get(ref.item_id)?.doc.state !== "live") continue;
		byDoc.set(ref.item_id, [...(byDoc.get(ref.item_id) ?? []), ref.comment_id]);
	}
	const exists = new Set<string>();
	await Promise.all(
		[...byDoc].map(async ([itemId, ids]) => {
			for (const id of await documentStub(call.env, itemId).existingComments(ids)) exists.add(id);
		}),
	);
	return new Map(
		refs.map((ref): [string, LiveComment] => {
			const now = docs.get(ref.item_id);
			if (now?.doc.state === "hidden") return [ref.comment_id, { state: "hidden" }];
			if (now?.doc.state !== "live" || !exists.has(ref.comment_id)) return [ref.comment_id, { state: "gone" }];
			const document = { space_id: now.spaceId, item_id: ref.item_id, kind: now.doc.kind, name: now.doc.name };
			return [ref.comment_id, { state: "live", document }];
		}),
	);
}
