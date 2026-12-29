import { type AddressFormat, MAIL_LIMITS, type MailOrgSettings } from "@asterra/contracts";

/**
 * The mail settings of the organization: one row in the D1 table `mail_settings` (migrations 0031 and 0036).
 * An owner or an admin changes it. A mailbox reads the default of the Screener at each delivery from outside,
 * so a change needs no write to the mailboxes. The address format is for the New member form of the web app.
 * The life of a pending draft (migration 0052) applies when a mailbox stores a new draft. Each mailbox reads the
 * auto delete setting (migration 0068) before it erases mail, so a change needs no write to the mailboxes.
 */

/** The default of the Screener. A missing row reads as off. */
export async function screenerDefault(db: D1Database): Promise<boolean> {
	const value = await db
		.prepare("SELECT screener_default FROM mail_settings WHERE id = 1")
		.first<number>("screener_default");
	return value === 1;
}

interface SettingsRow {
	screener_default: number;
	address_format_enabled: number;
	address_format: AddressFormat;
	pending_draft_days: number;
	auto_delete_enabled: number;
	auto_delete_days: number;
	auto_delete_override: number;
}

/**
 * The settings of the row. A missing row reads as the defaults: the Screener off, the format first.last on,
 * the default life of a pending draft, and auto delete off.
 */
function toSettings(row: SettingsRow | null): MailOrgSettings {
	return {
		screener: { default_enabled: row?.screener_default === 1 },
		address_format: { enabled: (row?.address_format_enabled ?? 1) === 1, format: row?.address_format ?? "first.last" },
		pending_drafts: { expire_days: row?.pending_draft_days ?? MAIL_LIMITS.pendingDraftDays },
		auto_delete: {
			enabled: row?.auto_delete_enabled === 1,
			days: row?.auto_delete_days ?? MAIL_LIMITS.autoDeleteDays,
			allow_override: row?.auto_delete_override === 1,
		},
	};
}

const COLUMNS = `screener_default, address_format_enabled, address_format, pending_draft_days,
	auto_delete_enabled, auto_delete_days, auto_delete_override`;

export async function readOrgSettings(db: D1Database): Promise<MailOrgSettings> {
	return toSettings(await db.prepare(`SELECT ${COLUMNS} FROM mail_settings WHERE id = 1`).first<SettingsRow>());
}

export interface OrgSettingsChange {
	screener?: { default_enabled: boolean } | undefined;
	address_format?: { enabled: boolean; format: AddressFormat } | undefined;
	pending_drafts?: { expire_days: number } | undefined;
	auto_delete?: MailOrgSettings["auto_delete"] | undefined;
}

/**
 * Writes the settings in the change. A setting that the change does not name keeps its value. Each setting
 * is a whole value, so the last write of a setting wins. Returns the settings after the write.
 */
export async function updateOrgSettings(
	db: D1Database,
	change: OrgSettingsChange,
	now: number,
): Promise<MailOrgSettings> {
	const screener = change.screener === undefined ? null : change.screener.default_enabled ? 1 : 0;
	const enabled = change.address_format === undefined ? null : change.address_format.enabled ? 1 : 0;
	const format = change.address_format?.format ?? null;
	const draftDays = change.pending_drafts?.expire_days ?? null;
	const flag = (value: boolean | undefined) => (value === undefined ? null : Number(value));
	const autoDelete = change.auto_delete;
	// A null parameter keeps the value of the row. The insert of a missing row uses the default of the column.
	const row = await db
		.prepare(
			`INSERT INTO mail_settings (id, screener_default, address_format_enabled, address_format, updated_at,
				pending_draft_days, auto_delete_enabled, auto_delete_days, auto_delete_override)
			VALUES (1, COALESCE(?1, 0), COALESCE(?2, 1), COALESCE(?3, 'first.last'), ?4, COALESCE(?5, ${MAIL_LIMITS.pendingDraftDays}),
				COALESCE(?6, 0), COALESCE(?7, ${MAIL_LIMITS.autoDeleteDays}), COALESCE(?8, 0))
			ON CONFLICT (id) DO UPDATE SET
				screener_default = COALESCE(?1, screener_default),
				address_format_enabled = COALESCE(?2, address_format_enabled),
				address_format = COALESCE(?3, address_format),
				updated_at = ?4,
				pending_draft_days = COALESCE(?5, pending_draft_days),
				auto_delete_enabled = COALESCE(?6, auto_delete_enabled),
				auto_delete_days = COALESCE(?7, auto_delete_days),
				auto_delete_override = COALESCE(?8, auto_delete_override)
			RETURNING ${COLUMNS}`,
		)
		.bind(
			screener,
			enabled,
			format,
			now,
			draftDays,
			flag(autoDelete?.enabled),
			autoDelete?.days ?? null,
			flag(autoDelete?.allow_override),
		)
		.first<SettingsRow>();
	return toSettings(row);
}

/** The time in milliseconds that a new pending draft waits for a decision. A missing row reads as the default. */
export async function pendingDraftLifeMs(db: D1Database): Promise<number> {
	const days = await db
		.prepare("SELECT pending_draft_days FROM mail_settings WHERE id = 1")
		.first<number>("pending_draft_days");
	return (days ?? MAIL_LIMITS.pendingDraftDays) * 24 * 60 * 60 * 1000;
}
