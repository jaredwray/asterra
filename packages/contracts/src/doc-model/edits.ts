import { Fragment, type Node, Slice } from "prosemirror-model";
import { Mapping, ReplaceStep, type Step, Transform } from "prosemirror-transform";

// The edits of `docs.edit`. Each edit has a place in the doc that the caller read. The place moves over the newer
// changes of others, and each edit becomes one step, so the text around it is not in the change.

/** An edit whose new blocks are nodes. An insert has the count 0, and a delete has no blocks. */
export type DocEditChange =
	/** With `at`, the text is at that place of the doc. Without it, the doc must have the text one time. */
	| { find: string; replace: string; at?: { from: number; to: number } }
	| { index: number; count: number; blocks: readonly Node[] };

export type DocEditResult =
	/** The steps for the newest doc, and the doc after them. */
	| { steps: Step[]; doc: Node }
	/** `edit` is the index of the edit that did not apply. */
	| { problem: "invalid" | "conflict"; edit: number; message: string };

/** A line break in a paragraph is one character, as in a code block. */
const LINE_FEED = "\n";
/** An image is one character that a text does not have. */
export const OBJECT = "\ufffc";

interface Place {
	from: number;
	to: number;
	/** The index of the edit in the call. */
	edit: number;
	change: DocEditChange;
}

/** The character for a line break or for an image, in the text of `textOf`. */
export function leafText(leaf: Node): string {
	return leaf.type.name === "hard_break" ? LINE_FEED : OBJECT;
}

/** The text of a paragraph, a heading or a code block. Each character is one position of the doc. */
export function textOf(block: Node, from = 0, to = block.content.size): string {
	return block.textBetween(from, to, null, leafText);
}

/** The positions at which a text starts, at most two: a caller needs to know only that there is more than one. */
export function findText(doc: Node, find: string): number[] {
	const found: number[] = [];
	doc.descendants((node, pos) => {
		if (found.length > 1) return false;
		if (!node.isTextblock) return true;
		const text = textOf(node);
		for (let at = text.indexOf(find); at >= 0 && found.length < 2; at = text.indexOf(find, at + 1)) {
			found.push(pos + 1 + at);
		}
		return false;
	});
	return found;
}

/** The place of an edit in the doc that the caller read, or the message of the refusal. */
function placeOf(
	doc: Node,
	positions: readonly number[],
	change: DocEditChange,
): { from: number; to: number } | string {
	if ("find" in change) {
		if (change.at) return change.at;
		const [from, second] = findText(doc, change.find);
		if (from === undefined) {
			return "The text of find is not in the doc. It must be plain text of one paragraph, without the signs of Markdown.";
		}
		if (second !== undefined) {
			return "The text of find is in the doc more than one time. Use a longer text, or replace the block.";
		}
		return { from, to: from + change.find.length };
	}
	const from = positions[change.index];
	const to = positions[change.index + change.count];
	const blocks = positions.length - 1;
	if (from === undefined || to === undefined) {
		return `The doc has ${blocks} ${blocks === 1 ? "block" : "blocks"} at that revision, and the edit names a block after the last one.`;
	}
	return { from, to };
}

/** True when nobody changed the text or the blocks of a place. */
function isSame(before: Node, old: Place, after: Node, now: Place): boolean {
	if (now.from > now.to) return false;
	const from = after.resolve(now.from);
	const to = after.resolve(now.to);
	if ("find" in old.change) {
		return (
			from.sameParent(to) &&
			from.parent.isTextblock &&
			textOf(from.parent, from.parentOffset, to.parentOffset) === old.change.find
		);
	}
	if (from.depth !== 0 || to.depth !== 0) return false;
	return after.slice(now.from, now.to).eq(before.slice(old.from, old.to));
}

/** The content that an edit puts at its place in the newest doc. A new text has the format of the text that goes. */
function contentAt(doc: Node, { from, change }: Place): Fragment {
	if (!("find" in change)) return Fragment.from(change.blocks);
	const { schema } = doc.type;
	const marks = doc.nodeAt(from)?.marks ?? [];
	const lines = doc.resolve(from).parent.type.spec.code ? [change.replace] : change.replace.split(LINE_FEED);
	const nodes = lines.flatMap((line, index) => [
		...(index > 0 ? [schema.node("hard_break")] : []),
		...(line === "" ? [] : [schema.text(line, marks)]),
	]);
	return Fragment.from(nodes);
}

/**
 * The steps of the edits for the newest doc. `before` is the doc that the caller read, and `newer` has the steps of
 * others after it. All edits apply, or the answer has the first one that does not.
 */
export function editSteps(
	before: Node,
	newer: readonly Step[],
	now: Node,
	changes: readonly DocEditChange[],
): DocEditResult {
	const positions = [0];
	before.forEach((block, offset) => {
		positions.push(offset + block.nodeSize);
	});
	const places: Place[] = [];
	for (const [edit, change] of changes.entries()) {
		const place = placeOf(before, positions, change);
		if (typeof place === "string") return { problem: "invalid", edit, message: place };
		places.push({ ...place, edit, change });
	}
	// Inserts at one place keep the order of the call, and go before a change that starts there.
	places.sort((a, b) => a.from - b.from || a.to - b.to || a.edit - b.edit);
	for (const [index, place] of places.entries()) {
		const previous = places[index - 1];
		if (previous && previous.to > place.from) {
			const edit = Math.max(previous.edit, place.edit);
			const other = Math.min(previous.edit, place.edit);
			return { problem: "invalid", edit, message: `It changes the same text or blocks as edit ${other}.` };
		}
	}

	const mapping = new Mapping(newer.map((step) => step.getMap()));
	const ranges: { from: number; to: number; content: Fragment; blocks: boolean }[] = [];
	for (const place of places) {
		const from = mapping.map(place.from, 1);
		const moved = { ...place, from, to: place.from === place.to ? from : mapping.map(place.to, -1) };
		if (!isSame(before, place, now, moved)) {
			const message = "Somebody changed the same text or blocks after base_revision.";
			return { problem: "conflict", edit: place.edit, message };
		}
		const range = { from, to: moved.to, content: contentAt(now, moved), blocks: !("find" in place.change) };
		const last = ranges.at(-1);
		// One step for block edits that touch each other. A doc without a block does not exist, also not between steps.
		if (last?.blocks && range.blocks && last.to === from) {
			last.to = range.to;
			last.content = last.content.append(range.content);
		} else {
			ranges.push(range);
		}
	}

	const tr = new Transform(now);
	// From the last place to the first, so each position stays correct.
	for (const { from, to, content } of ranges.reverse()) {
		const empties = content.size === 0 && from === 0 && to === now.content.size;
		const next = empties ? Fragment.from(now.type.schema.node("paragraph")) : content;
		const slice = new Slice(next, 0, 0);
		if (!now.slice(from, to).eq(slice)) tr.step(new ReplaceStep(from, to, slice));
	}
	return { steps: tr.steps, doc: tr.doc };
}
