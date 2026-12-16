import { type NativeOfflineSet, type NativeOfflineState, SESSION_LIMITS } from "@asterra/contracts";
import type { Whoami } from "../features/auth/session.tsx";
import { api } from "../lib/api.ts";
import { nativeBridge } from "../lib/nativeBridge.ts";
import { currentEntryScript } from "../lib/newVersion.ts";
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
// removes the service worker, its files and the saved data at that read.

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

	/** Removes the service worker, its files and the saved data. */
	async function clear(): Promise<void> {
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
	 * The end of the key. The core cuts it to 30 days. The session ends after 30 days without use, and each use
	 * moves that end, so each sync moves the end of the key too.
	 */
	const until = () => deps.now() + SESSION_LIMITS.idleDays * DAY_MS;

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
			return { whoami: start.whoami, syncedAt: start.synced_at };
		},

		/**
		 * Runs before a page of the server shows. When the state is not `on`, or a different person signed in, it
		 * removes everything and sets `off`. Thus a session of a second person never exists together with readable
		 * data of the first person.
		 */
		async reconcile(whoami: Whoami): Promise<void> {
			const current = await state();
			// A locked app: the page reads no saved data, and the next sync applies the rules.
			if (current === null) return;
			if (current.state === "on" && current.principalId === whoami.principal.id) return;
			await turnOffWith(current);
		},

		/**
		 * Reads the setting of the organization and applies it. With "off", it removes everything. With "app" and the
		 * state `on`, it saves the start, moves the end of the key, registers the service worker and asks it to keep
		 * the build of the server.
		 */
		async sync(whoami: Whoami): Promise<OfflineStatus> {
			const setting = await deps.getSetting();
			const current = await state();
			if (setting === "off") {
				await turnOffWith(current);
				return { allowed: false, on: false, saved: false };
			}
			if (current?.state !== "on" || current.principalId !== whoami.principal.id) {
				return { allowed: true, on: false, saved: false };
			}
			const next = await deps.bridge.set({ principalId: whoami.principal.id, state: "on", until: until() });
			if (next.state !== "on") return { allowed: true, on: false, saved: false };
			await saveStart(deps.records, await importKey(next.key), { v: 1, whoami, synced_at: deps.now() });
			await deps.worker.register();
			const result = await deps.worker.sync(deps.build);
			return { allowed: true, on: true, saved: result?.complete === true };
		},

		/** The person turns offline mode on for this device. */
		async turnOn(whoami: Whoami): Promise<OfflineStatus> {
			if ((await deps.getSetting()) !== "app") return { allowed: false, on: false, saved: false };
			await deps.bridge.set({ principalId: whoami.principal.id, state: "on", until: until() });
			return this.sync(whoami);
		},

		/** The person turns offline mode off for this device. */
		async turnOff(): Promise<void> {
			await turnOffWith(await state());
		},

		/** The session ended: delete the saved data before the sign-in page shows. */
		async sessionEnded(): Promise<void> {
			await deps.records.clear().catch(() => {});
		},

		/** The instance needs setup, or the person signed out: remove everything and set `off`. */
		async removeAll(): Promise<void> {
			await turnOffWith(await state());
		},
	};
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
				worker: browserWorkerControl(),
				now: () => Date.now(),
				build: currentEntryScript(),
			})
		: null;
	return cached;
}
