import { CALENDAR_LIMITS, type CalendarOrgSettings } from "@asterra/contracts";

/**
 * The calendar settings of the organization: one row in the D1 table `calendar_settings` (migration 0045). An
 * owner or an admin changes it. The handler of a change of an event reads the limit of an agent delegate on each
 * call and gives it to the CalendarDO, so a change needs no write to the calendars.
 */

interface SettingsRow {
	delegate_invites_per_hour: number;
	delegate_invites_per_day: number;
}

/** The settings of the row. A missing row reads as the defaults. */
function toSettings(row: SettingsRow | null): CalendarOrgSettings {
	return {
		delegate_invites: {
			per_hour: row?.delegate_invites_per_hour ?? CALENDAR_LIMITS.delegateInvitesPerHourDefault,
			per_day: row?.delegate_invites_per_day ?? CALENDAR_LIMITS.delegateInvitesPerDayDefault,
		},
	};
}

const COLUMNS = "delegate_invites_per_hour, delegate_invites_per_day";

/** Reads the settings. A failure of D1 throws: a lower limit of the admin must never fall back to the default. */
export async function readCalendarOrgSettings(db: D1Database): Promise<CalendarOrgSettings> {
	return toSettings(await db.prepare(`SELECT ${COLUMNS} FROM calendar_settings WHERE id = 1`).first<SettingsRow>());
}

/** Writes the limit of an agent delegate, a whole value, so the last write wins. Returns the settings after it. */
export async function updateCalendarOrgSettings(
	db: D1Database,
	change: CalendarOrgSettings,
	now: number,
): Promise<CalendarOrgSettings> {
	const row = await db
		.prepare(
			`INSERT INTO calendar_settings (id, delegate_invites_per_hour, delegate_invites_per_day, updated_at)
			VALUES (1, ?1, ?2, ?3)
			ON CONFLICT (id) DO UPDATE SET
				delegate_invites_per_hour = ?1,
				delegate_invites_per_day = ?2,
				updated_at = ?3
			RETURNING ${COLUMNS}`,
		)
		.bind(change.delegate_invites.per_hour, change.delegate_invites.per_day, now)
		.first<SettingsRow>();
	return toSettings(row);
}
