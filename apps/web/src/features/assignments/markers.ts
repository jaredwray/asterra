import { ASSIGNMENT_LIMITS, type AssignmentMarker, type AssignmentSourceKind } from "@asterra/contracts";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { chunks, missingIds } from "./jobs.ts";

// The "Assigned" chips of the lists of threads. The markers of a mailbox or a room come from
// assignments.list_for_threads, so each reader of the list sees them. The cache keeps the answers of a mailbox or a
// room for at most one minute. When the window gets the focus, and each minute while the tab shows, the answers that
// are older go, and the lists ask again. The focus also asks again after a failed call.

/** The time that the answers of a mailbox or a room stay in the cache. */
const MAX_AGE = 60_000;

/**
 * The wait before a call for new threads of a list that already has answers. A busy room adds a first message often,
 * and a new message has no job yet: one call then asks for the new threads of some seconds.
 */
const BATCH_WAIT = 2_000;

interface OwnerCache {
	at: number;
	/** The marker of each thread that the server answered for. Null: the thread has no open job. */
	markers: Map<string, AssignmentMarker | null>;
	/** The threads of a call that did not end yet. */
	pending: Set<string>;
	/** True after a failed call. The next focus of the window then asks again. */
	failed: boolean;
}

const caches = new Map<string, OwnerCache>();
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

function cacheOf(key: string): OwnerCache {
	const found = caches.get(key);
	if (found) return found;
	const fresh: OwnerCache = { at: Date.now(), markers: new Map(), pending: new Set(), failed: false };
	caches.set(key, fresh);
	return fresh;
}

/**
 * Removes the answers that are older than `MAX_AGE`, and tells the lists to ask again. On the focus of the window
 * (`all`), it also removes the answers of a mailbox or a room after a failed call.
 */
function dropOld(all = false): void {
	const now = Date.now();
	let dropped = false;
	for (const [key, cache] of caches) {
		if (now - cache.at >= MAX_AGE || (all && cache.failed)) {
			caches.delete(key);
			dropped = true;
		}
	}
	if (dropped) emit();
}

let refreshing = false;

/** Starts the refresh of the cache one time, when the first list uses it. */
function startRefresh(): void {
	if (refreshing || typeof window === "undefined") return;
	refreshing = true;
	window.addEventListener("focus", () => dropOld(true));
	setInterval(() => {
		if (document.visibilityState === "visible") dropOld();
	}, MAX_AGE);
}

/** Forgets the markers of a mailbox or a room after a job of one of its threads starts or ends. */
export function notifyAssignmentChanged(kind: AssignmentSourceKind, ownerId: string): void {
	caches.delete(`${kind}:${ownerId}`);
	emit();
}

/**
 * The open job of each thread of the list that has one. `ownerId` is the mailbox or the room. A failed call shows
 * no chip, and the next refresh asks again: the chip is a help, and the panel of the thread has the truth.
 */
export function useAssignmentMarkers(
	kind: AssignmentSourceKind,
	ownerId: string | null,
	threadIds: readonly string[],
): ReadonlyMap<string, AssignmentMarker> {
	const [tick, setTick] = useState(0);
	useEffect(() => {
		startRefresh();
		const listener = () => setTick((value) => value + 1);
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	}, []);
	const idsKey = threadIds.join(",");
	const key = ownerId ? `${kind}:${ownerId}` : null;

	// biome-ignore lint/correctness/useExhaustiveDependencies: idsKey holds threadIds, and tick asks again after a change.
	useEffect(() => {
		if (!key || !ownerId) return;
		const cache = cacheOf(key);
		const wanted = missingIds(threadIds, new Set([...cache.markers.keys(), ...cache.pending]));
		if (wanted.length === 0) return;
		const ask = () => {
			for (const group of chunks(wanted, ASSIGNMENT_LIMITS.markerThreads)) {
				for (const id of group) cache.pending.add(id);
				api
					.call("assignments.list_for_threads", {
						source_kind: kind,
						source_owner_id: ownerId,
						thread_ids: group.join(","),
					})
					.then(
						({ markers }) => {
							for (const id of group) {
								cache.pending.delete(id);
								cache.markers.set(id, null);
							}
							for (const marker of markers) cache.markers.set(marker.thread_id, marker);
							if (caches.get(key) === cache) emit();
						},
						() => {
							// Nothing goes in the cache for a failed call, and the lists do not ask again at once. The next
							// refresh (the focus of the window, or one minute) asks again.
							for (const id of group) cache.pending.delete(id);
							cache.failed = true;
						},
					);
			}
		};
		// The first answers of a list come at once. Later threads wait, so one call asks for each new thread of a short time.
		if (cache.markers.size === 0 && cache.pending.size === 0) {
			ask();
			return;
		}
		const timer = setTimeout(ask, BATCH_WAIT);
		return () => clearTimeout(timer);
	}, [key, idsKey, tick]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: idsKey holds threadIds, and tick reads the cache again.
	return useMemo(() => {
		const found = new Map<string, AssignmentMarker>();
		const cache = key ? caches.get(key) : undefined;
		if (!cache) return found;
		for (const id of threadIds) {
			const marker = cache.markers.get(id);
			if (marker) found.set(id, marker);
		}
		return found;
	}, [key, idsKey, tick]);
}
