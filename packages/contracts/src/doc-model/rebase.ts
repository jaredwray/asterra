import type { Node } from "prosemirror-model";
import { type Mapping, Step, Transform } from "prosemirror-transform";

// The move of steps over the steps of others. It is the algorithm of `prosemirror-collab`. The `DocumentDO` and the
// editor of the web app call the same function, because the two must get the same doc from the same steps.

/** A step that is not in the order of the server yet, with the step that takes it back. */
export interface PendingStep<Origin = unknown> {
	step: Step;
	inverted: Step;
	/** What made the step. The editor groups the steps of one change with it. */
	origin: Origin;
}

/** The types of the package leave this method out, and `prosemirror-collab` uses it. The undo history reads the mirrors. */
type MirrorMapping = Mapping & { setMirror(from: number, to: number): void };

/**
 * Adds a step to a transform. Returns false when the step does not apply. A step can throw for that too: for example,
 * an image cannot go into a paragraph that a different person made a code block.
 */
function addStep(tr: Transform, step: Step): boolean {
	try {
		return !tr.maybeStep(step).failed;
	} catch (error) {
		if (error instanceof RangeError) return false;
		throw error;
	}
}

/**
 * Takes the pending steps back, applies the steps of others, and applies the pending steps again on the result. A step
 * whose place is gone is not in the answer. `tr` starts at the document after the pending steps.
 */
export function rebaseSteps<Origin>(
	pending: readonly PendingStep<Origin>[],
	over: readonly Step[],
	tr: Transform,
): PendingStep<Origin>[] {
	const start = tr.steps.length;
	for (let i = pending.length - 1; i >= 0; i--) tr.step((pending[i] as PendingStep<Origin>).inverted);
	for (const step of over) tr.step(step);
	const moved: PendingStep<Origin>[] = [];
	for (const [index, { step, origin }] of pending.entries()) {
		// The step that takes this one back is at `mirror`. The map starts after it.
		const mirror = start + pending.length - 1 - index;
		const mapped = step.map(tr.mapping.slice(mirror + 1));
		if (!mapped || !addStep(tr, mapped)) continue;
		// Text in the range of this step comes back with it, so a later step finds its place in that text.
		(tr.mapping as MirrorMapping).setMirror(mirror, tr.steps.length - 1);
		moved.push({ step: mapped, inverted: mapped.invert(tr.docs[tr.docs.length - 1] as Node), origin });
	}
	return moved;
}

/**
 * Moves a batch that a client made on the document `doc` over newer batches, one batch at a time, as each editor does.
 * Throws when a step does not apply to `doc`.
 */
export function rebaseBatch(doc: Node, steps: readonly Step[], newer: readonly (readonly Step[])[]): Step[] {
	const own = new Transform(doc);
	let pending: PendingStep<null>[] = steps.map((step) => {
		const inverted = step.invert(own.doc);
		own.step(step);
		return { step, inverted, origin: null };
	});
	let current = own.doc;
	for (const batch of newer) {
		const tr = new Transform(current);
		pending = rebaseSteps(pending, batch, tr);
		current = tr.doc;
	}
	return pending.map(({ step }) => step);
}

/** The types of the steps that the editor makes. `markSet` is the undo of a change of marks. A client can send only these. */
const CLIENT_STEPS: readonly unknown[] = ["replace", "replaceAround", "addMark", "removeMark", "markSet"];

/** The step of its JSON from a client, or null when it is not a step that the editor makes. */
export function clientStep(doc: Node, json: Readonly<Record<string, unknown>>): Step | null {
	if (!CLIENT_STEPS.includes(json.stepType)) return null;
	try {
		return Step.fromJSON(doc.type.schema, json);
	} catch {
		return null;
	}
}

/** The step of its JSON from the server. */
export function stepOf(doc: Node, json: unknown): Step {
	return Step.fromJSON(doc.type.schema, json);
}
