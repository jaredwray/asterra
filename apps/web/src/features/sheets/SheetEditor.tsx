import { type CellFormat, type FormatPatch, SHEET_LIMITS } from "@asterra/contracts";
import {
	type ClipboardEvent,
	type CSSProperties,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type Ref,
	useCallback,
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { Icon } from "../../lib/icons.tsx";
import { useToast } from "../../lib/toast.tsx";
import { cursorColor } from "../drive/cursorColor.ts";
import { type CellPos, cellName, columnNames, parseCell, rangeName } from "./a1.ts";
import { autoSum, type SumFunction } from "./autosum.ts";
import { type CellChange, clearChanges, pasteChanges, rangeInputs, tooLong, usedSize, type ViewCell } from "./cells.ts";
import { formatTsv, parseTsv } from "./clipboard.ts";
import {
	applyFormatChanges,
	CLEAR_FORMAT,
	changesFormats,
	decimalsShown,
	type FormatChange,
	restoreFormats,
} from "./formats.ts";
import type { RemoteCell } from "./live.ts";
import { ColumnHeads, cellId, SheetRow } from "./SheetRow.tsx";
import { SheetToolbar } from "./SheetToolbar.tsx";
import {
	FIRST_CELL,
	gridSize,
	moveSelection,
	type Range,
	rangeOf,
	type Selection,
	selectCell,
	step,
} from "./selection.ts";

// The sizes of the grid, in pixels. The style sheet gets them as custom properties, so the two agree.
const COLUMN_WIDTH = 104;
const ROW_HEIGHT = 28;
const HEAD_WIDTH = 48;
/** The rows that the grid draws above and below the rows on screen. */
const SPARE_ROWS = 8;
const UNDO_STEPS = 100;
const NO_OTHERS: readonly RemoteCell[] = [];
const NO_COMMENTS: ReadonlyMap<string, number> = new Map();
const MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);

const GRID_STYLE = {
	"--sheet-column-width": `${COLUMN_WIDTH}px`,
	"--sheet-row-height": `${ROW_HEIGHT}px`,
	"--sheet-head-width": `${HEAD_WIDTH}px`,
} as CSSProperties;

interface Edit {
	/** The cell that the edit changes. */
	cell: CellPos;
	value: string;
	/** `replace`: the edit started with a typed character, and the arrow keys end it. `keep`: it started with the input of the cell. */
	mode: "replace" | "keep";
	/** Where the person types: the editor over the cell, or the formula bar. */
	source: "cell" | "bar";
	/** The input of the cell when the edit started, for an edit that starts with it. An edit without a change keeps the cell. */
	start?: string;
	/** The part of `value` that the editor over the cell selects when the edit starts. The default puts the cursor after the text. */
	select?: readonly [number, number];
}

/** One change of the person, for Undo and Redo: of inputs, or of formats. */
type Step =
	| { kind: "cells"; before: CellChange[]; after: CellChange[] }
	| { kind: "formats"; before: FormatChange[]; after: FormatChange[] };

/**
 * What the editor of one tab keeps while a different tab is open: the selection, Undo and Redo,
 * and the scroll position. The page holds one for each tab.
 */
export interface TabMemory {
	selection: Selection | null;
	history: { undo: Step[]; redo: Step[] };
	scroll: { top: number; left: number } | null;
	/** True when the grid gets the focus when it opens, after a keyboard shortcut moved to the tab. */
	focusOnOpen: boolean;
}

export function newTabMemory(): TabMemory {
	return { selection: null, history: { undo: [], redo: [] }, scroll: null, focusOnOpen: false };
}

type Hit = { kind: "cell"; pos: CellPos } | { kind: "column"; col: number } | { kind: "row"; row: number } | "corner";

/** The part of the grid under a pointer event. */
function hitOf(target: EventTarget): Hit | null {
	if (!(target instanceof Element)) return null;
	const cell = target.closest<HTMLElement>("[data-row]");
	if (cell) return { kind: "cell", pos: { row: Number(cell.dataset.row), col: Number(cell.dataset.col) } };
	const column = target.closest<HTMLElement>("[data-col-head]");
	if (column) return { kind: "column", col: Number(column.dataset.colHead) };
	const row = target.closest<HTMLElement>("[data-row-head]");
	if (row) return { kind: "row", row: Number(row.dataset.rowHead) };
	return target.closest("[data-corner]") ? "corner" : null;
}

function samePos(a: CellPos, b: CellPos): boolean {
	return a.row === b.row && a.col === b.col;
}

/** The space of the rows that the grid does not draw, above or below the rows on screen. */
function SpacerRow({ columns, height }: { columns: number; height: number }) {
	return (
		<tr className="sheet-spacer">
			<td colSpan={columns + 1} style={{ height }} />
		</tr>
	);
}

export interface SheetEditorHandle {
	/** Selects a cell and scrolls to it. The focus stays where it is. */
	show: (cell: string) => void;
}

interface SheetEditorProps {
	ref?: Ref<SheetEditorHandle>;
	/** The name of the sheet and of the tab, for the accessible name of the grid. */
	name: string;
	cells: ReadonlyMap<string, ViewCell>;
	/** The format of each cell that has one, also of a cell without an input. */
	formats: ReadonlyMap<string, CellFormat>;
	/** True for a viewer: selection and copy work, and no edit. */
	readOnly: boolean;
	/** True while the cells of the tab did not arrive. The grid then takes no edit, as for a viewer. */
	loading: boolean;
	memory: TabMemory;
	/** The selected cells of the others in this tab. A public sheet does not show them. */
	others?: readonly RemoteCell[];
	/** The number of open comment threads of each cell of this tab that has one. */
	comments?: ReadonlyMap<string, number>;
	/** Shows the comments of the selected cell, or starts one. Undefined for a person that cannot comment. */
	onComment?: (() => void) | undefined;
	/** The person selected a cell. */
	onSelect?: (cell: string) => void;
	/** Shows the next tab (1) or the tab before (-1). */
	onSwitchTab: (step: 1 | -1) => void;
	/**
	 * The current input of a cell. It comes from the store, not from `cells`, so it is correct in the
	 * same event as a commit, before the grid draws again.
	 */
	inputOf: (cell: string) => string;
	onCommit: (changes: CellChange[]) => void;
	onFormat: (changes: FormatChange[]) => void;
}

/**
 * The toolbar, the formula bar and the grid. The grid is one tab stop: the arrow keys move the
 * selection in it. It draws only the rows near the rows on screen, so a sheet with 1000 rows stays fast.
 */
export function SheetEditor({
	ref,
	name,
	cells,
	formats,
	readOnly,
	loading,
	memory,
	others = NO_OTHERS,
	comments = NO_COMMENTS,
	onComment,
	onSelect,
	onSwitchTab,
	inputOf: inputAt,
	onCommit,
	onFormat,
}: SheetEditorProps) {
	const toast = useToast();
	const gridId = useId();
	const hintId = useId();
	const [selection, setSelection] = useState<Selection>(() => memory.selection ?? selectCell(FIRST_CELL));
	const [edit, setEditState] = useState<Edit | null>(null);
	const [rowWindow, setRowWindow] = useState({ first: 0, last: 60 });
	const [nameDraft, setNameDraft] = useState<string | null>(null);
	/** Draws the editor again after a change of Undo and Redo, which the toolbar shows. */
	const [, redraw] = useReducer((count: number) => count + 1, 0);
	const scrollRef = useRef<HTMLDivElement>(null);
	const gridRef = useRef<HTMLTableElement>(null);
	const editorRef = useRef<HTMLInputElement>(null);
	const editRef = useRef<Edit | null>(null);
	const draggingRef = useRef(false);
	const pointerTypeRef = useRef("mouse");
	/** True after Escape: the next Tab leaves the grid. */
	const leaveRef = useRef(false);
	/** True when the next selection must not scroll the grid, for example a whole column. */
	const keepScrollRef = useRef(false);

	// A cell with only a format counts too, so the grid draws it, for example a format of an agent far down.
	const used = useMemo(() => usedSize([...cells.keys(), ...formats.keys()]), [cells, formats]);
	const size = gridSize(used, selection);
	const names = useMemo(() => columnNames(size.columns), [size.columns]);
	const range = rangeOf(selection);
	const active = selection.anchor;
	const activeName = cellName(active);
	/** True when no edit is possible: for a viewer, and while the cells of the tab did not arrive. */
	const locked = readOnly || loading;

	function setEdit(next: Edit | null) {
		editRef.current = next;
		setEditState(next);
	}

	function select(next: Selection, options: { keepScroll?: boolean } = {}) {
		keepScrollRef.current = options.keepScroll === true;
		setSelection((current) =>
			samePos(current.anchor, next.anchor) && samePos(current.focus, next.focus) ? current : next,
		);
	}

	function move(rows: number, cols: number, extend: boolean) {
		select(moveSelection(selection, rows, cols, extend));
	}

	function selectRange(next: Range, options?: { keepScroll?: boolean }) {
		select({ anchor: { row: next.top, col: next.left }, focus: { row: next.bottom, col: next.right } }, options);
	}

	/** Sends changes to the store. Returns false, with a message, when an input is too long. */
	function apply(changes: CellChange[]): boolean {
		if (locked) return false;
		const long = tooLong(changes, SHEET_LIMITS.inputChars);
		if (long) {
			toast({
				message: `The input of ${long.cell} is too long. A cell holds at most ${SHEET_LIMITS.inputChars} characters.`,
				tone: "error",
			});
			return false;
		}
		const after = changes.filter((change) => inputAt(change.cell) !== change.input);
		if (after.length === 0) return true;
		remember({
			kind: "cells",
			before: after.map((change) => ({ cell: change.cell, input: inputAt(change.cell) })),
			after,
		});
		onCommit(after);
		return true;
	}

	/** Keeps a step for Undo. A new step clears Redo. */
	function remember(step: Step) {
		const history = memory.history;
		history.undo.push(step);
		if (history.undo.length > UNDO_STEPS) history.undo.shift();
		history.redo = [];
		redraw();
	}

	/** Changes the format of each selected cell, in one Undo step. A change that changes nothing makes no step. */
	function applyFormat(format: FormatPatch) {
		if (locked) return;
		const changes = [{ range: rangeName(range), format }];
		if (!changesFormats(formats, changes)) return;
		// The server refuses a sheet with more formatted cells than the limit. Refuse before the grid shows the change.
		if (applyFormatChanges(formats, changes).size > SHEET_LIMITS.formats) {
			toast({
				message: `A sheet can have at most ${SHEET_LIMITS.formats} cells with a format. Select fewer cells.`,
				tone: "error",
			});
			return;
		}
		remember({ kind: "formats", before: restoreFormats(formats, changes), after: changes });
		onFormat(changes);
	}

	/** Undo sends the inputs or the formats from before a step. Redo sends those of the step again. */
	function replay(from: "undo" | "redo") {
		if (locked) return;
		const history = memory.history;
		const entry = history[from].pop();
		if (!entry) return;
		history[from === "undo" ? "redo" : "undo"].push(entry);
		redraw();
		if (entry.kind === "formats") {
			onFormat(from === "undo" ? entry.before : entry.after);
			return;
		}
		const changes = from === "undo" ? entry.before : entry.after;
		onCommit(changes);
		const first = parseCell(changes[0]?.cell ?? "");
		if (first) select(selectCell(first));
	}

	function startEdit(mode: Edit["mode"], source: Edit["source"], first?: string, select?: Edit["select"]) {
		if (locked) return;
		const start = inputAt(activeName);
		setEdit({
			cell: active,
			value: first ?? start,
			mode,
			source,
			...(first === undefined ? { start } : {}),
			...(select ? { select } : {}),
		});
	}

	/**
	 * A function of the Σ menu. For one cell, an edit starts with the formula, and the person can
	 * change its range. For a range, the formulas go after the range, in one Undo step.
	 */
	function insertFunction(fn: SumFunction) {
		if (locked) return;
		const result = autoSum(fn, range, (cell) => cells.get(cell), SHEET_LIMITS);
		if (result.kind === "edit") {
			startEdit("keep", "cell", result.input, result.select);
			return;
		}
		if (result.kind === "refused") toast({ message: result.message, tone: "error" });
		else if (apply(result.changes)) selectRange(result.range);
		gridRef.current?.focus();
	}

	/**
	 * Ends the edit and keeps the input. With `rows` or `cols`, the selection then moves, and the
	 * focus goes back to the grid. A second call does nothing, so a blur after a key is safe.
	 */
	function commitEdit(moveBy?: { rows: number; cols: number }) {
		const current = editRef.current;
		if (!current) return;
		setEdit(null);
		// Somebody else can change the cell while it is open here. A person who typed nothing keeps that change.
		const typed = current.value !== current.start;
		const saved = !typed || apply([{ cell: cellName(current.cell), input: current.value }]);
		if (!moveBy) return;
		if (saved) select(selectCell(step(current.cell, moveBy.rows, moveBy.cols)));
		gridRef.current?.focus();
	}

	function cancelEdit() {
		setEdit(null);
		gridRef.current?.focus();
	}

	// The editor over the cell gets the focus when an edit starts, with the cursor after the text or
	// with the part of the text that the edit selects.
	const cellEditing = edit?.source === "cell";
	const editSelect = edit?.select;
	useLayoutEffect(() => {
		const editor = editorRef.current;
		if (!cellEditing || !editor) return;
		editor.focus();
		const [start, end] = editSelect ?? [editor.value.length, editor.value.length];
		editor.setSelectionRange(start, end);
	}, [cellEditing, editSelect]);

	const updateWindow = useCallback(() => {
		const scroll = scrollRef.current;
		if (!scroll) return;
		memory.scroll = { top: scroll.scrollTop, left: scroll.scrollLeft };
		const first = Math.max(0, Math.floor(scroll.scrollTop / ROW_HEIGHT) - SPARE_ROWS);
		const last = Math.floor((scroll.scrollTop + scroll.clientHeight) / ROW_HEIGHT) + SPARE_ROWS;
		setRowWindow((current) => (current.first === first && current.last === last ? current : { first, last }));
	}, [memory]);

	// The grid of a tab opens where it was: the scroll position, and the focus after a keyboard shortcut.
	useLayoutEffect(() => {
		const scroll = scrollRef.current;
		if (scroll && memory.scroll) {
			scroll.scrollTop = memory.scroll.top;
			scroll.scrollLeft = memory.scroll.left;
		}
		if (memory.focusOnOpen) {
			memory.focusOnOpen = false;
			gridRef.current?.focus();
		}
	}, [memory]);

	useEffect(() => {
		memory.selection = selection;
	}, [memory, selection]);

	useEffect(() => onSelect?.(activeName), [onSelect, activeName]);

	useEffect(() => {
		const scroll = scrollRef.current;
		if (!scroll) return;
		updateWindow();
		const observer = new ResizeObserver(updateWindow);
		observer.observe(scroll);
		return () => observer.disconnect();
	}, [updateWindow]);

	/** Scrolls until a cell is in view, clear of the headers. */
	const reveal = useCallback((pos: CellPos) => {
		const scroll = scrollRef.current;
		if (!scroll) return;
		const left = pos.col * COLUMN_WIDTH;
		const top = pos.row * ROW_HEIGHT;
		const width = scroll.clientWidth - HEAD_WIDTH;
		const height = scroll.clientHeight - ROW_HEIGHT;
		if (left < scroll.scrollLeft) scroll.scrollLeft = left;
		else if (left + COLUMN_WIDTH > scroll.scrollLeft + width) scroll.scrollLeft = left + COLUMN_WIDTH - width;
		if (top < scroll.scrollTop) scroll.scrollTop = top;
		else if (top + ROW_HEIGHT > scroll.scrollTop + height) scroll.scrollTop = top + ROW_HEIGHT - height;
	}, []);

	// After a move, the cell at the moving corner of the selection scrolls into view.
	useEffect(() => {
		if (keepScrollRef.current) keepScrollRef.current = false;
		else reveal(selection.focus);
	}, [selection, reveal]);

	useImperativeHandle(ref, () => ({
		show(cell) {
			const pos = parseCell(cell);
			if (!pos) return;
			commitEdit();
			select(selectCell(pos));
			// The cell can have the selection already, and be out of view.
			reveal(pos);
		},
	}));

	// The shortcut is for the full page, as in a doc: the focus can be in the formula bar.
	const canComment = onComment !== undefined;
	const commentRef = useRef(onComment);
	commentRef.current = onComment;
	useEffect(() => {
		if (!canComment) return;
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			// With Option, a Mac gives a different character for the key.
			if (event.code !== "KeyM" || !event.altKey || !(MAC ? event.metaKey : event.ctrlKey)) return;
			event.preventDefault();
			commentRef.current?.();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [canComment]);

	useEffect(() => {
		const stop = () => {
			draggingRef.current = false;
		};
		window.addEventListener("pointerup", stop);
		window.addEventListener("pointercancel", stop);
		return () => {
			window.removeEventListener("pointerup", stop);
			window.removeEventListener("pointercancel", stop);
		};
	}, []);

	function selectHit(hit: Hit, extend: boolean) {
		commitEdit();
		if (hit === "corner") {
			select({ anchor: FIRST_CELL, focus: { row: size.rows - 1, col: size.columns - 1 } }, { keepScroll: true });
		} else if (hit.kind === "column") {
			const from = extend ? selection.anchor.col : hit.col;
			select({ anchor: { row: 0, col: from }, focus: { row: size.rows - 1, col: hit.col } }, { keepScroll: true });
		} else if (hit.kind === "row") {
			const from = extend ? selection.anchor.row : hit.row;
			select({ anchor: { row: from, col: 0 }, focus: { row: hit.row, col: size.columns - 1 } }, { keepScroll: true });
		} else {
			select(extend ? { anchor: selection.anchor, focus: hit.pos } : selectCell(hit.pos));
		}
	}

	// A mouse selects when the button goes down, and a drag then grows the range. A finger selects
	// with a tap, so a touch that scrolls the grid does not move the selection.
	function onPointerDown(event: PointerEvent<HTMLTableElement>) {
		pointerTypeRef.current = event.pointerType;
		if (event.pointerType !== "mouse" || event.button !== 0) return;
		const hit = hitOf(event.target);
		if (!hit) return;
		selectHit(hit, event.shiftKey);
		draggingRef.current = hit !== "corner" && hit.kind === "cell";
	}

	function onPointerMove(event: PointerEvent<HTMLTableElement>) {
		if (!draggingRef.current || (event.buttons & 1) === 0) return;
		const hit = hitOf(event.target);
		if (hit && hit !== "corner" && hit.kind === "cell") select({ anchor: selection.anchor, focus: hit.pos });
	}

	function onClick(event: MouseEvent<HTMLTableElement>) {
		if (pointerTypeRef.current === "mouse") return;
		const hit = hitOf(event.target);
		if (hit) selectHit(hit, event.shiftKey);
	}

	function onDoubleClick(event: MouseEvent<HTMLTableElement>) {
		const hit = hitOf(event.target);
		if (hit && hit !== "corner" && hit.kind === "cell") startEdit("keep", "cell");
	}

	function onGridKeyDown(event: KeyboardEvent<HTMLTableElement>) {
		if (event.nativeEvent.isComposing) return;
		const command = event.ctrlKey || event.metaKey;
		// Ctrl without Alt and Shift. AltGr is Ctrl with Alt on Windows, and it types \ on some layouts.
		const plainCommand = command && !event.altKey && !event.shiftKey;
		const leave = leaveRef.current;
		leaveRef.current = false;
		// Alt with an up or down arrow, or Ctrl+Shift with Page Up or Page Down, shows the tab before or the next tab.
		const nextTab =
			(event.altKey && event.key === "ArrowDown") || (command && event.shiftKey && event.key === "PageDown");
		const tabBefore =
			(event.altKey && event.key === "ArrowUp") || (command && event.shiftKey && event.key === "PageUp");
		if (nextTab || tabBefore) {
			event.preventDefault();
			onSwitchTab(nextTab ? 1 : -1);
			return;
		}
		const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 0) / ROW_HEIGHT) - 2);
		switch (event.key) {
			case "ArrowUp":
				move(-1, 0, event.shiftKey);
				break;
			case "ArrowDown":
				move(1, 0, event.shiftKey);
				break;
			case "ArrowLeft":
				move(0, -1, event.shiftKey);
				break;
			case "ArrowRight":
				move(0, 1, event.shiftKey);
				break;
			case "PageUp":
				move(-page, 0, event.shiftKey);
				break;
			case "PageDown":
				move(page, 0, event.shiftKey);
				break;
			case "Tab":
				// After Escape, Tab goes to the next control of the page, so the grid is not a keyboard trap.
				if (leave) return;
				move(0, event.shiftKey ? -1 : 1, false);
				break;
			case "Enter":
				if (event.shiftKey) move(-1, 0, false);
				else if (locked) move(1, 0, false);
				else startEdit("keep", "cell");
				break;
			case "F2":
				startEdit("keep", "cell");
				break;
			case "Home": {
				const target = command ? FIRST_CELL : { row: selection.focus.row, col: 0 };
				select(event.shiftKey ? { anchor: selection.anchor, focus: target } : selectCell(target));
				break;
			}
			case "Delete":
			case "Backspace":
				if (!readOnly) apply(clearChanges(cells.keys(), range));
				break;
			case "Escape":
				leaveRef.current = true;
				return;
			default: {
				const key = event.key.toLowerCase();
				if (command && key === "a") {
					select({ anchor: FIRST_CELL, focus: { row: size.rows - 1, col: size.columns - 1 } }, { keepScroll: true });
				} else if (command && key === "z") {
					replay(event.shiftKey ? "redo" : "undo");
				} else if (command && key === "y") {
					replay("redo");
				} else if (plainCommand && key === "b") {
					applyFormat({ bold: activeFormat?.bold !== true });
				} else if (plainCommand && key === "i") {
					applyFormat({ italic: activeFormat?.italic !== true });
				} else if (plainCommand && key === "\\") {
					applyFormat(CLEAR_FORMAT);
				} else if (event.altKey && !command && (event.key === "=" || event.key === "≠" || event.code === "Equal")) {
					// Alt+= adds a SUM, as in other spreadsheets. On a Mac, ⌥= types ≠, or a different
					// character on some layouts, so the key of = also counts.
					insertFunction("SUM");
				} else if (!command && !event.altKey && event.key.length === 1 && !locked) {
					// A typed character starts an edit that replaces the input of the cell.
					startEdit("replace", "cell", event.key);
				} else {
					return;
				}
			}
		}
		event.preventDefault();
	}

	function onEditorKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		if (event.nativeEvent.isComposing) return;
		const arrows: Record<string, { rows: number; cols: number }> = {
			ArrowUp: { rows: -1, cols: 0 },
			ArrowDown: { rows: 1, cols: 0 },
			ArrowLeft: { rows: 0, cols: -1 },
			ArrowRight: { rows: 0, cols: 1 },
		};
		const arrow = editRef.current?.mode === "replace" ? arrows[event.key] : undefined;
		if (event.key === "Enter") commitEdit({ rows: event.shiftKey ? -1 : 1, cols: 0 });
		else if (event.key === "Tab") commitEdit({ rows: 0, cols: event.shiftKey ? -1 : 1 });
		else if (event.key === "Escape") cancelEdit();
		else if (arrow) commitEdit(arrow);
		else return;
		event.preventDefault();
	}

	function onBarKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		if (event.nativeEvent.isComposing) return;
		if (event.key === "Enter") commitEdit({ rows: event.shiftKey ? -1 : 1, cols: 0 });
		else if (event.key === "Escape") cancelEdit();
		else return;
		event.preventDefault();
	}

	function changeEdit(value: string) {
		const current = editRef.current;
		if (current) setEdit({ ...current, value });
	}

	// The clipboard has the inputs of the range, so a paste keeps each formula.
	function onCopy(event: ClipboardEvent<HTMLTableElement>) {
		event.clipboardData.setData("text/plain", formatTsv(rangeInputs(range, inputAt)));
		event.preventDefault();
	}

	function onCut(event: ClipboardEvent<HTMLTableElement>) {
		onCopy(event);
		if (!readOnly) apply(clearChanges(cells.keys(), range));
	}

	function onPaste(event: ClipboardEvent<HTMLTableElement>) {
		event.preventDefault();
		if (readOnly) return;
		const block = parseTsv(event.clipboardData.getData("text/plain"));
		const paste = pasteChanges(block, range, SHEET_LIMITS);
		if (paste && apply(paste.changes)) selectRange(paste.range, { keepScroll: true });
	}

	function goToName() {
		const pos = parseCell(nameDraft ?? "");
		setNameDraft(null);
		if (!pos) return;
		select(selectCell(pos));
		gridRef.current?.focus();
	}

	const first = Math.min(rowWindow.first, size.rows - 1);
	const last = Math.min(rowWindow.last, size.rows - 1);
	const rows: number[] = [];
	for (let row = first; row <= last; row++) rows.push(row);
	// The others can select a cell that the grid does not draw.
	const marks = others.flatMap((other) => {
		const pos = parseCell(other.cell);
		return pos && pos.row >= first && pos.row <= last && pos.col < size.columns ? [{ other, pos }] : [];
	});
	const activeDrawn = active.row >= first && active.row <= last;
	const activeFormat = formats.get(activeName);
	const activeComments = comments.get(activeName) ?? 0;
	const barValue = edit ? edit.value : inputAt(activeName);

	return (
		<div className="sheet-editor">
			{!readOnly && (
				<SheetToolbar
					gridId={gridId}
					disabled={loading}
					canUndo={memory.history.undo.length > 0}
					canRedo={memory.history.redo.length > 0}
					format={activeFormat}
					decimals={decimalsShown(cells.get(activeName)?.text ?? "", activeFormat)}
					onUndo={() => {
						replay("undo");
						gridRef.current?.focus();
					}}
					onRedo={() => {
						replay("redo");
						gridRef.current?.focus();
					}}
					onFormat={applyFormat}
					onFunction={insertFunction}
				/>
			)}
			<div className="sheet-bar">
				<input
					className="sheet-name-box"
					aria-label="Active cell. Type a cell, then press Enter to go to it"
					spellCheck={false}
					autoComplete="off"
					value={nameDraft ?? activeName}
					onChange={(event) => setNameDraft(event.target.value)}
					onFocus={(event) => event.currentTarget.select()}
					onBlur={() => setNameDraft(null)}
					onKeyDown={(event) => {
						if (event.key === "Enter") goToName();
						else if (event.key === "Escape") {
							setNameDraft(null);
							gridRef.current?.focus();
						}
					}}
				/>
				<span className="sheet-fx" aria-hidden="true">
					fx
				</span>
				<input
					className="sheet-formula"
					aria-label={`Input of cell ${activeName}`}
					spellCheck={false}
					autoComplete="off"
					readOnly={locked}
					value={barValue}
					onFocus={() => {
						if (!editRef.current) startEdit("keep", "bar");
					}}
					onChange={(event) => changeEdit(event.target.value)}
					onKeyDown={onBarKeyDown}
					onBlur={() => commitEdit()}
				/>
				{loading && (
					<span className="sheet-loading" role="status">
						<span className="spinner spinner-small" aria-hidden="true" />
						Loading
					</span>
				)}
				{onComment && (
					<button
						type="button"
						className="icon-button icon-button-small sheet-comment-button"
						aria-label={activeComments > 0 ? `Show the comments of ${activeName}` : `Comment on ${activeName}`}
						aria-keyshortcuts={MAC ? "Meta+Alt+M" : "Control+Alt+M"}
						title={`${activeComments > 0 ? "Show the comments" : "Comment"} (${MAC ? "⌥⌘M" : "Ctrl+Alt+M"})`}
						onClick={onComment}
					>
						<Icon name="chat" size={18} />
					</button>
				)}
				{readOnly && <span className="sheet-view-only">View only</span>}
			</div>
			<div ref={scrollRef} className="sheet-scroll" onScroll={updateWindow}>
				<div className="sheet-canvas" style={{ ...GRID_STYLE, width: HEAD_WIDTH + size.columns * COLUMN_WIDTH }}>
					<table
						ref={gridRef}
						id={gridId}
						// biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: a table is the element for a grid. The grid has the focus, and aria-activedescendant names the active cell.
						role="grid"
						tabIndex={0}
						className="sheet-grid"
						aria-label={`Cells of ${name}`}
						aria-describedby={hintId}
						aria-rowcount={size.rows + 1}
						aria-colcount={size.columns + 1}
						aria-multiselectable="true"
						aria-readonly={locked}
						aria-busy={loading}
						aria-activedescendant={activeDrawn ? cellId(gridId, activeName) : undefined}
						onKeyDown={onGridKeyDown}
						onPointerDown={onPointerDown}
						onPointerMove={onPointerMove}
						onClick={onClick}
						onDoubleClick={onDoubleClick}
						onCopy={onCopy}
						onCut={onCut}
						onPaste={onPaste}
					>
						<colgroup>
							<col className="sheet-col-first" />
							{names.map((column) => (
								<col key={column} className="sheet-col" />
							))}
						</colgroup>
						<thead>
							<ColumnHeads names={names} left={range.left} right={range.right} />
						</thead>
						<tbody>
							{first > 0 && <SpacerRow columns={size.columns} height={first * ROW_HEIGHT} />}
							{rows.map((row) => {
								const selected = row >= range.top && row <= range.bottom;
								return (
									<SheetRow
										key={row}
										gridId={gridId}
										row={row}
										names={names}
										cells={cells}
										formats={formats}
										comments={comments}
										left={selected ? range.left : -1}
										right={selected ? range.right : -1}
										activeCol={row === active.row ? active.col : -1}
									/>
								);
							})}
							{last < size.rows - 1 && (
								<SpacerRow columns={size.columns} height={(size.rows - 1 - last) * ROW_HEIGHT} />
							)}
						</tbody>
					</table>
					{/* The list in the header names the others for a screen reader. The name shows for a short time
					after each move, so it does not cover the cell below. The cell in the key starts that time again. */}
					{marks.map(({ other, pos }) => (
						<div
							key={`${other.clientId} ${other.cell}`}
							className={`sheet-other live-color-${cursorColor(other.principalId)}`}
							aria-hidden="true"
							style={{
								left: HEAD_WIDTH + pos.col * COLUMN_WIDTH,
								top: (pos.row + 1) * ROW_HEIGHT,
								width: COLUMN_WIDTH,
								height: ROW_HEIGHT,
							}}
						>
							<span className="sheet-other-name">{other.name}</span>
						</div>
					))}
					{edit?.source === "cell" && (
						<input
							ref={editorRef}
							className="sheet-cell-editor"
							aria-label={`Input of cell ${cellName(edit.cell)}`}
							spellCheck={false}
							autoComplete="off"
							value={edit.value}
							style={{
								left: HEAD_WIDTH + edit.cell.col * COLUMN_WIDTH,
								top: (edit.cell.row + 1) * ROW_HEIGHT,
								width: Math.max(COLUMN_WIDTH, Math.min(480, edit.value.length * 8 + 24)),
							}}
							onChange={(event) => changeEdit(event.target.value)}
							onKeyDown={onEditorKeyDown}
							onBlur={() => commitEdit()}
						/>
					)}
				</div>
			</div>
			<p id={hintId} className="visually-hidden">
				{readOnly
					? "Use the arrow keys to move. Press Alt with the up or down arrow to go to a different tab. Press Escape, then Tab, to leave the grid."
					: "Use the arrow keys to move. Press Enter to change a cell. Press Alt with = to add a SUM. Press Alt with the up or down arrow to go to a different tab. Press Escape, then Tab, to leave the grid."}
			</p>
		</div>
	);
}
