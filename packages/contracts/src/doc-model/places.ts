import type { Node } from "prosemirror-model";
import type { Mappable } from "prosemirror-transform";
import { COMMENT_LIMITS } from "../comments.ts";
import { findText, leafText, OBJECT, textOf } from "./edits.ts";

// The place of a comment thread in a doc. The object of the doc and the editor of the web app move a place over a step
// with the same function, so the two always have the same place.

/** A range of a doc with one position or more. */
export interface DocPlace {
	from: number;
	to: number;
}

/**
 * The place after the step of `map`, or null when the step deleted or replaced all of it. Text that comes at an edge
 * is not in the place.
 */
export function mapPlace(place: DocPlace, map: Mappable): DocPlace | null {
	const from = map.map(place.from, 1);
	const to = map.map(place.to, -1);
	return from < to ? { from, to } : null;
}

/** The text of a range, with a line break between two blocks. An image is one character that a text does not have. */
export function quoteAt(doc: Node, { from, to }: DocPlace): string {
	return doc.textBetween(from, to, "\n", leafText);
}

/**
 * The text that a suggestion can replace, or null. The place is in one paragraph, heading or code block, and has no
 * image. The quote of a thread must have all of the text.
 */
export function suggestText(doc: Node, place: DocPlace): string | null {
	const start = doc.resolve(place.from);
	if (!start.parent.isTextblock || !start.sameParent(doc.resolve(place.to))) return null;
	const text = quoteAt(doc, place);
	return text === "" || text.length > COMMENT_LIMITS.suggestChars || text.includes(OBJECT) ? null : text;
}

/** The place of a text that is in the doc one time, `none`, or `many`. */
export function placeOfText(doc: Node, text: string): DocPlace | "none" | "many" {
	const [from, second] = findText(doc, text);
	if (from === undefined) return "none";
	return second === undefined ? { from, to: from + text.length } : "many";
}

/** A quote to look for: its first characters, and the count of all its characters. */
export interface Quote {
	text: string;
	chars: number;
}

/**
 * The place of each quote that is in the doc one time and in one block. With `changed`, a quote must be in one of these
 * blocks of the doc. A quote with no text has no place: each image looks the same.
 */
export function findQuotes<K>(doc: Node, quotes: ReadonlyMap<K, Quote>, changed?: ReadonlySet<Node>): Map<K, DocPlace> {
	const found = new Map<K, DocPlace>();
	if (quotes.size === 0) return found;
	const blocks: { start: number; text: string; changed: boolean }[] = [];
	doc.forEach((block, offset) => {
		const isChanged = changed === undefined || changed.has(block);
		const add = (node: Node, start: number) => blocks.push({ start, text: textOf(node), changed: isChanged });
		if (block.isTextblock) add(block, offset + 1);
		else
			block.descendants((node, pos) => {
				// A position in `block` starts after its opening token.
				if (node.isTextblock) add(node, offset + 1 + pos + 1);
				return !node.isTextblock;
			});
	});
	for (const [key, { text, chars }] of quotes) {
		if (text.replaceAll(OBJECT, "").trim() === "") continue;
		if (!blocks.some((block) => block.changed && block.text.includes(text))) continue;
		const places: DocPlace[] = [];
		for (const block of blocks) {
			for (let at = block.text.indexOf(text); at >= 0 && places.length < 2; at = block.text.indexOf(text, at + 1)) {
				// The rest of a long quote is not known, so its place ends with the block at the latest.
				places.push({ from: block.start + at, to: block.start + Math.min(at + chars, block.text.length) });
			}
			if (places.length > 1) break;
		}
		if (places.length === 1) found.set(key, places[0] as DocPlace);
	}
	return found;
}
