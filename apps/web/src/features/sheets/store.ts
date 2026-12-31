import {
	ApiError,
	type Cell,
	type CellFormat,
	type DocSocketEditor,
	type DriveItem,
	SHEET_LIMITS,
	type Tab,
} from "@asterra/contracts";
import type { SaveState } from "../drive/DocumentHeader.tsx";
import { canComment, canEdit } from "../drive/model.ts";
import { applyCells, type CellChange, toCellMap, type ViewCell, viewCells } from "./cells.ts";
import { applyFormatChanges, cellCount, type FormatChange, formatsOf } from "./formats.ts";

// The state of one open sheet: its tabs, the cells of each tab from the server, the changes that
// wait for the server, and the save queue. The store has no DOM use. The page gives it the calls that
// it needs.

/** One tab of a sheet as `sheets.get` and `sheets.update_cells` return it. */
export interface SheetData {
	item: DriveItem;
	revision: number;
	tabs: Tab[];
	/** The tab of `cells`. */
	tab_id: string;
	cells: Cell[];
}

/** The answer of `sheets.update_cells` and `sheets.format_cells`. */
export interface WriteData extends SheetData {
	/** False when the write changed nothing, so somebody else made `revision`. */
	changed: boolean;
}

/** The answer of an operation that changes the tabs. `tab_id` is the new tab of an add or a copy. */
export interface TabsData {
	item: DriveItem;
	revision: number;
	tabs: Tab[];
	tab_id?: string;
}

/** A change to the tabs, as the tab bar asks for it. */
export type TabAction =
	| { kind: "add" }
	| { kind: "rename"; tabId: string; name: string }
	| { kind: "move"; tabId: string; index: number }
	| { kind: "duplicate"; tabId: string }
	| { kind: "delete"; tabId: string };

export interface SheetApi {
	/** `sheets.get`: each cell of a tab. Without a tab, the first tab. */
	get(tabId?: string): Promise<SheetData>;
	/** `sheets.update_cells`: the answer has each cell of the tab whose input or result this change changed. */
	update(cells: CellChange[], tabId: string): Promise<WriteData>;
	/** `sheets.format_cells`: the answer has each cell of the tab whose format this change changed. */
	format(changes: FormatChange[], tabId: string): Promise<WriteData>;
	/** `sheets.add_tab`, `sheets.rename_tab`, `sheets.move_tab`, `sheets.duplicate_tab` or `sheets.delete_tab`. */
	changeTab(action: TabAction): Promise<TabsData>;
}

export interface SheetSnapshot {
	status: "loading" | "ready" | "error";
	/** The error of the first load. */
	loadError: unknown;
	item: DriveItem | null;
	/** The revision of the cells of the active tab. */
	revision: number;
	tabs: readonly Tab[];
	/** The id of the tab that the grid shows. */
	activeTab: string;
	/** True while the cells of the active tab did not arrive, or are older than a rename of a tab. */
	tabLoading: boolean;
	/** The cells of the active tab for the grid, with the changes that wait on top. */
	cells: ReadonlyMap<string, ViewCell>;
	/** The format of each cell of the active tab that has one, also of a cell without an input, with the changes that wait on top. */
	formats: ReadonlyMap<string, CellFormat>;
	saveState: SaveState;
	/** The error of the last save, while `saveState` is `error` or `conflict`. */
	saveError: unknown;
}

function isConflict(error: unknown): boolean {
	return error instanceof ApiError && error.code === "conflict";
}

function isNotFound(error: unknown): boolean {
	return error instanceof ApiError && error.code === "not_found";
}

/** True for an error that the same request gets again: the server refused the change itself. */
function isRefused(error: unknown): boolean {
	return error instanceof ApiError && (error.code === "invalid" || error.code === "payload_too_large");
}

/**
 * The parts of format changes for the requests, in order: each part has at most cellsPerUpdate
 * changes and formatCellsPerCall cells.
 */
function formatParts(changes: readonly FormatChange[]): FormatChange[][] {
	const parts: FormatChange[][] = [];
	let part: FormatChange[] = [];
	let cells = 0;
	for (const change of changes) {
		const count = cellCount(change.range);
		const full = part.length >= SHEET_LIMITS.cellsPerUpdate || cells + count > SHEET_LIMITS.formatCellsPerCall;
		if (part.length > 0 && full) {
			parts.push(part);
			part = [];
			cells = 0;
		}
		part.push(change);
		cells += count;
	}
	if (part.length > 0) parts.push(part);
	return parts;
}

/** The time between two reads of the active tab after changes of others. */
export const READ_INTERVAL_MS = 1000;
/** The wait after a read that failed. */
const READ_RETRY_MS = 5000;
/** The times that a change goes again after `conflict`, and the longest wait before the first time. */
const CONFLICT_RETRIES = 3;
export const CONFLICT_WAIT_MS = 500;

/** The cells of a tab from the server, and the revision of the sheet that they are complete for. */
interface TabCells {
	revision: number;
	/**
	 * The revision of the last change of this page in `cells`. It is higher than `revision` when others changed the
	 * sheet between the two. An older read does not have the change, so it does not replace the cells.
	 */
	own: number;
	cells: Map<string, Cell>;
}

const NO_CHANGES: ReadonlyMap<string, string> = new Map();

/** Format changes of one tab, in order. */
interface FormatJob {
	tab: string;
	changes: FormatChange[];
}

export class SheetStore {
	private readonly api: SheetApi;
	private readonly listeners = new Set<() => void>();
	private status: SheetSnapshot["status"] = "loading";
	private loadError: unknown = null;
	private item: DriveItem | null = null;
	private tabs: Tab[] = [];
	/** The revision of the sheet that `tabs` comes from. An older answer does not change the tabs. */
	private tabsRevision = -1;
	private active = "";
	/** The cells of each tab that the page read. */
	private server = new Map<string, TabCells>();
	/**
	 * The tabs whose cells can be older than a rename, with the revision of the rename. A rename
	 * changes the formulas of each tab that refers to the old name, so older cells show the old name.
	 * The grid shows them without edits until a read of the tab at that revision or later.
	 */
	private staleUntil = new Map<string, number>();
	/** The changes that no request has yet, by tab. */
	private waiting = new Map<string, Map<string, string>>();
	/** The changes of the request that is in progress. */
	private sending: { tab: string; cells: Map<string, string> } | null = null;
	/** The format changes that no request has yet, in order. */
	private formatWaiting: FormatJob[] = [];
	/** The format changes of the request that is in progress. */
	private formatSending: FormatJob | null = null;
	private saveState: SaveState = "saved";
	private saveError: unknown = null;
	/** The save or the change of the tabs that is in progress. One runs at a time. */
	private running: Promise<void> | null = null;
	/** Grows with each local change. The item of an answer to a read that started before the change is dropped. */
	private epoch = 0;
	/** The newest revision that the socket of the sheet told. */
	private newest = 0;
	/** True when the item is old: the role of the person changed. */
	private itemOld = false;
	/** The time of the last read of the active tab, and the wait for the next one. */
	private readAt = 0;
	private readTimer: ReturnType<typeof setTimeout> | null = null;
	/** The tab that this page deletes now. */
	private deleting: string | null = null;
	private closed = false;
	private readonly onTabGone: (name: string) => void;
	/** The cells and the formats for the grid. Null after a change: the next snapshot makes them again. */
	private view: { cells: Map<string, ViewCell>; formats: Map<string, CellFormat> } | null = null;
	private snapshot: SheetSnapshot;

	/** `onTabGone` gets the name of the open tab when somebody else deleted it. The store then shows the first tab. */
	constructor(api: SheetApi, onTabGone: (name: string) => void = () => {}) {
		this.api = api;
		this.onTabGone = onTabGone;
		this.snapshot = this.makeSnapshot();
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};

	getSnapshot = (): SheetSnapshot => this.snapshot;

	/** Gets the first tab of the sheet for the first time, or again after the first load failed. */
	async load(): Promise<void> {
		this.status = "loading";
		this.loadError = null;
		this.closed = false;
		this.emit();
		try {
			const data = await this.api.get();
			this.active = data.tab_id;
			this.take(data, null);
			this.status = "ready";
		} catch (error) {
			this.status = "error";
			this.loadError = error;
		}
		this.emit();
	}

	/** The input of a cell as the grid shows it. Empty for a cell without an input. */
	inputOf(cell: string, tab: string = this.active): string {
		const sending = this.sending?.tab === tab ? this.sending.cells : NO_CHANGES;
		return this.waiting.get(tab)?.get(cell) ?? sending.get(cell) ?? this.server.get(tab)?.cells.get(cell)?.input ?? "";
	}

	/**
	 * Changes cells of a tab. The grid shows the new inputs at once, and the store sends them to the
	 * server. A change that gives a cell the input that it has is dropped. A viewer cannot change cells.
	 * Nobody can change a tab whose cells did not arrive, because the old inputs are not known.
	 */
	commit(changes: readonly CellChange[], tab: string = this.active): void {
		const known = this.server.has(tab) && !this.staleUntil.has(tab);
		if (!this.canEdit() || !this.tabs.some((entry) => entry.id === tab) || !known) return;
		let changed = false;
		for (const { cell, input } of changes) {
			if (this.inputOf(cell, tab) === input) continue;
			let list = this.waiting.get(tab);
			if (!list) {
				list = new Map();
				this.waiting.set(tab, list);
			}
			list.set(cell, input);
			changed = true;
		}
		if (!changed) return;
		this.view = null;
		this.epoch++;
		if (!this.running) this.saveState = "unsaved";
		this.emit();
		void this.flush();
	}

	/**
	 * Changes the formats of cells of a tab. The grid shows the new formats at once, and the store
	 * sends them after the changes of cells that wait. A viewer cannot change formats, and nobody can
	 * change a tab whose cells did not arrive.
	 */
	format(changes: readonly FormatChange[], tab: string = this.active): void {
		const known = this.server.has(tab) && !this.staleUntil.has(tab);
		if (!this.canEdit() || !this.tabs.some((entry) => entry.id === tab) || !known || changes.length === 0) return;
		this.formatWaiting.push({ tab, changes: [...changes] });
		this.view = null;
		this.epoch++;
		if (!this.running) this.saveState = "unsaved";
		this.emit();
		void this.flush();
	}

	/** Shows a different tab. The grid shows the cells that the page has, and the store gets the tab again. */
	selectTab(tab: string): void {
		if (tab === this.active || !this.tabs.some((entry) => entry.id === tab)) return;
		this.active = tab;
		this.view = null;
		this.emit();
		void this.loadTab(tab);
	}

	/**
	 * Adds, renames, moves, copies or deletes a tab. The changes of cells that wait go to the server
	 * first. When they do not save, the change of the tabs stops, so a copy cannot miss them. Only the
	 * delete of the tab that has them continues. The grid then shows the new tab of an add or a copy.
	 * The active tab is read again, because a change to the tabs can change its formulas. Throws the
	 * error of the server.
	 */
	async changeTab(action: TabAction): Promise<void> {
		if (!this.canEdit()) return;
		try {
			await this.exclusive(async () => {
				const saved = await this.sendWaiting();
				const unsaved = [...this.waiting.keys(), ...this.formatWaiting.map((job) => job.tab)];
				const onlyDeleted = unsaved.every((tab) => action.kind === "delete" && tab === action.tabId);
				if (!saved && !onlyDeleted) {
					throw new Error("Your last changes are not saved. Try again or discard them, then change the tabs.");
				}
				if (action.kind === "delete") this.deleting = action.tabId;
				const answer = await this.api.changeTab(action);
				this.item = answer.item;
				this.setTabs(answer.tabs, answer.revision);
				if (answer.tab_id) this.active = answer.tab_id;
				// Each tab, also one whose read is in progress: that read can arrive with cells from before the rename.
				if (action.kind === "rename") for (const { id } of this.tabs) this.staleUntil.set(id, answer.revision);
				this.prune();
				// The page sees the new tabs at once, also when the next read fails.
				this.emit();
				this.take(await this.fetchTab(this.active), null);
				this.emit();
			});
		} finally {
			this.deleting = null;
			// Changes that came during the change of the tabs go now. After a failed save, Try again sends them.
			const failed = this.saveState === "error" || this.saveState === "conflict";
			if (this.pending() > 0 && !failed) void this.flush();
		}
	}

	/** Sends the changes again after a save failed. */
	retry(): void {
		void this.flush();
	}

	/** Drops the changes that the server does not have, and gets the active tab again. */
	async discard(): Promise<void> {
		if (this.running) return;
		const epoch = ++this.epoch;
		const data = await this.fetchTab(this.active);
		if (epoch !== this.epoch || this.running) return;
		this.waiting.clear();
		this.formatWaiting = [];
		this.server.delete(data.tab_id);
		this.take(data, null);
		this.saveState = "saved";
		this.saveError = null;
		this.emit();
	}

	/**
	 * Gets the active tab again, to show the changes of other people. The changes of this page that wait stay on top.
	 * Returns false when the read failed.
	 */
	async refresh(): Promise<boolean> {
		if (this.status !== "ready") return true;
		const epoch = this.epoch;
		try {
			this.take(await this.fetchTab(this.active), epoch);
		} catch {
			return false;
		}
		this.emit();
		return true;
	}

	/** The socket told a revision of the sheet. The store reads the active tab when its cells are older. */
	follow(revision: number): void {
		this.newest = Math.max(this.newest, revision);
		this.catchUp();
	}

	/** The socket told what the person can do. The store reads the item when it allows something else. */
	followRole(role: DocSocketEditor["role"]): void {
		if (!this.item) return;
		const now = this.item.trashed ? null : this.item.role;
		if (canEdit(now) === canEdit(role) && canComment(now) === canComment(role)) return;
		this.itemOld = true;
		this.catchUp();
	}

	/** The page closes. The changes that wait still go to the server, and no read starts. */
	close(): void {
		this.closed = true;
		if (this.readTimer !== null) clearTimeout(this.readTimer);
		this.readTimer = null;
	}

	/** Reads the active tab when others changed the sheet after its cells, or when the item is old, at most one time in `READ_INTERVAL_MS`. */
	private catchUp(wait = READ_INTERVAL_MS): void {
		// The answer of a save has the cells of its revision. The end of the save calls this again.
		if (this.closed || this.status !== "ready" || this.running || this.readTimer !== null) return;
		const cached = this.server.get(this.active);
		const old =
			this.itemOld ||
			!cached ||
			this.staleUntil.has(this.active) ||
			cached.revision < Math.max(this.newest, cached.own);
		if (!old) return;
		const due = Math.max(0, this.readAt + wait - Date.now());
		this.readTimer = setTimeout(async () => {
			const read = await this.refresh();
			this.readTimer = null;
			this.catchUp(read ? READ_INTERVAL_MS : READ_RETRY_MS);
		}, due);
	}

	/** Keeps the item after a rename or a star change in the header. */
	setItem(item: DriveItem): void {
		this.epoch++;
		this.item = item;
		this.emit();
	}

	/** True while a change is not on the server. */
	hasUnsaved(): boolean {
		return this.running !== null || this.pending() > 0;
	}

	private canEdit(): boolean {
		return this.status === "ready" && canEdit(this.item?.role ?? null) && !this.item?.trashed;
	}

	/** The count of the changes that no request has yet. */
	private pending(): number {
		let count = this.formatWaiting.length;
		for (const list of this.waiting.values()) count += list.size;
		return count;
	}

	/** Runs one save or one change of the tabs at a time, so the changes of this page keep their order. */
	private async exclusive(task: () => Promise<void>): Promise<void> {
		while (this.running) await this.running;
		let release = () => {};
		this.running = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			await task();
		} finally {
			this.running = null;
			release();
			this.catchUp();
		}
	}

	/** Gets a tab. When somebody deleted the tab, it gets the first tab. */
	private async fetchTab(tab: string): Promise<SheetData> {
		this.readAt = Date.now();
		try {
			return await this.api.get(tab);
		} catch (error) {
			if (isNotFound(error)) return this.api.get();
			throw error;
		}
	}

	private async loadTab(tab: string): Promise<void> {
		const epoch = this.epoch;
		try {
			this.take(await this.fetchTab(tab), epoch);
		} catch {
			this.catchUp(READ_RETRY_MS);
			return;
		}
		this.emit();
		this.catchUp();
	}

	private setTabs(tabs: Tab[], revision: number): void {
		if (revision < this.tabsRevision) return;
		const open = this.tabs.find((tab) => tab.id === this.active);
		const gone = open !== undefined && open.id !== this.deleting && !tabs.some((tab) => tab.id === open.id);
		if (gone) this.onTabGone(open.name);
		this.tabs = tabs;
		this.tabsRevision = revision;
	}

	/**
	 * Keeps a tab from the server. The cells replace the cells of the tab only when they are newer, and have the last
	 * change of this page.
	 * With `epoch`, the item changes only when no local change came after that epoch.
	 */
	private take(data: SheetData, epoch: number | null): void {
		if (epoch === null || epoch === this.epoch) {
			this.item = data.item;
			this.itemOld = false;
		}
		this.setTabs(data.tabs, data.revision);
		const cached = this.server.get(data.tab_id);
		if (!cached || (data.revision > cached.revision && data.revision >= cached.own)) {
			const { revision } = data;
			this.server.set(data.tab_id, { revision, own: revision, cells: toCellMap(data.cells) });
			if (data.tab_id === this.active) this.view = null;
		}
		const until = this.staleUntil.get(data.tab_id);
		if (until !== undefined && data.revision >= until) this.staleUntil.delete(data.tab_id);
		this.prune();
	}

	/** Drops the cells and the changes of tabs that do not exist now. Without its tab, the grid shows the first tab. */
	private prune(): void {
		const ids = new Set(this.tabs.map((tab) => tab.id));
		for (const id of [...this.server.keys(), ...this.waiting.keys()]) {
			if (ids.has(id)) continue;
			this.server.delete(id);
			this.waiting.delete(id);
			this.staleUntil.delete(id);
		}
		this.formatWaiting = this.formatWaiting.filter((job) => ids.has(job.tab));
		if (!ids.has(this.active) && this.tabs[0]) {
			this.active = this.tabs[0].id;
			this.view = null;
		}
	}

	/** Sends the waiting changes, one request at a time. Changes that arrive during a request go into the next one. */
	private async flush(): Promise<void> {
		if (this.running || this.status !== "ready") return;
		await this.exclusive(async () => {
			await this.sendWaiting();
		});
	}

	/** The next changes of one tab to send. One call takes at most cellsPerUpdate cells, so a large paste goes in parts. */
	private nextBatch(): { tab: string; cells: Map<string, string> } | null {
		for (const [tab, list] of this.waiting) {
			const cells = new Map([...list].slice(0, SHEET_LIMITS.cellsPerUpdate));
			for (const cell of cells.keys()) list.delete(cell);
			if (list.size === 0) this.waiting.delete(tab);
			if (cells.size > 0) return { tab, cells };
		}
		return null;
	}

	/** Sends each waiting change. Returns false when a save failed: the changes then wait again. */
	private async sendWaiting(): Promise<boolean> {
		// A change can arrive during each request, also during a format request, so the loop runs until
		// both queues are empty.
		while (this.pending() > 0) {
			if (!(await this.sendCells()) || !(await this.sendFormatJobs())) return false;
		}
		this.saveState = "saved";
		this.emit();
		return true;
	}

	/** Sends the waiting changes of cells. Returns false when a save failed: the changes then wait again. */
	private async sendCells(): Promise<boolean> {
		for (let batch = this.nextBatch(); batch; batch = this.nextBatch()) {
			this.sending = batch;
			this.view = null;
			this.saveState = "saving";
			this.saveError = null;
			this.emit();
			try {
				await this.send(batch.tab, batch.cells);
			} catch (error) {
				if (isNotFound(error)) await this.readTabs();
				// The changes wait again, while their tab exists. A newer change to the same cell stays.
				if (this.tabs.some((tab) => tab.id === batch.tab)) {
					this.waiting.set(batch.tab, new Map([...batch.cells, ...(this.waiting.get(batch.tab) ?? [])]));
				}
				this.sending = null;
				this.view = null;
				this.saveState = isConflict(error) ? "conflict" : "error";
				this.saveError = error;
				this.emit();
				return false;
			}
			this.sending = null;
			this.view = null;
		}
		return true;
	}

	/**
	 * Sends the waiting format changes. Returns false when a save failed. A change that the server
	 * refuses, for example over the limit of formats, goes away: the same request would get the same
	 * answer. Other changes wait again.
	 */
	private async sendFormatJobs(): Promise<boolean> {
		for (let job = this.formatWaiting.shift(); job; job = this.formatWaiting.shift()) {
			this.formatSending = job;
			this.saveState = "saving";
			this.saveError = null;
			this.emit();
			try {
				await this.sendFormats(job);
			} catch (error) {
				if (isNotFound(error)) await this.readTabs();
				// The changes wait again, first, while their tab exists. A part that the server has gets
				// the same formats again, because the changes apply in order.
				if (!isRefused(error) && this.tabs.some((tab) => tab.id === job.tab)) this.formatWaiting.unshift(job);
				this.formatSending = null;
				this.view = null;
				this.saveState = isConflict(error) ? "conflict" : "error";
				this.saveError = error;
				this.emit();
				return false;
			}
			this.formatSending = null;
			this.view = null;
		}
		return true;
	}

	/** Sends format changes in parts, in order. */
	private async sendFormats(job: FormatJob): Promise<void> {
		for (const part of formatParts(job.changes)) {
			const answer = await this.sendAgain(() => this.api.format(part, job.tab));
			this.keepAnswer(job.tab, answer);
		}
	}

	/** Gets the tabs again after a save to a tab that does not exist now. */
	private async readTabs(): Promise<void> {
		try {
			this.take(await this.api.get(), null);
		} catch {
			// The sheet itself is gone, or the network is. The error of the save says so.
		}
	}

	private async send(tab: string, batch: ReadonlyMap<string, string>): Promise<void> {
		const cells = [...batch].map(([cell, input]) => ({ cell, input }));
		this.keepAnswer(tab, await this.sendAgain(() => this.api.update(cells, tab)));
	}

	/**
	 * Sends a change, and sends it again after `conflict`. A change names no revision, so `conflict` means only that too
	 * many others write the sheet now.
	 */
	private async sendAgain(send: () => Promise<WriteData>): Promise<WriteData> {
		for (let retry = 1; ; retry++) {
			try {
				return await send();
			} catch (error) {
				if (!isConflict(error) || retry > CONFLICT_RETRIES) throw error;
				await new Promise((resolve) => setTimeout(resolve, CONFLICT_WAIT_MS * retry * (0.5 + Math.random() / 2)));
			}
		}
	}

	/** Keeps the answer of a write to a tab: the item, the tabs, and the cells that changed. */
	private keepAnswer(tab: string, answer: WriteData): void {
		this.item = answer.item;
		this.setTabs(answer.tabs, answer.revision);
		// The answer has only the cells that this write changed. They complete the cells of the revision directly before
		// it. When others wrote between the two, a read must get their cells. A tab that a newer read replaced keeps the
		// newer cells. A write that changed nothing made no revision, so its answer completes nothing.
		this.newest = Math.max(this.newest, answer.revision);
		const cached = this.server.get(tab);
		if (answer.changed && cached && cached.revision < answer.revision) {
			applyCells(cached.cells, answer.cells);
			cached.own = answer.revision;
			if (cached.revision === answer.revision - 1) cached.revision = answer.revision;
		}
		if (tab === this.active) this.view = null;
	}

	/** The cells and the formats of the active tab for the grid: the server state with the changes that wait on top. */
	private makeView(): { cells: Map<string, ViewCell>; formats: Map<string, CellFormat> } {
		const server = this.server.get(this.active)?.cells ?? new Map<string, Cell>();
		const jobs = [this.formatSending, ...this.formatWaiting].filter((job) => job?.tab === this.active);
		const formats = applyFormatChanges(
			formatsOf(server),
			jobs.flatMap((job) => job?.changes ?? []),
		);
		// The cells from the server get the formats that wait, so a number shows its new format at once.
		let shown: ReadonlyMap<string, Cell> = server;
		if (jobs.length > 0) {
			const copy = new Map<string, Cell>();
			for (const [name, cell] of server) {
				const { format: _old, ...plain } = cell;
				const format = formats.get(name);
				copy.set(name, format ? { ...plain, format } : plain);
			}
			shown = copy;
		}
		const cells = viewCells(
			shown,
			this.sending?.tab === this.active ? this.sending.cells : NO_CHANGES,
			this.waiting.get(this.active) ?? NO_CHANGES,
		);
		return { cells, formats };
	}

	private makeSnapshot(): SheetSnapshot {
		const cached = this.server.get(this.active);
		this.view ??= this.makeView();
		return {
			status: this.status,
			loadError: this.loadError,
			item: this.item,
			revision: cached?.revision ?? 0,
			tabs: this.tabs,
			activeTab: this.active,
			tabLoading: this.status === "ready" && (!cached || this.staleUntil.has(this.active)),
			cells: this.view.cells,
			formats: this.view.formats,
			saveState: this.saveState,
			saveError: this.saveError,
		};
	}

	private emit(): void {
		this.snapshot = this.makeSnapshot();
		for (const listener of this.listeners) listener();
	}
}
