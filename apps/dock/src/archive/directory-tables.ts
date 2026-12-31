import { type BackupTables, EXPORT_TABLES } from "../platform/index.ts";

// The backup rule of each table of the D1 directory, with the module that owns it. A backup copies the people, their
// addresses and credentials (hashes and sealed values only, as D1 has them), the settings and the indexes. It leaves
// out the sessions and the short-lived codes and requests: they have no use after a restore. It also leaves out the
// old webhook tables from before migration 0013, because they can hold a signing secret as plaintext.
export const DIRECTORY_BACKUP_TABLES: BackupTables = {
	// identity
	principals: "copy",
	addresses: "copy",
	api_keys: "copy",
	invites: "copy",
	passkeys: "copy",
	mail_domains: "copy",
	team_mailboxes: "copy",
	team_mailbox_members: "copy",
	team_mailbox_aliases: "copy",
	mailbox_delegates: "copy",
	oauth_clients: "copy",
	oauth_grants: "copy",
	session_settings: "copy",
	offline_settings: "copy",
	version_settings: "copy",
	service_settings: "copy",
	sign_in_settings: "copy",
	comment_settings: "copy",
	sessions: { skip: "browser sessions: each person signs in again after a restore" },
	setup_lock: { skip: "the lock of first-run setup" },
	sign_in_codes: { skip: "sign-in codes live for minutes" },
	oauth_requests: { skip: "OAuth requests live for minutes" },
	passkey_challenges: { skip: "passkey challenges live for minutes" },
	d1_migrations: "copy",
	// mail
	mail_settings: "copy",
	mail_drafts: "copy",
	mail_draft_log: "copy",
	// drive
	shared_drives: "copy",
	shared_drive_members: "copy",
	drive_share_requests: "copy",
	// chat
	chat_rooms: "copy",
	chat_members: "copy",
	chat_member_requests: "copy",
	chat_custom_emoji: "copy",
	chat_incoming_webhooks: "copy",
	chat_slash_commands: "copy",
	chat_webhooks: { skip: "an old table from before migration 0013 that can hold a plaintext signing secret" },
	chat_push_settings: "copy",
	chat_settings: "copy",
	link_previews: { skip: "a cache of link previews: the previews are fetched again" },
	link_preview_budget: { skip: "the hourly budget of link preview fetches" },
	// calendar and meet
	calendar_settings: "copy",
	meet_settings: "copy",
	// ai
	ai_settings: "copy",
	ai_usage: "copy",
	// feedback
	feedback_settings: "copy",
	feedback_reports: "copy",
	feedback_attachments: "copy",
	// webhooks
	webhooks: { skip: "an old table from before migration 0013 that can hold a plaintext signing secret" },
	webhook_endpoints: "copy",
	webhook_subscriptions: "copy",
	webhook_deliveries: "copy",
	webhook_log_settings: "copy",
	mcp_event_verifications: { skip: "counters of MCP Events verifications in the current window" },
};

/**
 * The order in which the rebuild of an instance inserts the copied tables of the directory: each parent before its
 * children, and each mail domain before the addresses on it (the triggers of migrations 0031 and later refuse an
 * address of an unknown domain). The rebuild deletes in the reverse order. A test checks that each copied table is here.
 * `d1_migrations` is not here: the rebuild compares it, and does not copy it.
 */
export const DIRECTORY_RESTORE_ORDER: readonly string[] = [
	"mail_domains",
	"principals",
	"oauth_clients",
	"team_mailboxes",
	"team_mailbox_aliases",
	"addresses",
	"api_keys",
	"invites",
	"passkeys",
	"team_mailbox_members",
	"mailbox_delegates",
	"oauth_grants",
	"session_settings",
	"offline_settings",
	"version_settings",
	"service_settings",
	"sign_in_settings",
	"comment_settings",
	"mail_settings",
	"mail_drafts",
	"mail_draft_log",
	"shared_drives",
	"shared_drive_members",
	"drive_share_requests",
	"chat_rooms",
	"chat_members",
	"chat_member_requests",
	"chat_custom_emoji",
	"chat_incoming_webhooks",
	"chat_slash_commands",
	"chat_push_settings",
	"calendar_settings",
	"meet_settings",
	"ai_settings",
	"ai_usage",
	"feedback_settings",
	"feedback_reports",
	"feedback_attachments",
	"webhook_endpoints",
	"webhook_subscriptions",
	"webhook_deliveries",
	"webhook_log_settings",
];

/** The tables that the rebuild compares between the snapshot and the instance, and does not copy. */
export const DIRECTORY_COMPARED_TABLES: readonly string[] = ["d1_migrations"];

/**
 * True while the directory has no principal and no reset of setup is under way: the rebuild works only then. A reset
 * holds `setup_lock` for 10 minutes (`expires_at`, in milliseconds). After that time the lock is not active, as for
 * the next reset (`prepareFreshDirectory`), so a reset that stopped does not block a rebuild.
 */
const DIRECTORY_EMPTY_CONDITION =
	"NOT EXISTS (SELECT 1 FROM principals) AND NOT EXISTS (SELECT 1 FROM setup_lock WHERE token IS NOT NULL AND expires_at > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))";

/**
 * The guard of each batch of a rebuild (`d1-restore.ts`). It writes to the state table of the rebuild, whose value is
 * NOT NULL, so the statement fails, and the batch rolls back, when the directory is not empty.
 */
const DIRECTORY_EMPTY_GUARD = `INSERT INTO __backup_state (key, value) VALUES ('guard', CASE WHEN ${DIRECTORY_EMPTY_CONDITION} THEN 'empty' END) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

const DIRECTORY_EMPTY_QUERY = `SELECT CASE WHEN ${DIRECTORY_EMPTY_CONDITION} THEN 1 ELSE 0 END AS empty`;

/** A statement that fails while the directory has an account or a reset holds setup (the guard of a rebuild). */
export function directoryEmptyGuard(db: D1Database): D1PreparedStatement {
	return db.prepare(DIRECTORY_EMPTY_GUARD);
}

/** True while the directory has no account and no reset holds setup. */
export async function directoryIsEmpty(db: D1Database): Promise<boolean> {
	const row = await db.prepare(DIRECTORY_EMPTY_QUERY).first<{ empty: number }>();
	return row?.empty === 1;
}

/**
 * The statements that the commit of a rebuild runs in its batch, after the copy of the rows:
 * - Before the commit, anybody can register an OAuth client and start an authorization on the new instance. The copy
 *   replaces `oauth_clients`, so each request of a client that is gone would fail the deferred foreign key check of
 *   the batch. The requests live for minutes, and a backup does not hold them (`skip`), so each one goes.
 * - A reset that stopped can leave its lock after its time (`directoryIsEmpty`). The checks of other
 *   writes of the directory see each lock with a token as active, so the lock of the stopped reset goes.
 * - Chat presence of the snapshot is old, so each principal is offline.
 * - A token with `backups.restore` could restore over the new instance, so it stops. The owner makes a new one.
 * - Without the old ENCRYPTION_KEY, the TOTP secrets do not open, so two-step verification goes off for each person.
 */
export function directoryRebuildStatements(
	db: D1Database,
	options: { now: Date; lostSealedSecrets: boolean },
): { name: string; statement: D1PreparedStatement }[] {
	const statements = [
		{ name: "oauth_requests", statement: db.prepare("DELETE FROM oauth_requests") },
		// A snapshot of an export of the directory from before the go-live is not the live directory.
		...EXPORT_TABLES.map((name) => ({
			name: `dropped_${name}`,
			statement: db.prepare(`DROP TABLE IF EXISTS ${name}`),
		})),
		{
			name: "cleared_setup_lock",
			statement: db.prepare(
				"UPDATE setup_lock SET token = NULL WHERE token IS NOT NULL AND expires_at <= CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)",
			),
		},
		{
			name: "presence",
			statement: db.prepare(
				"UPDATE principals SET chat_online_until = 0, chat_active_until = 0 WHERE chat_online_until != 0 OR chat_active_until != 0",
			),
		},
		{
			name: "revoked_tokens",
			statement: db
				.prepare(
					"UPDATE api_keys SET revoked_at = ? WHERE revoked_at IS NULL AND EXISTS (SELECT 1 FROM json_each(api_keys.scopes) WHERE value = 'backups.restore')",
				)
				.bind(options.now.toISOString()),
		},
	];
	if (options.lostSealedSecrets) {
		statements.push({
			name: "cleared_two_step",
			statement: db.prepare(
				"UPDATE principals SET totp_secret = NULL, totp_pending_secret = NULL, totp_last_step = NULL WHERE totp_secret IS NOT NULL OR totp_pending_secret IS NOT NULL",
			),
		});
	}
	return statements;
}
