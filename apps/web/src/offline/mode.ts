import { type NativeOfflineSet, type NativeOfflineState, SESSION_LIMITS } from "@asterra/contracts";
import type { Whoami } from "../features/auth/session.tsx";
import { api } from "../lib/api.ts";
import { nativeBridge } from "../lib/nativeBridge.ts";
import { currentEntryScript } from "../lib/newVersion.ts";
import { type SavedData, savedData } from "./saved.ts";
import { importKey, indexedDbRecords, type OfflineRecords, readStart, saveStart } from "./store.ts";
import { browserWorkerControl, type WorkerControl } from "./workerControl.ts";

// Offline mode of the Asterra app (`apps/client/README.md` › Offline mode). It runs only when the bridge exists. It
// is on for one person in one workspace on one device when each of these is true:
//
// 1. The page runs in the app, so the bridge exists. (`offlineMode()` is null in a browser.)
// 2. The instance supports it. The instance serves this web app, so this build knows that it does.
// 3. An admin allows it: `directory.get_offline_settings` gives "app".
// 4. The person turned it on for this device: the state of the Rust core is `on`.
//
// The web app reads the setting at each start and at each `hello` of the events socket (`sync`). With "off", it
// removes the service worker, its files and the saved data at that read. A sync also removes them when the state
// of the core is not `on` for the person of the session.

/** The start calls wait this long for the server while offline mode is on. Then the app starts offline. */
export const START_WAIT_MS = 8_000;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface OfflineBridge {
	get(): Promise<NativeOfflineState>;
	set(input: NativeOfflineSet): Promise<NativeOfflineState>;
}

export interface OfflineDeps {
	bridge: OfflineBridge;
	/** Reads the setting of the organization from the server. */
	getSetting(): Promise<"off" | "app">;
	records: OfflineRecords;
	/** The saved answers of the reads (`saved.ts`). Offline mode opens them with the key, and closes them. */
	saved: Pick<SavedData, "open" | "close">;
	/** Reads `account.whoami` from the server, for the end of the session. */
	whoami(): Promise<Whoami>;
	worker: WorkerControl;
	now(): number;
	/** The build of this page: the path of its entry script. */
	build: string | null;
}

/** The answer of `sync`. `saved` is true when the device has each file of the build of the server. */
export interface OfflineStatus {
	allowed: boolean;
	on: boolean;
	saved: boolean;
	/** The time of this sync, when offline mode is on. The offline banner shows it. */
	syncedAt?: number;
}

/** The start with no network: the saved answer of `account.whoami` and the time of the last sync. */
export interface OfflineStart {
	whoami: Whoami;
	syncedAt: number;
}

export function createOfflineMode(deps: OfflineDeps) {
	/** The state of the core, or null when the core refuses the call: a locked app, or an older app. */
	async function state(): Promise<NativeOfflineState | null> {
		try {
			return await deps.bridge.get();
		} catch {
			return null;
		}
	}

	/**
	 * Opens the saved answers with the key of the core. Each saved answer asks the core again: the core deletes the
	 * key at its end, also while the app stays open with no network.
	 */
	function openSaved(key: string, principalId: string): Promise<void> {
		return deps.saved.open(key, principalId, async () => {
			const now = await state();
			if (now === null) return null;
			return now.state === "on" && now.key === key && now.principalId === principalId;
		});
	}

	/** Removes the service worker, its files and the saved data. The saved data closes first, so nothing writes after. */
	async function clear(): Promise<void> {
		deps.saved.close();
		await Promise.all([deps.worker.remove().catch(() => {}), deps.records.clear().catch(() => {})]);
	}

	/** Removes everything, then sets `off` in the core. */
	async function turnOffWith(current: NativeOfflineState | null): Promise<void> {
		await clear();
		if (current && current.state !== "off") {
			await deps.bridge.set({ principalId: current.principalId, state: "off", until: 0 }).catch(() => null);
		}
	}

	/**
	 * The end of the key: the end of the session (`session_ends_at` of `account.whoami`), so the saved data does not
	 * stay readable longer than the session can. A use moves the end of the session, so each sync moves the end of
	 * the key too. A credential with no end gives the idle limit. The core cuts the value to 30 days.
	 */
	const untilOf = (current: Whoami) =>
		current.session_ends_at === null
			? deps.now() + SESSION_LIMITS.idleDays * DAY_MS
			: Date.parse(current.session_ends_at);

	/**
	 * Runs the changes of offline mode one at a time. Without it, a sync that read `off` can remove the files of a
	 * turn-on that started after that read.
	 */
	let last: Promise<unknown> = Promise.resolve();
	function inOrder<T>(work: () => Promise<T>): Promise<T> {
		const result = last.then(work, work);
		last = result.catch(() => {});
		return result;
	}

	/**
	 * The number of sessions that ended in this page. A sync that started before the end of a session must not
	 * write the start record of that session after the end.
	 */
	let ended = 0;

	async function sync(whoami: Whoami, session: number): Promise<OfflineStatus> {
		const setting = await deps.getSetting();
		const current = await state();
		if (setting === "off") {
			await turnOffWith(current);
			return { allowed: false, on: false, saved: false };
		}
		// A locked app: the core gives no state, so nothing changes. The sync after the unlock applies the rules.
		if (current === null) return { allowed: true, on: false, saved: false };
		if (current.state !== "on" || current.principalId !== whoami.principal.id) {
			// `reconcile` did not run in a page that started while the app was locked. Thus this sync removes the
			// saved app, the saved data and the key of a different person, and each file that stayed after `off`.
			await turnOffWith(current);
			return { allowed: true, on: false, saved: false };
		}
		// A new read: the end of the session moves with each use.
		const fresh = await deps.whoami();
		if (fresh.principal.id !== whoami.principal.id) {
			// The session is of a different person now: remove the data and the key of the first person.
			await turnOffWith(current);
			return { allowed: true, on: false, saved: false };
		}
		// A sign-out or the end of the session during the read: the key stays off.
		if (session !== ended) return { allowed: true, on: false, saved: false };
		const next = await deps.bridge.set({ principalId: whoami.principal.id, state: "on", until: untilOf(fresh) });
		if (next.state !== "on") {
			// The key ended between the two reads: the saved data must not stay open with it.
			deps.saved.close();
			return { allowed: true, on: false, saved: false };
		}
		if (session !== ended) return { allowed: true, on: false, saved: false };
		const syncedAt = deps.now();
		await saveStart(deps.records, await importKey(next.key), { v: 1, whoami: fresh, synced_at: syncedAt });
		// The session can end during the write. `sessionEnded` counted before it deleted, so one of the two deletes
		// the record: its delete after this write, or this delete after its count.
		if (session !== ended) {
			await deps.records.clear().catch(() => {});
			return { allowed: true, on: false, saved: false };
		}
		await openSaved(next.key, next.principalId);
		await deps.worker.register();
		const result = await deps.worker.sync(deps.build);
		return { allowed: true, on: true, saved: result?.complete === true, syncedAt };
	}

	return {
		/** The time that the start calls wait for the server, or null when they wait as long as the browser does. */
		async startWaitMs(): Promise<number | null> {
			return (await state())?.state === "on" ? START_WAIT_MS : null;
		},

		/** The saved start, or null: the core refuses (a locked app), offline mode is not on, or nothing opens. */
		async savedStart(): Promise<OfflineStart | null> {
			const current = await state();
			if (current?.state !== "on") return null;
			const start = await readStart(deps.records, await importKey(current.key)).catch(() => null);
			if (!start || start.whoami.principal.id !== current.principalId) return null;
			// The pages of the start read the saved answers with the same key.
			await openSaved(current.key, current.principalId);
			return { whoami: start.whoami, syncedAt: start.synced_at };
		},

		/**
		 * Runs before a page of the server shows. When the state is not `on`, or a different person signed in, it
		 * removes everything and sets `off`. Thus a session of a second person never exists together with readable
		 * data of the first person.
		 */
		reconcile(whoami: Whoami): Promise<void> {
			return inOrder(async () => {
				const current = await state();
				// A locked app: the page reads no saved data. The sync after the unlock applies the rules.
				if (current === null) return;
				if (current.state === "on" && current.principalId === whoami.principal.id) {
					// The first reads of the page save their answers, before the first sync ends.
					await openSaved(current.key, current.principalId);
					return;
				}
				await turnOffWith(current);
			});
		},

		/**
		 * Reads the setting of the organization and applies it. With "off", it removes everything. With a state that
		 * is not `on` for this person, it removes everything too. With "app" and the state `on`, it saves the start,
		 * moves the end of the key, registers the service worker and asks it to keep the build of the server.
		 */
		sync(whoami: Whoami): Promise<OfflineStatus> {
			const session = ended;
			return inOrder(() => sync(whoami, session));
		},

		/** The person turns offline mode on for this device. */
		turnOn(whoami: Whoami): Promise<OfflineStatus> {
			const session = ended;
			return inOrder(async () => {
				if ((await deps.getSetting()) !== "app") return { allowed: false, on: false, saved: false };
				// A webview with no service worker cannot keep the app. Do not make a key for it.
				if (!deps.worker.supported()) throw new OfflineNotSupported();
				await deps.bridge.set({ principalId: whoami.principal.id, state: "on", until: untilOf(await deps.whoami()) });
				return sync(whoami, session);
			});
		},

		/** The person turns offline mode off for this device. */
		turnOff(): Promise<void> {
			return inOrder(async () => turnOffWith(await state()));
		},

		/**
		 * The session ended: delete the saved data before the sign-in page shows. It does not wait in `inOrder`,
		 * because a sync can wait minutes for the service worker. The count stops a sync of the session that ended:
		 * that sync does not write the start record, or it deletes the record after its write.
		 */
		async sessionEnded(): Promise<void> {
			ended += 1;
			deps.saved.close();
			await deps.records.clear().catch(() => {});
		},

		/**
		 * The instance needs setup, or the person signed out: remove everything and set `off`. The saved data and the
		 * key go at once, as in `sessionEnded`, because a sync in the order can wait minutes for the service worker.
		 * The removal of the saved app then waits in the order.
		 */
		async removeAll(): Promise<void> {
			ended += 1;
			deps.saved.close();
			await deps.records.clear().catch(() => {});
			const current = await state();
			if (current && current.state !== "off") {
				await deps.bridge.set({ principalId: current.principalId, state: "off", until: 0 }).catch(() => null);
			}
			return inOrder(async () => turnOffWith(await state()));
		},

		/**
		 * Runs one time at each start of the page. When the core gives a state that is not `on`, it removes a service
		 * worker and files that stayed on the device. A locked app gives no state, so nothing changes.
		 */
		removeLeftovers(): Promise<void> {
			return inOrder(async () => {
				const current = await state();
				if (current && current.state !== "on") await clear();
			});
		},
	};
}

/** This webview has no service worker, so the device cannot keep the app. */
export class OfflineNotSupported extends Error {
	constructor() {
		super("This device does not support offline mode.");
		this.name = "OfflineNotSupported";
	}
}

export type OfflineMode = ReturnType<typeof createOfflineMode>;

let cached: OfflineMode | null | undefined;

/** Offline mode of this page, or null in a browser and in an app with no offline commands. */
export function offlineMode(): OfflineMode | null {
	if (cached !== undefined) return cached;
	const bridge = nativeBridge();
	cached = bridge
		? createOfflineMode({
				bridge: bridge.offline,
				getSetting: async () => (await api.call("directory.get_offline_settings")).offline,
				records: indexedDbRecords(),
				saved: savedData(),
				whoami: () => api.call("account.whoami"),
				worker: browserWorkerControl(),
				now: () => Date.now(),
				build: currentEntryScript(),
			})
		: null;
	return cached;
}

/**
 * Runs one time at each start of the page, before the session loads. Offline mode registers the service worker only
 * in the app, with the state `on`. In each other case, a service worker at the root scope and the caches of
 * offline mode do not belong on the device: a script attack can put them there. This function removes them. It
 * creates nothing, and it does nothing when the browser has no registration and no such cache.
 */
export async function removeOfflineLeftovers(
	mode: Pick<OfflineMode, "removeLeftovers"> | null = offlineMode(),
	worker: Pick<WorkerControl, "remove"> = browserWorkerControl(),
): Promise<void> {
	if (mode) await mode.removeLeftovers().catch(() => {});
	else await worker.remove().catch(() => {});
}
