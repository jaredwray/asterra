import type { CalendarEvent } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import {
	canResize,
	clampDay,
	dragRange,
	eventsByDay,
	formOf,
	formProblem,
	hasCalendarPart,
	invitationStateText,
	invitationWhenText,
	monthGrid,
	newEventForm,
	periodOf,
	periodTitle,
	placeSegments,
	rangeEventForm,
	recurrenceOf,
	repeatText,
	replyText,
	resizedEnd,
	resizedWhen,
	sameTimeFields,
	seriesWhen,
	shiftPeriod,
	shiftTarget,
	typedAddress,
	weekDays,
	whenOf,
	whenText,
	withLengthOf,
	withSlot,
	zoneOfEvent,
} from "../src/features/calendar/model.ts";

const NY = "America/New_York";

function event(id: string, when: CalendarEvent["when"], title = id): CalendarEvent {
	return {
		id,
		title,
		description: "",
		location: "",
		when,
		revision: 1,
		created_at: "2026-11-01T00:00:00.000Z",
		updated_at: "2026-11-01T00:00:00.000Z",
		recurrence: null,
		occurrence_id: null,
		original_start: null,
		is_exception: false,
		role: "organizer",
		organizer: null,
		attendees: [],
		my_response: null,
		reminder_minutes: null,
		visibility: "default",
		created_by: null,
		sent_by: null,
		redacted: false,
		external_attendees: [],
		external_organizer: null,
		meet: null,
		untrusted: false,
	};
}

const timed = (id: string, start: string, end: string) => event(id, { kind: "timed", start, end, time_zone: NY });

describe("the days of a period", () => {
	it("starts a week on the first day, and a month grid on the week of the first of the month", () => {
		// 2026-12-02 is a Wednesday.
		expect(weekDays("2026-12-02", 0)).toEqual([
			"2026-11-29",
			"2026-11-30",
			"2026-12-01",
			"2026-12-02",
			"2026-12-03",
			"2026-12-04",
			"2026-12-05",
		]);
		expect(weekDays("2026-12-02", 1)[0]).toBe("2026-11-30");
		const grid = monthGrid("2026-12-17", 0);
		expect(grid).toHaveLength(42);
		expect([grid[0], grid[41]]).toEqual(["2026-11-29", "2027-01-09"]);
		expect(periodTitle("week", "2026-12-30", 0)).toBe("Dec 27, 2026 – Jan 2, 2027");
		expect(periodTitle("month", "2026-12-30", 0)).toBe("December 2026");
	});

	it("gives a range from 00:00 to 00:00 in the zone, also over a change of the clock", () => {
		// The week of 2026-03-08 has a day of 23 hours in New York.
		const week = periodOf("week", "2026-03-10", NY, 0);
		expect([week.timeMin, week.timeMax]).toEqual(["2026-03-08T05:00:00.000Z", "2026-03-15T04:00:00.000Z"]);
	});

	it("moves to the period before or after, and to no period outside the days that an event can use", () => {
		expect(shiftPeriod("month", "2026-12-17", 1)).toBe("2027-01-01");
		expect(shiftPeriod("month", "2026-01-31", -1)).toBe("2025-12-01");
		expect(shiftPeriod("week", "2026-12-30", 1)).toBe("2027-01-06");
		expect(shiftTarget("week", "2026-12-30", 1, 0)).toBe("2027-01-06");
		expect(shiftTarget("month", "2026-01-31", -1, 0)).toBe("2025-12-01");
		// The route accepts 1970-01-01 to 2100-12-31. 1970-01-01 is a Thursday and 2100-12-31 is a Friday.
		expect(shiftTarget("month", "1970-01-20", -1, 0)).toBeNull();
		expect(shiftTarget("month", "2100-12-05", 1, 0)).toBeNull();
		expect(shiftTarget("week", "1970-01-02", -1, 0)).toBeNull();
		expect(shiftTarget("week", "2100-12-27", 1, 0)).toBeNull();
		// The first week has days before 1970, so the step to it opens its first day in the window.
		expect(shiftTarget("week", "1970-01-05", -1, 0)).toBe("1970-01-01");
		expect(shiftTarget("week", "2100-12-25", 1, 0)).toBe("2100-12-31");
		// The first week starts on 1969-12-28. A new event there starts on the first day in the window.
		expect([clampDay("1969-12-28"), clampDay("2101-01-01"), clampDay("2026-12-01")]).toEqual([
			"1970-01-01",
			"2100-12-31",
			"2026-12-01",
		]);
	});
});

describe("the events of each day", () => {
	it("gives an event that goes past midnight a part on each day, and an all-day event each of its days", () => {
		const late = timed("late", "2026-12-02T03:00:00Z", "2026-12-02T07:00:00Z"); // 22:00 to 02:00 in New York
		const trip = event("trip", { kind: "all_day", start_date: "2026-12-01", end_date: "2026-12-03" });
		const days = ["2026-12-01", "2026-12-02", "2026-12-03"];
		const byDay = eventsByDay([late, trip], days, NY);
		const parts = (day: string) =>
			(byDay.get(day) ?? []).map((part) => [
				part.event.id,
				part.allDay,
				part.start,
				part.end,
				part.continued,
				part.continues,
			]);
		expect(parts("2026-12-01")).toEqual([
			["trip", true, 0, 1440, false, true],
			["late", false, 22 * 60, 1440, false, true],
		]);
		expect(parts("2026-12-02")).toEqual([
			["trip", true, 0, 1440, true, false],
			["late", false, 0, 120, true, false],
		]);
		expect(parts("2026-12-03")).toEqual([]);
		expect(whenText(late, NY)).toBe("Dec 1, 10:00 PM – Dec 2, 2:00 AM");
		expect(whenText(trip, NY)).toBe("All day, Dec 1 – Dec 2");
	});

	it("puts each part at its time on the wall clock, also on a day of 23 or 25 hours", () => {
		const parts = (item: CalendarEvent, day: string) =>
			(eventsByDay([item], [day], NY).get(day) ?? []).map((part) => [part.start, part.end, part.continues]);
		// 2026-03-08 has no 02:00 in New York. 09:00 is 8 hours after the start of the day.
		expect(parts(timed("a", "2026-03-08T13:00:00Z", "2026-03-08T14:00:00Z"), "2026-03-08")).toEqual([
			[9 * 60, 10 * 60, false],
		]);
		// 2026-11-01 has 01:00 two times. 23:00 is 24 hours after the start of the day.
		expect(parts(timed("b", "2026-11-02T04:00:00Z", "2026-11-02T04:30:00Z"), "2026-11-01")).toEqual([
			[23 * 60, 23 * 60 + 30, false],
		]);
		expect(parts(timed("c", "2026-11-02T04:00:00Z", "2026-11-02T06:00:00Z"), "2026-11-01")).toEqual([
			[23 * 60, 1440, true],
		]);
		// From 01:30 before the change to 01:10 after it: the part keeps its real length of 40 minutes in the grid.
		expect(parts(timed("d", "2026-11-01T05:30:00Z", "2026-11-01T06:10:00Z"), "2026-11-01")).toEqual([[90, 130, false]]);
		// A new event from a click on the 9 AM line is at that line.
		const clicked = whenOf(newEventForm("2026-03-08", 9), NY);
		expect(parts(event("e", clicked as CalendarEvent["when"]), "2026-03-08")).toEqual([[9 * 60, 10 * 60, false]]);
	});

	it("puts overlapping events side by side, and keeps a later free event at full width", () => {
		const day = "2026-12-01";
		const at = (id: string, from: string, to: string) => timed(id, `${day}T${from}:00-05:00`, `${day}T${to}:00-05:00`);
		const segments = eventsByDay(
			[at("a", "09:00", "11:00"), at("b", "09:30", "10:00"), at("c", "10:30", "11:30"), at("d", "13:00", "14:00")],
			[day],
			NY,
		).get(day);
		const placed = placeSegments(segments ?? []).map((item) => [item.segment.event.id, item.column, item.columns]);
		// b ends before c starts, so c takes the column of b. a, b and c are one group of two columns.
		expect(placed).toEqual([
			["a", 0, 2],
			["b", 1, 2],
			["c", 1, 2],
			["d", 0, 1],
		]);
	});
});

describe("the form of an event", () => {
	// Find a time can search in a different zone. A suggestion is two instants, so the form must show them on the
	// clock of the dialog, and a save must send the same instants back.
	it("fills the form with a suggestion of Find a time on the clock of the dialog zone", () => {
		const allDay = { ...newEventForm("2026-12-01"), allDay: true, title: "Sync" };
		// 09:00 in Berlin on 2026-12-02 is 03:00 in New York.
		const start = Date.parse("2026-12-02T08:00:00Z");
		const filled = withSlot(allDay, start, start + 30 * 60_000, NY);
		expect(filled).toMatchObject({
			title: "Sync",
			allDay: false,
			startDate: "2026-12-02",
			startTime: "03:00",
			endDate: "2026-12-02",
			endTime: "03:30",
		});
		expect(whenOf(filled, NY)).toMatchObject({ start: "2026-12-02T08:00:00.000Z", end: "2026-12-02T08:30:00.000Z" });
	});

	it("keeps the last day of an all-day event in the form, and the day after it in the event", () => {
		const form = { ...newEventForm("2026-12-01"), allDay: true, endDate: "2026-12-01" };
		expect(whenOf(form, NY)).toEqual({ kind: "all_day", start_date: "2026-12-01", end_date: "2026-12-02" });
		const allDay = event("x", { kind: "all_day", start_date: "2026-12-01", end_date: "2026-12-03" });
		expect(formOf(allDay, NY)).toMatchObject({ allDay: true, startDate: "2026-12-01", endDate: "2026-12-02" });
		expect(formProblem({ ...form, endDate: "2026-11-30" }, NY)).toMatch(/not be before its first day/);
	});

	it("reads and writes a timed event on the clock of the zone", () => {
		const form = { ...newEventForm("2026-03-08", 1), endTime: "03:30" };
		// The clock of New York goes from 02:00 to 03:00 on this day.
		expect(whenOf(form, NY)).toEqual({
			kind: "timed",
			start: "2026-03-08T06:00:00.000Z",
			end: "2026-03-08T07:30:00.000Z",
			time_zone: NY,
		});
		expect(formOf(timed("y", "2026-03-08T06:00:00Z", "2026-03-08T07:30:00Z"), NY)).toMatchObject({
			startDate: "2026-03-08",
			startTime: "01:00",
			endTime: "03:30",
		});
		expect(formProblem({ ...form, endTime: "01:00" }, NY)).toBe("The end of an event must be after its start.");

		// An event at the second 01:15 of 2026-11-01, with seconds. The form cannot give these instants back.
		const second = timed("z", "2026-11-01T06:15:20Z", "2026-11-01T06:45:00Z");
		const opened = formOf(second, NY);
		expect(opened).toMatchObject({ startDate: "2026-11-01", startTime: "01:15", endTime: "01:45" });
		expect(whenOf(opened, NY)).toMatchObject({ start: "2026-11-01T05:15:00.000Z" });
		// So a save with a new title only does not send the time, and a save with a new time field does.
		expect(sameTimeFields({ ...opened, title: "New title", location: "Room 3" }, opened)).toBe(true);
		for (const change of [
			{ allDay: true },
			{ startDate: "2026-11-02" },
			{ startTime: "01:30" },
			{ endDate: "2026-11-02" },
			{ endTime: "02:00" },
		]) {
			expect(sameTimeFields({ ...opened, ...change }, opened), JSON.stringify(change)).toBe(false);
		}
		expect(newEventForm("2026-12-01", 23)).toMatchObject({ endDate: "2026-12-02", endTime: "00:00" });
	});
});

describe("the repeat of the form", () => {
	const LA = "America/Los_Angeles";

	it("makes the rule of each choice, with its end", () => {
		const form = { ...newEventForm("2030-10-22"), repeat: "biweekly" as const };
		expect(recurrenceOf(form)).toEqual({ frequency: "weekly", interval: 2 });
		expect(recurrenceOf({ ...form, ends: "until", until: "2030-12-31" })).toEqual({
			frequency: "weekly",
			interval: 2,
			until: "2030-12-31",
		});
		expect(recurrenceOf({ ...form, repeat: "monthly", ends: "count", count: "6" })).toEqual({
			frequency: "monthly",
			interval: 1,
			count: 6,
		});
		expect(recurrenceOf({ ...form, repeat: "none" })).toBeNull();
		expect(repeatText({ frequency: "weekly", interval: 2, until: null, count: 5 })).toBe("Every 2 weeks, 5 times");
		// The dialog and the server use the same check.
		expect(formProblem({ ...form, ends: "until", until: "2030-10-01" }, LA)).toMatch(/before the first day/);
		expect(formProblem({ ...form, ends: "until", until: "" }, LA)).toBe("Give the last day of the repeat.");
	});

	it("moves the first occurrence of the series as the edited occurrence moved, in wall clock time", () => {
		// The series starts at 09:00 PDT. The person opens the occurrence after the change of the clock and moves it
		// from 09:00 to 10:00 on the next day, for all events.
		const master = {
			...timed("evt", "2030-10-22T16:00:00Z", "2030-10-22T17:00:00Z"),
			when: { kind: "timed" as const, start: "2030-10-22T16:00:00Z", end: "2030-10-22T17:00:00Z", time_zone: LA },
		};
		const opened = { ...newEventForm("2030-11-05"), startTime: "09:00", endTime: "10:00" };
		const moved = { ...opened, startDate: "2030-11-06", endDate: "2030-11-06", startTime: "10:00", endTime: "11:00" };
		expect(seriesWhen(master, opened, moved, LA)).toEqual({
			kind: "timed",
			start: "2030-10-23T17:00:00.000Z", // 10:00 PDT
			end: "2030-10-23T18:00:00.000Z",
			time_zone: LA,
		});
	});

	it("keeps the time zone of the series when the person is in a different zone", () => {
		const TOKYO = "Asia/Tokyo";
		const master = {
			...timed("evt", "2030-10-22T16:00:00Z", "2030-10-22T17:00:00Z"),
			when: { kind: "timed" as const, start: "2030-10-22T16:00:00Z", end: "2030-10-22T17:00:00Z", time_zone: LA },
		};
		// The occurrence at 09:00 PST on 2030-11-05 is at 02:00 on 2030-11-06 in Tokyo.
		const occurrence = {
			...master,
			when: { ...master.when, start: "2030-11-05T17:00:00.000Z", end: "2030-11-05T18:00:00.000Z" },
		};
		const opened = formOf(occurrence, TOKYO);
		expect(opened).toMatchObject({ startDate: "2030-11-06", startTime: "02:00" });
		const moved = { ...opened, startTime: "03:00", endTime: "04:00" };
		// For this occurrence: the instants come from the clock of the person, and the zone stays.
		expect(whenOf(moved, TOKYO, zoneOfEvent(occurrence, TOKYO))).toEqual({
			kind: "timed",
			start: "2030-11-05T18:00:00.000Z",
			end: "2030-11-05T19:00:00.000Z",
			time_zone: LA,
		});
		// For all events: the series moves from 09:00 to 10:00 on its own clock, on the same day.
		expect(seriesWhen(master, opened, moved, TOKYO)).toEqual({
			kind: "timed",
			start: "2030-10-22T17:00:00.000Z", // 10:00 PDT
			end: "2030-10-22T18:00:00.000Z",
			time_zone: LA,
		});
		expect(zoneOfEvent(null, TOKYO)).toBe(TOKYO);
	});

	it("does not check the rule for a form of one occurrence whose rule stays", () => {
		// The last occurrence of a series that ends on 2030-11-05 moves to the next day.
		const form = {
			...newEventForm("2030-11-06"),
			repeat: "biweekly" as const,
			ends: "until" as const,
			until: "2030-11-05",
		};
		expect(formProblem(form, LA)).toMatch(/before the first day/);
		expect(formProblem(form, LA, { ruleStays: true })).toBeNull();
		expect(formProblem({ ...form, endTime: "08:00" }, LA, { ruleStays: true })).toMatch(/after its start/);
	});
});

describe("a drag in the grid of the week view", () => {
	it("gives a drag across free time each step of 15 minutes that it went across, down or up", () => {
		// From 9:05 to 10:20 the drag went across the steps from 9:00 to 10:30.
		expect(dragRange(545, 620)).toEqual({ start: 540, end: 630 });
		expect(dragRange(620, 545)).toEqual({ start: 540, end: 630 });
		// A drag that stays in one step, or that is on a line, has that one step.
		expect(dragRange(545, 550)).toEqual({ start: 540, end: 555 });
		expect(dragRange(540, 540)).toEqual({ start: 540, end: 555 });
		// The pointer can go out of the column. The range stays in the day.
		expect(dragRange(1400, 1600)).toEqual({ start: 1395, end: 1440 });
		expect(dragRange(20, -300)).toEqual({ start: 0, end: 30 });
		expect(dragRange(1500, 1600)).toEqual({ start: 1425, end: 1440 });
	});

	it("makes the form of a range, with midnight as 00:00 of the next day", () => {
		expect(rangeEventForm("2026-12-01", 555, 645)).toMatchObject({
			allDay: false,
			startDate: "2026-12-01",
			startTime: "09:15",
			endDate: "2026-12-01",
			endTime: "10:45",
		});
		const late = rangeEventForm("2026-12-01", 1395, 1440);
		expect(late).toMatchObject({ startTime: "23:15", endDate: "2026-12-02", endTime: "00:00" });
		expect(formProblem(late, NY)).toBeNull();
	});

	it("keeps the end of a resize on a step, after the start and not after midnight", () => {
		expect(resizedEnd(540, 652)).toBe(645);
		expect(resizedEnd(540, 653)).toBe(660);
		// The pointer is above the start: the event keeps one step.
		expect(resizedEnd(540, 300)).toBe(555);
		// A start between two steps: the first end is the next step, not an end before the start.
		expect(resizedEnd(550, 300)).toBe(555);
		expect(resizedEnd(540, 5000)).toBe(1440);
	});

	it("gives a resized event the instant of its start, and the new end on the clock of the person", () => {
		// An event of Los Angeles with seconds in its start: 12:00:20 to 13:00 in New York.
		const lunch = event("lunch", {
			kind: "timed",
			start: "2026-12-01T17:00:20Z",
			end: "2026-12-01T18:00:00Z",
			time_zone: "America/Los_Angeles",
		});
		expect(resizedWhen(lunch, "2026-12-01", 13 * 60 + 45, NY)).toEqual({
			kind: "timed",
			start: "2026-12-01T17:00:20Z",
			end: "2026-12-01T18:45:00.000Z",
			time_zone: "America/Los_Angeles",
		});
		// A drag to the bottom of the day ends the event at 00:00 of the next day.
		expect(resizedWhen(lunch, "2026-12-01", 1440, NY)).toMatchObject({ end: "2026-12-02T05:00:00.000Z" });
	});

	it("keeps a new end in the repeated hour on the side of the end before", () => {
		// The clock of New York goes back at 06:00Z on 2026-11-01, so 01:45 is 05:45Z and also 06:45Z.
		// From 00:30 to the second 01:30. A drag down to 01:45 makes the event 15 minutes longer, not shorter.
		const late = timed("late", "2026-11-01T04:30:00Z", "2026-11-01T06:30:00Z");
		expect(resizedWhen(late, "2026-11-01", 105, NY)).toMatchObject({ end: "2026-11-01T06:45:00.000Z" });
		// From 00:30 to the first 01:30: the new end stays in the first hour.
		const early = timed("early", "2026-11-01T04:30:00Z", "2026-11-01T05:30:00Z");
		expect(resizedWhen(early, "2026-11-01", 105, NY)).toMatchObject({ end: "2026-11-01T05:45:00.000Z" });
		// An event that starts in the second hour cannot end in the first one.
		const second = timed("second", "2026-11-01T06:10:00Z", "2026-11-01T08:00:00Z");
		expect(resizedWhen(second, "2026-11-01", 90, NY)).toMatchObject({ end: "2026-11-01T06:30:00.000Z" });
	});

	it("gives a series the length of a resized occurrence, and keeps the instant of its start", () => {
		// The series starts with seconds. The occurrence of a later day got 90 minutes.
		const master = timed("series", "2026-12-01T14:00:20Z", "2026-12-01T15:00:20Z");
		const occurrence = timed("series", "2026-12-08T14:00:20Z", "2026-12-08T15:30:20Z");
		expect(withLengthOf(master, occurrence.when)).toEqual({
			kind: "timed",
			start: "2026-12-01T14:00:20Z",
			end: "2026-12-01T15:30:20.000Z",
			time_zone: NY,
		});
	});

	it("lets a drag change only a timed event of the organizer that shows in full", () => {
		const own = timed("own", "2026-12-01T15:00:00Z", "2026-12-01T16:00:00Z");
		expect(canResize(own)).toBe(true);
		expect(canResize({ ...own, role: "attendee" })).toBe(false);
		expect(canResize({ ...own, redacted: true })).toBe(false);
		expect(canResize(event("day", { kind: "all_day", start_date: "2026-12-01", end_date: "2026-12-02" }))).toBe(false);
	});
});

describe("an invitation by mail", () => {
	it("finds a calendar part by its type or by the name .ics", () => {
		expect(hasCalendarPart([{ filename: "invite.ics", mime_type: "application/octet-stream" }])).toBe(true);
		expect(hasCalendarPart([{ filename: "part", mime_type: "text/calendar; method=REQUEST" }])).toBe(true);
		expect(hasCalendarPart([{ filename: "a.pdf", mime_type: "application/pdf" }])).toBe(false);
	});

	it("tells where the meeting is, and what an attendee answered", () => {
		expect(invitationStateText({ method: "request", state: "new" })).toBeNull();
		expect(invitationStateText({ method: "request", state: "on_calendar" })).toBe("This meeting is on your calendar.");
		expect(invitationStateText({ method: "cancel", state: "cancelled" })).toBe("The organizer cancelled this meeting.");
		// A cancellation that the server did not apply: the meeting is there, so the card does not tell "cancelled".
		expect(invitationStateText({ method: "cancel", state: "on_calendar" })).toBe(
			"Asterra did not apply this cancellation. The meeting is on your calendar.",
		);
		expect(invitationStateText({ method: "reply", state: "on_calendar" })).toBeNull();
		expect(
			replyText({ attendees: [{ name: "Priya", email: "p@x.example", response: "tentative", self: false }] }),
		).toBe("Priya answered Maybe.");
		expect(
			replyText({ attendees: [{ name: "", email: "p@x.example", response: "needs_action", self: false }] }),
		).toBeNull();
	});

	it("gives the day with the time, in the time zone of the person", () => {
		expect(
			invitationWhenText(
				{ kind: "timed", start: "2026-12-03T15:00:00Z", end: "2026-12-03T16:00:00Z", time_zone: "UTC" },
				NY,
			),
		).toBe("Thursday, December 3, 2026, 10:00 AM – 11:00 AM");
		expect(invitationWhenText({ kind: "all_day", start_date: "2026-12-10", end_date: "2026-12-11" }, NY)).toBe(
			"All day, Thursday, December 10, 2026",
		);
	});

	it("takes a typed address in lowercase, and refuses text that is not an address", () => {
		expect(typedAddress(" Guest@Partner.example ")).toBe("guest@partner.example");
		expect(typedAddress("Guest")).toBeNull();
	});
});
