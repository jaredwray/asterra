import { useSyncExternalStore } from "react";

// Whether the server answers this page. A request with no answer (a network failure) sets "down", and each answer
// of the server, also an error status, sets "up". Offline mode reads it: while the server does not answer, a saved
// answer shows at once, and the offline banner shows.

let down = false;
const listeners = new Set<() => void>();

function set(next: boolean): void {
	if (down === next) return;
	down = next;
	for (const listener of listeners) listener();
}

/** A request got no answer. */
export function noteNoAnswer(): void {
	set(true);
}

/** The server answered a request. */
export function noteAnswer(): void {
	set(false);
}

/** True after a request with no answer, until the next answer of the server. */
export function connectionDown(): boolean {
	return down;
}

/** Calls `listener` at each change. Returns a function that removes the listener. */
export function onConnection(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** True while the server does not answer this page. */
export function useConnectionDown(): boolean {
	return useSyncExternalStore(onConnection, connectionDown);
}
