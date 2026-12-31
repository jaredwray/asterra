import { ApiError, type CommentThread, type InputOf, type Tab } from "@asterra/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import type { NewCommentResult } from "../comments/CommentsPanel.tsx";
import { cellText } from "../comments/commentsModel.ts";
import type { CommentDraft, NewCommentInput } from "../comments/NewComment.tsx";
import { ThreadReader } from "../comments/threadReader.ts";
import { orderThreads, threadOfCell } from "./sheetComments.ts";

/** A new comment on a cell. The name of the tab is the one at the start, so a rename keeps the text of the person. */
interface CellDraft extends CommentDraft {
	tabId: string;
	cell: string;
}

interface SheetCommentsOptions {
	/** The sheet, in the drive that holds it now. Null before the page has one. */
	place: () => { space_id: string; item_id: string } | null;
	/** The thread that the address names, or null. */
	threadId: string | null;
	/** True when the person can read and write the threads. */
	allowed: boolean;
	tabs: readonly Tab[];
	activeTab: string;
	/** Shows a cell of a tab in the grid. */
	showCell: (tabId: string, cell: string) => void;
}

/** True when the error means that the person cannot read the comments now. */
function isRefusal(error: unknown): boolean {
	return error instanceof ApiError && (error.code === "forbidden" || error.code === "not_found");
}

/** The comment threads of an open sheet, the panel, and the new comment. */
export function useSheetComments({ place, threadId, allowed, tabs, activeTab, showCell }: SheetCommentsOptions) {
	const [stored, setStored] = useState<CommentThread[] | null>(null);
	const [panelOpen, setPanelOpen] = useState(threadId !== null);
	const [activeId, setActiveId] = useState<string | null>(null);
	const [draft, setDraft] = useState<CellDraft | undefined>(undefined);
	/** The last call for a new comment. A second try after a lost answer sends the same call. */
	const attemptRef = useRef<InputOf<"comments.create"> | null>(null);
	/** Grows with each start and each end of a new comment. A call for a comment that ended changes nothing on the page. */
	const draftRef = useRef(0);
	/** The thread of the address that the page did not show yet. */
	const linkRef = useRef(threadId);
	/** The control that opened the panel. It gets the focus back. */
	const openerRef = useRef<HTMLElement | null>(null);
	const selectedRef = useRef<{ tabId: string; cell: string } | null>(null);
	const threads = useMemo(() => stored && orderThreads(stored, tabs), [stored, tabs]);
	const threadsRef = useRef(threads);
	threadsRef.current = threads;

	const reader = useMemo(
		() =>
			new ThreadReader({
				read: async () => {
					const at = place();
					if (!at) throw new Error("The page has no sheet.");
					return api.call("comments.list", at);
				},
				isRefusal,
				onAnswer: (answer) => setStored(answer?.threads ?? null),
			}),
		[place],
	);
	const refresh = useCallback(() => reader.refresh(), [reader]);

	const endDraft = useCallback(() => {
		draftRef.current += 1;
		attemptRef.current = null;
		setDraft(undefined);
	}, []);

	// A person that becomes a viewer cannot see the comments, so the text of a new comment goes away too.
	useEffect(() => {
		reader.allow(allowed);
		if (!allowed) return;
		return () => {
			reader.allow(false);
			setPanelOpen(false);
			endDraft();
		};
	}, [reader, allowed, endDraft]);

	/** Shows a thread as the active one. With `show`, the grid goes to its cell. */
	const pick = useCallback(
		(id: string | null, show: boolean) => {
			setActiveId(id);
			if (id !== null) setPanelOpen(true);
			const cell = show ? threadsRef.current?.find((thread) => thread.id === id)?.cell : null;
			if (cell?.tab_exists) showCell(cell.tab_id, cell.cell);
		},
		[showCell],
	);

	// A link to a thread, for example from Activity: also when the page is open.
	useEffect(() => {
		linkRef.current = threadId;
	}, [threadId]);
	const linked = threadId !== null && threads?.some((thread) => thread.id === threadId);
	useEffect(() => {
		if (!linked || threadId === null || linkRef.current !== threadId) return;
		linkRef.current = null;
		pick(threadId, true);
	}, [linked, threadId, pick]);

	/** The person selected a cell. A cell with no thread keeps the thread that the person reads, as a click in a doc does. */
	const select = useCallback((tabId: string, cell: string) => {
		selectedRef.current = { tabId, cell };
		setActiveId((active) => threadOfCell(threadsRef.current ?? [], tabId, cell, active) ?? active);
	}, []);

	const open = useCallback(() => {
		const focused = document.activeElement;
		openerRef.current = focused instanceof HTMLElement && focused !== document.body ? focused : null;
		setPanelOpen(true);
	}, []);

	/** Opens the box for a comment about the selected cell. */
	const start = useCallback(() => {
		const { tabId = activeTab, cell = "A1" } = selectedRef.current ?? {};
		const name = tabs.find((tab) => tab.id === tabId)?.name ?? "";
		draftRef.current += 1;
		attemptRef.current = null;
		setActiveId(null);
		setDraft({ quote: cellText(cell, name), canSuggest: false, tabId, cell });
		setPanelOpen(true);
	}, [tabs, activeTab]);

	/** The comment button and the shortcut: the thread of the selected cell, or a new comment about it. */
	const startOrShow = useCallback(() => {
		const { tabId, cell } = selectedRef.current ?? { tabId: activeTab, cell: "A1" };
		const thread = threadOfCell(threadsRef.current ?? [], tabId, cell, null);
		open();
		if (thread) pick(thread, false);
		else start();
	}, [activeTab, open, pick, start]);

	const close = useCallback(() => {
		setPanelOpen(false);
		endDraft();
		setActiveId(null);
		if (openerRef.current?.isConnected) openerRef.current.focus();
	}, [endDraft]);

	async function create({ text, full }: NewCommentInput): Promise<NewCommentResult> {
		const at = place();
		if (!at || !draft) return { withoutAccess: [], shows: false };
		const started = draftRef.current;
		let attempt = attemptRef.current;
		if (!attempt || attempt.text !== text || (attempt.cell === undefined) !== full) {
			const cell = full ? {} : { tab_id: draft.tabId, cell: draft.cell };
			attempt = { item_id: at.item_id, text, ...cell, idempotency_key: crypto.randomUUID() };
			attemptRef.current = attempt;
		}
		try {
			const { thread, without_access } = await api.call("comments.create", { ...attempt, space_id: at.space_id });
			refresh();
			if (draftRef.current !== started) return { withoutAccess: without_access, shows: false };
			endDraft();
			pick(thread.id, false);
			return { withoutAccess: without_access, shows: true };
		} catch (caught) {
			// After an answer of the server, the next try is a new call.
			const answered = caught instanceof ApiError && caught.status < 500;
			if (answered && draftRef.current === started) attemptRef.current = null;
			throw caught;
		}
	}

	return {
		/** Null while they load, and for a person that cannot see them. */
		threads: allowed ? threads : null,
		panelOpen: panelOpen && allowed && threads !== null,
		activeId,
		draft,
		openerRef,
		refresh,
		select,
		open,
		start,
		startOrShow,
		close,
		pick,
		endDraft,
		create,
	};
}
