import { describe, expect, it } from "vitest";
import {
	autoDeleteOptions,
	mailboxChange,
	mailboxChanged,
	mailboxDraftOf,
	mailboxWarning,
	orgChange,
	orgChanged,
	orgWarning,
} from "../src/features/mail/autoDelete.ts";
import type { MailboxSettings } from "../src/features/mail/data.ts";

// A save of auto delete can erase mail for good. So the form tells it before the save, and it never sends a
// number that the server refuses.
describe("the Auto delete card of Admin › Mail", () => {
	const saved = { enabled: true, days: 30, allow_override: true };
	const draft = { enabled: true, days: "30", allowOverride: true };

	it("gives the whole setting, and refuses days that the server refuses", () => {
		expect(orgChange({ ...draft, days: " 7 " }, saved)).toEqual({ ok: true, change: { ...saved, days: 7 } });
		for (const days of ["", "0", "3651", "7.5", "-1", "ten"]) {
			expect(orgChange({ ...draft, days }, saved).ok).toBe(false);
			// The Save button stays on for a wrong value, so the save can tell the problem.
			expect(orgChanged({ ...draft, days }, saved)).toBe(true);
		}
		expect(orgChanged({ ...draft, days: "030" }, saved)).toBe(false);
		// While auto delete is off, the field of the days does not show. A wrong value there cannot stop the save.
		expect(orgChange({ ...draft, enabled: false, days: "" }, saved)).toEqual({
			ok: true,
			change: { ...saved, enabled: false },
		});
	});

	it("warns before a save that erases mail sooner or that ends the choices of the mailboxes", () => {
		expect(orgWarning(draft, { ...saved, enabled: false })).toContain("for 30 days or more");
		expect(orgWarning({ ...draft, days: "1" }, saved)).toContain("for 1 day or more");
		const ends = orgWarning({ ...draft, allowOverride: false }, saved);
		expect(ends).toContain("the choices of the mailboxes do not count");
		expect(ends).toContain("for 30 days or more");
		// With auto delete off, the end of the choices erases nothing.
		const off = orgWarning({ ...draft, enabled: false, allowOverride: false }, saved);
		expect(off).toContain("the choices of the mailboxes do not count");
		expect(off).not.toContain("erases");
		// The mailboxes keep their old choices, and a choice of 1 day erases mail at the next look.
		expect(orgWarning(draft, { ...saved, allow_override: false })).toContain("counts again");
		for (const quiet of [draft, { ...draft, days: "60" }, { ...draft, enabled: false }]) {
			expect(orgWarning(quiet, saved)).toBeNull();
		}
	});
});

describe("the Auto delete section in the settings of a mailbox", () => {
	const saved = (change: Partial<MailboxSettings["auto_delete"]> = {}): MailboxSettings["auto_delete"] => ({
		mode: "inherit",
		days: null,
		org_default: { enabled: true, days: 30 },
		can_override: true,
		effective_days: 30,
		...change,
	});

	it("starts with the days of the organization, and sends days for the mode on only", () => {
		const start = mailboxDraftOf(saved());
		expect(start).toEqual({ mode: "inherit", days: "30" });
		expect(mailboxChanged(start, saved())).toBe(false);
		expect(mailboxChange({ mode: "off", days: "x" })).toEqual({ ok: true, change: { mode: "off" } });
		expect(mailboxChange({ mode: "on", days: "14" })).toEqual({ ok: true, change: { mode: "on", days: 14 } });
		expect(mailboxChange({ mode: "on", days: "0" }).ok).toBe(false);
		const chosen = saved({ mode: "on", days: 14, effective_days: 14 });
		expect(mailboxChanged({ mode: "on", days: "14" }, chosen)).toBe(false);
		expect(mailboxChanged({ mode: "on", days: "15" }, chosen)).toBe(true);
	});

	it("warns only before a save that erases mail sooner than now", () => {
		expect(mailboxWarning({ mode: "on", days: "7" }, saved())).toContain("for 7 days or more");
		expect(mailboxWarning({ mode: "on", days: "60" }, saved())).toBeNull();
		expect(mailboxWarning({ mode: "off", days: "" }, saved())).toBeNull();
		// Back to the default: it erases mail when the mailbox was off or had more days.
		const off = saved({ mode: "off", effective_days: null });
		expect(mailboxWarning({ mode: "inherit", days: "" }, off)).toContain("for 30 days or more");
		const org_default = { enabled: false, days: 30 };
		expect(mailboxWarning({ mode: "inherit", days: "" }, { ...off, org_default })).toBeNull();
	});

	it("tells the current default of the organization in the first choice", () => {
		expect(autoDeleteOptions(saved())[0]?.label).toContain("(now 30 days)");
		expect(autoDeleteOptions(saved({ org_default: { enabled: false, days: 30 } }))[0]?.label).toContain("(now off)");
	});
});
