import {
	type Label,
	MAIL_LIMITS,
	type Mailbox,
	type MailSettings,
	type OutputOf,
	type Thread,
	type ThreadSummary,
} from "@asterra/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { useLatestLoad } from "../../lib/latestLoad.ts";
import { useToast } from "../../lib/toast.tsx";
import { savedAt } from "../../offline/saved.ts";
import { useReloadWhenBack } from "../../offline/useReloadWhenBack.ts";
import { type MailView, markPersonMailboxes } from "../../routes.ts";
import { applyToSummary, belongsInView, changeLabels, type LabelChange, snoozedAfter } from "./actions.ts";
import { mailboxInput } from "./mailbox.tsx";
import { createMailSettingsSync, type MailSettingsSync } from "./mailSettingsSync.ts";

export type Profile = OutputOf<"mail.get_profile">;
export type MailboxSettings = OutputOf<"mail.get_mailbox_settings">;

const POLL_MS = 15_000;
/** The size of a page of the thread list. The read-ahead of offline mode reads the same pages, so they have one name. */
export const MAIL_PAGE_SIZE = 50;
const PAGE_SIZE = MAIL_PAGE_SIZE;

/**
 * Polls `mail.get_profile` every 15 seconds while the tab is visible, and again on window focus.
 * Calls `onVersionChange` when the mailbox version changes. `sync()` reads the version after a change
 * that this tab made, so that change does not cause a second refresh. One poll runs at a time
 * (`lib/latestLoad.ts`): a poll that waits tells about a change if one of its callers asked for that.
 */
export function useProfilePoll(mailboxId: string | null, onVersionChange: () => void) {
	const [profile, setProfile] = useState<Profile | null>(null);
	const versionRef = useRef<number | null>(null);
	const changeRef = useRef(onVersionChange);

	useEffect(() => {
		changeRef.current = onVersionChange;
	});

	const notifyRef = useRef(false);
	const load = useLatestLoad(async () => {
		const notify = notifyRef.current;
		notifyRef.current = false;
		try {
			const next = await api.call("mail.get_profile", mailboxInput(mailboxId));
			const previous = versionRef.current;
			versionRef.current = next.version;
			setProfile(next);
			if (notify && previous !== null && previous !== next.version) changeRef.current();
		} catch {
			// The next poll tries again. A 401 shows the sign-in page through lib/api.ts.
		}
	});
	const poll = useCallback(
		(notify: boolean) => {
			if (notify) notifyRef.current = true;
			return load();
		},
		[load],
	);

	useEffect(() => {
		// A different mailbox starts the polls again.
		void mailboxId;
		void poll(true);
		const pollIfVisible = () => {
			if (document.visibilityState === "visible") void poll(true);
		};
		const timer = window.setInterval(pollIfVisible, POLL_MS);
		window.addEventListener("focus", pollIfVisible);
		document.addEventListener("visibilitychange", pollIfVisible);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", pollIfVisible);
			document.removeEventListener("visibilitychange", pollIfVisible);
		};
	}, [poll, mailboxId]);

	const sync = useCallback(() => poll(false), [poll]);
	return { profile, sync };
}

/**
 * The settings of the mailbox (`mail.get_mailbox_settings`), such as its signature. Null while they load,
 * and when they do not load: the composer then starts with no signature. They load again when the window
 * gets the focus, so a read that failed gets a second try, and a change in a different tab shows. `set`
 * keeps the settings that the settings view saved, so the next draft has the new signature. With `enabled`
 * false, nothing loads and the settings are null.
 */
export function useMailboxSettings(mailboxId: string | null, enabled = true) {
	// The settings keep the mailbox that they are for, so a different mailbox never gets them.
	const [loaded, setLoaded] = useState<{ mailboxId: string | null; settings: MailboxSettings } | null>(null);

	useEffect(() => {
		if (!enabled) return;
		let active = true;
		const load = () => {
			api.call("mail.get_mailbox_settings", mailboxInput(mailboxId)).then(
				(result) => {
					if (active) setLoaded({ mailboxId, settings: result });
				},
				() => {
					// The settings stay as they are: without them, a draft has no signature. A 401 shows the sign-in
					// page through lib/api.ts.
				},
			);
		};
		load();
		window.addEventListener("focus", load);
		return () => {
			active = false;
			window.removeEventListener("focus", load);
		};
	}, [mailboxId, enabled]);

	const set = useCallback((settings: MailboxSettings) => setLoaded({ mailboxId, settings }), [mailboxId]);
	const settings = enabled && loaded?.mailboxId === mailboxId ? loaded.settings : null;
	return { settings, set };
}

/**
 * The mail settings of the person (`mail.get_settings`): for the composer, the default From address of each
 * mailbox, and for the sidebar, the Labels section. Null while they load, and when they do not load: a new
 * message then comes from the open mailbox, and the Labels section is closed. They load again when the window
 * gets the focus. `set` keeps the settings that the settings view saved. `setLabelsOpen` opens or closes the
 * Labels section and saves the choice (`mailSettingsSync.ts`).
 */
export function useMailSettings(enabled = true) {
	const [settings, setSettings] = useState<MailSettings | null>(null);
	const toast = useToast();
	const syncRef = useRef<MailSettingsSync | null>(null);

	// The sync lives while the shell shows. A sign-out or a change of person unmounts the shell, and the sync stops.
	useEffect(() => {
		if (!enabled) return;
		const sync = createMailSettingsSync(
			{
				get: () => api.call("mail.get_settings"),
				saveLabels: (open) => api.call("mail.update_settings", { sidebar: { labels_expanded: open } }),
			},
			setSettings,
			() => toast({ message: "Mail did not save the change to the Labels section. Try again.", tone: "error" }),
		);
		syncRef.current = sync;
		sync.load();
		window.addEventListener("focus", sync.load);
		return () => {
			window.removeEventListener("focus", sync.load);
			sync.stop();
			syncRef.current = null;
		};
	}, [toast, enabled]);

	const set = useCallback((next: MailSettings) => syncRef.current?.saved(next), []);
	const setLabelsOpen = useCallback((open: boolean) => syncRef.current?.setLabelsOpen(open), []);
	return { settings, set, setLabelsOpen };
}

export interface LabelsState {
	labels: Label[] | null;
	error: string | null;
	reload: () => Promise<void>;
}

/**
 * The mailboxes that the person can use: the own mailbox first, then the team mailboxes. Null while
 * the list loads, and when it does not load: the mail views then work with the own mailbox only.
 * The list loads again when the window gets the focus and when `page` changes, because an admin can
 * change the members, for example on the Admin page of this tab. `reload` loads it again after a change of
 * the members in a mail view, where the page stays.
 */
export function useMailboxes(
	page: string,
	enabled = true,
): { mailboxes: Mailbox[] | null; failed: boolean; reload: () => void } {
	const [mailboxes, setMailboxes] = useState<Mailbox[] | null>(null);
	// True when the newest read failed. The overview of Mail then tells "did not load" from "loads".
	const [failed, setFailed] = useState(false);

	// The shell lives as long as the session, so an answer never comes after it unmounts. An answer replaces the
	// list only when no newer answer replaced it first: an older answer can still list a membership that ended.
	// A request that fails changes nothing, so the answer of an older request still counts.
	const sent = useRef(0);
	const applied = useRef(0);
	const reload = useCallback(() => {
		const request = ++sent.current;
		api.call("mail.list_mailboxes").then(
			(result) => {
				if (request < applied.current) return;
				applied.current = request;
				// The paths of a delegated mailbox need its kind, which the id alone does not tell.
				const idsOf = (kind: Mailbox["kind"]) =>
					result.mailboxes.filter((mailbox) => mailbox.kind === kind).map(({ id }) => id);
				markPersonMailboxes(idsOf("delegated"), idsOf("agent"));
				setMailboxes(result.mailboxes);
				setFailed(false);
			},
			() => {
				// The list stays as it is. A 401 shows the sign-in page through lib/api.ts.
				if (request >= applied.current) setFailed(true);
			},
		);
	}, []);

	useEffect(() => {
		if (!enabled) return;
		// `page` is read so that a change of page runs this effect again.
		if (page) reload();
		window.addEventListener("focus", reload);
		return () => window.removeEventListener("focus", reload);
	}, [page, reload, enabled]);

	return { mailboxes, failed, reload };
}

export function useLabels(mailboxId: string | null): LabelsState {
	const [labels, setLabels] = useState<Label[] | null>(null);
	const [error, setError] = useState<string | null>(null);

	// One load runs at a time: a second request for each change of a burst is of no use (`lib/latestLoad.ts`).
	const reload = useLatestLoad(async () => {
		try {
			const result = await api.call("mail.list_labels", mailboxInput(mailboxId));
			setLabels(result.labels);
			setError(null);
		} catch (caught) {
			setError(errorMessage(caught));
		}
	});

	useEffect(() => {
		// A different mailbox loads its labels.
		void mailboxId;
		void reload();
	}, [reload, mailboxId]);

	return { labels, error, reload };
}

export type InboxSplits = OutputOf<"mail.get_inbox_splits">;

/**
 * The tabs of the split inbox, with their counts. Empty when the mailbox has no split. `loaded` is false
 * until the first answer or the first failure, so the inbox does not show the full list before its tabs.
 */
export function useInboxSplits(mailboxId: string | null) {
	const [splits, setSplits] = useState<InboxSplits["splits"]>([]);
	const [loaded, setLoaded] = useState(false);

	// One load runs at a time (`lib/latestLoad.ts`).
	const reload = useLatestLoad(async () => {
		try {
			const result = await api.call("mail.get_inbox_splits", mailboxInput(mailboxId));
			setSplits(result.splits);
		} catch {
			// The inbox shows with no tabs. The next change or poll tries again.
		} finally {
			setLoaded(true);
		}
	});

	useEffect(() => {
		// A different mailbox loads its tabs.
		void mailboxId;
		setSplits([]);
		setLoaded(false);
		void reload();
	}, [reload, mailboxId]);

	return { splits, loaded, reload };
}

export interface ListState {
	status: "loading" | "ready" | "error";
	threads: ThreadSummary[];
	nextCursor: string | null;
	error: string | null;
	loadingOlder: boolean;
	/** The time that offline mode saved the list, or null for a list from the server. */
	savedAt: number | null;
}

const LIST_LOADING: ListState = {
	status: "loading",
	threads: [],
	nextCursor: null,
	error: null,
	loadingOlder: false,
	savedAt: null,
};

/**
 * The threads of one view. A null query waits, for example for the labels of a label view. With `split`, the
 * list has the inbox threads of that split, and the query is not sent.
 */
export function useThreadList(mailboxId: string | null, query: string | null, split: string | null = null) {
	const [state, setState] = useState<ListState>(LIST_LOADING);
	const requestRef = useRef(0);
	/** The request id of the last loadOlder call. Only that call clears `loadingOlder`. */
	const olderRef = useRef(0);
	const stateRef = useRef(state);
	stateRef.current = state;

	const load = useCallback(
		async (quiet: boolean) => {
			if (query === null) return;
			const request = ++requestRef.current;
			// A quiet refresh keeps the rows on screen and gets as many rows as the list shows now.
			const limit = quiet
				? Math.min(MAIL_LIMITS.pageSize, Math.max(PAGE_SIZE, stateRef.current.threads.length))
				: PAGE_SIZE;
			if (!quiet) setState(LIST_LOADING);
			try {
				const result = await api.call("mail.list_threads", {
					...mailboxInput(mailboxId),
					...(split ? { split } : { query }),
					limit,
				});
				if (request !== requestRef.current) return;
				setState({
					status: "ready",
					threads: result.threads,
					nextCursor: result.next_cursor,
					error: null,
					loadingOlder: false,
					savedAt: savedAt(result),
				});
			} catch (caught) {
				if (request !== requestRef.current) return;
				setState((current) =>
					quiet && current.status === "ready"
						? current
						: { ...LIST_LOADING, status: "error", error: errorMessage(caught) },
				);
			}
		},
		[mailboxId, query, split],
	);

	useEffect(() => {
		void load(false);
	}, [load]);

	/**
	 * Gets the next page. A refresh that starts later discards the result, because the cursor belongs
	 * to the old rows. `loadingOlder` still ends with this request, so the "Older" button never stays
	 * disabled.
	 */
	const loadOlder = useCallback(async () => {
		const cursor = stateRef.current.nextCursor;
		if (query === null || cursor === null || stateRef.current.loadingOlder) return;
		const request = ++requestRef.current;
		olderRef.current = request;
		setState((current) => ({ ...current, loadingOlder: true }));
		try {
			const result = await api.call("mail.list_threads", {
				...mailboxInput(mailboxId),
				...(split ? { split } : { query }),
				cursor,
				limit: PAGE_SIZE,
			});
			if (request !== requestRef.current) return;
			setState((current) => {
				const known = new Set(current.threads.map((thread) => thread.id));
				const added = result.threads.filter((thread) => !known.has(thread.id));
				return { ...current, threads: [...current.threads, ...added], nextCursor: result.next_cursor };
			});
		} catch (caught) {
			if (request === requestRef.current) throw caught;
		} finally {
			if (olderRef.current === request) setState((current) => ({ ...current, loadingOlder: false }));
		}
	}, [mailboxId, query, split]);

	/** Applies a change on screen before the server confirms it. Threads that leave the view go away. */
	const patch = useCallback((threadIds: readonly string[], change: LabelChange, view: MailView) => {
		const ids = new Set(threadIds);
		setState((current) => ({
			...current,
			threads: current.threads.flatMap((thread) => {
				if (!ids.has(thread.id)) return [thread];
				const next = applyToSummary(thread, change);
				return belongsInView(next.label_ids, view) ? [next] : [];
			}),
		}));
	}, []);

	/**
	 * Gets the list again, with the rows on screen. One refresh runs at a time (`lib/latestLoad.ts`). A call
	 * discards the result of the request that runs, as a new request does: that result can be older than the
	 * change of the caller. One more refresh then runs after it. So a burst of changes has one request at a
	 * time, and the request of the next page does not wait behind a queue of refreshes.
	 */
	const refreshLatest = useLatestLoad(() => load(true));
	const refresh = useCallback(() => {
		requestRef.current += 1;
		return refreshLatest();
	}, [refreshLatest]);
	const retry = useCallback(() => load(false), [load]);
	// A saved list goes when the server answers again.
	useReloadWhenBack(state.savedAt !== null, () => void refresh());

	return { ...state, loadOlder, patch, refresh, retry };
}

export interface ThreadState {
	status: "idle" | "loading" | "ready" | "error";
	thread: Thread | null;
	error: string | null;
	/** The time that offline mode saved the thread, or null for a thread from the server. */
	savedAt: number | null;
}

/** One open thread, or nothing when `threadId` is null. */
export function useThread(mailboxId: string | null, threadId: string | null) {
	const [state, setState] = useState<ThreadState>({
		status: threadId ? "loading" : "idle",
		thread: null,
		error: null,
		savedAt: null,
	});
	const requestRef = useRef(0);

	const load = useCallback(
		async (quiet: boolean) => {
			const request = ++requestRef.current;
			if (threadId === null) {
				setState({ status: "idle", thread: null, error: null, savedAt: null });
				return;
			}
			if (!quiet) setState({ status: "loading", thread: null, error: null, savedAt: null });
			try {
				const thread = await api.call("mail.get_thread", { ...mailboxInput(mailboxId), thread_id: threadId });
				if (request !== requestRef.current) return;
				setState({ status: "ready", thread, error: null, savedAt: savedAt(thread) });
			} catch (caught) {
				if (request !== requestRef.current) return;
				setState((current) =>
					quiet && current.status === "ready"
						? current
						: { status: "error", thread: null, error: errorMessage(caught), savedAt: null },
				);
			}
		},
		[mailboxId, threadId],
	);

	useEffect(() => {
		void load(false);
	}, [load]);

	const patch = useCallback((change: LabelChange) => {
		setState((current) => {
			if (!current.thread) return current;
			const labelIds = changeLabels(current.thread.label_ids, change);
			const thread: Thread = {
				...current.thread,
				label_ids: labelIds,
				snoozed_until: snoozedAfter(labelIds, current.thread.snoozed_until, change),
				messages: current.thread.messages.map((message) => ({
					...message,
					label_ids: changeLabels(message.label_ids, change),
				})),
			};
			return { ...current, thread };
		});
	}, []);

	const refresh = useCallback(() => load(true), [load]);
	const retry = useCallback(() => load(false), [load]);
	useReloadWhenBack(state.savedAt !== null, () => void refresh());

	return { ...state, patch, refresh, retry };
}
