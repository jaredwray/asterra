import { type PublicItem, SpaceId } from "@asterra/contracts";
import { OperationError } from "../platform/index.ts";
import { spaceStub, unknownSpaceIds } from "./access.ts";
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

/** The public item of a link, or `not_found`. It makes no drive object for an id that is not a live drive. */
export async function openPublicItem(
	env: Pick<Env, "DRIVE_SPACE" | "DIRECTORY">,
	spaceId: string,
	itemId: string,
	kind: PublicItemRecord["kind"],
): Promise<PublicItem> {
	if (!SpaceId.safeParse(spaceId).success || !ITEM_ID.test(itemId)) throw publicItemNotFound();
	if ((await unknownSpaceIds(env.DIRECTORY, [spaceId])).length > 0) throw publicItemNotFound();
	const item = await spaceStub(env, spaceId).publicItem(spaceId, itemId);
	if (item === null || item.kind !== kind) throw publicItemNotFound();
	return { ...item, modified_at: new Date(item.modified_at).toISOString() };
}
