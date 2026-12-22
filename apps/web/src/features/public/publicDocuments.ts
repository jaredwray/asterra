import {
	ApiError,
	isErrorCode,
	PublicDoc,
	PublicSheet,
	publicDocImagePath,
	publicDocPath,
	publicSheetPath,
} from "@asterra/contracts";
import { parseRoute } from "../../routes.ts";
import type { ImageBytes } from "../docs/images.ts";

// The reads of a doc or a sheet that is open to each person with the link. The reader is not signed in, so these are
// the public routes of the server and not operations. A request sends no cookie.

/** The doc or the sheet that a path names. */
export interface PublicRef {
	page: "doc" | "sheet";
	spaceId: string;
	itemId: string;
}

/** The doc or the sheet of a path, or null for each other page. Only these two can be public. */
export function publicRefOf(pathname: string): PublicRef | null {
	const route = parseRoute(pathname);
	return route.page === "doc" || route.page === "sheet"
		? { page: route.page, spaceId: route.spaceId, itemId: route.itemId }
		: null;
}

export type PublicDocument = { page: "doc"; data: PublicDoc } | { page: "sheet"; data: PublicSheet };

async function get(path: string): Promise<Response> {
	const response = await fetch(path, { credentials: "omit", headers: { accept: "application/json" } });
	if (response.ok) return response;
	const problem = (await response.json().catch(() => null)) as Record<string, unknown> | null;
	throw new ApiError(response.status, isErrorCode(problem?.code) ? problem : { ...problem, code: "internal" });
}

/** One tab of a public sheet: the first tab without `tabId`. */
export async function readPublicSheet(ref: PublicRef, tabId?: string): Promise<PublicSheet> {
	return PublicSheet.parse(await (await get(publicSheetPath(ref.spaceId, ref.itemId, tabId))).json());
}

/** The document of a link, or null when no public document has the link. */
export async function readPublicDocument(ref: PublicRef): Promise<PublicDocument | null> {
	try {
		return ref.page === "sheet"
			? { page: "sheet", data: await readPublicSheet(ref) }
			: { page: "doc", data: PublicDoc.parse(await (await get(publicDocPath(ref.spaceId, ref.itemId))).json()) };
	} catch (error) {
		if (error instanceof ApiError && error.code === "not_found") return null;
		throw error;
	}
}

/** The bytes of an image that a public doc uses. */
export async function readPublicImage(ref: PublicRef, imageId: string): Promise<ImageBytes> {
	const response = await get(publicDocImagePath(ref.spaceId, ref.itemId, imageId));
	return {
		type: response.headers.get("content-type")?.split(";")[0]?.trim() ?? "",
		bytes: new Uint8Array(await response.arrayBuffer()),
	};
}
