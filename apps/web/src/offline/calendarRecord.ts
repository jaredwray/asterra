import type { CalendarEvent } from "@asterra/contracts";

// The saved calendar of offline mode: one record for each calendar. It keeps each entry by its occurrence key
// (`occurrence_id`, or the event id for an event with no series), so two occurrences of one series stay two
// entries. It also keeps the ranges that the app read, so a week that the app did not read does not show as an
// empty week.

export interface CoveredRange {
	min: number;
	max: number;
	/** The time of the read, in milliseconds. The ranges have no overlap: a new read replaces its part of an older range. */
	at: number;
}

export interface CalendarRecord {
	v: 1;
	/** The time zone of the reads. The days of an all-day event depend on it. */
	zone: string;
	covered: CoveredRange[];
	entries: Record<string, CalendarEvent>;
}

export interface Range {
	min: number;
	max: number;
	zone: string;
}

/** The occurrence key of an entry. The page uses the same key (`eventKey` in `features/calendar/model.ts`). */
export function entryKey(event: CalendarEvent): string {
	return event.occurrence_id ?? event.id;
}

/** The date (YYYY-MM-DD) of an instant in a time zone. */
function dateIn(ms: number, zone: string): string {
	const parts: Record<string, string> = {};
	for (const part of new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(new Date(ms))) {
		parts[part.type] = part.value;
	}
	return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * True when an entry overlaps a range, by the rule of the server (`inRange` in `apps/dock/src/calendar/calendar.ts`).
 * A timed entry compares instants. An all-day entry compares its days with the days of the range in the zone. The
 * range ends before `max`, so its last day is the day of the last millisecond. A read of one week must not delete
 * the all-day entry of the next day.
 */
function overlaps(event: CalendarEvent, range: Range): boolean {
	if (event.when.kind === "timed")
		return Date.parse(event.when.start) < range.max && Date.parse(event.when.end) > range.min;
	return (
		event.when.start_date <= dateIn(range.max - 1, range.zone) && event.when.end_date > dateIn(range.min, range.zone)
	);
}

function startOf(event: CalendarEvent): number {
	return event.when.kind === "timed" ? Date.parse(event.when.start) : Date.parse(`${event.when.start_date}T00:00:00Z`);
}

/**
 * Puts the answer of a read of a range: it replaces each entry in the range. The range replaces its part of the
 * covered ranges, with the time of this read.
 */
export function putRange(
	record: CalendarRecord | null,
	range: Range,
	events: readonly CalendarEvent[],
	now: number,
): CalendarRecord {
	const base: CalendarRecord =
		record && record.zone === range.zone ? record : { v: 1, zone: range.zone, covered: [], entries: {} };
	const entries: Record<string, CalendarEvent> = {};
	for (const [key, event] of Object.entries(base.entries)) if (!overlaps(event, range)) entries[key] = event;
	for (const event of events) entries[entryKey(event)] = event;
	return {
		v: 1,
		zone: base.zone,
		covered: [...cut(base.covered, range.min, range.max), { min: range.min, max: range.max, at: now }].sort(
			(a, b) => a.min - b.min,
		),
		entries,
	};
}

/** Removes a range from the covered ranges. Each part that stays keeps its time. */
function cut(ranges: readonly CoveredRange[], min: number, max: number): CoveredRange[] {
	return ranges
		.flatMap((item) => [
			{ ...item, max: Math.min(item.max, min) },
			{ ...item, min: Math.max(item.min, max) },
		])
		.filter((item) => item.min < item.max);
}

/**
 * The saved entries of a range, first start first, with the time of the oldest read that covers it. Null when the
 * saved ranges do not cover the range, or when the zone is different.
 */
export function readRange(record: CalendarRecord, range: Range): { events: CalendarEvent[]; at: number } | null {
	if (record.zone !== range.zone) return null;
	// The covered ranges have no overlap and are in order. Adjacent ranges together can cover the range.
	let at = Number.POSITIVE_INFINITY;
	let reach = range.min;
	for (const item of record.covered) {
		if (item.max <= reach) continue;
		if (item.min > reach || reach >= range.max) break;
		at = Math.min(at, item.at);
		reach = item.max;
	}
	if (reach < range.max) return null;
	const events = Object.values(record.entries)
		.filter((event) => overlaps(event, range))
		.sort((a, b) => startOf(a) - startOf(b));
	return { events, at };
}

/** Keeps only the part of the record in a window: the read-ahead removes the entries and the ranges outside it. */
export function trimWindow(record: CalendarRecord, min: number, max: number): CalendarRecord {
	const window: Range = { min, max, zone: record.zone };
	const entries: Record<string, CalendarEvent> = {};
	for (const [key, event] of Object.entries(record.entries)) if (overlaps(event, window)) entries[key] = event;
	const covered = record.covered
		.map((item) => ({ ...item, min: Math.max(item.min, min), max: Math.min(item.max, max) }))
		.filter((item) => item.min < item.max);
	return { ...record, covered, entries };
}
