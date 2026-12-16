import type { NativeOfflineSet, NativeOfflineState } from "@asterra/contracts";
import { vi } from "vitest";
import type { Whoami } from "../src/features/auth/session.tsx";
import { createOfflineMode } from "../src/offline/mode.ts";
import type { OfflineRecords, StoredRecord } from "../src/offline/store.ts";
import type { WorkerControl } from "../src/offline/workerControl.ts";

// The fakes of offline mode for the tests of the web app: the core, the records and the service worker.

export const ADA = "prn_01HZY3KQ7V8W9X0A1B2C3D4E5F";
export const BOB = "prn_01HZY3KQ7V8W9X0A1B2C3D4E5G";

export function whoamiOf(id: string, address = "ada@work.example"): Whoami {
	return {
		principal: {
			id,
			kind: "human",
			display_name: "Ada Lovelace",
			address,
			org_role: "member",
			sponsor_id: null,
			outbound_policy: null,
			mail_approval: null,
			created_at: "2026-01-01T00:00:00.000Z",
			archived_at: null,
			description: null,
			created_by: null,
		},
		scopes: ["mail.read"],
		missing_scopes: [],
		credential: "session",
		sign_in: { password_set: true, totp_enabled: false },
	};
}

/** A fake of the core: one workspace, the rules of `crates/core/src/offline.rs`. */
export function fakeCore(initial: NativeOfflineState = { state: "off" }) {
	let state = initial;
	let keys = 0;
	const newKey = () => btoa(String.fromCharCode(...new Uint8Array(32).fill(++keys)));
	const core = {
		locked: false,
		get state() {
			return state;
		},
		get: vi.fn(async (): Promise<NativeOfflineState> => {
			if (core.locked) throw new Error("The app is locked.");
			return state;
		}),
		set: vi.fn(async (input: NativeOfflineSet): Promise<NativeOfflineState> => {
			if (core.locked) throw new Error("The app is locked.");
			const same = state.state !== "off" && state.principalId === input.principalId ? state : null;
			if (input.state === "off") state = { state: "off" };
			else if (input.state === "on")
				state = { state: "on", principalId: input.principalId, key: same?.key ?? newKey() };
			else state = same ? { ...same, state: "closing" } : { state: "off" };
			return state;
		}),
	};
	return core;
}

export function fakeRecords(): OfflineRecords & { map: Map<string, StoredRecord> } {
	const map = new Map<string, StoredRecord>();
	return {
		map,
		get: async (name) => map.get(name),
		put: async (name, record) => {
			map.set(name, record);
		},
		clear: async () => map.clear(),
	};
}

export function fakeWorker(): WorkerControl & { [K in keyof WorkerControl]: ReturnType<typeof vi.fn> } {
	return {
		supported: vi.fn(() => true),
		register: vi.fn(async () => {}),
		remove: vi.fn(async () => {}),
		sync: vi.fn(async () => ({ build: "/assets/index-a.js", complete: true })),
	};
}

export function setup(options: { setting?: "off" | "app"; state?: NativeOfflineState } = {}) {
	const core = fakeCore(options.state);
	const records = fakeRecords();
	const worker = fakeWorker();
	const setting = { value: options.setting ?? "app" };
	const mode = createOfflineMode({
		bridge: core,
		getSetting: async () => setting.value,
		records,
		worker,
		now: () => 1_000_000,
		build: "/assets/index-a.js",
	});
	return { core, records, worker, setting, mode };
}
