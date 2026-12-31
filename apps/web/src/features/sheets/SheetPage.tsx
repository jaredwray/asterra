import { setPageTitle } from "../../lib/pageTitle.ts";
import "./sheets.css";
import { ApiError } from "@asterra/contracts";
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { openSocket } from "../../lib/browserSocket.ts";
import { Icon } from "../../lib/icons.tsx";
import { reportOpenWorkCheck } from "../../lib/openWork.ts";
import { Link, navigate } from "../../lib/router.tsx";
import { useToast } from "../../lib/toast.tsx";
import { SavedMark } from "../../offline/SavedMark.tsx";
import { useReloadWhenBack } from "../../offline/useReloadWhenBack.ts";
import { DRIVE_PATH, itemPath } from "../../routes.ts";
import { useSession } from "../auth/session.tsx";
import { CommentsPanel } from "../comments/CommentsPanel.tsx";
import { DocumentHeader } from "../drive/DocumentHeader.tsx";
import { LiveEditors } from "../drive/LiveEditors.tsx";
import { canComment, canEdit } from "../drive/model.ts";
import { createCopyGate } from "../drive/savedCopy.ts";
import { VersionHistory } from "../versions/VersionHistory.tsx";
import { parseCell } from "./a1.ts";
import type { CellChange } from "./cells.ts";
import type { FormatChange } from "./formats.ts";
import { LIVE_START, SheetLive, type SheetLiveState } from "./live.ts";
import { newTabMemory, SheetEditor, type SheetEditorHandle, type TabMemory } from "./SheetEditor.tsx";
import { SheetTabs, tabElementId } from "./SheetTabs.tsx";
import { SheetVersionView } from "./SheetVersionView.tsx";
import { selectCell } from "./selection.ts";
import { openCells } from "./sheetComments.ts";
import { type SheetApi, SheetStore, type TabAction, type TabsData } from "./store.ts";
import { useSheetComments } from "./useSheetComments.ts";

export interface SheetPageProps {
	/** The drive that holds the sheet. */
	spaceId: string;
	itemId: string;
	/** The comment thread that the address names, or null. */
	threadId: string | null;
}

function memoryOf(memories: Map<string, TabMemory>, tabId: string): TabMemory {
	let memory = memories.get(tabId);
	if (!memory) {
		memory = newTabMemory();
		memories.set(tabId, memory);
	}
	return memory;
}

/** The time between two reads of the sheet with no socket. */
const REFRESH_MS = 15_000;

/**
 * The Sheets editor for one sheet. The server calculates each formula: the page sends the inputs
 * that change and shows the results that come back. The socket of the sheet tells when others changed
 * it, and which cell each of them selected.
 */
export function SheetPage({ spaceId, itemId, threadId }: SheetPageProps) {
	const toast = useToast();
	const ownId = useSession().whoami.principal.id;
	const [live, setLive] = useState<SheetLiveState>(LIVE_START);
	const liveRef = useRef<SheetLive | null>(null);
	/** The last selected cell. The connection opens after the grid. */
	const selectedRef = useRef<{ tab: string; cell: string } | null>(null);
	/** The drive that holds the sheet now, when it moved while the page was open. */
	const [movedTo, setMovedTo] = useState<string | null>(null);
	/** The time of the saved copy of offline mode that shows, or null. A saved copy is read-only. */
	const [savedCopyAt, setSavedCopyAt] = useState<number | null>(null);
	/** The address of the sheet for the operations. A move to a different drive changes it, so the last changes still save. */
	const placeRef = useRef<{ space_id: string; item_id: string } | null>(null);
	const store = useMemo(() => {
		const at = { space_id: spaceId, item_id: itemId };
		placeRef.current = at;
		// After an answer of the server, a saved answer is a network failure: the editor keeps its changes.
		const gate = createCopyGate(setSavedCopyAt);
		const changeTab = (action: TabAction): Promise<TabsData> => {
			switch (action.kind) {
				case "add":
					return api.call("sheets.add_tab", at);
				case "rename":
					return api.call("sheets.rename_tab", { ...at, tab_id: action.tabId, name: action.name });
				case "move":
					return api.call("sheets.move_tab", { ...at, tab_id: action.tabId, index: action.index });
				case "duplicate":
					return api.call("sheets.duplicate_tab", { ...at, tab_id: action.tabId });
				case "delete":
					return api.call("sheets.delete_tab", { ...at, tab_id: action.tabId });
			}
		};
		const sheetApi: SheetApi = {
			get: async (tabId) => gate.take(await api.call("sheets.get", { ...at, tab_id: tabId })),
			// A write names no base revision: the changes of others to different cells stay, and the last write of one cell wins.
			update: (cells, tabId) => api.call("sheets.update_cells", { ...at, tab_id: tabId, cells }),
			format: (formats, tabId) => api.call("sheets.format_cells", { ...at, tab_id: tabId, formats }),
			changeTab,
		};
		return new SheetStore(sheetApi, (name) => toast({ message: `Somebody deleted the tab ${name}.` }));
	}, [spaceId, itemId, toast]);
	const sheet = useSyncExternalStore(store.subscribe, store.getSnapshot);
	const [discarding, setDiscarding] = useState(false);
	const name = sheet.item?.name ?? null;
	const baseId = useId();
	const panelId = useId();
	/** The selection, Undo and Redo, and the scroll position of each tab. */
	const memories = useRef(new Map<string, TabMemory>());
	const editorRef = useRef<SheetEditorHandle>(null);
	const commentsButtonRef = useRef<HTMLButtonElement>(null);
	const activeTab = sheet.activeTab;
	const role = sheet.item && !sheet.item.trashed && savedCopyAt === null ? (live.role ?? sheet.item.role) : null;
	const commentable = sheet.status === "ready" && canComment(role);
	const comments = useSheetComments({
		place: useCallback(() => placeRef.current, []),
		threadId,
		allowed: commentable,
		tabs: sheet.tabs,
		activeTab,
		showCell: useCallback(
			(tabId: string, cell: string) => {
				const pos = parseCell(cell);
				if (tabId === store.getSnapshot().activeTab) editorRef.current?.show(cell);
				else if (pos) {
					memoryOf(memories.current, tabId).selection = selectCell(pos);
					store.selectTab(tabId);
				}
			},
			[store],
		),
	});
	const { threads, refresh: refreshComments, select: selectForComments } = comments;
	const commentedCells = useMemo(() => openCells(threads ?? [], activeTab), [threads, activeTab]);
	const openThreads = threads?.filter((thread) => thread.state === "open").length ?? 0;
	/** Draws the page again after Undo and Redo are cleared, so the toolbar shows it. */
	const [, redraw] = useReducer((count: number) => count + 1, 0);

	useEffect(() => {
		void store.load();
		return () => store.close();
	}, [store]);

	// The socket of the sheet. A saved copy of offline mode has none.
	const isOpen = sheet.status === "ready" && savedCopyAt === null;
	useEffect(() => {
		if (!isOpen) return;
		const opened = new SheetLive({
			spaceId,
			itemId,
			connect: openSocket,
			onState: setLive,
			onRevision: (revision) => store.follow(revision),
			onComments: refreshComments,
			onMoved: (space) => {
				if (placeRef.current) placeRef.current.space_id = space;
				setMovedTo(space);
			},
			onRole: (role) => store.followRole(role),
			// The page shows the error of the server. Changes that are not saved stay on the screen, with that error.
			onEnd: () => {
				if (!store.hasUnsaved()) void store.load();
			},
		});
		liveRef.current = opened;
		const selected = selectedRef.current;
		if (selected) opened.select(selected.tab, selected.cell);
		const wake = () => {
			if (document.visibilityState === "visible") opened.wake();
		};
		window.addEventListener("online", wake);
		window.addEventListener("focus", wake);
		document.addEventListener("visibilitychange", wake);
		return () => {
			window.removeEventListener("online", wake);
			window.removeEventListener("focus", wake);
			document.removeEventListener("visibilitychange", wake);
			liveRef.current = null;
			opened.close();
			setLive(LIVE_START);
		};
	}, [isOpen, store, spaceId, itemId, refreshComments]);

	// A saved copy gets the sheet of the server when the server answers again. A full load shows the error of the
	// server: a sheet that the person can no longer read does not stay on the screen.
	useReloadWhenBack(savedCopyAt !== null, () => void store.load());

	useEffect(() => {
		setPageTitle(`${name ?? "Sheet"} – Asterra Sheets`);
	}, [name]);

	// The socket does not tell a new name or a new star of the item, so get the sheet again when the window gets the
	// focus. With no socket, also get it every 15 seconds when the tab is visible.
	useEffect(() => {
		const refresh = () => {
			if (document.visibilityState !== "visible") return;
			void store.refresh();
			if (!live.connected) refreshComments();
		};
		const timer = live.connected ? undefined : window.setInterval(refresh, REFRESH_MS);
		window.addEventListener("focus", refresh);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", refresh);
		};
	}, [store, live.connected, refreshComments]);

	// The address has the drive of the sheet. After a move, the page of the new address opens when all changes are saved.
	const saved = sheet.saveState === "saved";
	useEffect(() => {
		if (movedTo === null || movedTo === spaceId || !saved) return;
		toast({ message: "This sheet moved to a different drive." });
		const path = itemPath({ kind: "sheet", space_id: movedTo, id: itemId });
		if (path) navigate(path, { replace: true });
	}, [movedTo, spaceId, itemId, saved, toast]);

	// A change that the server does not have is open work: the window does not load a new build by itself.
	useEffect(() => reportOpenWorkCheck(() => store.hasUnsaved()), [store]);

	// The browser asks before it closes a tab that has a change that the server does not have.
	useEffect(() => {
		const warn = (event: BeforeUnloadEvent) => {
			if (store.hasUnsaved()) event.preventDefault();
		};
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [store]);

	const inputOf = useCallback((cell: string) => store.inputOf(cell, activeTab), [store, activeTab]);
	const commit = useCallback((changes: CellChange[]) => store.commit(changes, activeTab), [store, activeTab]);
	const format = useCallback((changes: FormatChange[]) => store.format(changes, activeTab), [store, activeTab]);
	const select = useCallback(
		(cell: string) => {
			selectedRef.current = { tab: activeTab, cell };
			liveRef.current?.select(activeTab, cell);
			selectForComments(activeTab, cell);
		},
		[activeTab, selectForComments],
	);
	const others = useMemo(() => live.cells.filter((cell) => cell.tabId === activeTab), [live.cells, activeTab]);
	const changeTab = useCallback((action: TabAction) => store.changeTab(action), [store]);
	/** The name of each tab in the last snapshot, to find a rename. */
	const namesRef = useRef(new Map<string, string>());

	useEffect(() => {
		// The Undo steps of each tab hold tab names in their formulas. After a rename, of this page or of
		// somebody else, Undo would write the old name back and give #REF!, so a rename clears them.
		const before = namesRef.current;
		if (sheet.tabs.some((tab) => before.has(tab.id) && before.get(tab.id) !== tab.name)) {
			for (const memory of memories.current.values()) memory.history = { undo: [], redo: [] };
			redraw();
		}
		namesRef.current = new Map(sheet.tabs.map((tab) => [tab.id, tab.name]));
		// The memory of a deleted tab is not needed again: a new tab never gets its id.
		for (const id of memories.current.keys()) if (!namesRef.current.has(id)) memories.current.delete(id);
	}, [sheet.tabs]);

	/** Shows the next tab or the tab before, from a keyboard shortcut in the grid. The grid of that tab gets the focus. */
	function switchTab(step: 1 | -1) {
		const index = sheet.tabs.findIndex((tab) => tab.id === activeTab);
		const next = sheet.tabs[index + step];
		if (!next) return;
		memoryOf(memories.current, next.id).focusOnOpen = true;
		store.selectTab(next.id);
	}

	async function discard() {
		setDiscarding(true);
		try {
			await store.discard();
		} catch (error) {
			toast({ message: `The sheet did not load. ${errorMessage(error)}`, tone: "error" });
		} finally {
			setDiscarding(false);
		}
	}

	if (sheet.status === "loading" || (sheet.status === "ready" && !sheet.item)) {
		return (
			<main id="main" className="page" tabIndex={-1}>
				<p className="list-state" role="status">
					<span className="spinner" aria-hidden="true" />
					Loading the sheet…
				</p>
			</main>
		);
	}

	if (sheet.status === "error" || !sheet.item) {
		const missing = sheet.loadError instanceof ApiError && sheet.loadError.code === "not_found";
		return (
			<main id="main" className="page" tabIndex={-1}>
				<div className="list-state" role="alert">
					{missing ? (
						<>
							<p>This sheet does not exist, or you have no access to it.</p>
							<Link to={DRIVE_PATH} className="button">
								Go to Drive
							</Link>
						</>
					) : (
						<>
							<p>The sheet did not load. {errorMessage(sheet.loadError)}</p>
							<button type="button" className="button" onClick={() => void store.load()}>
								Try again
							</button>
						</>
					)}
				</div>
			</main>
		);
	}

	// The server refuses a change to a sheet in the trash, so its owner gets the grid read-only too.
	const { item } = sheet;
	const readOnly = !canEdit(item.role) || item.trashed;
	const saveFailed = !readOnly && (sheet.saveState === "error" || sheet.saveState === "conflict");

	return (
		<main id="main" className="sheet-page" tabIndex={-1}>
			<DocumentHeader
				item={sheet.item}
				saveState={readOnly ? null : sheet.saveState}
				onItemChange={(item) => store.setItem(item)}
				actions={
					<>
						<span className="live-connection" role="status">
							{live.connected || savedCopyAt !== null ? "" : "Not connected"}
						</span>
						<LiveEditors kind="sheet" editors={live.editors} ownId={ownId} />
						{commentable && (
							<button
								ref={commentsButtonRef}
								type="button"
								className="icon-button comments-button"
								aria-label={openThreads === 0 ? "Comments" : `Comments, ${openThreads} open`}
								title="Comments"
								aria-expanded={comments.panelOpen}
								onClick={comments.panelOpen ? comments.close : comments.open}
							>
								<Icon name="chat" />
								{openThreads > 0 && <span className="comments-badge">{openThreads}</span>}
							</button>
						)}
						{!readOnly && (
							<VersionHistory
								item={item}
								view={(version) => <SheetVersionView key={version.id} item={item} version={version} />}
								saveChanges={async () => !store.hasUnsaved()}
								onRestored={(restored) => {
									store.setItem(restored.item);
									store.follow(restored.revision);
								}}
							/>
						)}
					</>
				}
			/>
			{readOnly && savedCopyAt !== null && (
				<p className="saved-row" role="note">
					<span>This is a saved copy. You cannot change it with no connection.</span>
					<SavedMark at={savedCopyAt} />
				</p>
			)}
			{saveFailed && (
				<div className="sheet-save-error" role="alert">
					<p>
						{sheet.saveState === "conflict"
							? "Too many people change this sheet now. Your last changes are not saved."
							: `Your last changes are not saved. ${errorMessage(sheet.saveError)}`}
					</p>
					<button type="button" className="button button-small" onClick={() => store.retry()} disabled={discarding}>
						Try again
					</button>
					<button type="button" className="button button-small" onClick={() => void discard()} disabled={discarding}>
						Discard my changes
					</button>
				</div>
			)}
			<div className="comments-main">
				<div className="sheet-main">
					<div role="tabpanel" id={panelId} aria-labelledby={tabElementId(baseId, activeTab)} className="sheet-panel">
						<SheetEditor
							// Each tab gets its own editor, with the selection and the Undo steps of that tab.
							key={activeTab}
							ref={editorRef}
							name={`${sheet.item.name}, ${sheet.tabs.find((tab) => tab.id === activeTab)?.name ?? ""}`}
							cells={sheet.cells}
							formats={sheet.formats}
							readOnly={readOnly}
							loading={sheet.tabLoading}
							memory={memoryOf(memories.current, activeTab)}
							others={others}
							comments={commentedCells}
							onComment={commentable ? comments.startOrShow : undefined}
							onSelect={select}
							onSwitchTab={switchTab}
							inputOf={inputOf}
							onCommit={commit}
							onFormat={format}
						/>
					</div>
					<SheetTabs
						baseId={baseId}
						panelId={panelId}
						tabs={sheet.tabs}
						activeTab={activeTab}
						readOnly={readOnly}
						onSelect={(tabId) => store.selectTab(tabId)}
						onChange={changeTab}
					/>
				</div>
				{comments.panelOpen && threads && (
					<CommentsPanel
						item={item}
						ownId={ownId}
						threads={threads}
						activeId={comments.activeId}
						onActivate={comments.pick}
						draft={comments.draft}
						onStart={comments.start}
						onCancel={comments.endDraft}
						onCreate={comments.create}
						onChanged={refreshComments}
						onClose={comments.close}
						openerRef={commentsButtonRef}
					/>
				)}
			</div>
		</main>
	);
}
