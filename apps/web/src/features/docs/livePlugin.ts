import type { DocSocketEditor } from "@asterra/contracts";
import { type PendingStep, rebaseSteps, stepsBetween } from "@asterra/contracts/doc-model";
import type { Node } from "prosemirror-model";
import { type EditorState, Plugin, PluginKey, TextSelection, type Transaction } from "prosemirror-state";
import { Mapping, type Step, Transform } from "prosemirror-transform";
import { Decoration, DecorationSet } from "prosemirror-view";
import { cursorColor } from "../drive/cursorColor.ts";

// The editor side of a live doc: the steps that the server does not have yet, and the cursors of the others. It uses an
// EditorState only, so the Node tests can run it. The connection is in live.ts.

/** A step that the server does not have yet. Its `origin` is a number that grows, so a step keeps it in each move. */
export type LocalStep = PendingStep<number>;

interface LocalSteps {
	pending: readonly LocalStep[];
	/** The number of the next step. */
	next: number;
}

const localKey = new PluginKey<LocalSteps>("liveSteps");

/** The steps that the server does not have yet, oldest first. */
export function localSteps(state: EditorState): readonly LocalStep[] {
	return localKey.getState(state)?.pending ?? [];
}

/** True for a transaction that the server caused. It must reach the document as it is. */
export function isLive(tr: Transaction): boolean {
	return tr.getMeta(localKey) !== undefined;
}

const SERVER_STEPS = "liveServerSteps";

/** The steps between the document of the server before a transaction and after it. The two have one order of steps. */
export function serverSteps(tr: Transaction): readonly Step[] {
	return (tr.getMeta(SERVER_STEPS) as readonly Step[] | undefined) ?? [];
}

/** Keeps each step of the editor until the server has it. */
export function localStepsPlugin(): Plugin {
	return new Plugin<LocalSteps>({
		key: localKey,
		state: {
			init: () => ({ pending: [], next: 1 }),
			apply(tr, value) {
				const pending = tr.getMeta(localKey) as readonly LocalStep[] | undefined;
				if (pending) return { ...value, pending };
				if (!tr.docChanged) return value;
				const added = tr.steps.map((step, index) => ({
					step,
					inverted: step.invert(tr.docs[index] as Node),
					origin: value.next + index,
				}));
				return { pending: [...value.pending, ...added], next: value.next + added.length };
			},
		},
		// The undo history must keep the place of each step that moves over the steps of others.
		historyPreserveItems: true,
	});
}

/** The document without the local steps after the step `upTo`. With 0, it is the document that the server has. */
export function docUpTo(state: EditorState, upTo: number): Node {
	const back = new Transform(state.doc);
	for (const { inverted, origin } of [...localSteps(state)].reverse()) if (origin > upTo) back.step(inverted);
	return back.doc;
}

/** The transaction for steps of others: the local steps move over them. */
export function receiveSteps(state: EditorState, steps: readonly Step[]): Transaction {
	const pending = localSteps(state);
	const tr = state.tr;
	const moved = rebaseSteps(pending, steps, tr);
	if (state.selection instanceof TextSelection) {
		// Text that a different person types at the cursor goes after the cursor.
		const { anchor, head } = state.selection;
		const at = (pos: number) => tr.doc.resolve(tr.mapping.map(pos, -1));
		tr.setSelection(TextSelection.between(at(anchor), at(head)));
	}
	// The history does not take back the steps of others. `rebased` tells it how many of its steps moved.
	return tr
		.setMeta(localKey, moved)
		.setMeta(SERVER_STEPS, steps)
		.setMeta("rebased", pending.length)
		.setMeta("addToHistory", false);
}

/**
 * The text of the local steps that is not in the doc after `tr`, a transaction of `receiveSteps`. Such text was in a
 * part that a different person replaced or deleted. Text that this person deleted again does not count.
 */
export function removedText(state: EditorState, tr: Transaction): string {
	const maps = new Mapping(localSteps(state).map(({ step }) => step.getMap()));
	const removed: { from: number; to: number }[] = [];
	for (const [index, map] of maps.maps.entries()) {
		const later = maps.slice(index + 1);
		map.forEach((_oldFrom, _oldTo, newFrom, newTo) => {
			const from = later.map(newFrom, 1);
			const to = later.map(newTo, -1);
			// A step that has its place comes back in `tr`, and its text with it.
			if (from < to && tr.mapping.map(from, 1) >= tr.mapping.map(to, -1)) removed.push({ from, to });
		});
	}
	removed.sort((a, b) => a.from - b.from);
	let text = "";
	let end = 0;
	for (const { from, to } of removed) {
		if (to <= end) continue;
		const separator = text !== "" && from > end ? "\n" : "";
		text += separator + state.doc.textBetween(Math.max(from, end), to, "\n", "\n");
		end = to;
	}
	return text.trim();
}

/** The transaction after the server took the local steps up to the step `upTo`. */
export function confirmSteps(state: EditorState, upTo: number): Transaction {
	const pending = localSteps(state);
	const confirmed = pending.filter((entry) => entry.origin <= upTo).map(({ step }) => step);
	return state.tr
		.setMeta(
			localKey,
			pending.filter((entry) => entry.origin > upTo),
		)
		.setMeta(SERVER_STEPS, confirmed);
}

/**
 * The transaction that makes the local steps few and small again. For example, a mark on a very long selection has one
 * step for each text, and two pastes over the same text have the text of both. Null when the steps are in the limits.
 */
export function shortenSteps(state: EditorState, max: number, maxChars: number): Transaction | null {
	const pending = localSteps(state);
	if (pending.length <= max && JSON.stringify(pending.map(({ step }) => step)).length <= maxChars) return null;
	const base = docUpTo(state, 0);
	let steps = stepsBetween(base, state.doc);
	if (steps.length > max) {
		const { content } = state.doc;
		const start = base.content.findDiffStart(content) ?? 0;
		const end = base.content.findDiffEnd(content) ?? { a: base.content.size, b: content.size };
		const overlap = Math.max(0, start - Math.min(end.a, end.b));
		steps = new Transform(base).replace(start, end.a + overlap, state.doc.slice(start, end.b + overlap)).steps;
	}
	const last = pending[pending.length - 1]?.origin ?? 0;
	const tr = new Transform(base);
	const short = steps.map((step) => {
		const inverted = step.invert(tr.doc);
		tr.step(step);
		return { step, inverted, origin: last };
	});
	return tr.doc.eq(state.doc) ? state.tr.setMeta(localKey, short) : null;
}

// --- The cursors of the others --------------------------------------------------------------------

/** The selection of a different editor. */
export interface RemoteCursor {
	name: string;
	/** The number of its color (`cursorColor`). */
	color: number;
	anchor: number;
	head: number;
}

type Cursors = ReadonlyMap<string, RemoteCursor>;
const cursorsKey = new PluginKey<Cursors>("liveCursors");

/** The cursors of the others, by client id. */
export function remoteCursors(state: EditorState): Cursors {
	return cursorsKey.getState(state) ?? new Map();
}

/** The transaction that sets the cursor of a client. The place is in the document that the server has. */
export function setCursor(
	state: EditorState,
	editor: DocSocketEditor,
	place: { anchor: number; head: number },
): Transaction | null {
	const size = docUpTo(state, 0).content.size;
	if (place.anchor > size || place.head > size) return null;
	const at = (pos: number) => localSteps(state).reduce((next, { step }) => step.getMap().map(next), pos);
	const cursor = {
		name: editor.display_name,
		color: cursorColor(editor.principal_id),
		anchor: at(place.anchor),
		head: at(place.head),
	};
	return state.tr.setMeta(cursorsKey, new Map(remoteCursors(state)).set(editor.client_id, cursor));
}

/** The transaction that removes the cursor of each client that is not in `clients`. Null when each one is. */
export function keepCursors(state: EditorState, clients: ReadonlySet<string>): Transaction | null {
	const cursors = remoteCursors(state);
	const kept = new Map([...cursors].filter(([client]) => clients.has(client)));
	return kept.size === cursors.size ? null : state.tr.setMeta(cursorsKey, kept);
}

function cursorDom(cursor: RemoteCursor): HTMLElement {
	const caret = document.createElement("span");
	caret.className = `doc-cursor live-color-${cursor.color}`;
	// The list in the header names the editors. A screen reader must not read a name in the text.
	caret.setAttribute("aria-hidden", "true");
	const name = document.createElement("span");
	name.className = "doc-cursor-name";
	name.textContent = cursor.name;
	caret.append(name);
	return caret;
}

/** Shows the cursors of the others. A cursor follows the text around it. */
export function cursorsPlugin(): Plugin {
	return new Plugin<Cursors>({
		key: cursorsKey,
		state: {
			init: () => new Map(),
			apply(tr, value) {
				const next = tr.getMeta(cursorsKey) as Cursors | undefined;
				if (next) return next;
				if (!tr.docChanged || value.size === 0) return value;
				const moved = new Map<string, RemoteCursor>();
				for (const [client, cursor] of value) {
					// The person types after its cursor moved, so new text at the place goes before the cursor.
					const [anchor, head] = [tr.mapping.map(cursor.anchor, 1), tr.mapping.map(cursor.head, 1)];
					moved.set(client, { ...cursor, anchor, head });
				}
				return moved;
			},
		},
		props: {
			decorations(state) {
				const cursors = remoteCursors(state);
				if (cursors.size === 0) return null;
				const decorations: Decoration[] = [];
				for (const [client, cursor] of cursors) {
					const { anchor, head, name, color } = cursor;
					if (anchor !== head) {
						const attrs = { class: `doc-selection live-color-${color}` };
						decorations.push(Decoration.inline(Math.min(anchor, head), Math.max(anchor, head), attrs));
					}
					decorations.push(
						Decoration.widget(head, () => cursorDom(cursor), { key: `${client}/${color}/${name}`, side: 10 }),
					);
				}
				return DecorationSet.create(state.doc, decorations);
			},
		},
	});
}
