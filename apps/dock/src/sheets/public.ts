import type { PublicSheet } from "@asterra/contracts";
import type { Hono } from "hono";
import type { ApiEnv } from "../api/index.ts";
import { documentStub } from "../collab/index.ts";
import { openPublicItem, PUBLIC_HEADERS, publicItemNotFound } from "../drive/index.ts";
import { readWorkbook } from "./grid.ts";
import { tabView } from "./handlers.ts";

/**
 * Mounts the route of a public sheet, for a reader without a sign-in: one tab with its cells. The reader is not a
 * principal, so this is a route and not an operation, as the call routes of Meet are. It only reads.
 */
export function mountPublicSheets(app: Hono<ApiEnv>): void {
	app.get("/api/v1/public/sheets/:space_id/:item_id", async (c) => {
		const { space_id, item_id } = c.req.param();
		const item = await openPublicItem(c.env, space_id, item_id, "sheet");
		const book = readWorkbook((await documentStub(c.env, item_id).read())?.content ?? null);
		const tabId = c.req.query("tab_id");
		const tab = tabId === undefined ? book.tabs[0] : book.tabs.find((entry) => entry.id === tabId);
		if (!tab) throw publicItemNotFound();
		const body: PublicSheet = { item: { ...item, kind: "sheet" }, ...tabView(book, tab, undefined) };
		return c.json(body, 200, PUBLIC_HEADERS);
	});
}
