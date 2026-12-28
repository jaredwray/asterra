import {
	DOC_LIMITS,
	DocContent,
	type DocEdit,
	type DocImage,
	docToMarkdown,
	markdownToDoc,
	type OperationName,
	operations,
} from "@asterra/contracts";
import {
	checkDoc,
	completeImages,
	contentToDoc,
	docToContent,
	EMPTY_DOC,
	imageNodes,
} from "@asterra/contracts/doc-model";
import { z } from "zod";
import {
	type AttachmentRecord,
	attachmentKey,
	type DocEditWrite,
	type DocWrite,
	documentStub,
} from "../collab/index.ts";
import {
	accept,
	auditOk,
	editDoc,
	idempotencyOf,
	listEditors,
	type OpenSpace,
	openSpace,
	readDocument,
	readVersion,
	readVersionImage,
	toOneItem,
	writeDoc,
} from "../drive/index.ts";
import type { CallContext } from "../identity/index.ts";
import { base64ToBytes, bytesToBase64, type HandlerMap, newId, OperationError } from "../platform/index.ts";
import { outboundHostAllowed, publicUrlProblem } from "../webhooks/index.ts";
import { type ImageInfo, imageProblem, readImageInfo } from "./image.ts";

type DocsOperation = Extract<OperationName, `docs.${string}`>;

/**
 * Refuses a merge for a credential that cannot call `docs.get` for the same doc: the answer of a merge has the text of
 * others. A call with `grantOnly` has a grant on the item, and such a grant opens `docs.get` too.
 */
function requireRead(call: CallContext, input: { item_id: string; space_id?: string | undefined }): void {
	if (call.grantOnly) return;
	const read = operations["docs.get"];
	const decided: readonly string[] = call.caller.resourceScopes?.(read, input) ?? [];
	const missing = read.scopes.filter((scope) => !call.caller.scopes.has(scope) && !decided.includes(scope));
	if (missing.length > 0) {
		throw new OperationError(
			"forbidden",
			`The credential does not have the scope ${missing.join(", ")}. A merge needs it, because the answer has the text of others.`,
		);
	}
}

/** The content of a call, from `content` or from `markdown`. Null when the call has neither. */
function contentOf(input: { content?: DocContent | undefined; markdown?: string | undefined }): DocContent | null {
	if (input.content === undefined && input.markdown === undefined) return null;
	let content = input.content;
	if (content === undefined) {
		// Markdown can make content over a limit of the schema, for example one text of more than
		// 100,000 characters. Such content must not go into storage: no read can return it.
		const problems: string[] = [];
		const read = markdownToDoc(input.markdown as string, { images: true, problems });
		if (problems.length > 0) throw new OperationError("invalid", problems.join(" "));
		const parsed = DocContent.safeParse(read);
		if (!parsed.success) {
			throw new OperationError("invalid", `The Markdown makes a doc over a limit. ${z.prettifyError(parsed.error)}`);
		}
		content = parsed.data;
	}
	const error = checkDoc(content);
	if (error) throw new OperationError("invalid", error);
	// The form that the document object stores, so the check of the size reads the same JSON.
	return docToContent(contentToDoc(content));
}

/** The JSON that the document object stores. Refuses content over the limit of one row. */
function stored(content: DocContent): string {
	const json = JSON.stringify(content);
	if (new TextEncoder().encode(json).byteLength > DOC_LIMITS.contentBytes) {
		throw new OperationError(
			"payload_too_large",
			`The content of a doc can be at most ${DOC_LIMITS.contentBytes} bytes.`,
		);
	}
	return json;
}

/** R2 holds the bytes of an image with a neutral type. Nothing serves them from R2 to a browser. */
const STORED_TYPE = { httpMetadata: { contentType: "application/octet-stream" } };

/** What the document object keeps for an image, as JSON. */
type ImageMeta = Pick<DocImage, "mime_type" | "width" | "height" | "name" | "untrusted">;

export function toImage(record: AttachmentRecord): DocImage {
	const meta = JSON.parse(record.meta) as ImageMeta;
	return { id: record.id, size: record.size, created_at: new Date(record.createdAt).toISOString(), ...meta };
}

/** The images that a doc holds. */
async function imagesOf(call: CallContext, itemId: string): Promise<DocImage[]> {
	return (await documentStub(call.env, itemId).attachments()).map(toImage);
}

/** Makes the images of a content complete, in place. Refuses an image that the doc does not hold. */
async function checkImages(call: CallContext, itemId: string, contents: readonly DocContent[]): Promise<void> {
	const used = contents.filter((content) => imageNodes(content).length > 0);
	if (used.length === 0) return;
	const held = new Map((await imagesOf(call, itemId)).map((image) => [image.id, image]));
	for (const content of used) {
		const problem = completeImages(content, held);
		if (problem) throw new OperationError("invalid", problem);
		// The completed content goes into storage, so it gets the check of the schema again. Content
		// that the schema refuses would fail each later read of the doc.
		const checked = DocContent.safeParse(content);
		if (!checked.success) {
			throw new OperationError("invalid", `An image of the content is over a limit. ${z.prettifyError(checked.error)}`);
		}
	}
}

/** The edits of `docs.edit` in the form that the document object gets. */
async function editsOf(call: CallContext, itemId: string, edits: readonly DocEdit[]): Promise<DocEditWrite["edits"]> {
	const contents = edits.map((edit) =>
		edit.type === "insert_blocks" || edit.type === "replace_blocks" ? contentOf(edit) : null,
	);
	await checkImages(
		call,
		itemId,
		contents.filter((content) => content !== null),
	);
	return edits.map((edit, index) => {
		if (edit.type === "replace_text") return { find: edit.find, replace: edit.replace };
		const content = contents[index];
		const count = edit.type === "insert_blocks" ? 0 : edit.count;
		return { index: edit.index, count, content: content ? stored(content) : null };
	});
}

/**
 * Writes the content of a doc. The doc must hold each image of the content. The document object keeps
 * those images and deletes the other images after a time.
 */
async function write(
	call: CallContext,
	opened: OpenSpace,
	itemId: string,
	content: DocContent,
	options: Pick<DocWrite, "baseRevision" | "merge" | "clientId">,
) {
	await checkImages(call, itemId, [content]);
	return writeDoc(call, opened, itemId, { content: stored(content), ...options });
}

/** The drive of a doc, when the caller can change the doc. */
async function openDocForEdit(call: CallContext, input: { space_id?: string | undefined; item_id: string }) {
	const opened = await openSpace(call, input.space_id);
	accept(await opened.space.checkItem(opened.ctx, input.item_id, "editor", ["doc"]));
	return opened;
}

/** The bytes of an image and what the server read from them. Refuses a file that a doc cannot hold. */
function examine(bytes: Uint8Array): ImageInfo {
	if (bytes.byteLength > DOC_LIMITS.imageBytes) {
		throw new OperationError("payload_too_large", `An image can be at most ${DOC_LIMITS.imageBytes} bytes.`);
	}
	const info = readImageInfo(bytes);
	const problem = imageProblem(info);
	if (problem || info === null) throw new OperationError("invalid", problem ?? "The file is not an image.");
	return info;
}

/**
 * Records an image of a doc after its bytes are in R2. When the document object refuses, the object of
 * this attempt goes away, because no image uses it.
 */
async function record(
	call: CallContext,
	itemId: string,
	image: { id: string; size: number; meta: ImageMeta },
): Promise<DocImage> {
	const blobKey = attachmentKey(itemId, image.id);
	const answer = await documentStub(call.env, itemId).addAttachment({
		id: image.id,
		blobKey,
		size: image.size,
		meta: JSON.stringify(image.meta),
		used: false,
		limit: DOC_LIMITS.images,
	});
	if ("error" in answer) {
		await call.env.BLOBS.delete(blobKey);
		if (answer.error.code === "unavailable") throw new OperationError("unavailable", answer.error.message);
		throw new OperationError(
			"invalid",
			`A doc can hold at most ${DOC_LIMITS.images} images. An image that the content does not use is deleted after 24 hours.`,
		);
	}
	return toImage(answer);
}

/** Stores new bytes as an image of a doc. */
async function storeImage(
	call: CallContext,
	itemId: string,
	bytes: Uint8Array,
	options: { name: string | null; untrusted: boolean },
): Promise<DocImage> {
	const info = examine(bytes);
	const id = newId("img");
	await call.env.BLOBS.put(attachmentKey(itemId, id), bytes, STORED_TYPE);
	return record(call, itemId, {
		id,
		size: bytes.byteLength,
		meta: { mime_type: info.type, width: info.width, height: info.height, ...options },
	});
}

const IMPORT_TIMEOUT_MS = 15_000;
const IMPORT_REDIRECTS = 3;

/** Refuses a web address that the Worker must not get, or that the outbound policy of an agent does not allow. */
function checkImportUrl(call: CallContext, url: string): void {
	const problem = publicUrlProblem(url, call.origin);
	if (problem) throw new OperationError("invalid", problem);
	const { principal } = call.caller;
	if (!outboundHostAllowed(principal, url)) {
		throw new OperationError(
			"policy_denied",
			`The outbound policy of this agent (${principal.outbound_mode ?? "internal-only"}) does not allow a request to ${new URL(url).hostname}. Ask its sponsor to add the host to the allowlist, or to import the image for you.`,
		);
	}
}

/** Reads a response body, and stops when it has more bytes than an image can have. */
async function readLimited(response: Response): Promise<Uint8Array> {
	const tooLarge = () =>
		new OperationError("payload_too_large", `An image can be at most ${DOC_LIMITS.imageBytes} bytes.`);
	if (Number(response.headers.get("content-length") ?? 0) > DOC_LIMITS.imageBytes) {
		await response.body?.cancel();
		throw tooLarge();
	}
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > DOC_LIMITS.imageBytes) {
			await reader.cancel();
			throw tooLarge();
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * Gets the bytes of a web address. The request has no cookie and no credential. Each redirect is
 * checked as the first address, and the whole download has one time limit.
 */
async function download(call: CallContext, address: string): Promise<Uint8Array> {
	const signal = AbortSignal.timeout(IMPORT_TIMEOUT_MS);
	let url = address;
	try {
		for (let hop = 0; hop <= IMPORT_REDIRECTS; hop++) {
			const response = await fetch(url, {
				redirect: "manual",
				signal,
				headers: { accept: "image/png, image/jpeg, image/gif, image/webp", "user-agent": "Asterra" },
			});
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel();
				const location = response.headers.get("location");
				if (location === null) break;
				url = new URL(location, url).href;
				checkImportUrl(call, url);
				continue;
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw new OperationError("invalid", `The web address did not return an image (HTTP ${response.status}).`);
			}
			return await readLimited(response);
		}
	} catch (error) {
		if (error instanceof OperationError) throw error;
		const name = error instanceof Error ? error.name : "";
		throw new OperationError(
			"unavailable",
			name === "TimeoutError" || name === "AbortError"
				? "The web address did not answer in time."
				: "The web address did not answer.",
		);
	}
	throw new OperationError("invalid", "The web address has too many redirects.");
}

/** The item after a change, with the time and the author of that change. */
async function itemOf(call: CallContext, opened: OpenSpace, itemId: string) {
	return toOneItem(call, accept(await opened.space.checkItem(opened.ctx, itemId, "viewer", ["doc"])));
}

export const docsHandlers: Pick<HandlerMap<CallContext>, DocsOperation> = {
	async "docs.create"(call, input) {
		const opened = await openSpace(call, input.space_id);
		const content = contentOf(input);
		// Refuse content over the limit before the item exists.
		if (content) stored(content);
		if (content && imageNodes(content).length > 0) {
			throw new OperationError(
				"invalid",
				"A new doc holds no image. Create the doc, add the images with docs.upload_image, docs.copy_image or docs.import_image, then put them in the text with docs.update.",
			);
		}
		const created = accept(
			await opened.space.createItem(opened.ctx, {
				id: newId("itm"),
				parentId: input.parent_id ?? null,
				kind: "doc",
				name: input.name,
				idempotency: await idempotencyOf(call, "docs.create", input),
			}),
		);
		const itemId = created.item.id;
		let revision = (await readDocument(call, itemId))?.revision ?? 0;
		// A retry with the same key finds the item. When the first call stopped before the content, the retry writes it.
		if (content && revision === 0) {
			// The item can be public since the first call, and then only a person can change it.
			if (created.duplicate) accept(await opened.space.checkItem(opened.ctx, itemId, "editor", ["doc"]));
			revision = (await write(call, opened, itemId, content, { baseRevision: 0, merge: null })).revision;
		}
		if (!created.duplicate) auditOk(call, opened, "docs.create", itemId);
		return { item: await itemOf(call, opened, itemId), revision };
	},

	async "docs.get"(call, input) {
		const opened = await openSpace(call, input.space_id);
		const need = input.version_id === undefined ? "viewer" : "editor";
		const item = accept(await opened.space.checkItem(opened.ctx, input.item_id, need, ["doc"]));
		if (input.version_id !== undefined) {
			const { version, content: json, attachments } = await readVersion(call, input.item_id, input.version_id);
			const content = JSON.parse(json) as DocContent;
			return {
				item: await toOneItem(call, item),
				revision: version.revision,
				markdown: docToMarkdown(content),
				content,
				images: attachments.map(toImage),
			};
		}
		// One call, so the content and the list of the images are of the same moment.
		const { state, attachments } = await documentStub(call.env, input.item_id).snapshot();
		const images = attachments.map(toImage);
		// The content was checked when it was stored. The output check of the operation reads it again.
		const content = state ? (JSON.parse(state.content) as DocContent) : EMPTY_DOC;
		return {
			item: await toOneItem(call, item),
			revision: state?.revision ?? 0,
			markdown: docToMarkdown(content),
			content,
			images,
		};
	},

	async "docs.update"(call, input) {
		if (input.on_conflict === "merge") requireRead(call, input);
		const opened = await openSpace(call, input.space_id);
		accept(await opened.space.checkItem(opened.ctx, input.item_id, "editor", ["doc"]));
		const content = contentOf(input) as DocContent;
		const result = await write(call, opened, input.item_id, content, {
			baseRevision: input.base_revision ?? null,
			merge: input.on_conflict !== "merge" ? null : input.markdown === undefined ? "content" : "markdown",
			clientId: input.client_id ?? null,
		});
		if (result.changed) auditOk(call, opened, "docs.update", input.item_id);
		const answer = { item: await itemOf(call, opened, input.item_id), revision: result.revision };
		if (result.mergedContent === null) return { ...answer, merged: false };
		const merged = JSON.parse(result.mergedContent) as DocContent;
		return { ...answer, merged: true, content: merged, markdown: docToMarkdown(merged) };
	},

	async "docs.edit"(call, input) {
		const opened = await openDocForEdit(call, input);
		const result = await editDoc(call, opened, input.item_id, {
			edits: await editsOf(call, input.item_id, input.edits),
			baseRevision: input.base_revision ?? null,
			dryRun: input.dry_run,
			request: (await idempotencyOf(call, "docs.edit", input)) ?? null,
		});
		if (result.changed && !input.dry_run) auditOk(call, opened, "docs.edit", input.item_id);
		const blocks = result.blocks?.map(({ index, content }) => ({
			index,
			markdown: docToMarkdown(JSON.parse(content) as DocContent),
		}));
		return {
			item: await itemOf(call, opened, input.item_id),
			revision: result.revision,
			changed: result.changed,
			dry_run: input.dry_run,
			blocks: blocks ?? null,
		};
	},

	async "docs.upload_image"(call, input) {
		const opened = await openDocForEdit(call, input);
		let bytes: Uint8Array;
		try {
			bytes = base64ToBytes(input.content_base64);
		} catch {
			throw new OperationError("invalid", "content_base64 is not valid base64.");
		}
		const image = await storeImage(call, input.item_id, bytes, { name: input.name ?? null, untrusted: false });
		auditOk(call, opened, "docs.upload_image", input.item_id);
		return { image };
	},

	async "docs.copy_image"(call, input) {
		const opened = await openDocForEdit(call, input);
		const source = await openSpace(call, input.from_space_id);
		let image: DocImage;
		if (input.from_image_id === undefined) {
			// An image file of Drive. The bytes are read again, so the type comes from the file, not from its name.
			const file = accept(await source.space.fileContent(source.ctx, input.from_item_id, null));
			// A file that uploaded in parts can be much larger than an image. Refuse it before its bytes are in memory.
			if (file.version.size > DOC_LIMITS.imageBytes) {
				throw new OperationError("payload_too_large", `An image can be at most ${DOC_LIMITS.imageBytes} bytes.`);
			}
			const object = await call.env.BLOBS.get(file.blobKey);
			if (!object) throw new Error("the file content is missing from R2");
			const bytes = new Uint8Array(await object.arrayBuffer());
			// Drive holds content of this organization only, so the image is not untrusted.
			image = await storeImage(call, input.item_id, bytes, { name: file.name, untrusted: false });
		} else {
			accept(await source.space.checkItem(source.ctx, input.from_item_id, "viewer", ["doc"]));
			const found = await documentStub(call.env, input.from_item_id).attachment(input.from_image_id);
			if (!found) throw new OperationError("not_found", "The doc from_item_id holds no image with that id.");
			// The image keeps its id, so content that names it is good in the two docs.
			const held = await documentStub(call.env, input.item_id).attachment(found.id);
			if (held) return { image: toImage(held) };
			const object = await call.env.BLOBS.get(found.blobKey);
			if (!object) throw new Error("the image content is missing from R2");
			await call.env.BLOBS.put(attachmentKey(input.item_id, found.id), object.body, STORED_TYPE);
			image = await record(call, input.item_id, {
				id: found.id,
				size: found.size,
				meta: JSON.parse(found.meta) as ImageMeta,
			});
		}
		auditOk(call, opened, "docs.copy_image", input.item_id);
		return { image };
	},

	async "docs.import_image"(call, input) {
		const opened = await openDocForEdit(call, input);
		checkImportUrl(call, input.url);
		const bytes = await download(call, input.url);
		const image = await storeImage(call, input.item_id, bytes, { name: input.name ?? null, untrusted: true });
		auditOk(call, opened, "docs.import_image", input.item_id);
		return { image };
	},

	async "docs.get_image"(call, input) {
		const opened = await openSpace(call, input.space_id);
		const versionId = input.version_id;
		const need = versionId === undefined ? "viewer" : "editor";
		accept(await opened.space.checkItem(opened.ctx, input.item_id, need, ["doc"]));
		const found =
			versionId === undefined
				? await documentStub(call.env, input.item_id).attachment(input.image_id)
				: await readVersionImage(call, input.item_id, versionId, input.image_id);
		if (!found) throw new OperationError("not_found", "The doc holds no image with that id.");
		const object = await call.env.BLOBS.get(found.blobKey);
		if (!object) throw new Error("the image content is missing from R2");
		return { image: toImage(found), content_base64: bytesToBase64(new Uint8Array(await object.arrayBuffer())) };
	},

	async "docs.list_editors"(call, input) {
		const opened = await openSpace(call, input.space_id);
		accept(await opened.space.checkItem(opened.ctx, input.item_id, "viewer", ["doc"]));
		return { editors: await listEditors(call, input.item_id) };
	},
};
