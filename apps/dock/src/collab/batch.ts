import { DOC_LIMITS, DocContent, type DocSocketRefusal } from "@asterra/contracts";
import { checkDoc, contentToDoc, docSchema, docToContent, EMPTY_DOC, type stepOf } from "@asterra/contracts/doc-model";
import type { Doc } from "./log.ts";

// The checks of a batch of a client. A step is hostile input: it can put each JSON value into the document. The checks
// read only the blocks that the batch changed, so a batch in a long doc costs little.

export type Step = ReturnType<typeof stepOf>;

/** Why the object does not take a batch. */
export interface BatchRefusal {
	code: DocSocketRefusal;
	message: string;
}

export function invalid(message: string): BatchRefusal {
	return { code: "invalid", message };
}

/** The JSON of a doc with no block: the bytes around the blocks. */
const FRAME_BYTES = JSON.stringify({ ...EMPTY_DOC, content: [] }).length;

/** What the object knows about a block. A block never changes: a step makes a new one. */
interface BlockFacts {
	/** The bytes of its JSON, as UTF-8. */
	bytes: number;
	images: readonly string[];
}

const facts = new WeakMap<Doc, BlockFacts>();

function factsOf(block: Doc): BlockFacts {
	const known = facts.get(block);
	if (known) return known;
	const json = JSON.stringify(docToContent(docSchema.nodes.doc.create(null, block)));
	const images: string[] = [];
	block.descendants((node) => {
		if (node.type.name === "image") images.push(node.attrs.id as string);
	});
	const found = { bytes: new TextEncoder().encode(json).byteLength - FRAME_BYTES, images };
	facts.set(block, found);
	return found;
}

/** The bytes of the JSON of a doc, without the JSON. */
export function docBytes(doc: Doc): number {
	return doc.children.reduce((sum, block) => sum + factsOf(block).bytes, FRAME_BYTES + doc.childCount - 1);
}

/** The id of each image that a doc uses, one time each. */
export function docImages(doc: Doc): Set<string> {
	return new Set(doc.children.flatMap((block) => factsOf(block).images));
}

/** The blocks of `after` that are not in `before` at the start or at the end. */
function changedBlocks(before: Doc, after: Doc): Doc[] {
	const old = before.children;
	const blocks = after.children;
	let start = 0;
	while (start < old.length && start < blocks.length && old[start] === blocks[start]) start++;
	let end = blocks.length;
	let oldEnd = old.length;
	while (end > start && oldEnd > start && old[oldEnd - 1] === blocks[end - 1]) {
		end--;
		oldEnd--;
	}
	return blocks.slice(start, end);
}

/** True when two documents are equal. A mark on a line break or on an image shows nothing, so it does not count. */
function sameDoc(a: Doc, b: Doc): boolean {
	if (a.isText) return a.eq(b);
	if (!a.hasMarkup(b.type, b.attrs, a.marks) || a.childCount !== b.childCount) return false;
	return a.children.every((child, index) => sameDoc(child, b.child(index)));
}

/**
 * The refusal for the doc after a batch, or null. The doc must have the form that its content gives back, because the
 * object reads it from its content after a sleep: each position must then be the same.
 */
export function checkBatch(before: Doc, after: Doc, holds: (image: string) => boolean): BatchRefusal | null {
	const blocks = changedBlocks(before, after);
	if (blocks.length > 0) {
		try {
			const part = docSchema.nodes.doc.create(null, blocks);
			part.check();
			const content = docToContent(part);
			if (!DocContent.safeParse(content).success) return invalid("The change has a value that a doc cannot hold.");
			const deep = checkDoc(content);
			if (deep) return invalid(deep);
			if (!sameDoc(part, contentToDoc(content))) return invalid("The change is not in the exact form of a doc.");
			let image: string | null = null;
			part.descendants((node) => {
				if (node.type.name !== "image") return;
				if (node.attrs.width === null) image ??= "An image of the change has no width.";
				else if (!holds(node.attrs.id as string)) image ??= `The doc does not hold the image ${node.attrs.id}.`;
			});
			if (image) return invalid(image);
		} catch (error) {
			// The check of the schema throws, and thousands of blocks in blocks are more than the stack can hold.
			if (error instanceof RangeError) return invalid("The change is not a valid doc.");
			throw error;
		}
	}
	return docBytes(after) > DOC_LIMITS.contentBytes
		? { code: "payload_too_large", message: `The content of a doc can be at most ${DOC_LIMITS.contentBytes} bytes.` }
		: null;
}
