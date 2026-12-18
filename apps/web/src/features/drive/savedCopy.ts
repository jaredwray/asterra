import type { DriveItem } from "@asterra/contracts";
import { markSaved, NotSaved, savedAt } from "../../offline/saved.ts";

// A doc or a sheet from the saved data of offline mode is read-only (`apps/client/README.md` › The saved data). An
// editor that is open when the network stops does not change: it never takes a saved answer.

/** A saved answer of `docs.get` or `sheets.get`, with the role of a viewer. An answer of the server has no change. */
export function asSavedCopy<T extends { item: DriveItem }>(answer: T): T {
	const at = savedAt(answer);
	if (at === null) return answer;
	return markSaved({ ...answer, item: { ...answer.item, role: "viewer" } }, at);
}

/**
 * Decides what a read of one doc or sheet gives. Before the first answer of the server, a saved answer gives a
 * read-only copy. After an answer of the server, a saved answer is a network failure: an editor that opened from
 * the server keeps its text. `onSaved` gets the time of the saved copy, or null for an answer of the server.
 */
export function createCopyGate(onSaved: (at: number | null) => void = () => {}) {
	let live = false;
	return {
		take<T extends { item: DriveItem }>(answer: T): T {
			const at = savedAt(answer);
			if (at === null) {
				live = true;
				onSaved(null);
				return answer;
			}
			if (live) throw new NotSaved();
			onSaved(at);
			return asSavedCopy(answer);
		},
	};
}
