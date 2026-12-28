import { type PublicItem, SpaceId } from "@asterra/contracts";
import type { Context } from "hono";
import type { ApiEnv } from "../api/index.ts";
import { readServices } from "../identity/index.ts";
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

/** The address of a reader for the limit. One network of IPv6 has a /64, so its addresses count as one. */
export function readerNetwork(address: string): string {
	if (!address.includes(":")) return address;
	const [left = "", right] = address.split("::");
	const head = left === "" ? [] : left.split(":");
	const tail = right ? right.split(":") : [];
	const zeros = right === undefined ? 0 : Math.max(0, 8 - head.length - tail.length);
	return [...head, ...Array<string>(zeros).fill("0"), ...tail].slice(0, 4).join(":");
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
	// Drive that is off gives the same answer, so a reader without a sign-in learns nothing about the organization.
	if (!(await readServices(env.DIRECTORY)).has("drive")) throw publicItemNotFound();
	if ((await unknownSpaceIds(env.DIRECTORY, [spaceId])).length > 0) throw publicItemNotFound();
	const network = readerNetwork(c.req.header("cf-connecting-ip") ?? "");
	const found = await spaceStub(env, spaceId).publicItem(spaceId, itemId, network);
	if (found === null) throw publicItemNotFound();
	if ("error" in found)
		log("warn", "public read limited", { requestId: c.var.requestId, space: spaceId, item: itemId });
	const item = accept(found);
	if (item.kind !== kind) throw publicItemNotFound();
	log("info", "public read", { requestId: c.var.requestId, space: spaceId, item: itemId, kind });
	return { ...item, modified_at: new Date(item.modified_at).toISOString() };
}
