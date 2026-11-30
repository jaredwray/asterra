import { CALENDAR_LIMITS, type CalendarOrgSettings, type InputOf } from "@asterra/contracts";

/** The text of the two fields of Admin › Calendar, as the person types them. */
export interface CalendarDraft {
	perHour: string;
	perDay: string;
}

export function draftOf(settings: CalendarOrgSettings): CalendarDraft {
	return { perHour: String(settings.delegate_invites.per_hour), perDay: String(settings.delegate_invites.per_day) };
}

export type CalendarCheck =
	| { ok: true; change: InputOf<"calendar.update_org_settings"> }
	| { ok: false; error: string };

/** A whole number from 1 to `max`, or null. */
function wholeNumber(text: string, max: number): number | null {
	const trimmed = text.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const value = Number(trimmed);
	return value >= 1 && value <= max ? value : null;
}

/** The change of the draft, or the text of its problem. The rules are the rules of the server. */
export function settingsChange(draft: CalendarDraft): CalendarCheck {
	const perHour = wholeNumber(draft.perHour, CALENDAR_LIMITS.delegateInvitesPerHourMax);
	if (perHour === null) {
		return {
			ok: false,
			error: `Enter a whole number from 1 to ${CALENDAR_LIMITS.delegateInvitesPerHourMax.toLocaleString("en-US")} for one hour.`,
		};
	}
	const perDay = wholeNumber(draft.perDay, CALENDAR_LIMITS.delegateInvitesPerDayMax);
	if (perDay === null) {
		return {
			ok: false,
			error: `Enter a whole number from 1 to ${CALENDAR_LIMITS.delegateInvitesPerDayMax.toLocaleString("en-US")} for one day.`,
		};
	}
	if (perDay < perHour)
		return { ok: false, error: "The limit of one day must not be less than the limit of one hour." };
	return { ok: true, change: { delegate_invites: { per_hour: perHour, per_day: perDay } } };
}
