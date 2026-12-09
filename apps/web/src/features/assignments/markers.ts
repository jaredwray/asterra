import { ASSIGNMENT_LIMITS, type AssignmentMarker, type AssignmentSourceKind } from "@asterra/contracts";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { chunks, missingIds } from "./jobs.ts";

// The "Assigned" chips of the lists of threads. The markers of a mailbox or a room come from
// assignments.list_for_threads, so each reader of the list sees them. The cache keeps the answer of each thread for
// a short time, so a list that shows again does not ask again.

/** The time that an answer stays in the cache. */
const MAX_AGE = 60_000;

interface OwnerCache {
	at: number;
	/** The marker of each thread that the server answered for. Null: the thread has no open job. */
	markers: Map<string, AssignmentMarker | null>;
	/** The threads of a call that did not end yet. */
	pending: Set<string>;
}

const caches = new Map<string, OwnerCache>();
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

function cacheOf(key: string): OwnerCache {
	const found = caches.get(key);
	if (found && Date.now() - found.at < MAX_AGE) return found;
	const fresh: OwnerCache = { at: Date.now(), markers: new Map(), pending: new Set() };
	caches.set(key, fresh);
	return fresh;
}

/** Forgets the markers of a mailbox or a room after a job of one of its threads starts or ends. */
export function notifyAssignmentChanged(kind: AssignmentSourceKind, ownerId: string): void {
	caches.delete(`${kind}:${ownerId}`);
	emit();
}

/**
 * The open job of each thread of the list that has one. `ownerId` is the mailbox or the room. A failed call shows
 * no chip: the chip is a help, and the panel of the thread has the truth.
 */
export function useAssignmentMarkers(
	kind: AssignmentSourceKind,
	ownerId: string | null,
	threadIds: readonly string[],
): ReadonlyMap<string, AssignmentMarker> {
	const [tick, setTick] = useState(0);
	useEffect(() => {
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
						for (const id of group) cache.markers.set(id, null);
						for (const marker of markers) cache.markers.set(marker.thread_id, marker);
					},
					() => {
						// No chip shows for the threads of a failed call.
						for (const id of group) cache.markers.set(id, null);
					},
				)
				.finally(() => {
					for (const id of group) cache.pending.delete(id);
					if (caches.get(key) === cache) emit();
				});
		}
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
