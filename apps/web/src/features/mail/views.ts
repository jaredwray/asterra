import type { Label } from "@asterra/contracts";
import type { IconName } from "../../lib/icons.tsx";
import type { MailView, SystemView } from "../../routes.ts";

export interface SystemNavItem {
	view: SystemView;
	title: string;
	icon: IconName;
	/**
	 * The count next to the view: the unread threads of a label, or all its threads. Snoozed counts all its
	 * threads, because each one comes back.
	 */
	count: { label: string; of: "unread" | "total" } | null;
}

export const SYSTEM_NAV: readonly SystemNavItem[] = [
	{ view: "inbox", title: "Inbox", icon: "inbox", count: { label: "INBOX", of: "unread" } },
	{ view: "snoozed", title: "Snoozed", icon: "clock", count: { label: "SNOOZED", of: "total" } },
	{ view: "starred", title: "Starred", icon: "star", count: null },
	{ view: "sent", title: "Sent", icon: "send", count: null },
	{ view: "all", title: "All mail", icon: "allMail", count: null },
	{ view: "spam", title: "Spam", icon: "spam", count: { label: "SPAM", of: "unread" } },
	{ view: "trash", title: "Trash", icon: "trash", count: null },
];

/** The count of a system view in the sidebar: 0 for a view without a count. */
export function navCount(item: SystemNavItem, labelsById: ReadonlyMap<string, Label>): number {
	if (!item.count) return 0;
	const label = labelsById.get(item.count.label);
	return (item.count.of === "total" ? label?.threads_total : label?.threads_unread) ?? 0;
}

/** The icon of a view, for the header row of Mail. */
export function viewIcon(view: MailView): IconName {
	if (view.kind === "label") return "tag";
	if (view.kind === "search") return "search";
	return SYSTEM_NAV.find((item) => item.view === view.view)?.icon ?? "mail";
}

const SYSTEM_QUERIES: Record<SystemView, string> = {
	inbox: "in:inbox",
	snoozed: "in:snoozed",
	starred: "is:starred",
	sent: "in:sent",
	spam: "in:spam",
	trash: "in:trash",
	// An empty query string means all mail. The operation uses in:inbox only when the query is absent.
	all: "",
};

/**
 * True when a query is the query of a view of the page: a system view, or a label view (`viewQuery`). Offline mode
 * saves the threads of such a query, and does not save the threads of a search.
 */
export function isViewQuery(query: string): boolean {
	return Object.values(SYSTEM_QUERIES).includes(query) || /^label:"(?:[^"\\]|\\.)*"$/.test(query);
}

/** Names for the system labels, as chips show them. UNREAD has no chip. */
const SYSTEM_LABEL_NAMES: Record<string, string | null> = {
	INBOX: "Inbox",
	STARRED: "Starred",
	IMPORTANT: "Important",
	SNOOZED: "Snoozed",
	SENT: "Sent",
	SPAM: "Spam",
	TRASH: "Trash",
	UNREAD: null,
};

export type ViewQuery = { status: "ready"; query: string } | { status: "pending" } | { status: "missing" };

/** The search query of a view. A label view waits for the labels, because the query uses the name. */
export function viewQuery(view: MailView, labels: readonly Label[] | null): ViewQuery {
	switch (view.kind) {
		case "system":
			return { status: "ready", query: SYSTEM_QUERIES[view.view] };
		case "search":
			return { status: "ready", query: view.query };
		case "label": {
			if (labels === null) return { status: "pending" };
			const label = labels.find((item) => item.id === view.labelId);
			if (!label) return { status: "missing" };
			return { status: "ready", query: `label:"${label.name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` };
		}
	}
}

export function viewTitle(view: MailView, labels: readonly Label[] | null): string {
	switch (view.kind) {
		case "system":
			return SYSTEM_NAV.find((item) => item.view === view.view)?.title ?? "Mail";
		case "search":
			return `Search results for “${view.query}”`;
		case "label":
			return labels?.find((item) => item.id === view.labelId)?.name ?? "Label";
	}
}

/** The chip text of a label id, or null for a label that has no chip. */
export function labelChipName(id: string, labelsById: ReadonlyMap<string, Label>): string | null {
	if (id in SYSTEM_LABEL_NAMES) return SYSTEM_LABEL_NAMES[id] ?? null;
	return labelsById.get(id)?.name ?? null;
}

export function isUserLabelId(id: string): boolean {
	return id.startsWith("lbl_");
}

/** One row of the label tree in the sidebar. */
export interface LabelRow {
	/** The label id, or `group:` and the path for a group row. */
	key: string;
	/** The last part of the path, for example `Northwind` for `Clients/Northwind`. */
	name: string;
	/** The path before the name, for example `Clients/`. It is empty at the top level. */
	parent: string;
	depth: number;
	/** The full path, for example `Clients/Northwind`. It names the row when the person collapses it. */
	path: string;
	/** True when nested rows come after this row. The row then has a button that collapses them. */
	hasChildren: boolean;
	/** The label of the row. It is null for a group row: a parent path that is not a label. */
	label: Label | null;
}

interface LabelNode {
	key: string;
	name: string;
	path: string[];
	label: Label | null;
	children: LabelNode[];
}

/**
 * The user labels as a tree, in display order. A slash in a name makes a nested label. A parent
 * path that is not a label gets a group row, so `Clients/Northwind` always shows under `Clients`.
 */
export function labelRows(labels: readonly Label[]): LabelRow[] {
	const roots: LabelNode[] = [];
	const nodes = new Map<string, LabelNode>();
	for (const label of labels) {
		if (label.type !== "user") continue;
		const parts = label.name
			.split("/")
			.map((part) => part.trim())
			.filter(Boolean);
		const path = parts.length > 0 ? parts : [label.name];
		let siblings = roots;
		for (let depth = 0; depth < path.length; depth += 1) {
			const key = path.slice(0, depth + 1).join("/");
			let node = nodes.get(key);
			if (!node) {
				node = { key, name: path[depth] ?? "", path: path.slice(0, depth), label: null, children: [] };
				nodes.set(key, node);
				siblings.push(node);
			}
			if (depth === path.length - 1) {
				// Two names can give the same path, for example `A/B` and `A//B`. Each label keeps its own row.
				if (node.label) siblings.push({ ...node, label, children: [] });
				else node.label = label;
			}
			siblings = node.children;
		}
	}
	const rows: LabelRow[] = [];
	const visit = (level: readonly LabelNode[], depth: number) => {
		for (const node of [...level].sort((a, b) => a.name.localeCompare(b.name))) {
			const parent = node.path.length > 0 ? `${node.path.join("/")}/` : "";
			const key = node.label ? node.label.id : `group:${node.key}`;
			rows.push({
				key,
				name: node.name,
				parent,
				depth,
				path: node.key,
				hasChildren: node.children.length > 0,
				label: node.label,
			});
			visit(node.children, depth + 1);
		}
	};
	visit(roots, 0);
	return rows;
}

/**
 * The rows that show when the person collapsed some rows: the nested rows of a collapsed row do not show.
 * `collapsed` holds the `path` of each collapsed row.
 */
export function visibleLabelRows(rows: readonly LabelRow[], collapsed: ReadonlySet<string>): LabelRow[] {
	const visible: LabelRow[] = [];
	// The depth of the collapsed row that hides the next rows, or null when no row hides them.
	let hiddenBelow: number | null = null;
	for (const row of rows) {
		if (hiddenBelow !== null && row.depth > hiddenBelow) continue;
		hiddenBelow = row.hasChildren && collapsed.has(row.path) ? row.depth : null;
		visible.push(row);
	}
	return visible;
}
