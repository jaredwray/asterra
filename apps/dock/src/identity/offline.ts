import type { OfflineSettings } from "@asterra/contracts";

// The offline setting of the organization (`apps/client/README.md` › Offline mode). One row of the D1 table
// `offline_settings`. The Asterra app reads it at each start and at each `hello` of the events socket. With
// "off", each device deletes its saved copy at that read.

/** Reads the setting. A missing row reads as "off". A failure of D1 throws. */
export async function readOfflineSettings(db: D1Database): Promise<OfflineSettings> {
	const row = await db
		.prepare("SELECT offline FROM offline_settings WHERE id = 1")
		.first<{ offline: OfflineSettings["offline"] }>();
	return { offline: row?.offline === "app" ? "app" : "off" };
}

/** Writes the whole setting, so the last write wins. Returns the setting after the write. */
export async function updateOfflineSettings(
	db: D1Database,
	change: OfflineSettings,
	now: number,
): Promise<OfflineSettings> {
	const row = await db
		.prepare(
			`INSERT INTO offline_settings (id, offline, updated_at) VALUES (1, ?1, ?2)
			ON CONFLICT (id) DO UPDATE SET offline = ?1, updated_at = ?2
			RETURNING offline`,
		)
		.bind(change.offline, now)
		.first<{ offline: OfflineSettings["offline"] }>();
	return { offline: row?.offline === "app" ? "app" : "off" };
}
