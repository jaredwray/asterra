import { type InputOf, SESSION_LIMITS, type SessionSettings } from "@asterra/contracts";

/** The fields of the Sessions card of Admin › General, as the person sets them. */
export interface SessionDraft {
	/** True when sessions have an absolute limit. */
	limited: boolean;
	/** The text of the field of the days. */
	days: string;
}

export function draftOf(settings: SessionSettings): SessionDraft {
	return { limited: settings.max_days !== null, days: settings.max_days === null ? "" : String(settings.max_days) };
}

export type SessionCheck =
	| { ok: true; change: InputOf<"directory.update_session_settings"> }
	| { ok: false; error: string };

/** The change of the draft, or the text of its problem. The rules are the rules of the server. */
export function settingsChange(draft: SessionDraft): SessionCheck {
	if (!draft.limited) return { ok: true, change: { max_days: null } };
	const trimmed = draft.days.trim();
	const days = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
	if (days < 1 || days > SESSION_LIMITS.maxDaysMax) {
		return { ok: false, error: `Enter a whole number of days from 1 to ${SESSION_LIMITS.maxDaysMax}.` };
	}
	return { ok: true, change: { max_days: days } };
}

/** True when the draft gives a value that is different from the saved settings. */
export function isChanged(draft: SessionDraft, settings: SessionSettings): boolean {
	const check = settingsChange(draft);
	return !check.ok || check.change.max_days !== settings.max_days;
}
