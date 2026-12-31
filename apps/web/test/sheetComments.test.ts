import type { CommentThread } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { threadsOf } from "../src/features/comments/commentsModel.ts";
import { nextAttempt, openCells, orderThreads, threadOfCell } from "../src/features/sheets/sheetComments.ts";

const thread = (id: string, place: string | null, state: CommentThread["state"] = "open") => {
	const [tab_id = "", cell = ""] = place?.split(" ") ?? [];
	const at = place === null ? null : { tab_id, cell, tab_name: "Old", tab_exists: true };
	return { id, state, place: null, cell: at } as CommentThread;
};

describe("the comments of a sheet", () => {
	it("have the order of the tabs and the rows, and those with no cell in the sheet come last, oldest first", () => {
		const threads = ["tab_3 A1", null, "tab_1 A10", "tab_1 AA2", "tab_1 B2", "tab_2 A1", "tab_1 B2"].map(
			(place, index) => thread(`${index}`, place),
		);
		// Somebody moved the second tab to the start, and deleted the third one.
		const ordered = orderThreads(threads, [
			{ id: "tab_2", name: "Costs", rows: 0, columns: 0 },
			{ id: "tab_1", name: "Plan", rows: 0, columns: 0 },
		]);
		const shown = threadsOf(ordered, "open").map(({ id, cell }) => `${id} ${cell?.tab_name} ${cell?.tab_exists}`);
		expect(shown).toEqual([
			"5 Costs true",
			"4 Plan true",
			"6 Plan true",
			"3 Plan true",
			"2 Plan true",
			"0 Old false",
			"1 undefined undefined",
		]);
	});

	it("mark the cells of the tab with an open thread", () => {
		const threads = [
			thread("a", "tab_1 B2"),
			thread("b", "tab_1 B2"),
			thread("c", "tab_1 C3", "resolved"),
			thread("d", "tab_2 D4"),
			thread("e", null),
		];
		expect([...openCells(threads, "tab_1")]).toEqual([["B2", 2]]);
	});

	it("make the first open thread of a selected cell active, and keep the one that the person picked", () => {
		const threads = [thread("a", "tab_1 B2", "resolved"), thread("b", "tab_1 B2"), thread("c", "tab_1 B2")];
		expect(threadOfCell(threads, "tab_1", "B2", null)).toBe("b");
		expect(threadOfCell(threads, "tab_1", "B2", "c")).toBe("c");
		expect(threadOfCell(threads, "tab_1", "B2", "a")).toBe("a");
		expect(threadOfCell(threads, "tab_2", "B2", "c")).toBeNull();
		expect(threadOfCell(threads.slice(0, 1), "tab_1", "B2", null)).toBeNull();
	});

	it("send the same call again after a lost answer, and a new key for a different comment", () => {
		const wanted = { item_id: "itm_1", text: "Hm.", tab_id: "tab_1", cell: "B2" };
		const first = nextAttempt(null, wanted);
		expect(first).toMatchObject({ ...wanted, idempotency_key: expect.any(String) });
		expect(nextAttempt(first, { ...wanted })).toBe(first);
		const others = [{ text: "Oh." }, { cell: "B3" }, { tab_id: "tab_2" }, { tab_id: undefined, cell: undefined }];
		for (const other of others) {
			const next = nextAttempt(first, { ...wanted, ...other });
			expect(next).toMatchObject(other);
			expect(next.idempotency_key).not.toBe(first.idempotency_key);
		}
	});
});
