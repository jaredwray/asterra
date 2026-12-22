import { type PublicItem, SpaceId } from "@asterra/contracts";
import type { Context } from "hono";
import type { ApiEnv } from "../api/index.ts";
import { log, OperationError } from "../platform/index.ts";
import { accept, spaceStub, unknownSpaceIds } from "./access.ts";
import type { PublicItemRecord } from "./space.ts";

// The door for a reader without a sign-in. The routes of a public doc and a public sheet use only this file. The
// drive object makes the check, from the setting of the item (`drive.set_general_access`).

/** The headers of each public answer. No copy stays after the owner closes the item, and no search engine keeps it. */
export const PUBLIC_HEADERS = {
	"cache-control": "no-store",
	"x-robots-tag": "noindex, nofollow",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
} as const;

const ITEM_ID = /^itm_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * One answer for each item that is not public: an item that does not exist, a private item, and an item of a different
 * kind. So the answer tells a reader without a sign-in nothing.
 */
export function publicItemNotFound(): OperationError {
	return new OperationError("not_found", "No public document has this link.");
}

/**
 * The public item of the ids in the path, or `not_found`. It makes no drive object for an id that is not a live
 * drive. The drive counts the read for its limits (`rate_limited`). Each read writes a log line, without the address
 * of the reader.
 */
export async function openPublicItem(
	c: Context<ApiEnv, "/:space_id/:item_id">,
	kind: PublicItemRecord["kind"],
): Promise<PublicItem> {
	const { env } = c;
	const { space_id: spaceId, item_id: itemId } = c.req.param();
	if (!SpaceId.safeParse(spaceId).success || !ITEM_ID.test(itemId)) throw publicItemNotFound();
	if ((await unknownSpaceIds(env.DIRECTORY, [spaceId])).length > 0) throw publicItemNotFound();
	const found = await spaceStub(env, spaceId).publicItem(spaceId, itemId, c.req.header("cf-connecting-ip") ?? "");
	if (found === null) throw publicItemNotFound();
	const item = accept(found);
	if (item.kind !== kind) throw publicItemNotFound();
	log("info", "public read", { requestId: c.var.requestId, space: spaceId, item: itemId, kind });
	return { ...item, modified_at: new Date(item.modified_at).toISOString() };
}
