import { useSyncExternalStore } from "react";
import type { OfflineStatus } from "./mode.ts";

// The last known status of offline mode in this window. The sync of the shell writes it, and the settings read it.

let status: OfflineStatus | null = null;
const listeners = new Set<() => void>();

export function setOfflineStatus(next: OfflineStatus | null): void {
	status = next;
	for (const listener of listeners) listener();
}

/** The last status, or null before the first sync, in a browser and in a locked app. */
export function useOfflineStatus(): OfflineStatus | null {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => status,
	);
}
