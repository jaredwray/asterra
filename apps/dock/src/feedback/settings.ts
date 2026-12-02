import type { FeedbackSettings } from "@asterra/contracts";

/** The feedback settings of the organization, as the Worker uses them. */
export interface FeedbackConfig {
	enabled: boolean;
}

/** The settings of the organization. Migration 0042 writes the one row, so a missing row means feedback is off. */
export async function readFeedbackConfig(env: Env): Promise<FeedbackConfig> {
	const row = await env.DIRECTORY.prepare("SELECT enabled FROM feedback_settings WHERE id = 1").first<{
		enabled: number;
	}>();
	return { enabled: row?.enabled === 1 };
}

export function toSettingsOutput(config: FeedbackConfig): FeedbackSettings {
	return { enabled: config.enabled };
}

/** Turns feedback on or off. The table has one row, so the last write wins, and a write cannot lose a different setting. */
export async function updateFeedbackConfig(env: Env, enabled: boolean): Promise<FeedbackConfig> {
	await env.DIRECTORY.prepare(
		`INSERT INTO feedback_settings (id, enabled, updated_at) VALUES (1, ?, ?)
		ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
	)
		.bind(enabled ? 1 : 0, Date.now())
		.run();
	return { enabled };
}
