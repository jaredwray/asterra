import { describe, expect, it, vi } from "vitest";
import { createLatestLoad } from "../src/lib/latestLoad.ts";

/** A load whose runs the test ends, one at a time. */
function manualLoad() {
	const runs: { resolve: () => void; reject: (error: Error) => void }[] = [];
	const load = vi.fn(() => new Promise<void>((resolve, reject) => runs.push({ resolve, reject })));
	return { load, runs };
}

/** Lets the promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("latest load", () => {
	it("runs one load at a time, and one more load for all the calls that came in that time", async () => {
		const { load, runs } = manualLoad();
		const reload = createLatestLoad(load);

		void reload();
		void reload();
		void reload();
		expect(load).toHaveBeenCalledTimes(1);

		runs[0]?.resolve();
		await settle();
		expect(load).toHaveBeenCalledTimes(2);

		runs[1]?.resolve();
		await settle();
		expect(load).toHaveBeenCalledTimes(2);
	});

	it("ends the promise of a call only after a load that started after the call", async () => {
		const { load, runs } = manualLoad();
		const reload = createLatestLoad(load);
		void reload();
		const ended = vi.fn();
		void reload().then(ended);

		runs[0]?.resolve();
		await settle();
		expect(ended).not.toHaveBeenCalled();

		runs[1]?.resolve();
		await settle();
		expect(ended).toHaveBeenCalledTimes(1);
	});

	it("starts a new load for a call after the last load ended", async () => {
		const { load, runs } = manualLoad();
		const reload = createLatestLoad(load);
		void reload();
		runs[0]?.resolve();
		await settle();

		void reload();
		expect(load).toHaveBeenCalledTimes(2);
	});

	it("gives the error of a load to its callers, drops the load that waits, and runs again for a later call", async () => {
		const { load, runs } = manualLoad();
		const reload = createLatestLoad(load);
		const first = reload();
		const second = reload();

		runs[0]?.reject(new Error("offline"));
		await expect(first).rejects.toThrow("offline");
		await expect(second).rejects.toThrow("offline");
		expect(load).toHaveBeenCalledTimes(1);

		void reload();
		expect(load).toHaveBeenCalledTimes(2);
	});
});
