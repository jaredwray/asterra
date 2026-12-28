import type { DocumentVersion } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { isChanged, settingsChange, warningOf } from "../src/features/admin/versionSettingsModel.ts";
import {
	afterDelete,
	authorsText,
	shownVersions,
	unnameText,
	versionDays,
} from "../src/features/versions/versionsModel.ts";

const author = (display_name: string) => ({
	principal_id: `prn_${display_name}`,
	kind: "human" as const,
	display_name,
});

function version(id: string, at: Date): DocumentVersion {
	const time = at.toISOString();
	return {
		id,
		revision: 1,
		modified_at: time,
		replaced_at: time,
		authors: [],
		more_authors: 0,
		size: 1,
		reason: null,
		name: null,
	};
}

describe("the list of the version history", () => {
	it("has one group for each day of the time zone of the person, newest first", () => {
		// Local times: the day of the person, not the UTC day.
		const versions = [
			version("c", new Date(2026, 11, 28, 0, 5)),
			version("b", new Date(2026, 11, 27, 23, 55)),
			version("a", new Date(2026, 11, 27, 0, 5)),
		];
		expect(versionDays(versions).map((day) => day.versions.map(({ id }) => id))).toEqual([["c"], ["b", "a"]]);
	});

	it("names three authors at most, and counts the others", () => {
		const names = (count: number, more_authors = 0) =>
			authorsText({ authors: ["Ada", "Eve", "Bob", "Lin"].slice(0, count).map(author), more_authors });
		expect(names(0)).toBe("Author not known");
		expect(names(1)).toBe("Ada");
		expect(names(3)).toBe("Ada, Eve and Bob");
		expect(names(4, 2)).toBe("Ada, Eve, Bob and 3 more");
	});

	it("selects the next older version after a delete, then the newest that stays, then none", () => {
		const list = ["c", "b", "a"].map((id) => version(id, new Date()));
		expect(afterDelete(list, "c")).toBe("b");
		expect(afterDelete(list, "a")).toBe("b");
		expect(afterDelete(list.slice(0, 1), "c")).toBeNull();
	});
});

describe("the confirmation before a name goes away", () => {
	it("tells if the version goes away too, and counts the others", () => {
		const named = { id: "a", name: "Final" };
		expect(unnameText(named, [])).toMatch(/^The version stays for now\. .* does\.$/);
		expect(unnameText(named, ["a"])).toMatch(/deletes the version at once, and nobody can get it back\.$/);
		expect(unnameText(named, ["b"])).toMatch(/stays for now.*1 other version also goes away/);
		expect(unnameText(named, ["a", "b", "c"])).toMatch(/at once.*2 other versions also go away/);
	});
});

describe("the filter for the names", () => {
	it("shows the versions with a name, and all versions when the last name is gone", () => {
		const plain = version("b", new Date());
		const named = { ...version("a", new Date()), name: "Final" };
		expect(shownVersions([plain, named], true)).toEqual([named]);
		expect(shownVersions([plain, named], false)).toEqual([plain, named]);
		expect(shownVersions([plain], true)).toEqual([plain]);
	});
});

describe("the Version history card of Admin › General", () => {
	it("gives null for no time limit, and refuses a number that the server refuses", () => {
		expect(settingsChange({ limited: false, days: "abc" })).toEqual({ ok: true, change: { max_days: null } });
		for (const [days, max_days] of [
			["7", 7],
			[" 365 ", 365],
		] as const) {
			expect(settingsChange({ limited: true, days })).toEqual({ ok: true, change: { max_days } });
		}
		for (const days of ["", "6", "366", "7.5", "ten"]) expect(settingsChange({ limited: true, days }).ok).toBe(false);
		// The Save button stays on for a wrong value, so the save can tell the problem.
		expect(isChanged({ limited: true, days: "" }, { max_days: 90 })).toBe(true);
		expect(isChanged({ limited: true, days: "090" }, { max_days: 90 })).toBe(false);
	});

	it("warns before a change that deletes versions or that ends the limit, and not before a higher number", () => {
		expect(warningOf({ limited: true, days: "7" }, { max_days: 90 })).toContain("more than 7 days ago");
		expect(warningOf({ limited: true, days: "365" }, { max_days: null })).toContain("more than 365 days ago");
		expect(warningOf({ limited: false, days: "" }, { max_days: 90 })).toContain("no time limit");
		expect(warningOf({ limited: true, days: "120" }, { max_days: 90 })).toBeNull();
		expect(warningOf({ limited: true, days: "90" }, { max_days: 90 })).toBeNull();
	});
});
