import { Timestamp } from "./common.ts";
import { DocContent, DocImage } from "./docs.ts";
import { PUBLIC_KINDS } from "./drive.ts";
import { Cell, Tab } from "./sheets.ts";
import { z } from "./zod.ts";

// The answers of the public document routes. A person who is not signed in reads a public doc or a public sheet with
// them (`drive.set_general_access` with the audience `public`). They are routes and not operations, as the call routes
// of Meet are: the reader is not a principal. A principal reads the same item with `docs.get` or `sheets.get`.

/** What a public page shows of an item. It names no person, no folder and no drive. */
export const PublicItem = z.object({
	id: z.string(),
	space_id: z.string(),
	kind: z.enum(PUBLIC_KINDS),
	name: z.string(),
	modified_at: Timestamp,
});
export type PublicItem = z.infer<typeof PublicItem>;

export const PublicDoc = z.object({
	item: PublicItem,
	content: DocContent,
	/** The images that the content uses, without the names of their files. */
	images: z.array(DocImage),
});
export type PublicDoc = z.infer<typeof PublicDoc>;

export const PublicSheet = z.object({
	item: PublicItem,
	tabs: z.array(Tab),
	/** The tab of `cells`. */
	tab_id: z.string(),
	rows: z.number().int(),
	columns: z.number().int(),
	cells: z.array(Cell),
});
export type PublicSheet = z.infer<typeof PublicSheet>;

const PUBLIC_ROOT = "/api/v1/public";

function itemPart(spaceId: string, itemId: string): string {
	return `${encodeURIComponent(spaceId)}/${encodeURIComponent(itemId)}`;
}

/** The path of a public doc: `GET`, without a credential. The answer is a `PublicDoc`. */
export function publicDocPath(spaceId: string, itemId: string): string {
	return `${PUBLIC_ROOT}/docs/${itemPart(spaceId, itemId)}`;
}

/** The path of the bytes of an image that a public doc uses: `GET`, without a credential. */
export function publicDocImagePath(spaceId: string, itemId: string, imageId: string): string {
	return `${publicDocPath(spaceId, itemId)}/images/${encodeURIComponent(imageId)}`;
}

/** The path of one tab of a public sheet: `GET`, without a credential. The answer is a `PublicSheet`. */
export function publicSheetPath(spaceId: string, itemId: string, tabId?: string): string {
	const path = `${PUBLIC_ROOT}/sheets/${itemPart(spaceId, itemId)}`;
	return tabId === undefined ? path : `${path}?tab_id=${encodeURIComponent(tabId)}`;
}
