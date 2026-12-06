import { SESSION_LIMITS } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { draftOf, isChanged, settingsChange } from "../src/features/admin/sessionSettingsModel.ts";

// The Sessions card of Admin › General checks the limit before the save, with the rules of the server. No limit
// is the value null, and not the number 0.

describe("settingsChange", () => {
	it("gives null for no limit, also when the field of the days still has text", () => {
		expect(settingsChange({ limited: false, days: "abc" })).toEqual({ ok: true, change: { max_days: null } });
	});

	it("gives the whole number of days in range, and refuses each other text", () => {
		expect(settingsChange({ limited: true, days: " 90 " })).toEqual({ ok: true, change: { max_days: 90 } });
		const max = SESSION_LIMITS.maxDaysMax;
		expect(settingsChange({ limited: true, days: String(max) })).toEqual({ ok: true, change: { max_days: max } });
		for (const days of ["", "0", "1.5", "-3", String(max + 1), "ten"]) {
			expect(settingsChange({ limited: true, days })).toEqual({
				ok: false,
				error: `Enter a whole number of days from 1 to ${max}.`,
			});
		}
	});
});

describe("isChanged", () => {
	it("is true only for a value that is different from the saved one, or for a value with a problem", () => {
		expect(isChanged(draftOf({ max_days: null }), { max_days: null })).toBe(false);
		expect(isChanged(draftOf({ max_days: 90 }), { max_days: 90 })).toBe(false);
		expect(isChanged({ limited: true, days: "090" }, { max_days: 90 })).toBe(false);
		expect(isChanged({ limited: true, days: "30" }, { max_days: 90 })).toBe(true);
		expect(isChanged({ limited: false, days: "90" }, { max_days: 90 })).toBe(true);
		// The Save button stays on for a wrong value, so the save can tell the problem.
		expect(isChanged({ limited: true, days: "" }, { max_days: null })).toBe(true);
	});
});
