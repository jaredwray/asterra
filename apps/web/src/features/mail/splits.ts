import type { InboxSplit, Label } from "@asterra/contracts";
import { labelChipName } from "./views.ts";

/** The split that the inbox shows: the chosen one while the mailbox has it, else the first. Null with no split. */
export function activeSplitId(splits: readonly InboxSplit[], chosen: string | null): string | null {
	if (chosen !== null && splits.some((split) => split.id === chosen)) return chosen;
	return splits[0]?.id ?? null;
}

/** The split `step` places after `current` (or before it, for a negative step). The row wraps at each end. */
export function stepSplit(splits: readonly InboxSplit[], current: string | null, step: number): string | null {
	if (splits.length === 0) return null;
	const index = Math.max(
		0,
		splits.findIndex((split) => split.id === current),
	);
	return splits[(((index + step) % splits.length) + splits.length) % splits.length]?.id ?? null;
}

/** The title of a tab: the chip name of its label (so IMPORTANT shows as Important), or the name from the server. */
export function splitTitle(split: InboxSplit, labelsById: ReadonlyMap<string, Label>): string {
	return split.label_id === null ? split.name : (labelChipName(split.label_id, labelsById) ?? split.name);
}
