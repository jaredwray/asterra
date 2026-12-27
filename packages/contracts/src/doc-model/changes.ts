import { Fragment, type Node, Slice } from "prosemirror-model";
import { ReplaceStep, Step, Transform } from "prosemirror-transform";
import { DOC_LIMITS } from "../docs.ts";
import { docToMarkdown, markdownToDoc } from "../markdown.ts";
import { contentToDoc, type DocSchema, docToContent } from "./schema.ts";

// The difference between two documents, and the merge of two changes of one document. A block is a child of the doc:
// a paragraph, or a full list.

/** The most pairs of blocks that one comparison looks at. Over it, the changed range is one change. */
const MAX_PAIRS = 4_000_000;

/**
 * The most characters of JSON for the steps of one change. Over it, one step replaces the changed range. The content has
 * at most 1 MiB, so the bytes of the steps stay below the 2 MB of one row.
 */
const MAX_STEP_CHARS = DOC_LIMITS.contentBytes;

/** A change of blocks: the blocks `from` to `to` of the old list become the blocks `newFrom` to `newTo` of the new list. */
interface BlockChange {
	from: number;
	to: number;
	newFrom: number;
	newTo: number;
}

/** A change of the blocks of a base document. With `from` equal to `to`, it is an insert at that place. */
interface BaseChange {
	from: number;
	to: number;
	blocks: readonly Node[];
}

/** Gives equal blocks the same number, so a comparison of two blocks costs no more than two numbers. */
function numberer(): (block: Node) => number {
	const numbers = new Map<string, number>();
	return (block) => {
		const key = JSON.stringify(block.toJSON());
		const known = numbers.get(key);
		if (known !== undefined) return known;
		numbers.set(key, numbers.size);
		return numbers.size - 1;
	};
}

/** The changed blocks between two lists, in order. The blocks between two changes are equal in the two lists. */
function blockChanges(before: readonly Node[], after: readonly Node[]): BlockChange[] {
	const number = numberer();
	const a = before.map(number);
	const b = after.map(number);
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}
	const rows = endA - start;
	const columns = endB - start;
	if (rows === 0 && columns === 0) return [];
	if (rows === 0 || columns === 0 || rows * columns > MAX_PAIRS) {
		return [{ from: start, to: endA, newFrom: start, newTo: endB }];
	}
	// The longest common list of blocks. `lengths` has its length for the rest of the two lists from each pair.
	const width = columns + 1;
	const lengths = new Uint32Array((rows + 1) * width);
	const at = (row: number, column: number) => lengths[row * width + column] as number;
	for (let row = rows - 1; row >= 0; row--) {
		for (let column = columns - 1; column >= 0; column--) {
			lengths[row * width + column] =
				a[start + row] === b[start + column]
					? at(row + 1, column + 1) + 1
					: Math.max(at(row + 1, column), at(row, column + 1));
		}
	}
	const changes: BlockChange[] = [];
	let row = 0;
	let column = 0;
	let fromRow = 0;
	let fromColumn = 0;
	const close = () => {
		const count = row - fromRow;
		if (count === column - fromColumn) {
			// The same count of blocks: each one is a change of its own.
			for (let i = 0; i < count; i++) {
				const from = start + fromRow + i;
				const newFrom = start + fromColumn + i;
				changes.push({ from, to: from + 1, newFrom, newTo: newFrom + 1 });
			}
			return;
		}
		changes.push({
			from: start + fromRow,
			to: start + row,
			newFrom: start + fromColumn,
			newTo: start + column,
		});
	};
	while (row < rows && column < columns) {
		if (a[start + row] === b[start + column]) {
			close();
			fromRow = ++row;
			fromColumn = ++column;
		} else if (at(row + 1, column) >= at(row, column + 1)) row++;
		else column++;
	}
	row = rows;
	column = columns;
	close();
	return changes;
}

/** A step that changes only the different part of one block, or null when no single step does that. */
function stepInBlock(doc: Node, pos: number, before: Node, after: Node): Step | null {
	if (!before.sameMarkup(after)) return null;
	const start = before.content.findDiffStart(after.content);
	const end = before.content.findDiffEnd(after.content);
	if (start === null || end === null) return null;
	// The equal start and the equal end can cover the same text, for example in "aa" and "aaa".
	const overlap = Math.max(0, start - Math.min(end.a, end.b));
	const step = new ReplaceStep(pos + 1 + start, pos + 1 + end.a + overlap, after.slice(start, end.b + overlap));
	const result = step.apply(doc);
	return result.doc?.nodeAt(pos)?.eq(after) ? step : null;
}

/** The steps that make `after` from `before`. Text that is the same in the two documents is not in a step. */
export function stepsBetween(before: Node, after: Node): Step[] {
	const oldBlocks = before.children;
	const newBlocks = after.children;
	const changes = blockChanges(oldBlocks, newBlocks);
	const first = changes[0];
	const last = changes[changes.length - 1];
	if (!first || !last) return [];
	const positions = [0];
	for (const block of oldBlocks) positions.push((positions[positions.length - 1] as number) + block.nodeSize);
	const replace = (change: BlockChange) =>
		new ReplaceStep(
			positions[change.from] as number,
			positions[change.to] as number,
			new Slice(Fragment.from(newBlocks.slice(change.newFrom, change.newTo)), 0, 0),
		);
	const tr = new Transform(before);
	// From the last change to the first, so each position stays correct.
	for (const change of [...changes].reverse()) {
		const single = change.to - change.from === 1 && change.newTo - change.newFrom === 1;
		const small = single
			? stepInBlock(
					tr.doc,
					positions[change.from] as number,
					oldBlocks[change.from] as Node,
					newBlocks[change.newFrom] as Node,
				)
			: null;
		tr.step(small ?? replace(change));
	}
	if (tr.steps.length > 1 && JSON.stringify(tr.steps).length > MAX_STEP_CHARS) {
		return [replace({ from: first.from, to: last.to, newFrom: first.newFrom, newTo: last.newTo })];
	}
	return tr.steps;
}

/** The document after steps in their JSON form. Throws when a step does not apply. */
export function applySteps(doc: Node, steps: readonly unknown[]): Node {
	let next = doc;
	for (const json of steps) {
		const result = Step.fromJSON(doc.type.schema, json).apply(next);
		if (!result.doc) throw new Error(`a step does not apply: ${result.failed}`);
		next = result.doc;
	}
	return next;
}

// --- Merge ----------------------------------------------------------------------------------------

/**
 * The changes that a caller made with Markdown. The caller read each block of the base as Markdown, so a block that
 * comes back as that Markdown is not a change, also when the Markdown does not show all its formats.
 */
function markdownChanges(base: readonly Node[], written: readonly Node[], schema: DocSchema): BaseChange[] {
	// Markdown does not show an empty paragraph. The one that an empty Markdown makes is not a change.
	const target = written.filter((block) => block.type !== schema.nodes.paragraph || block.childCount > 0);
	const seen: Node[] = [];
	/** The base block of each block that the caller saw. */
	const owner: number[] = [];
	const starts: number[] = [];
	const ends: number[] = [];
	base.forEach((block, index) => {
		starts.push(seen.length);
		const content = docToContent(schema.nodes.doc.create(null, block));
		const markdown = docToMarkdown(content);
		if (markdown.trim() !== "") {
			for (const node of contentToDoc(markdownToDoc(markdown, { images: true }), schema).children) {
				seen.push(node);
				owner.push(index);
			}
		}
		ends.push(seen.length);
	});
	// The caller saw an empty doc. Its text takes the place of the empty paragraphs.
	if (seen.length === 0) return target.length === 0 ? [] : [{ from: 0, to: base.length, blocks: target }];
	const changes: (BlockChange & { baseFrom: number; baseTo: number })[] = [];
	for (const change of blockChanges(seen, target)) {
		// A block of the base is one unit. A change of a part of it takes the equal blocks around it too.
		let { from, to, newFrom, newTo } = change;
		let baseFrom: number;
		let baseTo: number;
		const inside = from === to && from > 0 && from < seen.length && owner[from - 1] === owner[from];
		if (from < to || inside) {
			baseFrom = owner[from] as number;
			baseTo = (owner[Math.max(from, to - 1)] as number) + 1;
			newFrom -= from - (starts[baseFrom] as number);
			newTo += (ends[baseTo - 1] as number) - to;
			from = starts[baseFrom] as number;
			to = ends[baseTo - 1] as number;
		} else {
			// An insert goes directly after the block that the caller saw before it.
			baseFrom = from === 0 ? 0 : (owner[from - 1] as number) + 1;
			baseTo = baseFrom;
		}
		const previous = changes[changes.length - 1];
		if (previous && from < previous.to) {
			previous.to = to;
			previous.newTo = newTo;
			previous.baseTo = baseTo;
		} else {
			changes.push({ from, to, newFrom, newTo, baseFrom, baseTo });
		}
	}
	return changes.map((change) => ({
		from: change.baseFrom,
		to: change.baseTo,
		blocks: target.slice(change.newFrom, change.newTo),
	}));
}

function sameChange(a: BaseChange, b: BaseChange): boolean {
	return (
		a.from === b.from &&
		a.to === b.to &&
		a.blocks.length === b.blocks.length &&
		a.blocks.every((block, index) => block.eq(b.blocks[index] as Node))
	);
}

/** True when two changes have a block in common, or insert at the same place, or one inserts in the other. */
function overlaps(a: BaseChange, b: BaseChange): boolean {
	if (a.from === a.to && b.from === b.to) return a.from === b.from;
	return a.from < b.to && b.from < a.to;
}

export type MergeResult =
	| { doc: Node; conflicts: null }
	/** The index of each block of the base that the two sides changed, or of the block after the place of an insert. */
	| { doc: null; conflicts: number[] };

/**
 * Puts the change from `base` to `target` on `current`, which has the changes of others after `base`. A block that
 * the two sides changed in a different way is a conflict. With `markdown`, the caller read the base as Markdown and
 * wrote the target as Markdown.
 */
export function mergeDocs(base: Node, current: Node, target: Node, options: { markdown: boolean }): MergeResult {
	const schema = base.type.schema as DocSchema;
	const blocks = base.children;
	const changesTo = (next: Node): BaseChange[] =>
		blockChanges(blocks, next.children).map((change) => ({
			from: change.from,
			to: change.to,
			blocks: next.children.slice(change.newFrom, change.newTo),
		}));
	const own = options.markdown ? markdownChanges(blocks, target.children, schema) : changesTo(target);
	const others = changesTo(current);

	const conflicts = new Set<number>();
	const added: BaseChange[] = [];
	// The two lists are in order, so one pass finds each pair with a common block.
	let first = 0;
	for (const change of own) {
		while (first < others.length && (others[first] as BaseChange).to < change.from) first++;
		let done = false;
		for (let i = first; i < others.length && (others[i] as BaseChange).from <= change.to; i++) {
			const other = others[i] as BaseChange;
			if (sameChange(change, other)) done = true;
			else if (overlaps(change, other)) {
				const from = Math.max(change.from, other.from);
				const to = Math.max(from + 1, Math.min(change.to, other.to));
				for (let index = from; index < to; index++) conflicts.add(index);
			}
		}
		if (!done) added.push(change);
	}
	if (conflicts.size > 0) return { doc: null, conflicts: [...conflicts].sort((a, b) => a - b) };

	// An insert goes before a change of the block at the same place.
	const all = [...others, ...added].sort((a, b) => a.from - b.from || a.to - b.to);
	const merged: Node[] = [];
	let next = 0;
	for (const change of all) {
		merged.push(...blocks.slice(next, change.from), ...change.blocks);
		next = change.to;
	}
	merged.push(...blocks.slice(next));
	// The two sides together can remove each block. A doc has one block or more.
	return {
		doc: schema.nodes.doc.create(null, merged.length > 0 ? merged : schema.nodes.paragraph.create()),
		conflicts: null,
	};
}
