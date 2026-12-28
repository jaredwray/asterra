import { VERSION_LIMITS, type VersionSettings } from "@asterra/contracts";

// The setting of the version history of the organization: one row of the D1 table `version_settings`. The operations of
// `versions` read it for each call, and the alarm of each document reads it before it deletes a version for its age.

/** Reads the setting. A missing row reads as the default. A failure of D1 throws. */
export async function readVersionSettings(db: D1Database): Promise<VersionSettings> {
	const row = await db
		.prepare("SELECT max_days FROM version_settings WHERE id = 1")
		.first<{ max_days: number | null }>();
	return { max_days: row ? row.max_days : VERSION_LIMITS.defaultDays };
}

/** Writes the whole setting, so the last write wins. Returns the setting after the write. */
export async function updateVersionSettings(
	db: D1Database,
	change: VersionSettings,
	now: number,
): Promise<VersionSettings> {
	await db
		.prepare(
			`INSERT INTO version_settings (id, max_days, updated_at) VALUES (1, ?1, ?2)
			ON CONFLICT (id) DO UPDATE SET max_days = ?1, updated_at = ?2`,
		)
		.bind(change.max_days, now)
		.run();
	return { max_days: change.max_days };
}
