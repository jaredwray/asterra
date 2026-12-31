import type { CommentThread, InputOf, Tab } from "@asterra/contracts";
import { parseCell } from "./a1.ts";

// The rules of the comments in a sheet. It has no DOM and no network, so the Node tests can check it.

/**
 * The threads with the tabs that the page shows, in the order of the panel: the cells in the order of the tabs and the
 * rows, then the threads with no cell in the sheet, oldest first. The tabs of the page can be newer than the threads.
 */
export function orderThreads(threads: readonly CommentThread[], tabs: readonly Tab[]): CommentThread[] {
	const placed = threads.map((thread) => {
		const index = tabs.findIndex((tab) => tab.id === thread.cell?.tab_id);
		const pos = thread.cell && index >= 0 ? parseCell(thread.cell.cell) : null;
		const cell = thread.cell && {
			...thread.cell,
			tab_name: tabs[index]?.name ?? thread.cell.tab_name,
			tab_exists: index >= 0,
		};
		return { thread: { ...thread, cell }, at: pos && [index, pos.row, pos.col] };
	});
	return placed
		.sort((a, b) => {
			if (!a.at || !b.at) return Number(a.at === null) - Number(b.at === null);
			const from = b.at;
			return a.at.map((value, part) => value - (from[part] ?? 0)).find((difference) => difference !== 0) ?? 0;
		})
		.map(({ thread }) => thread);
}

/** The number of open threads of each cell of a tab. */
export function openCells(threads: readonly CommentThread[], tabId: string): Map<string, number> {
	const cells = new Map<string, number>();
	for (const { state, cell } of threads) {
		if (state === "open" && cell?.tab_id === tabId) cells.set(cell.cell, (cells.get(cell.cell) ?? 0) + 1);
	}
	return cells;
}

/**
 * The thread of a selected cell: the active thread when it is about the cell, or the first open thread. Null for a cell
 * with no open thread.
 */
export function threadOfCell(
	threads: readonly CommentThread[],
	tabId: string,
	cell: string,
	active: string | null,
): string | null {
	const here = threads.filter((thread) => thread.cell?.tab_id === tabId && thread.cell.cell === cell);
	return (here.find(({ id }) => id === active) ?? here.find(({ state }) => state === "open"))?.id ?? null;
}

/** One call for a new comment. The drive is not in it, because the sheet can move between two tries. */
export type CommentAttempt = Omit<InputOf<"comments.create">, "space_id">;

/**
 * The call for a new comment. A second try with the same text and the same cell gives the last call again with its key,
 * so a lost answer adds no second thread. A different comment gets a new key.
 */
export function nextAttempt(last: CommentAttempt | null, wanted: CommentAttempt): CommentAttempt {
	const same = last && last.text === wanted.text && last.cell === wanted.cell && last.tab_id === wanted.tab_id;
	return same ? last : { ...wanted, idempotency_key: crypto.randomUUID() };
}
