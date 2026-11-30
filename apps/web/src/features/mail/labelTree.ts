import type { DraftStorage } from "../chat/drafts.ts";

// The labels in the sidebar of Mail that the person collapsed. The browser keeps them in localStorage for
// each person and each mailbox, so they stay after a reload. They have label names, so they go away when the
// person signs out, as the chat drafts do. It has no DOM, so apps/web/test checks it.

/** The start of the `localStorage` key. The id of the person and the id of the mailbox follow. */
const PREFIX = "soldock:mail-labels:";

/** What the person collapsed in the labels of one mailbox. */
export interface LabelTree {
	/** True when the person collapsed all the labels with the heading. */
	closed: boolean;
	/** The `path` of each label row that the person collapsed. */
	collapsed: ReadonlySet<string>;
}

const OPEN: LabelTree = { closed: false, collapsed: new Set() };

/** The key of the labels of one mailbox. `mailboxId` is null for the own mailbox of the person. */
export function labelTreeKey(personId: string, mailboxId: string | null): string {
	return `${PREFIX}${personId}:${mailboxId ?? "own"}`;
}

/** The saved state. A value that is missing or not from this app gives a tree with all the rows open. */
export function readLabelTree(storage: DraftStorage | null, key: string): LabelTree {
	if (!storage) return OPEN;
	try {
		const parsed: unknown = JSON.parse(storage.getItem(key) ?? "null");
		if (typeof parsed !== "object" || parsed === null) return OPEN;
		const { closed, collapsed } = parsed as { closed?: unknown; collapsed?: unknown };
		const paths = Array.isArray(collapsed) ? collapsed.filter((path) => typeof path === "string") : [];
		return { closed: closed === true, collapsed: new Set(paths) };
	} catch {
		return OPEN;
	}
}

/** Saves the state. When the browser refuses the write, the state stays only until the next reload. */
export function writeLabelTree(storage: DraftStorage | null, key: string, tree: LabelTree): void {
	try {
		storage?.setItem(key, JSON.stringify({ closed: tree.closed, collapsed: [...tree.collapsed] }));
	} catch {
		// The browser refused the write.
	}
}

/** The state after the person collapses or expands the row with `path`. */
export function toggleLabelRow(tree: LabelTree, path: string): LabelTree {
	const collapsed = new Set(tree.collapsed);
	if (!collapsed.delete(path)) collapsed.add(path);
	return { ...tree, collapsed };
}

/** Removes the state of each person that is not `owner`: the state of all people when `owner` is null. */
export function forgetOtherLabelTrees(storage: DraftStorage | null, owner: string | null): void {
	if (!storage) return;
	try {
		const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
		for (const key of keys) {
			if (key?.startsWith(PREFIX) && (owner === null || !key.startsWith(`${PREFIX}${owner}:`))) {
				storage.removeItem(key);
			}
		}
	} catch {
		// The browser refused the storage. It has no state then.
	}
}
