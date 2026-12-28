import { type InputOf, VERSION_LIMITS, type VersionSettings } from "@asterra/contracts";

/** The fields of the Version history card of Admin › General, as the person sets them. */
export interface VersionDraft {
	/** True when the versions have a time limit. */
	limited: boolean;
	/** The text of the field of the days. */
	days: string;
}

export function draftOf({ max_days }: VersionSettings): VersionDraft {
	return { limited: max_days !== null, days: String(max_days ?? VERSION_LIMITS.defaultDays) };
}

export type VersionCheck = { ok: true; change: InputOf<"versions.update_settings"> } | { ok: false; error: string };

/** The change of the draft, or the text of its problem. The rules are the rules of the server. */
export function settingsChange(draft: VersionDraft): VersionCheck {
	if (!draft.limited) return { ok: true, change: { max_days: null } };
	const trimmed = draft.days.trim();
	const days = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
	const { minDays, maxDays } = VERSION_LIMITS;
	if (days < minDays || days > maxDays) {
		return { ok: false, error: `Enter a whole number of days from ${minDays} to ${maxDays}.` };
	}
	return { ok: true, change: { max_days: days } };
}

/** True when the draft gives a value that is different from the saved setting. */
export function isChanged(draft: VersionDraft, settings: VersionSettings): boolean {
	const check = settingsChange(draft);
	return !check.ok || check.change.max_days !== settings.max_days;
}

/** What a save does to the versions of the organization, or null when no version goes away and no limit ends. */
export function warningOf(draft: VersionDraft, settings: VersionSettings): string | null {
	const check = settingsChange(draft);
	if (!check.ok || check.change.max_days === settings.max_days) return null;
	const { max_days } = check.change;
	if (max_days === null) {
		return "Deleted text then stays in the versions with no time limit, until somebody deletes the versions or a long history removes them.";
	}
	if (settings.max_days === null || max_days < settings.max_days) {
		return `After the save, nobody can read a version without a name that a change replaced more than ${max_days} days ago. Asterra deletes these versions, and they do not come back.`;
	}
	return null;
}
