import { DOC_IMAGE_TYPES, type DocContent, type PublicDoc } from "@asterra/contracts";
import type { Hono } from "hono";
import type { ApiEnv } from "../api/index.ts";
import { documentStub } from "../collab/index.ts";
import { openPublicItem, PUBLIC_HEADERS, publicItemNotFound } from "../drive/index.ts";
import { downloadResponse } from "../platform/index.ts";
import { EMPTY_DOC } from "./content.ts";
import { toImage } from "./handlers.ts";

// A public doc, for a reader without a sign-in. The reader is not a principal, so these are routes and not operations,
// as the call routes of Meet are. Each route only reads. The answer names no person and no folder.

const DOC_PATH = "/api/v1/public/docs/:space_id/:item_id";

/** Mounts the two routes of a public doc: its content, and the bytes of an image that the content uses. */
export function mountPublicDocs(app: Hono<ApiEnv>): void {
	app.get(DOC_PATH, async (c) => {
		const { space_id, item_id } = c.req.param();
		const item = await openPublicItem(c.env, space_id, item_id, "doc");
		const { state, attachments } = await documentStub(c.env, item_id).snapshot();
		const body: PublicDoc = {
			item: { ...item, kind: "doc" },
			content: state ? (JSON.parse(state.content) as DocContent) : EMPTY_DOC,
			// The doc keeps an image for a time after the text stops to use it. Such an image is not public. The name of
			// a file can tell more than the page shows, so it stays out.
			images: attachments
				.filter((attachment) => attachment.unusedSince === null)
				.map((attachment) => ({ ...toImage(attachment), name: null })),
		};
		return c.json(body, 200, PUBLIC_HEADERS);
	});

	app.get(`${DOC_PATH}/images/:image_id`, async (c) => {
		const { space_id, item_id, image_id } = c.req.param();
		await openPublicItem(c.env, space_id, item_id, "doc");
		const found = await documentStub(c.env, item_id).attachment(image_id);
		if (!found || found.unusedSince !== null) throw publicItemNotFound();
		const type = toImage(found).mime_type;
		const response = await downloadResponse(c.req.raw, {
			name: "image",
			size: found.size,
			etag: found.id,
			// The server read the type from the bytes when it stored the image.
			inlineType: DOC_IMAGE_TYPES.includes(type) ? type : null,
			read: async (range) => (await c.env.BLOBS.get(found.blobKey, { range }))?.body ?? null,
		});
		for (const [name, value] of Object.entries(PUBLIC_HEADERS)) response.headers.set(name, value);
		return response;
	});
}
