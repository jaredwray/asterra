import { describe, expect, it, vi } from "vitest";
import { createLatestSave } from "../src/lib/latestSave.ts";

/** A save whose answers the test gives, one at a time. */
function manualSave() {
	const calls: { value: boolean; resolve: (result: string) => void; reject: (error: Error) => void }[] = [];
	const save = vi.fn(
		(value: boolean) => new Promise<string>((resolve, reject) => calls.push({ value, resolve, reject })),
	);
	return { save, calls };
}

/** Lets the promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("latest save", () => {
	it("sends a second value only after the first save ends, so the server gets the last value last", async () => {
		const { save, calls } = manualSave();
		const done = vi.fn();
		const { save: push } = createLatestSave(save, { done, failed: vi.fn() });

		push(true);
		push(false);
		expect(calls.map((call) => call.value)).toEqual([true]);

		calls[0]?.resolve("saved true");
		await settle();
		expect(calls.map((call) => call.value)).toEqual([true, false]);
		expect(done).not.toHaveBeenCalled();

		calls[1]?.resolve("saved false");
		await settle();
		expect(done).toHaveBeenCalledTimes(1);
		expect(done).toHaveBeenCalledWith("saved false");
	});

	it("sends only the last of the values that wait", async () => {
		const { save, calls } = manualSave();
		const { save: push } = createLatestSave(save, { done: vi.fn(), failed: vi.fn() });

		push(true);
		push(false);
		push(true);
		push(false);
		calls[0]?.resolve("saved");
		await settle();
		expect(calls.map((call) => call.value)).toEqual([true, false]);
	});

	it("reports a failed save, drops the values that wait, and saves again on the next value", async () => {
		const { save, calls } = manualSave();
		const done = vi.fn();
		const failed = vi.fn();
		const { save: push } = createLatestSave(save, { done, failed });

		push(true);
		push(false);
		calls[0]?.reject(new Error("offline"));
		await settle();
		expect(failed).toHaveBeenCalledWith(new Error("offline"));
		expect(calls).toHaveLength(1);

		push(true);
		expect(calls.map((call) => call.value)).toEqual([true, true]);
		calls[1]?.resolve("saved");
		await settle();
		expect(done).toHaveBeenCalledWith("saved");
	});
});
