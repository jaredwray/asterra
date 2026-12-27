import { exactDoc, isExact, isImageId, safeImageAttrs } from "@asterra/contracts/doc-model";
import { closeHistory, isHistoryTransaction } from "prosemirror-history";
import { Fragment, type Node } from "prosemirror-model";
import {
	type Command,
	type EditorState,
	NodeSelection,
	Plugin,
	PluginKey,
	Selection,
	TextSelection,
	type Transaction,
} from "prosemirror-state";
import { insertPoint } from "prosemirror-transform";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { fitWidth } from "./imageModel.ts";
import type { ImageJob, ImageSource } from "./images.ts";
import { isLive } from "./livePlugin.ts";
import { type ImageAttrs, imageAttrs, pastedSource, schema } from "./schema.ts";

// The commands for the images of a doc. Each one works on an EditorState only, so the Node tests can
// run them without a DOM.

const { nodes } = schema;

export interface SelectedImage {
	pos: number;
	node: Node;
	attrs: ImageAttrs;
}

/** The image that is selected as a node, or null. The image toolbar shows for it. */
export function selectedImage(state: EditorState): SelectedImage | null {
	const { selection } = state;
	if (!(selection instanceof NodeSelection) || selection.node.type !== nodes.image) return null;
	return { pos: selection.from, node: selection.node, attrs: imageAttrs(selection.node) };
}

/** Changes attributes of the selected image, each one in its limits. The image stays selected. */
export function setImageAttrs(patch: Partial<ImageAttrs>): Command {
	return (state, dispatch) => {
		const image = selectedImage(state);
		if (!image) return false;
		if (dispatch) {
			const attrs = safeImageAttrs({ ...image.node.attrs, ...patch });
			const tr = state.tr.setNodeMarkup(image.pos, null, { ...attrs });
			// Each change of the toolbar is one step of Undo, also when two changes come fast.
			dispatch(closeHistory(tr.setSelection(NodeSelection.create(tr.doc, image.pos))));
		}
		return true;
	};
}

/** Removes the selected image. */
export const removeImage: Command = (state, dispatch) => {
	if (!selectedImage(state)) return false;
	if (dispatch) dispatch(state.tr.deleteSelection().scrollIntoView());
	return true;
};

// --- Images that upload ----------------------------------------------------------------------------
//
// An image goes into the document when its upload ends. Until then, the editor shows it as a decoration at a position:
// a waiting image. Thus the document has only images that the doc holds, and it is always the document of its content.

/** An image that uploads, and the position that it gets. */
export interface WaitingImage {
	/** The key of its job in the image store. */
	key: string;
	pos: number;
	attrs: ImageAttrs;
}

interface WaitingChange {
	add?: readonly WaitingImage[];
	remove?: readonly string[];
	/** The transaction puts this image in the document at its position. */
	insert?: string;
	/** The image left the code block between `from` and `to`. The other images of that block go to it at `at`. */
	leaves?: { from: number; to: number; at: number };
}

const waitingKey = new PluginKey<readonly WaitingImage[]>("waitingImages");

/** The images that upload, in the order of the text. */
export function waitingImages(state: EditorState): readonly WaitingImage[] {
	return waitingKey.getState(state) ?? [];
}

/** The positions of the waiting images after a transaction. */
function nextWaiting(tr: Transaction, before: readonly WaitingImage[]): readonly WaitingImage[] {
	const change = tr.getMeta(waitingKey) as WaitingChange | undefined;
	if (!change && (!tr.docChanged || before.length === 0)) return before;
	const inserted = change?.insert === undefined ? -1 : before.findIndex((image) => image.key === change.insert);
	const next: WaitingImage[] = [];
	before.forEach((image, index) => {
		if (index === inserted || change?.remove?.includes(image.key)) return;
		const leaves = change?.leaves;
		if (leaves && image.pos >= leaves.from && image.pos <= leaves.to) {
			next.push({ ...image, pos: index > inserted ? leaves.at + 1 : leaves.at });
			return;
		}
		// Text that a person types at the position goes after the image. Two images at one position keep their order.
		const { pos, deletedAcross } = tr.mapping.mapResult(image.pos, inserted >= 0 && index > inserted ? 1 : -1);
		// The text around the image is gone, so the image has no place.
		if (!deletedAcross) next.push({ ...image, pos });
	});
	return change?.add ? [...next, ...change.add].sort((a, b) => a.pos - b.pos) : next;
}

/** The state of the waiting images, with the decorations that `draw` makes. */
export function waitingImagesPlugin(
	draw: (image: WaitingImage) => (view: EditorView) => HTMLElement,
	destroy?: (dom: globalThis.Node) => void,
): Plugin {
	return new Plugin<readonly WaitingImage[]>({
		key: waitingKey,
		state: { init: () => [], apply: nextWaiting },
		props: {
			decorations(state) {
				const images = waitingImages(state);
				if (images.length === 0) return null;
				return DecorationSet.create(
					state.doc,
					images.map((image, index) =>
						// The cursor is after the image. The side keeps the order of two images at one position.
						Decoration.widget(image.pos, draw(image), {
							key: image.key,
							side: index - images.length,
							...(destroy ? { destroy } : {}),
						}),
					),
				);
			},
		},
	});
}

/**
 * Removes the waiting image directly before the cursor, as Backspace removes an image of the document. The key must
 * come before the base keymap: at the start of a block, that keymap joins the block with the one before it.
 */
export const removeWaitingImage: Command = (state, dispatch) => {
	const { selection } = state;
	const image = waitingImages(state).findLast(({ pos }) => selection.empty && pos === selection.from);
	if (!image) return false;
	dispatch?.(state.tr.setMeta(waitingKey, { remove: [image.key] } satisfies WaitingChange));
	return true;
};

/**
 * The position in a block of text for an image at `position`. Between blocks, the image gets a paragraph of its own. A
 * code block holds text only, so there the paragraph goes below the block.
 */
function imagePlace(tr: Transaction, position: number): number {
	let pos = Math.max(0, Math.min(position, tr.doc.content.size));
	let $pos = tr.doc.resolve(pos);
	if ($pos.parent.type.spec.code) {
		pos = $pos.after();
		$pos = tr.doc.resolve(pos);
	}
	if ($pos.parent.inlineContent) return pos;
	// The nearest place that can hold a paragraph, or the end of the document.
	const at = insertPoint(tr.doc, pos, nodes.paragraph) ?? tr.doc.content.size;
	tr.insert(at, nodes.paragraph.create());
	return at + 1;
}

/** Adds to `tr` a waiting image at `position` for each key, and puts the cursor after them. */
export function addWaitingImages(tr: Transaction, position: number, keys: readonly string[]): Transaction {
	if (keys.length === 0) return tr;
	const pos = imagePlace(tr, position);
	const add = keys.map((key) => ({ key, pos, attrs: safeImageAttrs({}) }));
	tr.setSelection(TextSelection.create(tr.doc, pos));
	return tr.setMeta(waitingKey, { add } satisfies WaitingChange).scrollIntoView();
}

/** The blocks of `after` that are not in `before`, with their positions. An edit keeps the other blocks as they are. */
function changedBlocks(before: Node, after: Node): { node: Node; pos: number; index: number }[] {
	const known = new Set(before.children);
	const changed: { node: Node; pos: number; index: number }[] = [];
	after.forEach((node, pos, index) => {
		if (!known.has(node)) changed.push({ node, pos, index });
	});
	return changed;
}

interface ImageStore {
	holds: (id: string) => boolean;
	start: (source: ImageSource) => Pick<ImageJob, "key">;
	readonly target: { spaceId: string; itemId: string };
}

/**
 * The transaction that the editor applies in the place of `tr`: the same change with exact values only. A paste or a
 * drop can bring an image that the doc does not hold, a link that is not safe, or a wrong attribute. Such an image
 * leaves the text and becomes a waiting image. The steps of the result never have these values, so they never leave
 * this editor. Most transactions stay as they are.
 */
export function exactTransaction(state: EditorState, tr: Transaction, store: ImageStore): Transaction {
	// The steps of an undo and a redo are from this document, and the history needs them as they are. The steps of the
	// server must reach the document as they are.
	if (!tr.docChanged || isHistoryTransaction(tr) || isLive(tr)) return tr;
	const wrong = changedBlocks(state.doc, tr.doc).filter(({ node }) => !isExact(node));
	if (wrong.length === 0) return tr;

	const add: WaitingImage[] = [];
	const removed: number[] = [];
	const blocks = [...tr.doc.children];
	for (const { node, pos, index } of wrong) {
		node.descendants((child, offset) => {
			if (child.type !== nodes.image || isImageId(child.attrs.id)) return;
			const at = pos + 1 + offset;
			const source = pastedSource(child.attrs.id);
			if (source?.kind === "doc" && store.holds(source.imageId)) {
				// The doc holds it: a copy in this doc. The node gets its id below.
				return;
			}
			if (source) add.push({ key: store.start(source).key, pos: at - removed.length, attrs: imageAttrs(child) });
			removed.push(at);
		});
		blocks[index] = exactDoc(nodes.doc.create(null, withHeldImages(node, store))).child(0);
	}
	const doc = nodes.doc.create(null, blocks);

	const next = state.tr;
	const start = state.doc.content.findDiffStart(doc.content);
	const end = state.doc.content.findDiffEnd(doc.content);
	if (start !== null && end !== null) {
		const overlap = Math.max(0, start - Math.min(end.a, end.b));
		next.replace(start, end.a + overlap, doc.slice(start, end.b + overlap));
		if (!next.doc.eq(doc)) next.replaceWith(0, next.doc.content.size, doc.content);
	}
	const head = tr.selection.head - removed.filter((pos) => pos < tr.selection.head).length;
	next.setSelection(Selection.near(next.doc.resolve(Math.min(head, next.doc.content.size)), -1));
	for (const key of ["paste", "uiEvent", "addToHistory"]) {
		const value: unknown = tr.getMeta(key);
		if (value !== undefined) next.setMeta(key, value);
	}
	if (add.length > 0) next.setMeta(waitingKey, { add } satisfies WaitingChange);
	return tr.scrolledIntoView ? next.scrollIntoView() : next;
}

/** The node with the id of each pasted image that the doc holds. */
function withHeldImages(node: Node, store: Pick<ImageStore, "holds">): Node {
	if (node.type === nodes.image) {
		const source = pastedSource(node.attrs.id);
		if (source?.kind !== "doc" || !store.holds(source.imageId)) return node;
		return nodes.image.create({ ...node.attrs, id: source.imageId }, null, node.marks);
	}
	if (node.isLeaf) return node;
	return node.copy(Fragment.from(node.children.map((child) => withHeldImages(child, store))));
}

/**
 * Takes each new image that the store does not hold out of the document, and starts a copy of it. An undo can bring
 * back an image that the server deleted after 24 hours. The server also answers with an image that a second tab added.
 * Returns the transaction, or null.
 */
export function waitForUnheldImages(before: EditorState, state: EditorState, store: ImageStore): Transaction | null {
	const found: { pos: number; attrs: ImageAttrs }[] = [];
	for (const { node, pos } of changedBlocks(before.doc, state.doc)) {
		node.descendants((child, offset) => {
			if (child.type === nodes.image && !store.holds(child.attrs.id)) {
				found.push({ pos: pos + 1 + offset, attrs: imageAttrs(child) });
			}
		});
	}
	if (found.length === 0) return null;
	const { spaceId, itemId } = store.target;
	const add = found.map(({ pos, attrs }, index) => ({
		key: store.start({ kind: "doc", spaceId, itemId, imageId: attrs.id }).key,
		pos: pos - index,
		attrs,
	}));
	const tr = state.tr;
	for (const { pos } of [...found].reverse()) tr.delete(pos, pos + 1);
	return tr.setMeta(waitingKey, { add } satisfies WaitingChange);
}

/**
 * The transaction for one waiting image whose job ended, or null when no job ended. The image goes into the document as
 * one step of Undo. The image of a failed job goes away, with the message for the person.
 */
export function settleImage(
	state: EditorState,
	jobOf: (key: string) => ImageJob | undefined,
	available: number,
): { tr: Transaction; error: string | null } | null {
	for (const { key, pos, attrs } of waitingImages(state)) {
		const job = jobOf(key);
		if (job?.status === "running") continue;
		if (job?.status !== "done" || !job.image) {
			const tr = state.tr.setMeta(waitingKey, { remove: [key] } satisfies WaitingChange);
			return { tr, error: job?.error ?? null };
		}
		const tr = state.tr;
		const width = attrs.width ?? fitWidth(job.image, attrs.crop, available);
		const node = nodes.image.create({ ...safeImageAttrs({ ...attrs, id: job.image.id, width }) });
		// The block can be a code block now.
		const $pos = tr.doc.resolve(pos);
		const at = imagePlace(tr, pos);
		const leaves = $pos.parent.type.spec.code ? { leaves: { from: $pos.start(), to: $pos.end(), at } } : {};
		tr.insert(at, node).setMeta(waitingKey, { insert: key, ...leaves } satisfies WaitingChange);
		return { tr: closeHistory(tr), error: null };
	}
	return null;
}
