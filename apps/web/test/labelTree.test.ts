import { describe, expect, it } from "vitest";
import type { DraftStorage } from "../src/features/chat/drafts.ts";
import {
	forgetOtherLabelTrees,
	labelTreeKey,
	readLabelTree,
	toggleLabelRow,
	writeLabelTree,
} from "../src/features/mail/labelTree.ts";

/** A `localStorage` in memory. */
function memoryStorage(initial: Record<string, string> = {}): DraftStorage & { items: Map<string, string> } {
	const items = new Map(Object.entries(initial));
	return {
		items,
		getItem: (key) => items.get(key) ?? null,
		setItem: (key, value) => void items.set(key, value),
		removeItem: (key) => void items.delete(key),
		key: (index) => [...items.keys()][index] ?? null,
		get length() {
			return items.size;
		},
	};
}

describe("label tree", () => {
	it("keeps the collapsed rows of each person and each mailbox apart, after a reload", () => {
		const storage = memoryStorage();
		const own = labelTreeKey("prn_a", null);
		const team = labelTreeKey("prn_a", "tmb_1");
		const tree = toggleLabelRow(readLabelTree(storage, own), "Clients");
		writeLabelTree(storage, own, { ...tree, closed: true });

		expect(readLabelTree(storage, own)).toEqual({ closed: true, collapsed: new Set(["Clients"]) });
		expect(readLabelTree(storage, team)).toEqual({ closed: false, collapsed: new Set() });
		expect(readLabelTree(storage, labelTreeKey("prn_b", null))).toEqual({ closed: false, collapsed: new Set() });
	});

	it("expands a collapsed row again", () => {
		const tree = toggleLabelRow(toggleLabelRow({ closed: false, collapsed: new Set() }, "Clients"), "Clients");
		expect(tree.collapsed).toEqual(new Set());
	});

	it("opens all the rows when the browser has no storage, or a value that is not from this app", () => {
		const key = labelTreeKey("prn_a", null);
		const open = { closed: false, collapsed: new Set() };
		expect(readLabelTree(null, key)).toEqual(open);
		for (const value of ["{", "7", "null", '{"closed":"yes","collapsed":"Clients"}']) {
			expect(readLabelTree(memoryStorage({ [key]: value }), key), value).toEqual(open);
		}
		expect(readLabelTree(memoryStorage({ [key]: '{"collapsed":["A",3]}' }), key).collapsed).toEqual(new Set(["A"]));
	});

	it("keeps the state in memory when the browser refuses the write", () => {
		const storage = memoryStorage();
		storage.setItem = () => {
			throw new Error("QuotaExceededError");
		};
		expect(() => writeLabelTree(storage, "k", { closed: true, collapsed: new Set() })).not.toThrow();
	});

	it("forgets the state of the other people at a sign-out or a change of person", () => {
		const storage = memoryStorage({ "soldock:appearance": "dark" });
		const tree = { closed: true, collapsed: new Set(["Legal"]) };
		writeLabelTree(storage, labelTreeKey("prn_a", null), tree);
		writeLabelTree(storage, labelTreeKey("prn_a", "tmb_1"), tree);
		writeLabelTree(storage, labelTreeKey("prn_ab", null), tree);
		forgetOtherLabelTrees(storage, "prn_a");
		expect([...storage.items.keys()].sort()).toEqual([
			"soldock:appearance",
			labelTreeKey("prn_a", null),
			labelTreeKey("prn_a", "tmb_1"),
		]);
		forgetOtherLabelTrees(storage, null);
		expect([...storage.items.keys()]).toEqual(["soldock:appearance"]);
	});
});
