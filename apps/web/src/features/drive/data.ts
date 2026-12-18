import {
	ApiError,
	DRIVE_LIMITS,
	type DriveItem,
	driveDownloadPath,
	type OutputOf,
	type PathEntry,
	type SharedDrive,
} from "@asterra/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage, noteStatus } from "../../lib/api.ts";
import { savedAt } from "../../offline/saved.ts";
import { useReloadWhenBack } from "../../offline/useReloadWhenBack.ts";
import type { ListInput } from "./model.ts";

export type About = OutputOf<"drive.get_about">;

const POLL_MS = 15_000;
const PAGE_SIZE = 50;

/**
 * Polls `drive.get_about` every 15 seconds while the tab is visible, and again on window focus.
 * Calls `onVersionChange` when the version of the own drive changes. Calls `onTick` after each
 * timed poll, so a view of a different drive can get its list again. `sync()` reads the version
 * after a change that this tab made, so that change does not cause a second refresh.
 */
export function useAboutPoll(onVersionChange: () => void, onTick: () => void) {
	const [about, setAbout] = useState<About | null>(null);
	const versionRef = useRef<number | null>(null);
	const changeRef = useRef(onVersionChange);
	const tickRef = useRef(onTick);

	useEffect(() => {
		changeRef.current = onVersionChange;
		tickRef.current = onTick;
	});

	const poll = useCallback(async (notify: boolean) => {
		try {
			const next = await api.call("drive.get_about");
			const previous = versionRef.current;
			versionRef.current = next.version;
			setAbout(next);
			if (notify && previous !== null && previous !== next.version) changeRef.current();
		} catch {
			// The next poll tries again. A 401 shows the sign-in page through lib/api.ts.
		}
	}, []);

	useEffect(() => {
		void poll(true);
		const pollIfVisible = () => {
			if (document.visibilityState !== "visible") return;
			void poll(true);
			tickRef.current();
		};
		const timer = window.setInterval(pollIfVisible, POLL_MS);
		window.addEventListener("focus", pollIfVisible);
		document.addEventListener("visibilitychange", pollIfVisible);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", pollIfVisible);
			document.removeEventListener("visibilitychange", pollIfVisible);
		};
	}, [poll]);

	const sync = useCallback(() => poll(false), [poll]);
	return { about, sync };
}

/**
 * Each shared drive of the person, in the order of the names. With `all`, each shared drive of the
 * organization: only an owner or an admin can get that list.
 */
export async function listSharedDrives(all = false): Promise<SharedDrive[]> {
	const drives: SharedDrive[] = [];
	let cursor: string | null = null;
	do {
		const page: OutputOf<"drive.list_shared_drives"> = await api.call("drive.list_shared_drives", {
			// The input of a GET is text, so `all` is "true" or "false".
			all: all ? "true" : "false",
			...(cursor ? { cursor } : {}),
		});
		drives.push(...page.shared_drives);
		cursor = page.next_cursor;
	} while (cursor !== null);
	return drives;
}

export interface SharedDrivesState {
	/** Null until the list loads. */
	drives: SharedDrive[] | null;
	/** The error of the last call. The drives of an earlier call stay. */
	error: string | null;
	reload: () => Promise<void>;
}

/** The shared drives of the person, with the role of the person in each one. */
export function useSharedDrives(): SharedDrivesState {
	const [state, setState] = useState<{ drives: SharedDrive[] | null; error: string | null }>({
		drives: null,
		error: null,
	});
	const requestRef = useRef(0);

	const reload = useCallback(async () => {
		const request = ++requestRef.current;
		try {
			const drives = await listSharedDrives();
			if (request === requestRef.current) setState({ drives, error: null });
		} catch (caught) {
			if (request === requestRef.current) setState((current) => ({ ...current, error: errorMessage(caught) }));
		}
	}, []);

	useEffect(() => {
		void reload();
	}, [reload]);

	return { ...state, reload };
}

/**
 * The totals, the name and the role of the person for one shared drive (`drive.get_about` with
 * `space_id`). A null id makes no call. The state belongs to one drive.
 */
export function useSharedDriveAbout(driveId: string | null) {
	const [stored, setStored] = useState<{ driveId: string | null; about: About | null }>({ driveId, about: null });
	const about = stored.driveId === driveId ? stored.about : null;
	const requestRef = useRef(0);

	const reload = useCallback(async () => {
		const request = ++requestRef.current;
		if (driveId === null) return;
		try {
			const next = await api.call("drive.get_about", { space_id: driveId });
			if (request === requestRef.current) setStored({ driveId, about: next });
		} catch {
			// The item list of the drive shows the error of its own call. A failed refresh keeps the name on screen.
		}
	}, [driveId]);

	useEffect(() => {
		void reload();
	}, [reload]);

	return { about, reload };
}

// The share dialog and the item list get the people and agents from the hook that Chat also uses.
export { usePrincipals } from "../../lib/usePrincipals.ts";

export interface ListState {
	status: "loading" | "ready" | "error";
	items: DriveItem[];
	nextCursor: string | null;
	error: string | null;
	loadingMore: boolean;
	/** The time that offline mode saved the list, or null for a list from the server. */
	savedAt: number | null;
}

const LIST_LOADING: ListState = {
	status: "loading",
	items: [],
	nextCursor: null,
	error: null,
	loadingMore: false,
	savedAt: null,
};
const LIST_IDLE: ListState = { ...LIST_LOADING, status: "ready" };

/**
 * The items of one view. A null input makes no call and gives an empty list, for example a search
 * without words. The state belongs to one input: after the input changes, the hook gives the loading
 * state at once, so the items of one view never show in a different one.
 */
export function useItemList(input: ListInput | null) {
	const key = input === null ? null : JSON.stringify(input);
	const [stored, setStored] = useState<{ key: string | null; state: ListState }>({ key, state: LIST_LOADING });
	const state = input === null ? LIST_IDLE : stored.key === key ? stored.state : LIST_LOADING;
	const requestRef = useRef(0);
	/** The request id of the last loadMore call. Only that call clears `loadingMore`. */
	const moreRef = useRef(0);
	const stateRef = useRef(state);
	stateRef.current = state;
	const inputRef = useRef(input);
	inputRef.current = input;

	const update = useCallback(
		(change: (current: ListState) => ListState) => {
			setStored((current) => ({ key, state: change(current.key === key ? current.state : LIST_LOADING) }));
		},
		[key],
	);

	const load = useCallback(
		async (quiet: boolean) => {
			const request = ++requestRef.current;
			// The key holds the input, so the callback changes only when the input changes.
			const current = key === null ? null : inputRef.current;
			if (current === null) return;
			// A quiet refresh keeps the rows on screen and gets as many rows as the list shows now.
			const limit = quiet
				? Math.min(DRIVE_LIMITS.pageSize, Math.max(PAGE_SIZE, stateRef.current.items.length))
				: PAGE_SIZE;
			if (!quiet) update(() => LIST_LOADING);
			try {
				const result = await api.call("drive.list_items", { ...current, limit });
				if (request !== requestRef.current) return;
				update(() => ({
					status: "ready",
					items: result.items,
					nextCursor: result.next_cursor,
					error: null,
					loadingMore: false,
					savedAt: savedAt(result),
				}));
			} catch (caught) {
				if (request !== requestRef.current) return;
				update((previous) =>
					quiet && previous.status === "ready"
						? previous
						: { ...LIST_LOADING, status: "error", error: errorMessage(caught) },
				);
			}
		},
		[key, update],
	);

	useEffect(() => {
		void load(false);
	}, [load]);

	/**
	 * Gets the next page. A refresh that starts later discards the result, because the cursor belongs
	 * to the old rows. `loadingMore` still ends with this request, so the "More" button never stays
	 * disabled.
	 */
	const loadMore = useCallback(async () => {
		const current = inputRef.current;
		const cursor = stateRef.current.nextCursor;
		if (current === null || cursor === null || stateRef.current.loadingMore) return;
		const request = ++requestRef.current;
		moreRef.current = request;
		update((previous) => ({ ...previous, loadingMore: true }));
		try {
			const result = await api.call("drive.list_items", { ...current, cursor, limit: PAGE_SIZE });
			if (request !== requestRef.current) return;
			update((previous) => {
				const known = new Set(previous.items.map((item) => item.id));
				const added = result.items.filter((item) => !known.has(item.id));
				return { ...previous, items: [...previous.items, ...added], nextCursor: result.next_cursor };
			});
		} catch (caught) {
			if (request === requestRef.current) throw caught;
		} finally {
			if (moreRef.current === request) update((previous) => ({ ...previous, loadingMore: false }));
		}
	}, [update]);

	/** Applies a change on screen before the server confirms it. A null result removes the item. */
	const patch = useCallback(
		(itemIds: readonly string[], change: (item: DriveItem) => DriveItem | null) => {
			const ids = new Set(itemIds);
			update((previous) => ({
				...previous,
				items: previous.items.flatMap((item) => {
					if (!ids.has(item.id)) return [item];
					const next = change(item);
					return next ? [next] : [];
				}),
			}));
		},
		[update],
	);

	const refresh = useCallback(() => load(true), [load]);
	const retry = useCallback(() => load(false), [load]);
	// A full load shows the error of the server: a list that the person can no longer read does not stay.
	useReloadWhenBack(state.savedAt !== null, () => void retry());

	return { ...state, loadMore, patch, refresh, retry };
}

export interface FolderInfo {
	item: DriveItem;
	path: PathEntry[];
}

export interface FolderState {
	status: "root" | "loading" | "ready" | "error";
	folder: FolderInfo | null;
	error: string | null;
}

const FOLDER_ROOT: FolderState = { status: "root", folder: null, error: null };
const FOLDER_LOADING: FolderState = { status: "loading", folder: null, error: null };

/**
 * The folder of a folder view, with its path, from `drive.get_item`. It gives the name, the
 * breadcrumbs and the role of the person. The root of a drive is no item, so it makes no call.
 */
export function useFolder(spaceInputValue: { space_id?: string }, folderId: string | null) {
	const spaceId = spaceInputValue.space_id ?? null;
	const key = folderId === null ? null : `${spaceId ?? ""}/${folderId}`;
	const [stored, setStored] = useState<{ key: string | null; state: FolderState }>({ key, state: FOLDER_LOADING });
	const state = key === null ? FOLDER_ROOT : stored.key === key ? stored.state : FOLDER_LOADING;
	const requestRef = useRef(0);

	const load = useCallback(async () => {
		const request = ++requestRef.current;
		if (folderId === null || key === null) return;
		try {
			const result = await api.call("drive.get_item", {
				...(spaceId ? { space_id: spaceId } : {}),
				item_id: folderId,
			});
			if (request !== requestRef.current) return;
			setStored({ key, state: { status: "ready", folder: result, error: null } });
		} catch (caught) {
			if (request !== requestRef.current) return;
			// A failed refresh keeps the folder on screen. The list shows the error of its own call.
			setStored((current) =>
				current.key === key && current.state.status === "ready"
					? current
					: { key, state: { status: "error", folder: null, error: errorMessage(caught) } },
			);
		}
	}, [spaceId, folderId, key]);

	useEffect(() => {
		void load();
	}, [load]);

	return { ...state, reload: load };
}

/** The message for a refused download, from the status of the answer. A HEAD answer has no body. */
function downloadProblem(status: number): string {
	if (status === 401) return "Sign in again to download the file.";
	if (status === 403) return "You have no access to this file.";
	if (status === 404) return "The file is not there now, or you have no access to it.";
	return "The file did not download. Try again.";
}

/**
 * Saves a file, or one of its versions, as a download. The browser gets the bytes from `/dl/` as a
 * stream with the session cookie, so a large file never goes through the memory of the page. The server
 * sends each file as an attachment, unless it found a picture or a video in its bytes.
 *
 * A HEAD request to the same path comes first. The browser shows no reason for a download that the
 * server refuses, so the call throws that reason for a toast. A 401 shows the sign-in page.
 */
export async function downloadFile(
	item: Pick<DriveItem, "id" | "space_id" | "name">,
	versionId?: string,
): Promise<void> {
	const path = driveDownloadPath(item.space_id, item.id, versionId);
	const check = await fetch(path, { method: "HEAD", credentials: "same-origin" });
	noteStatus(check.status);
	if (!check.ok) throw new ApiError(check.status, { detail: downloadProblem(check.status) });
	const anchor = document.createElement("a");
	anchor.href = path;
	anchor.download = item.name || "download";
	anchor.rel = "noopener";
	anchor.hidden = true;
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
}
