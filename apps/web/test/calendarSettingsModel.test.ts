import { CALENDAR_LIMITS } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { settingsChange } from "../src/features/admin/calendarSettingsModel.ts";

// Admin › Calendar checks the two limits before the save, with the rules of the server, and tells the admin what to fix.

describe("settingsChange", () => {
	it("gives the change for whole numbers in range, with a day limit not less than the hour limit", () => {
		expect(settingsChange({ perHour: " 3 ", perDay: "3" })).toEqual({
			ok: true,
			change: { delegate_invites: { per_hour: 3, per_day: 3 } },
		});
	});

	it("refuses an empty field, a fraction, 0, a value over the maximum and a day limit under the hour limit", () => {
		const refused = (perHour: string, perDay: string) => settingsChange({ perHour, perDay }).ok;
		expect(refused("", "5")).toBe(false);
		expect(refused("2.5", "5")).toBe(false);
		expect(refused("0", "5")).toBe(false);
		expect(refused(String(CALENDAR_LIMITS.delegateInvitesPerHourMax + 1), "10000")).toBe(false);
		expect(refused("5", String(CALENDAR_LIMITS.delegateInvitesPerDayMax + 1))).toBe(false);
		expect(settingsChange({ perHour: "10", perDay: "9" })).toEqual({
			ok: false,
			error: "The limit of one day must not be less than the limit of one hour.",
		});
	});
});
