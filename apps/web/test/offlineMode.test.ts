import { describe, expect, it } from "vitest";
import { offlineMode } from "../src/offline/mode.ts";
import { readStart, START_RECORD } from "../src/offline/store.ts";
import { ADA, BOB, setup, whoamiOf } from "./offlineFakes.ts";

// Offline mode of the web app (`apps/client/README.md` › Offline mode, phase 4). No service worker registers
// without the bridge, with the setting "off", or with a state that is not `on`. A read that gives "off" removes the
// worker, its files and the saved data.

describe("offline mode", () => {
	it('registers no service worker with the setting "off" or a state that is not on, and with "on" saves the start', async () => {
		const cases = [
			{ setting: "off", state: { state: "off" }, register: false },
			{ setting: "app", state: { state: "off" }, register: false },
			{ setting: "app", state: { state: "on", principalId: BOB, key: btoa("x".repeat(32)) }, register: false },
			{ setting: "app", state: { state: "on", principalId: ADA, key: btoa("x".repeat(32)) }, register: true },
		] as const;
		// A browser has no bridge, so it has no offline mode and registers no service worker.
		expect(offlineMode()).toBeNull();
		for (const testCase of cases) {
			const { mode, worker, records } = setup(testCase);
			const status = await mode.sync(whoamiOf(ADA));
			expect(worker.register.mock.calls.length > 0, JSON.stringify(testCase)).toBe(testCase.register);
			expect(status.on).toBe(testCase.register);
			expect(records.map.has(START_RECORD)).toBe(testCase.register);
		}
	});

	it('a read of the setting that gives "off" removes the service worker, its files, the saved data and the key', async () => {
		const { mode, core, worker, records, setting } = setup();
		await mode.turnOn(whoamiOf(ADA));
		expect(core.state.state).toBe("on");
		expect(records.map.size).toBe(1);

		setting.value = "off";
		expect(await mode.sync(whoamiOf(ADA))).toEqual({ allowed: false, on: false, saved: false });
		expect(worker.remove).toHaveBeenCalled();
		expect(records.map.size).toBe(0);
		expect(core.state).toEqual({ state: "off" });
		// Without the admin, the person cannot turn it on.
		expect(await mode.turnOn(whoamiOf(ADA))).toEqual({ allowed: false, on: false, saved: false });
		expect(core.state).toEqual({ state: "off" });
	});

	it("a session of a different principal sets off before the page shows, and the first key is gone", async () => {
		const { mode, core, records } = setup();
		await mode.turnOn(whoamiOf(ADA));
		const first = core.state;
		await mode.reconcile(whoamiOf(BOB, "bob@work.example"));
		expect(core.state).toEqual({ state: "off" });
		expect(records.map.size).toBe(0);
		// The second person turns it on and gets a new key: the records of the first person do not open.
		await mode.turnOn(whoamiOf(BOB, "bob@work.example"));
		expect(core.state.state === "on" && first.state === "on" && core.state.key !== first.key).toBe(true);
	});

	it("the start with no network gives the saved answer only with the key and the principal of the core", async () => {
		const { mode, core, records } = setup();
		await mode.turnOn(whoamiOf(ADA));
		expect(await mode.savedStart()).toEqual({ whoami: whoamiOf(ADA), syncedAt: 1_000_000 });
		// A locked app gives no key, so the page reads no saved answer.
		core.locked = true;
		expect(await mode.savedStart()).toBeNull();
		expect(await mode.startWaitMs()).toBeNull();
		core.locked = false;
		// The stored bytes do not hold the address, and a different key does not open the record.
		const stored = records.map.get(START_RECORD);
		expect(new TextDecoder().decode(stored?.data)).not.toContain("ada@work.example");
		const other = await crypto.subtle.importKey("raw", new Uint8Array(32), "AES-GCM", false, ["decrypt"]);
		expect(await readStart(records, other)).toBeNull();
	});
});
