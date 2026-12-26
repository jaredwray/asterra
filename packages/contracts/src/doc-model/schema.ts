import { type MarkSpec, type Node, type NodeSpec, Schema } from "prosemirror-model";
import {
	DOC_IMAGE_LAYOUTS,
	DOC_LIMITS,
	type DocBlock,
	type DocContent,
	type DocImageCrop,
	type DocImageLayout,
	type DocImageNode,
	type DocInline,
	type DocMark,
} from "../docs.ts";

// The document model of a doc, for the server and for the editor of the web app. Its JSON form is `DocContent`.
// The two sides must make the same document from the same content, because a position in the document is part of
// each step. This module has no DOM rules: the web app adds them (apps/web/src/features/docs/schema.ts).

/** The same pattern as the link of `DocContent`: an absolute http, https or mailto link. */
const HREF = /^(?:https?:\/\/[^\s/?#]|mailto:[^\s])[^\s]*$/i;

/** True when the server accepts the address as the link of a doc. */
export function isDocHref(href: unknown): href is string {
	return typeof href === "string" && href.length <= DOC_LIMITS.hrefChars && HREF.test(href);
}

export type HeadingLevel = 1 | 2 | 3;

/** The level of a heading. A pasted ProseMirror slice can hold any value, so each reader uses this function. */
export function headingLevel(value: unknown): HeadingLevel {
	const level = typeof value === "string" ? Number.parseInt(value, 10) : value;
	if (level === 1 || level === 2) return level;
	return 3;
}

/** The first number of a numbered list, for the same reason as `headingLevel`. */
export function listOrder(value: unknown): number {
	const order = typeof value === "string" ? Number.parseInt(value, 10) : value;
	return typeof order === "number" && Number.isSafeInteger(order) && order >= 0 && order <= 99_999 ? order : 1;
}

const IMAGE_ID = /^img_[0-9A-HJKMNP-TV-Z]{26}$/;

/** True for the id of an image that a doc can hold. */
export function isImageId(value: unknown): value is string {
	return typeof value === "string" && IMAGE_ID.test(value);
}

export interface ImageAttrs {
	/** The id of the image in the doc, or "" for a value that is not an id. */
	id: string;
	/** The shown width in CSS pixels, or null for the width of the file. */
	width: number | null;
	layout: DocImageLayout;
	alt: string;
	caption: string | null;
	crop: DocImageCrop | null;
}

/** One line of text for a person, without control characters, at most `max` characters. */
export function oneLine(value: unknown, max: number): string {
	if (typeof value !== "string") return "";
	return value
		.replace(/\p{Cc}+/gu, " ")
		.trim()
		.slice(0, max)
		.trim();
}

/** The layout of an image. A value that is not a layout is `inline`. */
export function imageLayout(value: unknown): DocImageLayout {
	return (DOC_IMAGE_LAYOUTS as readonly unknown[]).includes(value) ? (value as DocImageLayout) : "inline";
}

/** The shown width of an image in the limits of the server, or null. */
export function imageWidth(value: unknown): number | null {
	const width = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value;
	if (typeof width !== "number" || !Number.isFinite(width)) return null;
	return Math.max(DOC_LIMITS.imageMinWidth, Math.min(Math.round(width), DOC_LIMITS.imageMaxWidth));
}

/** A part of an image with 4 decimals, so the same crop always has the same JSON. */
function part(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

/**
 * The crop of an image, in the image, with each side at the smallest side or more. Null for a value that is not a
 * crop, and for the whole image.
 */
export function imageCrop(value: unknown): DocImageCrop | null {
	if (typeof value !== "object" || value === null) return null;
	const { x, y, width, height } = value as Record<string, unknown>;
	if (![x, y, width, height].every((number) => typeof number === "number" && Number.isFinite(number))) return null;
	const min = DOC_LIMITS.imageMinCrop;
	const left = part(Math.max(0, Math.min(x as number, 1 - min)));
	const top = part(Math.max(0, Math.min(y as number, 1 - min)));
	const crop = {
		x: left,
		y: top,
		width: part(Math.max(min, Math.min(width as number, 1 - left))),
		height: part(Math.max(min, Math.min(height as number, 1 - top))),
	};
	return crop.x === 0 && crop.y === 0 && crop.width === 1 && crop.height === 1 ? null : crop;
}

/** The attributes of an image, each one made safe. */
export function safeImageAttrs(attrs: Readonly<Record<string, unknown>>): ImageAttrs {
	return {
		id: isImageId(attrs.id) ? attrs.id : "",
		width: imageWidth(attrs.width),
		layout: imageLayout(attrs.layout),
		alt: oneLine(attrs.alt, DOC_LIMITS.imageAltChars),
		caption: oneLine(attrs.caption, DOC_LIMITS.imageCaptionChars) || null,
		crop: imageCrop(attrs.crop),
	};
}

/** The attributes of an image node, each one made safe. */
export function imageAttrs(node: Node): ImageAttrs {
	return safeImageAttrs(node.attrs);
}

/**
 * The nodes of a doc, without DOM rules. No attribute has a schema validation: a failed validation stops a paste.
 * `exactDoc` makes each value correct before it goes into the document.
 */
export const DOC_NODES = {
	doc: { content: "block+" },
	paragraph: { content: "inline*", group: "block" },
	heading: { content: "inline*", group: "block", defining: true, attrs: { level: { default: 1 } } },
	blockquote: { content: "block+", group: "block", defining: true },
	bullet_list: { content: "list_item+", group: "block" },
	ordered_list: { content: "list_item+", group: "block", attrs: { order: { default: 1 } } },
	// `DocContent` lets each block be the first block of a list item, so the schema does the same.
	list_item: { content: "block+", defining: true },
	code_block: { content: "text*", marks: "", group: "block", code: true, defining: true },
	horizontal_rule: { group: "block" },
	text: { group: "inline" },
	// An image node names an image that the doc holds. It never has an address or bytes.
	image: {
		inline: true,
		group: "inline",
		atom: true,
		draggable: true,
		attrs: {
			id: { default: "" },
			width: { default: null },
			layout: { default: "inline" },
			alt: { default: "" },
			caption: { default: null },
			crop: { default: null },
		},
		// The plain text of a copy has the alt text of the image.
		leafText: (node) => oneLine(node.attrs.alt, DOC_LIMITS.imageAltChars),
	},
	hard_break: {
		inline: true,
		group: "inline",
		selectable: false,
		// A change of the block type to code makes each break a line feed, and back.
		linebreakReplacement: true,
		leafText: () => "\n",
	},
} as const satisfies Record<string, NodeSpec>;

/** The marks of a doc. The order is the order in the content, and the nesting order in the page. */
export const DOC_MARKS = {
	link: { attrs: { href: { validate: "string" } }, inclusive: false },
	strong: {},
	em: {},
	underline: {},
	strike: {},
	code: {},
} as const satisfies Record<string, MarkSpec>;

export type DocSchema = Schema<keyof typeof DOC_NODES, keyof typeof DOC_MARKS>;

/** The schema of the server. The schema of the editor has the same nodes and marks, with DOM rules. */
export const docSchema: DocSchema = new Schema({ nodes: DOC_NODES, marks: DOC_MARKS });

// --- Content to document --------------------------------------------------------------------------

function inlineNodes(content: readonly DocInline[] | undefined, schema: DocSchema): Node[] {
	const nodes: Node[] = [];
	for (const inline of content ?? []) {
		switch (inline.type) {
			case "hard_break":
				nodes.push(schema.nodes.hard_break.create());
				break;
			case "image":
				nodes.push(schema.nodes.image.create({ ...safeImageAttrs(inline.attrs) }));
				break;
			case "text": {
				// One mark of each type, in the order of the schema.
				let marks = schema.text(inline.text).marks;
				for (const mark of inline.marks ?? []) {
					marks = schema.mark(mark.type, mark.type === "link" ? mark.attrs : null).addToSet(marks);
				}
				nodes.push(schema.text(inline.text, marks));
				break;
			}
		}
	}
	return nodes;
}

function blockNode(block: DocBlock, schema: DocSchema): Node {
	const { nodes } = schema;
	const items = (list: Extract<DocBlock, { type: "bullet_list" | "ordered_list" }>) =>
		list.content.map((item) => nodes.list_item.create(null, blockNodes(item.content, schema)));
	switch (block.type) {
		case "paragraph":
			return nodes.paragraph.create(null, inlineNodes(block.content, schema));
		case "heading":
			return nodes.heading.create({ level: headingLevel(block.attrs.level) }, inlineNodes(block.content, schema));
		case "code_block":
			return nodes.code_block.create(null, inlineNodes(block.content, schema));
		case "horizontal_rule":
			return nodes.horizontal_rule.create();
		case "blockquote":
			return nodes.blockquote.create(null, blockNodes(block.content, schema));
		case "bullet_list":
			return nodes.bullet_list.create(null, items(block));
		case "ordered_list":
			return nodes.ordered_list.create({ order: listOrder(block.attrs?.order ?? 1) }, items(block));
	}
}

function blockNodes(blocks: readonly DocBlock[], schema: DocSchema): Node[] {
	return blocks.map((block) => blockNode(block, schema));
}

/**
 * The document of a content. Two contents that show the same doc give the same document: texts next to each other
 * with the same marks are one text, and each value has one form.
 */
export function contentToDoc(content: DocContent, schema: DocSchema = docSchema): Node {
	const doc = schema.nodes.doc.create(null, blockNodes(content.content, schema));
	doc.check();
	return doc;
}

// --- Document to content --------------------------------------------------------------------------

/** The texts of a content for one text of a document. A content has a limit for the length of one text. */
function textParts(text: string): string[] {
	const parts: string[] = [];
	for (let start = 0; start < text.length; ) {
		let end = Math.min(start + DOC_LIMITS.textChars, text.length);
		// The cut is never in the middle of a character.
		if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] as string)) end--;
		parts.push(text.slice(start, end));
		start = end;
	}
	return parts;
}

function marksJson(node: Node): DocMark[] {
	const marks: DocMark[] = [];
	for (const mark of node.marks) {
		const type = mark.type.name as DocMark["type"];
		if (type !== "link") marks.push({ type });
		else if (isDocHref(mark.attrs.href)) marks.push({ type, attrs: { href: mark.attrs.href } });
	}
	return marks;
}

/** The image for the server, or null for a node without the id of an image. */
function imageJson(node: Node): DocImageNode | null {
	const attrs = imageAttrs(node);
	if (attrs.id === "") return null;
	return {
		type: "image",
		attrs: {
			id: attrs.id,
			...(attrs.width === null ? {} : { width: attrs.width }),
			layout: attrs.layout,
			...(attrs.alt === "" ? {} : { alt: attrs.alt }),
			...(attrs.caption === null ? {} : { caption: attrs.caption }),
			...(attrs.crop === null ? {} : { crop: attrs.crop }),
		},
	};
}

function inlineJson(node: Node): DocInline[] {
	const content: DocInline[] = [];
	node.forEach((child) => {
		if (child.type.name === "hard_break") {
			content.push({ type: "hard_break" });
		} else if (child.type.name === "image") {
			const image = imageJson(child);
			if (image) content.push(image);
		} else if (child.isText && child.text) {
			const marks = marksJson(child);
			for (const text of textParts(child.text)) {
				content.push(marks.length > 0 ? { type: "text", text, marks } : { type: "text", text });
			}
		}
	});
	return content;
}

function blocksJson(node: Node): DocBlock[] {
	return node.children.map(blockJson);
}

function listItemsJson(list: Node) {
	return list.children.map((item) => ({ type: "list_item" as const, content: blocksJson(item) }));
}

function blockJson(node: Node): DocBlock {
	switch (node.type.name) {
		case "heading": {
			const content = inlineJson(node);
			const attrs = { level: headingLevel(node.attrs.level) };
			return content.length > 0 ? { type: "heading", attrs, content } : { type: "heading", attrs };
		}
		case "blockquote":
			return { type: "blockquote", content: blocksJson(node) };
		case "bullet_list":
			return { type: "bullet_list", content: listItemsJson(node) };
		case "ordered_list":
			return {
				type: "ordered_list",
				attrs: { order: listOrder(node.attrs.order) },
				content: listItemsJson(node),
			};
		case "code_block": {
			const content = textParts(node.textContent).map((text) => ({ type: "text" as const, text }));
			return content.length > 0 ? { type: "code_block", content } : { type: "code_block" };
		}
		case "horizontal_rule":
			return { type: "horizontal_rule" };
		default: {
			const content = inlineJson(node);
			return content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" };
		}
	}
}

/**
 * The content of a document. Each value is safe: a heading level from 1 to 3, a list number in range, no link that
 * is not http, https or mailto, and each option of an image in its limits. A node without the id of an image is not
 * in the content.
 */
export function docToContent(doc: Node): DocContent {
	return { type: "doc", content: blocksJson(doc) };
}

/**
 * The exact form of a document: the document that its content gives back. A document of the server always equals
 * its exact form. A mark on a hard break or on an image is not in the content, and shows nothing.
 */
export function exactDoc(doc: Node): Node {
	return contentToDoc(docToContent(doc), doc.type.schema as DocSchema);
}

/**
 * True when a node and the nodes in it have exact values: `exactDoc` then changes nothing in it. It ignores a mark on
 * a hard break or on an image.
 */
export function isExact(node: Node): boolean {
	let exact = true;
	const visit = (child: Node): boolean => {
		if (child.type.name === "heading") exact = child.attrs.level === headingLevel(child.attrs.level);
		else if (child.type.name === "ordered_list") exact = child.attrs.order === listOrder(child.attrs.order);
		else if (child.type.name === "image") {
			exact = isImageId(child.attrs.id) && child.hasMarkup(child.type, { ...imageAttrs(child) }, child.marks);
		} else if (child.isText) {
			exact = child.marks.every((mark) => mark.type.name !== "link" || isDocHref(mark.attrs.href));
		}
		return exact;
	};
	if (visit(node)) node.descendants((child) => exact && visit(child));
	return exact;
}
