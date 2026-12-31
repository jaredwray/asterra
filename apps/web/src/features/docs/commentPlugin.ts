import { type DocPlace, mapPlace, quoteAt, suggestText } from "@asterra/contracts/doc-model";
import type { Node } from "prosemirror-model";
import { type EditorState, Plugin, PluginKey, TextSelection, type Transaction } from "prosemirror-state";
import type { Step } from "prosemirror-transform";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { localSteps, serverSteps } from "./livePlugin.ts";

// The places of the comment threads in the editor. The object of the doc moves the same places over the same steps, so
// this plugin keeps them in the document that the server has: only the steps of the server move them. For the page, each
// place then moves over the steps that the server does not have yet. It uses an EditorState only, so the Node tests can
// run it.

/** The change that an open thread suggests. */
export interface SuggestedChange {
	/** The text that it replaces. */
	quote: string;
	replace: string;
}

export interface CommentMarks {
	/** The place of each thread in the document of the server. Null when the text is not in it. */
	places: ReadonlyMap<string, DocPlace | null>;
	/** The threads that the text shows: the open threads. */
	shown: ReadonlySet<string>;
	/** The open suggestions, by thread. */
	suggestions: ReadonlyMap<string, SuggestedChange>;
	/** The thread that the person reads. The text shows it also when it is resolved. */
	active: string | null;
	/** The text of a new comment, in the document of this editor. */
	draft: DocPlace | null;
}

const EMPTY: CommentMarks = { places: new Map(), shown: new Set(), suggestions: new Map(), active: null, draft: null };
const marksKey = new PluginKey<CommentMarks>("comments");

/** The places after some steps of the server. */
export function movePlaces(places: CommentMarks["places"], steps: readonly Step[]): CommentMarks["places"] {
	const maps = steps.map((step) => step.getMap());
	return new Map([...places].map(([id, place]) => [id, maps.reduce((at, map) => at && mapPlace(at, map), place)]));
}

function marks(state: EditorState): CommentMarks {
	return marksKey.getState(state) ?? EMPTY;
}

/** The transaction that changes some of the marks. */
export function setMarks(state: EditorState, change: Partial<CommentMarks>): Transaction {
	return state.tr.setMeta(marksKey, change).setMeta("addToHistory", false);
}

export function commentDraft(state: EditorState): DocPlace | null {
	return marks(state).draft;
}

/** The place of a thread in the document of this editor, or null. */
export function placeOf(state: EditorState, threadId: string): DocPlace | null {
	const maps = localSteps(state).map(({ step }) => step.getMap());
	return maps.reduce((place, map) => place && mapPlace(place, map), marks(state).places.get(threadId) ?? null);
}

/** The place of a suggestion when its text in the document of this editor is still the text to replace, or null. */
function changePlace(state: EditorState, threadId: string, { quote }: SuggestedChange): DocPlace | null {
	const place = placeOf(state, threadId);
	return place && suggestText(state.doc, place) === quote ? place : null;
}

/** The open suggestions that nobody can accept, because the text changed or is gone. */
export function staleSuggestions(state: EditorState): string[] {
	const { suggestions } = marks(state);
	return [...suggestions].flatMap(([id, change]) => (changePlace(state, id, change) ? [] : [id]));
}

/** The new text of a suggestion, after the old text. It is not in the document. */
function newText(text: string): HTMLElement {
	const node = document.createElement("ins");
	node.className = "doc-suggestion";
	node.textContent = text;
	return node;
}

/** The thread at a position. The shortest text wins, because a longer one has other positions to click. */
export function threadAt(state: EditorState, pos: number): string | null {
	const { shown, active } = marks(state);
	let best: { id: string; size: number } | null = null;
	for (const id of new Set([...shown, ...(active === null ? [] : [active])])) {
		const place = placeOf(state, id);
		if (!place || pos < place.from || pos > place.to) continue;
		const size = place.to - place.from;
		if (!best || size < best.size) best = { id, size };
	}
	return best?.id ?? null;
}

/** The selection as the text of a new comment, or null when it has no text and no image. */
export function selectedPlace(state: EditorState): DocPlace | null {
	const { from, to } = state.selection;
	return from < to && quoteAt(state.doc, { from, to }).trim() !== "" ? { from, to } : null;
}

/** The words of each block with text, in the order of the doc. */
function wordsOf(doc: Node): DocPlace[][] {
	const blocks: DocPlace[][] = [];
	doc.descendants((node, pos) => {
		if (!node.isTextblock) return true;
		// An image in a line has one position, so each character is at its position.
		const text = node.textBetween(0, node.content.size, undefined, "\ufffc");
		const words = [...text.matchAll(/\S+/g)].map(({ 0: word, index }) => ({
			from: pos + 1 + index,
			to: pos + 1 + index + word.length,
		}));
		if (words.length > 0) blocks.push(words);
		return false;
	});
	return blocks;
}

/**
 * The next selection for a key in a doc that the person cannot change, or null for a different key. A text that is
 * read-only has no cursor, so the keys select: Up and Down a block, Left and Right a word, and with Shift they move the end
 * of the selection by a word.
 */
export function selectByKey(state: EditorState, key: string, shift: boolean): DocPlace | null {
	const { from, to } = state.selection;
	const blocks = wordsOf(state.doc);
	const words = blocks.flat();
	const lines = blocks.map((block) => ({ from: block[0]?.from ?? 0, to: block.at(-1)?.to ?? 0 }));
	const none = from === to;
	if (shift) {
		if (key !== "ArrowRight" && key !== "ArrowLeft") return null;
		const end = key === "ArrowRight" ? words.find((word) => word.to > to) : words.findLast((word) => word.to < to);
		if (!end || end.to <= from) return { from, to };
		return { from: none ? Math.max(from, end.from) : from, to: end.to };
	}
	const isWord = words.some((word) => word.from === from && word.to === to);
	switch (key) {
		case "ArrowDown":
			return lines.find((line) => (none ? line.to > from : line.from > from)) ?? { from, to };
		case "ArrowUp":
			return lines.findLast((line) => line.from < from) ?? { from, to };
		case "ArrowRight":
			return words.find((word) => (isWord ? word.from > from : word.to > from)) ?? { from, to };
		case "ArrowLeft":
			return words.findLast((word) => word.from < from) ?? { from, to };
		default:
			return null;
	}
}

/** Selects a place in a doc that is read-only. The editor reads its selection from the browser there. */
function select(view: EditorView, { from, to }: DocPlace): void {
	const start = view.domAtPos(from, 1);
	const end = view.domAtPos(to, -1);
	view.dom.ownerDocument.getSelection()?.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
	view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)).scrollIntoView());
}

export function commentsPlugin(
	onPick: (threadId: string) => void = () => {},
	onStale: (threadIds: readonly string[]) => void = () => {},
): Plugin {
	return new Plugin<CommentMarks>({
		key: marksKey,
		state: {
			init: () => EMPTY,
			apply(tr, value) {
				let next = value;
				const steps = serverSteps(tr);
				if (steps.length > 0 && next.places.size > 0) next = { ...next, places: movePlaces(next.places, steps) };
				if (tr.docChanged && next.draft) next = { ...next, draft: mapPlace(next.draft, tr.mapping) };
				const change = tr.getMeta(marksKey) as Partial<CommentMarks> | undefined;
				return change ? { ...next, ...change } : next;
			},
		},
		view() {
			let last = "";
			return {
				update({ state }) {
					const stale = staleSuggestions(state);
					if (stale.join() === last) return;
					last = stale.join();
					onStale(stale);
				},
			};
		},
		props: {
			decorations(state) {
				const { shown, active, draft, places, suggestions } = marks(state);
				const decorations: Decoration[] = [];
				const mark = ({ from, to }: DocPlace, className: string, nodeName = "mark") =>
					decorations.push(Decoration.inline(from, to, { nodeName, class: className }));
				for (const id of places.keys()) {
					if (id !== active && !shown.has(id)) continue;
					const place = placeOf(state, id);
					if (!place) continue;
					const className = id === active ? "doc-comment doc-comment-active" : "doc-comment";
					const change = suggestions.get(id);
					if (!change || !changePlace(state, id, change)) {
						mark(place, className);
						continue;
					}
					mark(place, `${className} doc-suggestion`, "del");
					if (change.replace === "") continue;
					// The cursor at the end of the old text stays before the new text.
					const key = `${id}/${change.replace}`;
					decorations.push(Decoration.widget(place.to, () => newText(change.replace), { key, side: 1 }));
				}
				if (draft) mark(draft, "doc-comment doc-comment-active");
				return decorations.length === 0 ? null : DecorationSet.create(state.doc, decorations);
			},
			handleDOMEvents: {
				keydown(view, event) {
					if (view.editable || event.ctrlKey || event.metaKey || event.altKey) return false;
					const next = selectByKey(view.state, event.key, event.shiftKey);
					if (next === null) return false;
					event.preventDefault();
					if (next.from < next.to) select(view, next);
					return true;
				},
			},
			handleClick(view, pos) {
				const id = threadAt(view.state, pos);
				if (id !== null) onPick(id);
				// The click also puts the cursor in the text.
				return false;
			},
		},
	});
}
