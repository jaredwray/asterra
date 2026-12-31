import { useEffect, useSyncExternalStore } from "react";
import { onAccountChange } from "./account.ts";
import { api } from "./api.ts";
import { onPrincipalConnection, onPrincipalEvent } from "./principalSocket.ts";

// The counts of Activity for the whole app: the badge of the rail and the page read them. The events
// socket sends new counts after each change of the feed (`notifications.changed`). The counts have only the
// kinds that the credential can see, as notifications.list counts them.

export interface NotificationCounts {
	unread: number;
	decisions: number;
}

let counts: NotificationCounts | null = null;
const listeners = new Set<() => void>();
/** The number of the last read. An older answer must not replace a newer count. */
let latest = 0;

function publish(next: NotificationCounts): void {
	if (counts?.unread === next.unread && counts.decisions === next.decisions) return;
	counts = next;
	for (const listener of listeners) listener();
}

/** Sets the counts from an answer of notifications.list or notifications.mark_read. */
export function setNotificationCounts(next: { unread_count: number; decision_count: number }): void {
	latest += 1;
	publish({ unread: next.unread_count, decisions: next.decision_count });
}

/** Reads the counts again. A failure keeps the counts that show. */
export async function refreshNotificationCounts(): Promise<void> {
	const request = ++latest;
	try {
		const page = await api.call("notifications.list", { limit: 1 });
		if (request === latest) publish({ unread: page.unread_count, decisions: page.decision_count });
	} catch {
		// The next event or the next focus tries again.
	}
}

/** Removes the counts of the account before, and stops each read that started for it. */
function clearCounts(): void {
	latest += 1;
	if (counts === null) return;
	counts = null;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** The counts, or null before the first read. */
export function useNotificationCounts(): NotificationCounts | null {
	return useSyncExternalStore(subscribe, () => counts);
}

/**
 * Keeps the counts up to date while the app is open: one read at the start, the counts of each
 * `notifications.changed` event, and a read after each new socket and each return to the tab. An event with `recount`
 * starts a read, because its counts can have a comment that is gone. The shell calls it once.
 */
export function useNotificationCountsFeed(): void {
	useEffect(() => {
		void refreshNotificationCounts();
		const unsubscribe = onPrincipalEvent((event) => {
			if (event.type === "hello" || (event.type === "notifications.changed" && event.recount)) {
				void refreshNotificationCounts();
			} else if (event.type === "notifications.changed") {
				latest += 1;
				publish({ unread: event.unread_count, decisions: event.decision_count });
			}
		});
		const disconnect = onPrincipalConnection((live) => {
			if (!live) void refreshNotificationCounts();
		});
		// A sign-out and a sign-in as a different person do not load the page again. The counts are for one person.
		const accountChanged = onAccountChange(() => {
			clearCounts();
			void refreshNotificationCounts();
		});
		const onVisible = () => {
			if (document.visibilityState === "visible") void refreshNotificationCounts();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			unsubscribe();
			disconnect();
			accountChanged();
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, []);
}
