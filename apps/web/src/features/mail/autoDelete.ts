import { type InputOf, MAIL_LIMITS, type MailOrgSettings } from "@asterra/contracts";
import type { MailboxSettings } from "./data.ts";

/** The auto delete setting of the organization, and of one mailbox. */
type OrgAutoDelete = MailOrgSettings["auto_delete"];
type MailboxAutoDelete = MailboxSettings["auto_delete"];
type Mode = MailboxAutoDelete["mode"];

export type Check<T> = { ok: true; change: T } | { ok: false; error: string };

export const daysText = (days: number) => (days === 1 ? "1 day" : `${days} days`);

/** The number of days in the text of a field, or null when the server refuses it. */
function parseDays(text: string): number | null {
	const trimmed = text.trim();
	const days = /^\d+$/.test(trimmed) ? Number(trimmed) : 0;
	return days >= 1 && days <= MAIL_LIMITS.autoDeleteMaxDays ? days : null;
}

const DAYS_ERROR = `Enter a whole number of days from 1 to ${MAIL_LIMITS.autoDeleteMaxDays}.`;

/** The fields of the Auto delete card of Admin › Mail, as the person sets them. */
export interface OrgDraft {
	enabled: boolean;
	/** The text of the field of the days. */
	days: string;
	allowOverride: boolean;
}

export function orgDraftOf(saved: OrgAutoDelete): OrgDraft {
	return { enabled: saved.enabled, days: String(saved.days), allowOverride: saved.allow_override };
}

/** The setting of the draft, or the text of its problem. While auto delete is off, the field of the days does not show, so the saved days stay. */
export function orgChange(draft: OrgDraft, saved: OrgAutoDelete): Check<OrgAutoDelete> {
	const days = draft.enabled ? parseDays(draft.days) : saved.days;
	if (days === null) return { ok: false, error: DAYS_ERROR };
	return { ok: true, change: { enabled: draft.enabled, days, allow_override: draft.allowOverride } };
}

/** True when the draft gives a value that is different from the saved setting. */
export function orgChanged(draft: OrgDraft, saved: OrgAutoDelete): boolean {
	const check = orgChange(draft, saved);
	if (!check.ok) return true;
	const { enabled, days, allow_override } = check.change;
	return enabled !== saved.enabled || days !== saved.days || allow_override !== saved.allow_override;
}

/** What a save does to the mail and the choices of the mailboxes, or null when it erases nothing sooner. */
export function orgWarning(draft: OrgDraft, saved: OrgAutoDelete): string | null {
	const check = orgChange(draft, saved);
	if (!check.ok) return null;
	const { enabled, days, allow_override } = check.change;
	const parts: string[] = [];
	const ends = saved.allow_override && !allow_override;
	if (ends) parts.push("After the save, the choices of the mailboxes do not count. Each mailbox uses this setting.");
	// The mailboxes keep their choices while they do not count. A choice can have fewer days than the default.
	if (allow_override && !saved.allow_override) {
		parts.push(
			"After the save, a choice that a mailbox made before counts again. It can erase mail sooner than this setting.",
		);
	}
	if (enabled && (ends || !saved.enabled || days < saved.days)) {
		parts.push(
			`${ends ? "Asterra then" : "After the save, Asterra"} erases mail that is already in Trash or Spam for ${daysText(days)} or more. Nobody can restore it.`,
		);
	}
	return parts.length > 0 ? parts.join(" ") : null;
}

/** The fields of the Auto delete section in the settings of a mailbox. */
export interface MailboxDraft {
	mode: Mode;
	/** The text of the field of the days. It shows for the mode `on` only. */
	days: string;
}

/** The field of the days starts with the days of the organization. */
export function mailboxDraftOf(saved: MailboxAutoDelete): MailboxDraft {
	return { mode: saved.mode, days: String(saved.days ?? saved.org_default.days) };
}

export function mailboxChange(
	draft: MailboxDraft,
): Check<NonNullable<InputOf<"mail.update_mailbox_settings">["auto_delete"]>> {
	if (draft.mode !== "on") return { ok: true, change: { mode: draft.mode } };
	const days = parseDays(draft.days);
	return days === null ? { ok: false, error: DAYS_ERROR } : { ok: true, change: { mode: "on", days } };
}

export function mailboxChanged(draft: MailboxDraft, saved: MailboxAutoDelete): boolean {
	const check = mailboxChange(draft);
	return !check.ok || check.change.mode !== saved.mode || (check.change.days ?? null) !== saved.days;
}

/** What a save erases, or null when the mailbox keeps its mail as long as before, or longer. */
export function mailboxWarning(draft: MailboxDraft, saved: MailboxAutoDelete): string | null {
	const check = mailboxChange(draft);
	if (!check.ok || check.change.mode === "off") return null;
	const { org_default } = saved;
	const days = check.change.days ?? (org_default.enabled ? org_default.days : null);
	if (days === null || (saved.effective_days !== null && days >= saved.effective_days)) return null;
	return `After the save, Asterra erases mail that is already in Trash or Spam for ${daysText(days)} or more. Nobody can restore it.`;
}

/** The choices of the auto delete setting of a mailbox. The first one tells the current default of the organization. */
export function autoDeleteOptions({ org_default }: MailboxAutoDelete): { value: Mode; label: string }[] {
	const now = org_default.enabled ? daysText(org_default.days) : "off";
	return [
		{ value: "inherit", label: `Use the default of the organization (now ${now})` },
		{ value: "on", label: "Erase after a number of days" },
		{ value: "off", label: "Off" },
	];
}

/** What auto delete does in the mailbox now. */
export function autoDeleteState(days: number | null): string {
	return days === null
		? "Auto delete is off in this mailbox. Mail stays in Trash and Spam."
		: `Asterra erases mail that stayed in Trash or Spam for ${daysText(days)}.`;
}
