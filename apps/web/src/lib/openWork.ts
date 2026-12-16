import { useEffect } from "react";

// The open work of this window (`apps/client/README.md` › The saved app). A window with open work does not load a
// new build by itself. Each feature reports its open work here, in one place.

/**
 * - `composer`: a composer with text.
 * - `save`: a change that is not saved yet, or a save in progress.
 * - `upload`: an upload in progress.
 * - `meet_call`: a call of Meet.
 * - `outbox_send`: a record of the outbox in a send.
 */
export type OpenWorkKind = "composer" | "save" | "upload" | "meet_call" | "outbox_send";

const open = new Map<number, OpenWorkKind>();
const checks = new Map<number, () => boolean>();
let next = 0;

/** Reports open work. Call the function that it returns when the work ends. A second call does nothing. */
export function reportOpenWork(kind: OpenWorkKind): () => void {
	const id = ++next;
	open.set(id, kind);
	return () => {
		open.delete(id);
	};
}

/**
 * Reports open work that a function tells: for a store that has no event for each change. Call the function that
 * it returns when the store goes away.
 */
export function reportOpenWorkCheck(check: () => boolean): () => void {
	const id = ++next;
	checks.set(id, check);
	return () => {
		checks.delete(id);
	};
}

/** True when the window has open work. */
export function hasOpenWork(): boolean {
	return open.size > 0 || [...checks.values()].some((check) => check());
}

/** Reports open work while `active` is true and the component is mounted. */
export function useOpenWork(kind: OpenWorkKind, active: boolean): void {
	useEffect(() => (active ? reportOpenWork(kind) : undefined), [kind, active]);
}
