import { describe, expect, it } from "vitest";
import { OfflineNotSupported, offlineMode, removeOfflineLeftovers } from "../src/offline/mode.ts";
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

	it("a sync after the unlock removes what a locked start could not remove", async () => {
		// A different person signed in while the app was locked. The core refused the read, so nothing changed.
		const other = setup();
		await other.mode.turnOn(whoamiOf(ADA));
		other.core.locked = true;
		await other.mode.reconcile(whoamiOf(BOB, "bob@work.example"));
		await other.mode.sync(whoamiOf(BOB, "bob@work.example"));
		expect(other.records.map.size).toBe(1);
		expect(other.worker.remove).not.toHaveBeenCalled();
		// After the unlock, the sync removes the key, the start record and the saved app of the first person.
		other.core.locked = false;
		expect(await other.mode.sync(whoamiOf(BOB, "bob@work.example"))).toEqual({
			allowed: true,
			on: false,
			saved: false,
		});
		expect(other.core.state).toEqual({ state: "off" });
		expect(other.records.map.size).toBe(0);
		expect(other.worker.remove).toHaveBeenCalled();
		expect(await other.mode.savedStart()).toBeNull();

		// The state `off` with a service worker and a record that stayed on the device.
		const off = setup({ state: { state: "off" } });
		off.records.map.set(START_RECORD, { iv: new Uint8Array(12), data: new ArrayBuffer(4) });
		off.core.locked = true;
		await off.mode.reconcile(whoamiOf(ADA));
		off.core.locked = false;
		await off.mode.sync(whoamiOf(ADA));
		expect(off.records.map.size).toBe(0);
		expect(off.worker.remove).toHaveBeenCalled();
		expect(off.worker.register).not.toHaveBeenCalled();
	});

	it("a sync of a session that ended does not put the start record back", async () => {
		// The session ends while the sync waits for the bridge, or while the sync writes the record.
		for (const waitsFor of ["the bridge", "the write"] as const) {
			const { mode, core, worker, records } = setup();
			await mode.turnOn(whoamiOf(ADA));
			worker.register.mockClear();
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let waits = () => {};
			const reached = new Promise<void>((resolve) => {
				waits = resolve;
			});
			if (waitsFor === "the bridge") {
				const set = core.set.getMockImplementation();
				core.set.mockImplementationOnce(async (input) => {
					waits();
					await gate;
					return (set as NonNullable<typeof set>)(input);
				});
			} else {
				const put = records.put;
				records.put = async (name, record) => {
					waits();
					await gate;
					await put(name, record);
				};
			}
			const sync = mode.sync(whoamiOf(ADA));
			await reached;
			// The sign-in page does not wait for the sync.
			await mode.sessionEnded();
			expect(records.map.size, waitsFor).toBe(0);
			release();
			expect(await sync, waitsFor).toEqual({ allowed: true, on: false, saved: false });
			expect(records.map.size, waitsFor).toBe(0);
			expect(worker.register, waitsFor).not.toHaveBeenCalled();
			// The core keeps the key, but the next start with no network shows no account.
			expect(core.state.state, waitsFor).toBe("on");
			expect(await mode.savedStart(), waitsFor).toBeNull();
		}
	});

	it("refuses the turn-on and makes no key on a device with no service worker", async () => {
		const { mode, core, worker } = setup();
		worker.supported.mockReturnValue(false);
		await expect(mode.turnOn(whoamiOf(ADA))).rejects.toBeInstanceOf(OfflineNotSupported);
		expect(core.set).not.toHaveBeenCalled();
		expect(core.state).toEqual({ state: "off" });
	});

	it("the start of the page removes a service worker that does not belong on the device", async () => {
		const key = btoa("x".repeat(32));
		const cases = [
			// A browser has no bridge: each service worker at the root scope is a leftover.
			{ name: "a browser", app: false, state: { state: "off" }, locked: false, removes: true },
			{ name: "off", app: true, state: { state: "off" }, locked: false, removes: true },
			{ name: "on", app: true, state: { state: "on", principalId: ADA, key }, locked: false, removes: false },
			// A locked app gives no state. The saved app of a person with offline mode on must stay.
			{ name: "locked", app: true, state: { state: "on", principalId: ADA, key }, locked: true, removes: false },
		] as const;
		for (const testCase of cases) {
			const { mode, core, worker } = setup({ state: testCase.state });
			core.locked = testCase.locked;
			await removeOfflineLeftovers(testCase.app ? mode : null, worker);
			expect(worker.remove.mock.calls.length > 0, testCase.name).toBe(testCase.removes);
			expect(core.set, testCase.name).not.toHaveBeenCalled();
		}
	});
});
