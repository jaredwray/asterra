import { describe, expect, it, vi } from "vitest";
import { noteAnswer } from "../src/offline/connection.ts";
import { OfflineNotSupported, offlineMode, removeOfflineLeftovers } from "../src/offline/mode.ts";
import { type Call, NotSaved, savedAt } from "../src/offline/saved.ts";
import { readStart, START_RECORD } from "../src/offline/store.ts";
import { ADA, BOB, setup, whoamiOf } from "./offlineFakes.ts";

type Setup = ReturnType<typeof setup>;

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

	// The removal table of `apps/client/README.md` › The saved data: each event deletes the saved answers and their
	// meta rows, and the wrapper of the typed client saves no more. Only an ended session keeps the key.
	it.each([
		{
			event: 'the setting "off"',
			run: async (t: Setup) => {
				t.setting.value = "off";
				await t.mode.sync(whoamiOf(ADA));
			},
			keyStays: false,
		},
		{ event: "a turn-off of the person", run: (t: Setup) => t.mode.turnOff(), keyStays: false },
		{ event: "a sign-out or a setup", run: (t: Setup) => t.mode.removeAll(), keyStays: false },
		{ event: "an ended session", run: (t: Setup) => t.mode.sessionEnded(), keyStays: true },
		{
			event: "a sign-in as a different person",
			run: (t: Setup) => t.mode.reconcile(whoamiOf(BOB, "bob@work.example")),
			keyStays: false,
		},
	])("$event deletes the saved answers, and nothing saves after it", async ({ run, keyStays }) => {
		const t = setup();
		await t.mode.turnOn(whoamiOf(ADA));
		const read = t.saved.wrap((async () => ({ labels: [] })) as unknown as Call) as unknown as (
			name: string,
			input?: object,
		) => Promise<unknown>;
		await read("mail.list_labels", {});
		await t.saved.settled();
		expect(t.records.meta.size).toBe(1);

		await run(t);
		expect(t.records.map.size).toBe(0);
		expect(t.records.meta.size).toBe(0);
		await read("mail.list_labels", {});
		await t.saved.settled();
		expect(t.records.map.size).toBe(0);
		expect(t.core.state.state === "on").toBe(keyStays);
	});

	it("a sync that finds the session of a different person removes the saved data and the key of the first person", async () => {
		const t = setup();
		await t.mode.turnOn(whoamiOf(ADA));
		expect(t.saved.isOpen()).toBe(true);
		// The page started as Ada, but the server answers for Bob now.
		t.server.whoami = () => whoamiOf(BOB, "bob@work.example");
		expect(await t.mode.sync(whoamiOf(ADA))).toEqual({ allowed: true, on: false, saved: false });
		expect(t.saved.isOpen()).toBe(false);
		// The data and the key of Ada go, so a later start with no network cannot open them.
		expect(t.core.state.state).toBe("off");
		expect(t.records.map.size).toBe(0);
		expect(await t.mode.savedStart()).toBeNull();
	});

	it("a sync whose key ended before its write closes the saved data", async () => {
		const t = setup();
		await t.mode.turnOn(whoamiOf(ADA));
		expect(t.saved.isOpen()).toBe(true);
		// The core deleted the key at its end, between the read of the state and the write of the sync.
		t.core.set.mockResolvedValueOnce({ state: "off" });
		expect(await t.mode.sync(whoamiOf(ADA))).toEqual({ allowed: true, on: false, saved: false });
		expect(t.saved.isOpen()).toBe(false);
	});

	it("a sign-out removes the saved data and the key at once, also while a sync waits for the service worker", async () => {
		const t = setup();
		await t.mode.turnOn(whoamiOf(ADA));
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let waits = () => {};
		const reached = new Promise<void>((resolve) => {
			waits = resolve;
		});
		t.worker.register.mockImplementationOnce(async () => {
			waits();
			await gate;
		});
		const sync = t.mode.sync(whoamiOf(ADA));
		await reached;
		const removal = t.mode.removeAll();
		// The sync still waits, but nothing of Ada stays readable.
		await vi.waitFor(() => expect(t.core.state.state).toBe("off"));
		expect(t.saved.isOpen()).toBe(false);
		expect(t.records.map.size).toBe(0);
		release();
		await sync;
		await removal;
		expect(t.core.state.state).toBe("off");
		expect(t.records.map.size).toBe(0);
		expect(await t.mode.savedStart()).toBeNull();
	});

	it("with no network, a saved answer shows only while the core has the key, also in a page that stays open", async () => {
		const t = setup();
		await t.mode.turnOn(whoamiOf(ADA));
		const network = { up: true };
		const call = t.saved.wrap((async () => {
			if (!network.up) throw new TypeError("Failed to fetch");
			return { labels: [] };
		}) as unknown as Call);
		await call("mail.list_labels", {});
		await t.saved.settled();
		network.up = false;
		try {
			expect(savedAt(await call("mail.list_labels", {}))).not.toBeNull();
			// A locked app gives no answer: no saved answer, but the store stays open for the unlock.
			t.core.locked = true;
			await expect(call("mail.list_labels", {})).rejects.toBeInstanceOf(NotSaved);
			expect(t.saved.isOpen()).toBe(true);
			t.core.locked = false;
			// The core deleted the key at its end: the store closes.
			t.core.get.mockResolvedValue({ state: "off" });
			await expect(call("mail.list_labels", {})).rejects.toBeInstanceOf(NotSaved);
			expect(t.saved.isOpen()).toBe(false);
		} finally {
			noteAnswer();
		}
	});

	it("sends the end of the session to the core at each sync", async () => {
		const ends = { value: "2026-12-20T10:00:00.000Z" as string | null };
		const { mode, core } = setup({ server: (id) => ({ ...whoamiOf(id), session_ends_at: ends.value }) });
		await mode.turnOn(whoamiOf(ADA));
		expect(core.set.mock.calls.at(-1)?.[0].until).toBe(Date.parse("2026-12-20T10:00:00.000Z"));
		ends.value = "2026-12-21T08:00:00.000Z";
		await mode.sync(whoamiOf(ADA));
		expect(core.set.mock.calls.at(-1)?.[0].until).toBe(Date.parse("2026-12-21T08:00:00.000Z"));
		// A credential with no end of session: the idle limit from the sync.
		ends.value = null;
		await mode.sync(whoamiOf(ADA));
		expect(core.set.mock.calls.at(-1)?.[0].until).toBe(1_000_000 + 30 * 24 * 60 * 60 * 1000);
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
