import type { InboxSplit } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { activeSplitId, stepSplit } from "../src/features/mail/splits.ts";

const split = (id: string): InboxSplit => ({
	id,
	label_id: id === "other" ? null : id,
	name: id,
	threads_total: 0,
	threads_unread: 0,
});
const SPLITS = [split("IMPORTANT"), split("lbl_a"), split("other")];

describe("the split tabs", () => {
	it("show the chosen split while the mailbox has it, and else the first", () => {
		expect(activeSplitId(SPLITS, "lbl_a")).toBe("lbl_a");
		// A person removed the split in the settings, or opened a different mailbox.
		expect(activeSplitId(SPLITS, "lbl_gone")).toBe("IMPORTANT");
		expect(activeSplitId(SPLITS, null)).toBe("IMPORTANT");
		expect(activeSplitId([], "lbl_a")).toBeNull();
	});

	it("step to the next and the previous split, and wrap at each end", () => {
		expect(stepSplit(SPLITS, "IMPORTANT", 1)).toBe("lbl_a");
		expect(stepSplit(SPLITS, "other", 1)).toBe("IMPORTANT");
		expect(stepSplit(SPLITS, "IMPORTANT", -1)).toBe("other");
		expect(stepSplit([], null, 1)).toBeNull();
	});
});
