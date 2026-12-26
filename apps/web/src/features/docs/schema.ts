import { DOC_LIMITS, type DocContent, type DocImageCrop } from "@asterra/contracts";
import {
	DOC_MARKS,
	DOC_NODES,
	type DocSchema,
	contentToDoc as docOf,
	headingLevel,
	imageAttrs,
	imageCrop,
	imageLayout,
	imageWidth,
	isDocHref,
	isImageId,
	listOrder,
	oneLine,
} from "@asterra/contracts/doc-model";
import { Fragment, type Mark, type MarkSpec, type Node, type NodeSpec, Schema, Slice } from "prosemirror-model";
import { safeHref } from "../mail/richText.ts";

// The schema of the Docs editor: the document model of the contracts, with the DOM rules of the browser. The schema
// is an allowlist: pasted HTML goes through the parse rules below, so only these nodes and marks can come into the
// editor. This module needs no DOM, so the Node tests can run it.

export {
	docToContent,
	type HeadingLevel,
	headingLevel,
	type ImageAttrs,
	imageAttrs,
	imageCrop,
	oneLine,
} from "@asterra/contracts/doc-model";

/** The link for an address from a paste or from the link dialog, or null when a doc cannot hold it. */
export function docHref(href: string): string | null {
	const safe = safeHref(href);
	return safe !== null && isDocHref(safe) ? safe : null;
}

// --- Images ---------------------------------------------------------------------------------------
//
// An image node names an image that the doc holds (`id`). It never has an address: the editor gets the bytes with
// `docs.get_image`. A pasted image that the doc does not hold has its source in the place of the id, only until the
// editor takes it out of the paste (`exactTransaction` in imageCommands.ts). It never goes into the document.

/** Where a pasted image comes from: an address, or an image of a doc. */
export type PastedSource =
	| { kind: "address"; src: string }
	| { kind: "doc"; spaceId: string | null; itemId: string; imageId: string };

/** The source of a pasted image, from the value in the place of the id. Null for each other value. */
export function pastedSource(value: unknown): PastedSource | null {
	if (typeof value !== "string") return null;
	if (value.startsWith("src:")) return { kind: "address", src: value.slice(4) };
	const [kind, spaceId, itemId, imageId] = value.split(":");
	if (kind !== "doc" || !itemId || !isImageId(imageId)) return null;
	return { kind: "doc", spaceId: spaceId || null, itemId, imageId };
}

/** The crop as text for an attribute of the clipboard: `x,y,width,height`. */
function cropText(crop: DocImageCrop | null): string | null {
	return crop ? [crop.x, crop.y, crop.width, crop.height].join(",") : null;
}

function cropFromText(text: string | null): DocImageCrop | null {
	const [x, y, width, height] = (text ?? "").split(",").map(Number);
	return imageCrop({ x, y, width, height });
}

/** The attributes of the `<img>` that the clipboard gets for an image. It has no address. */
export function imageDomAttrs(node: Node): Record<string, string> {
	const attrs = imageAttrs(node);
	const dom: Record<string, string> = { "data-doc-image": attrs.id, "data-layout": attrs.layout, alt: attrs.alt };
	if (attrs.width !== null) dom["data-width"] = String(attrs.width);
	if (attrs.caption !== null) dom["data-caption"] = attrs.caption;
	const crop = cropText(attrs.crop);
	if (crop !== null) dom["data-crop"] = crop;
	return dom;
}

/** The most characters of a `data:` address: the base64 of the largest image, and the start of the address. */
const DATA_IMAGE_CHARS = Math.ceil(DOC_LIMITS.imageBytes / 3) * 4 + 64;

/** The image types of a `data:` address that a paste can hold. */
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,/i;

/**
 * The address of a pasted image when the editor can bring it into the doc: an image as a `data:`
 * address, or an https address that the server downloads one time. Null for each other address.
 */
export function importableSrc(src: string): string | null {
	// A `data:` address over the size of the largest image is refused before the editor decodes it.
	if (DATA_IMAGE.test(src)) return src.length <= DATA_IMAGE_CHARS ? src : null;
	if (src.length > DOC_LIMITS.imageUrlChars || /\s/.test(src)) return null;
	try {
		return new URL(src).protocol === "https:" ? src : null;
	} catch {
		return null;
	}
}

/** True when a CSS text-decoration value has the line. */
function decorationHas(line: string) {
	return (value: string) => value.split(/\s+/).includes(line) && null;
}

const NODE_DOM: Partial<Record<keyof typeof DOC_NODES, Pick<NodeSpec, "parseDOM" | "toDOM">>> = {
	paragraph: {
		parseDOM: [{ tag: "p" }],
		toDOM: () => ["p", 0],
	},
	heading: {
		parseDOM: [
			{ tag: "h1", attrs: { level: 1 } },
			{ tag: "h2", attrs: { level: 2 } },
			{ tag: "h3", attrs: { level: 3 } },
			// A doc has three levels. A deeper heading becomes level 3.
			{ tag: "h4", attrs: { level: 3 } },
			{ tag: "h5", attrs: { level: 3 } },
			{ tag: "h6", attrs: { level: 3 } },
		],
		toDOM: (node) => [`h${headingLevel(node.attrs.level)}`, 0],
	},
	blockquote: {
		parseDOM: [{ tag: "blockquote" }],
		toDOM: () => ["blockquote", 0],
	},
	bullet_list: {
		parseDOM: [{ tag: "ul" }],
		toDOM: () => ["ul", 0],
	},
	ordered_list: {
		parseDOM: [{ tag: "ol", getAttrs: (dom) => ({ order: listOrder(dom.getAttribute("start")) }) }],
		toDOM: (node) => {
			const order = listOrder(node.attrs.order);
			return order === 1 ? ["ol", 0] : ["ol", { start: String(order) }, 0];
		},
	},
	list_item: {
		parseDOM: [{ tag: "li" }],
		toDOM: () => ["li", 0],
	},
	code_block: {
		parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
		toDOM: () => ["pre", ["code", 0]],
	},
	horizontal_rule: {
		parseDOM: [{ tag: "hr" }],
		toDOM: () => ["hr"],
	},
	image: {
		parseDOM: [
			// An image that this editor wrote to the clipboard. The paste handler brings an image of a
			// different doc into this doc.
			{
				tag: "img[data-doc-image]",
				getAttrs: (dom) => {
					const id = dom.getAttribute("data-doc-image");
					if (!isImageId(id)) return false;
					const item = dom.getAttribute("data-doc-item");
					return {
						id: item ? `doc:${dom.getAttribute("data-doc-space") ?? ""}:${item}:${id}` : id,
						width: imageWidth(dom.getAttribute("data-width")),
						layout: imageLayout(dom.getAttribute("data-layout")),
						alt: oneLine(dom.getAttribute("alt"), DOC_LIMITS.imageAltChars),
						caption: dom.hasAttribute("data-caption")
							? oneLine(dom.getAttribute("data-caption"), DOC_LIMITS.imageCaptionChars) || null
							: null,
						crop: cropFromText(dom.getAttribute("data-crop")),
					};
				},
			},
			// An image of a web page or of a different app. It has no id: the paste handler uploads it.
			{
				tag: "img[src]",
				getAttrs: (dom) => {
					const src = importableSrc(dom.getAttribute("src") ?? "");
					if (src === null) return false;
					return {
						id: `src:${src}`,
						width: imageWidth(dom.getAttribute("width")),
						alt: oneLine(dom.getAttribute("alt"), DOC_LIMITS.imageAltChars),
					};
				},
			},
		],
		// For the clipboard. The editor shows an image with a node view, which gets the bytes.
		toDOM: (node) => ["img", imageDomAttrs(node)],
	},
	hard_break: {
		parseDOM: [{ tag: "br" }],
		toDOM: () => ["br"],
	},
};

const MARK_DOM: Record<keyof typeof DOC_MARKS, Pick<MarkSpec, "parseDOM" | "toDOM">> = {
	link: {
		parseDOM: [
			{
				tag: "a[href]",
				getAttrs: (dom) => {
					const href = docHref(dom.getAttribute("href") ?? "");
					return href === null ? false : { href };
				},
			},
		],
		// A link that is not safe gets no address. The parse rules and the link dialog never make one.
		toDOM: (mark) =>
			isDocHref(mark.attrs.href)
				? [
						"a",
						{
							href: mark.attrs.href,
							title: mark.attrs.href,
							target: "_blank",
							rel: "noopener noreferrer nofollow",
						},
						0,
					]
				: ["a", 0],
	},
	strong: {
		parseDOM: [
			{ tag: "strong" },
			// Google Docs wraps a whole copy in <b style="font-weight:normal">.
			{ tag: "b", getAttrs: (dom) => dom.style.fontWeight !== "normal" && null },
			{ style: "font-weight=400", clearMark: (mark) => mark.type.name === "strong" },
			{ style: "font-weight", getAttrs: (value) => /^(?:bold(?:er)?|[5-9]\d{2})$/.test(value) && null },
		],
		toDOM: () => ["strong", 0],
	},
	em: {
		parseDOM: [
			{ tag: "i" },
			{ tag: "em" },
			{ style: "font-style=italic" },
			{ style: "font-style=normal", clearMark: (mark) => mark.type.name === "em" },
		],
		toDOM: () => ["em", 0],
	},
	underline: {
		parseDOM: [
			{ tag: "u" },
			{ style: "text-decoration", getAttrs: decorationHas("underline") },
			{ style: "text-decoration-line", getAttrs: decorationHas("underline") },
		],
		toDOM: () => ["u", 0],
	},
	strike: {
		parseDOM: [
			{ tag: "s" },
			{ tag: "strike" },
			{ tag: "del" },
			{ style: "text-decoration", getAttrs: decorationHas("line-through") },
			{ style: "text-decoration-line", getAttrs: decorationHas("line-through") },
		],
		toDOM: () => ["s", 0],
	},
	code: {
		parseDOM: [{ tag: "code" }],
		toDOM: () => ["code", 0],
	},
};

/** The specs of the model with the DOM rules, in the order of the model. */
function withDom<Name extends string, Spec extends object>(
	specs: Record<Name, Spec>,
	dom: Partial<Record<Name, object>>,
): Record<Name, Spec> {
	const names = Object.keys(specs) as Name[];
	return Object.fromEntries(names.map((name) => [name, { ...specs[name], ...dom[name] }])) as Record<Name, Spec>;
}

export const schema: DocSchema = new Schema({
	nodes: withDom<keyof typeof DOC_NODES, NodeSpec>(DOC_NODES, NODE_DOM),
	marks: withDom<keyof typeof DOC_MARKS, MarkSpec>(DOC_MARKS, MARK_DOM),
});

const { nodes } = schema;

/**
 * The deepest block of a doc that the editor makes. `DOC_LIMITS.depth` is the limit of the server.
 * The editor stops two levels before it, so no way to count the levels makes a save fail.
 */
export const EDITOR_MAX_DEPTH = DOC_LIMITS.depth - 2;

/** The depth of the deepest block: 1 for a doc of paragraphs, 3 for a paragraph in a list item. */
export function blockDepth(doc: Node): number {
	let deepest = 0;
	const visit = (node: Node, depth: number) => {
		node.forEach((child) => {
			if (!child.isBlock) return;
			if (depth + 1 > deepest) deepest = depth + 1;
			if (!child.isTextblock) visit(child, depth + 1);
		});
	};
	visit(doc, 0);
	return deepest;
}

function splitLines(text: string): string[] {
	return text.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * Pasted plain text. In a code block, the text goes in as it is. In each other block, each line is
 * a paragraph, also an empty line, and the first and last paragraphs join the text around the cursor.
 */
export function plainTextSlice(text: string, inCode: boolean, lineMarks: readonly Mark[] = []): Slice {
	if (inCode) {
		const value = text.replace(/\r\n?/g, "\n");
		return value === "" ? Slice.empty : new Slice(Fragment.from(schema.text(value)), 0, 0);
	}
	const paragraphs = splitLines(text).map((line) =>
		nodes.paragraph.create(null, line === "" ? null : schema.text(line, lineMarks)),
	);
	return new Slice(Fragment.from(paragraphs), 1, 1);
}

/** The document of the editor for the content that `docs.get` returned. */
export function contentToDoc(content: DocContent): Node {
	return docOf(content, schema);
}
