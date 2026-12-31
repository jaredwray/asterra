import directorySchema from "../../migrations/0001_directory.sql";
import mailDomainSchema from "../../migrations/0003_mail_domains.sql";
import passwordSchema from "../../migrations/0004_password_sign_in.sql";
import teamMailboxSchema from "../../migrations/0005_team_mailboxes.sql";
import chatIndexSchema from "../../migrations/0006_chat_index.sql";
import oauthSchema from "../../migrations/0007_oauth.sql";
import lifecycleSchema from "../../migrations/0008_principal_lifecycle.sql";
import webhookSchema from "../../migrations/0009_webhooks.sql";
import webhookAuthSchema from "../../migrations/0010_webhook_auth.sql";
import chatWebhookSchema from "../../migrations/0011_chat_webhooks.sql";
import sharedDriveSchema from "../../migrations/0012_shared_drives.sql";
import webhookEndpointSchema from "../../migrations/0013_webhook_endpoints.sql";
import mcpEventsSchema from "../../migrations/0014_mcp_events.sql";
import chatWebhookFilterSchema from "../../migrations/0016_chat_webhook_filter.sql";
import mentionAliasSchema from "../../migrations/0017_mention_aliases.sql";
import nameFoldedSchema from "../../migrations/0018_name_folded.sql";
import directoryOrderSchema from "../../migrations/0019_directory_order.sql";
import chatPresenceSchema from "../../migrations/0020_chat_presence.sql";
import chatFilterExplicitSchema from "../../migrations/0021_chat_filter_explicit.sql";
import chatLayer8Schema from "../../migrations/0022_chat_layer8.sql";
import chatFilterAgentDefaultSchema from "../../migrations/0023_chat_filter_agent_default.sql";
import serviceAccountSchema from "../../migrations/0024_service_accounts.sql";
import serviceTokenSchema from "../../migrations/0025_service_tokens.sql";
import serviceAccessSchema from "../../migrations/0026_service_access.sql";
import agentAccessSchema from "../../migrations/0027_agent_access.sql";
import aiSchema from "../../migrations/0028_ai.sql";
import mailboxMemberScopesSchema from "../../migrations/0029_mailbox_member_scopes.sql";
import chatMemberRequestsSchema from "../../migrations/0030_chat_member_requests.sql";
import mailSettingsSchema from "../../migrations/0031_mail_settings.sql";
import driveShareRequestsSchema from "../../migrations/0032_drive_share_requests.sql";
import resourceAccessSchema from "../../migrations/0033_resource_access.sql";
import unusedAccessColumnsSchema from "../../migrations/0034_remove_unused_access_columns.sql";
import inviteSchema from "../../migrations/0035_invites.sql";
import addressFormatSchema from "../../migrations/0036_address_format.sql";
import mailboxDelegatesSchema from "../../migrations/0037_mailbox_delegates.sql";
import calendarScopesSchema from "../../migrations/0038_calendar_scopes.sql";
import chatPushSettingsSchema from "../../migrations/0039_chat_push_settings.sql";
import mailboxAliasSchema from "../../migrations/0040_mailbox_aliases.sql";
import calendarWebhooksSchema from "../../migrations/0041_calendar_webhooks.sql";
import feedbackSchema from "../../migrations/0042_feedback.sql";
import meetScopesSchema from "../../migrations/0043_meet_scopes.sql";
import meetSettingsSchema from "../../migrations/0044_meet_settings.sql";
import calendarSettingsSchema from "../../migrations/0045_calendar_settings.sql";
import webhookSignatureSchemeSchema from "../../migrations/0046_webhook_signature_scheme.sql";
import aiSigninCodeSchema from "../../migrations/0047_ai_signin_code.sql";
import feedbackWebsiteSchema from "../../migrations/0048_feedback_website.sql";
import webhookDeliveriesSchema from "../../migrations/0049_webhook_deliveries.sql";
import aiNewMailboxDefaultsSchema from "../../migrations/0050_ai_new_mailbox_defaults.sql";
import webhookEndpointOwnerSchema from "../../migrations/0051_webhook_endpoint_owner.sql";
import mailDraftsSchema from "../../migrations/0052_mail_drafts.sql";
import revokeAgentKeysSchema from "../../migrations/0053_revoke_agent_keys.sql";
import chatSettingsSchema from "../../migrations/0054_chat_settings.sql";
import dropChatSettingsSchema from "../../migrations/0055_drop_chat_settings.sql";
import chatRoomOpenAccessSchema from "../../migrations/0056_chat_room_open_access.sql";
import sessionSettingsSchema from "../../migrations/0057_session_settings.sql";
import mailSendApprovalSchema from "../../migrations/0058_mail_send_approval.sql";
import principalErasedAtSchema from "../../migrations/0059_principal_erased_at.sql";
import chatPushContentSchema from "../../migrations/0060_chat_push_content.sql";
import offlineSettingsSchema from "../../migrations/0061_offline_settings.sql";
import sharedDriveEveryoneSchema from "../../migrations/0062_shared_drive_everyone_role.sql";
import teamMailboxEveryoneSchema from "../../migrations/0063_team_mailbox_everyone_scopes.sql";
import versionSettingsSchema from "../../migrations/0064_version_settings.sql";
import serviceSettingsSchema from "../../migrations/0065_service_settings.sql";
import passkeySchema from "../../migrations/0066_passkeys.sql";
import passkeyKindSchema from "../../migrations/0067_passkey_kind.sql";
import mailAutoDeleteSchema from "../../migrations/0068_mail_auto_delete.sql";
import signInSettingsSchema from "../../migrations/0069_sign_in_settings.sql";
import commenterRoleSchema from "../../migrations/0070_commenter_role.sql";
import commentSettingsSchema from "../../migrations/0071_comment_settings.sql";
import { EXPORT_TABLES, log, OperationError, randomToken } from "../platform/index.ts";
import { allMailboxIds } from "./team-mailboxes.ts";

/** Freezes principal creation and waits for old outbound side effects before a reset. */
export async function prepareFreshDirectory(env: Env) {
	const token = randomToken(32);
	const now = Date.now();
	const generation =
		await env.DIRECTORY.prepare(`UPDATE setup_lock SET token = ?, expires_at = ?, generation = generation + 1
		WHERE id = 1 AND (token IS NULL OR expires_at < ?) RETURNING generation`)
			.bind(token, now + 10 * 60 * 1000, now)
			.first<number>("generation");
	if (generation === null) throw new OperationError("conflict", "A directory reset is already in progress.");
	let mailboxes: DurableObjectStub<import("../mail/index.ts").MailboxDO>[] = [];
	async function finish(committed: boolean) {
		const results = await Promise.allSettled(
			mailboxes.map((mailbox) => (committed ? mailbox.cancelDeliveries(token) : mailbox.resumeDeliveries(token))),
		);
		for (const result of results)
			if (result.status === "rejected")
				log("error", "mailbox reset cleanup failed", { committed, error: String(result.reason) });
		if (!committed) await env.DIRECTORY.prepare("UPDATE setup_lock SET token = NULL WHERE token = ?").bind(token).run();
	}
	try {
		// The mailbox of each principal and each team mailbox: a team mailbox also has an outbox.
		const ids = await allMailboxIds(env.DIRECTORY);
		mailboxes = ids.map((id) => env.MAILBOX.get(env.MAILBOX.idFromName(id)));
		const paused = await Promise.allSettled(mailboxes.map((mailbox) => mailbox.pauseDeliveries(token, generation)));
		const failed = paused.find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
		return {
			statements: [
				// A lost lease violates the id CHECK and rolls back the whole batch before any reset.
				env.DIRECTORY.prepare(`INSERT INTO setup_lock (id, token, expires_at)
					VALUES (CASE WHEN EXISTS (SELECT 1 FROM setup_lock WHERE token = ?) THEN 1 ELSE 0 END, ?, ?)
					ON CONFLICT (id) DO UPDATE SET token = excluded.token`).bind(token, token, now + 10 * 60 * 1000),
				...freshDirectoryStatements(env.DIRECTORY),
				env.DIRECTORY.prepare("UPDATE setup_lock SET token = NULL WHERE token = ?").bind(token),
			],
			finish,
		};
	} catch (error) {
		await finish(false);
		throw error;
	}
}

/**
 * Recreates the directory in the same transaction as the new owner and key. It runs the directory
 * migrations in order, so a fresh directory has the same schema as an upgraded one.
 */
function freshDirectoryStatements(db: D1Database): D1PreparedStatement[] {
	// The base schema has no triggers. Later migrations use explicit statement markers for their triggers.
	const schema = directorySchema
		.replace(/--[^\n]*/g, "")
		.split(";")
		.map((statement) => statement.trim())
		.filter(Boolean);
	return [
		// The team mailbox tables refer to principals, and two triggers on mail_domains refer to them. They
		// go first: a rename in the replay of 0004 fails while a trigger refers to a missing table.
		"DROP TRIGGER IF EXISTS mail_domain_in_use_team",
		"DROP TRIGGER IF EXISTS mail_domain_in_use_team_alias",
		// The state of a rebuild names a snapshot that is not the new directory. The objects of a rebuild that did
		// not finish then stay under their hold (`rebuildHold`), and a later rebuild starts with no state.
		"DROP TABLE IF EXISTS __backup_state",
		// A snapshot of an export of the directory holds the old principals and their secrets (`exportDirectoryPage`).
		...EXPORT_TABLES.map((name) => `DROP TABLE IF EXISTS ${name}`),
		// The room index of Chat names the old principals. The rooms stay in their objects, as old mail
		// stays in storage, and no new account is a member of them.
		"DROP TABLE IF EXISTS chat_slash_commands",
		"DROP TABLE IF EXISTS chat_incoming_webhooks",
		"DROP TABLE IF EXISTS chat_custom_emoji",
		"DROP TABLE IF EXISTS chat_members",
		"DROP TABLE IF EXISTS chat_rooms",
		// The requests name the old principals and the old rooms.
		"DROP TABLE IF EXISTS chat_member_requests",
		"DROP TABLE IF EXISTS drive_share_requests",
		// The index of the shared drives names the old principals. The drives stay in their objects, and
		// no operation opens them.
		"DROP TABLE IF EXISTS shared_drive_members",
		"DROP TABLE IF EXISTS shared_drives",
		// The webhooks act for the old principals. Drop the mirror triggers before the old tables.
		"DROP TRIGGER IF EXISTS webhooks_mirror_update",
		"DROP TRIGGER IF EXISTS chat_webhooks_mirror_update",
		"DROP TRIGGER IF EXISTS webhooks_mirror_delete",
		"DROP TRIGGER IF EXISTS chat_webhooks_mirror_delete",
		"DROP TABLE IF EXISTS webhook_deliveries",
		"DROP TABLE IF EXISTS webhook_log_settings",
		"DROP TABLE IF EXISTS mcp_event_verifications",
		"DROP TABLE IF EXISTS webhook_subscriptions",
		"DROP TABLE IF EXISTS webhook_endpoints",
		"DROP TABLE IF EXISTS webhooks",
		"DROP TABLE IF EXISTS chat_webhooks",
		// The OAuth connections act as the old principals. The clients go too: each must register again.
		"DROP TABLE IF EXISTS oauth_grants",
		"DROP TABLE IF EXISTS oauth_requests",
		"DROP TABLE IF EXISTS oauth_clients",
		"DROP TABLE IF EXISTS team_mailbox_aliases",
		"DROP TABLE IF EXISTS team_mailbox_members",
		"DROP TABLE IF EXISTS team_mailboxes",
		// The invite links give a sign-in to the old principals.
		"DROP TABLE IF EXISTS invites",
		// The passkeys give a sign-in to the old principals.
		"DROP TABLE IF EXISTS passkeys",
		"DROP TABLE IF EXISTS passkey_challenges",
		// The grants name the old principals.
		"DROP TABLE IF EXISTS mailbox_delegates",
		"DROP TABLE IF EXISTS sessions",
		"DROP TABLE IF EXISTS sign_in_codes",
		"DROP TABLE IF EXISTS api_keys",
		"DROP TABLE IF EXISTS addresses",
		// The AI ledger names the old mailboxes, and the settings belong to the old organization.
		"DROP TABLE IF EXISTS ai_usage",
		"DROP TABLE IF EXISTS ai_settings",
		// The mail settings belong to the old organization.
		"DROP TABLE IF EXISTS mail_settings",
		// The pending drafts and their log name the old principals and the old mailboxes.
		"DROP TABLE IF EXISTS mail_draft_log",
		"DROP TABLE IF EXISTS mail_drafts",
		// The Web Push settings and their key pair belong to the old organization.
		"DROP TABLE IF EXISTS chat_push_settings",
		// The feedback settings belong to the old organization, and the reports and attachments name the old
		// principals. The bytes of an old attachment stay in R2 with no row, so its address stops at once.
		"DROP TABLE IF EXISTS feedback_attachments",
		"DROP TABLE IF EXISTS feedback_reports",
		"DROP TABLE IF EXISTS feedback_settings",
		// The Realtime values of Meet belong to the old organization.
		"DROP TABLE IF EXISTS meet_settings",
		// The calendar settings belong to the old organization.
		"DROP TABLE IF EXISTS calendar_settings",
		// The session settings belong to the old organization.
		"DROP TABLE IF EXISTS session_settings",
		// The offline setting belongs to the old organization.
		"DROP TABLE IF EXISTS offline_settings",
		// The setting of the version history belongs to the old organization.
		"DROP TABLE IF EXISTS version_settings",
		// The service settings belong to the old organization. Each service is on again.
		"DROP TABLE IF EXISTS service_settings",
		// The sign-in settings belong to the old organization.
		"DROP TABLE IF EXISTS sign_in_settings",
		// The setting of suggestions belongs to the old organization.
		"DROP TABLE IF EXISTS comment_settings",
		// A directory from before migration 0055 can still have the table of migration 0054.
		"DROP TABLE IF EXISTS chat_settings",
		// Remove references from agents before SQLite deletes the principals table.
		"DELETE FROM principals WHERE kind = 'agent'",
		"DROP TABLE principals",
		...schema,
		...mailDomainSchema.split("--> statement-breakpoint"),
		...passwordSchema.split("--> statement-breakpoint"),
		...teamMailboxSchema.split("--> statement-breakpoint"),
		...chatIndexSchema.split("--> statement-breakpoint"),
		...oauthSchema.split("--> statement-breakpoint"),
		...lifecycleSchema.split("--> statement-breakpoint"),
		...webhookSchema.split("--> statement-breakpoint"),
		...webhookAuthSchema.split("--> statement-breakpoint"),
		...chatWebhookSchema.split("--> statement-breakpoint"),
		...sharedDriveSchema.split("--> statement-breakpoint"),
		...webhookEndpointSchema.split("--> statement-breakpoint"),
		...mcpEventsSchema.split("--> statement-breakpoint"),
		// 0015 has the cache of link previews only. It names no principal, so its tables stay.
		...chatWebhookFilterSchema.split("--> statement-breakpoint"),
		...mentionAliasSchema.split("--> statement-breakpoint"),
		...nameFoldedSchema.split("--> statement-breakpoint"),
		...directoryOrderSchema.split("--> statement-breakpoint"),
		...chatPresenceSchema.split("--> statement-breakpoint"),
		...chatFilterExplicitSchema.split("--> statement-breakpoint"),
		...chatLayer8Schema.split("--> statement-breakpoint"),
		...chatFilterAgentDefaultSchema.split("--> statement-breakpoint"),
		...serviceAccountSchema.split("--> statement-breakpoint"),
		...serviceTokenSchema.split("--> statement-breakpoint"),
		...serviceAccessSchema.split("--> statement-breakpoint"),
		...agentAccessSchema.split("--> statement-breakpoint"),
		...aiSchema.split("--> statement-breakpoint"),
		...mailboxMemberScopesSchema.split("--> statement-breakpoint"),
		...chatMemberRequestsSchema.split("--> statement-breakpoint"),
		...mailSettingsSchema.split("--> statement-breakpoint"),
		...driveShareRequestsSchema.split("--> statement-breakpoint"),
		...resourceAccessSchema.split("--> statement-breakpoint"),
		...unusedAccessColumnsSchema.split("--> statement-breakpoint"),
		...inviteSchema.split("--> statement-breakpoint"),
		...addressFormatSchema.split("--> statement-breakpoint"),
		...mailboxDelegatesSchema.split("--> statement-breakpoint"),
		...calendarScopesSchema.split("--> statement-breakpoint"),
		...chatPushSettingsSchema.split("--> statement-breakpoint"),
		...mailboxAliasSchema.split("--> statement-breakpoint"),
		...calendarWebhooksSchema.split("--> statement-breakpoint"),
		...feedbackSchema.split("--> statement-breakpoint"),
		...meetScopesSchema.split("--> statement-breakpoint"),
		...meetSettingsSchema.split("--> statement-breakpoint"),
		...calendarSettingsSchema.split("--> statement-breakpoint"),
		...webhookSignatureSchemeSchema.split("--> statement-breakpoint"),
		...aiSigninCodeSchema.split("--> statement-breakpoint"),
		...feedbackWebsiteSchema.split("--> statement-breakpoint"),
		...webhookDeliveriesSchema.split("--> statement-breakpoint"),
		...aiNewMailboxDefaultsSchema.split("--> statement-breakpoint"),
		...webhookEndpointOwnerSchema.split("--> statement-breakpoint"),
		...mailDraftsSchema.split("--> statement-breakpoint"),
		...revokeAgentKeysSchema.split("--> statement-breakpoint"),
		// 0054 makes a table, and 0055 removes it again.
		...chatSettingsSchema.split("--> statement-breakpoint"),
		...dropChatSettingsSchema.split("--> statement-breakpoint"),
		...chatRoomOpenAccessSchema.split("--> statement-breakpoint"),
		...sessionSettingsSchema.split("--> statement-breakpoint"),
		...mailSendApprovalSchema.split("--> statement-breakpoint"),
		...principalErasedAtSchema.split("--> statement-breakpoint"),
		...chatPushContentSchema.split("--> statement-breakpoint"),
		...offlineSettingsSchema.split("--> statement-breakpoint"),
		...sharedDriveEveryoneSchema.split("--> statement-breakpoint"),
		...teamMailboxEveryoneSchema.split("--> statement-breakpoint"),
		...versionSettingsSchema.split("--> statement-breakpoint"),
		...serviceSettingsSchema.split("--> statement-breakpoint"),
		...passkeySchema.split("--> statement-breakpoint"),
		...passkeyKindSchema.split("--> statement-breakpoint"),
		...mailAutoDeleteSchema.split("--> statement-breakpoint"),
		...signInSettingsSchema.split("--> statement-breakpoint"),
		...commenterRoleSchema.split("--> statement-breakpoint"),
		...commentSettingsSchema.split("--> statement-breakpoint"),
		// The directory now has the schema of each bundled migration. Record them in the table that
		// `wrangler d1 migrations apply` reads, or it runs them again later. A second run of 0004 would
		// copy the principals without their passwords. The columns are the ones that wrangler creates.
		`CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
			applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`,
		`INSERT OR IGNORE INTO d1_migrations (name) VALUES ${BUNDLED_MIGRATIONS.map((name) => `('${name}')`).join(", ")}`,
	].map((statement) => db.prepare(statement));
}

/** The directory migrations that a fresh start leaves applied. 0002 made `setup_lock`, which the reset needs. */
const BUNDLED_MIGRATIONS = [
	"0001_directory.sql",
	"0002_setup_lock.sql",
	"0003_mail_domains.sql",
	"0004_password_sign_in.sql",
	"0005_team_mailboxes.sql",
	"0006_chat_index.sql",
	"0007_oauth.sql",
	"0008_principal_lifecycle.sql",
	"0009_webhooks.sql",
	"0010_webhook_auth.sql",
	"0011_chat_webhooks.sql",
	"0012_shared_drives.sql",
	"0013_webhook_endpoints.sql",
	"0014_mcp_events.sql",
	"0016_chat_webhook_filter.sql",
	"0017_mention_aliases.sql",
	"0018_name_folded.sql",
	"0019_directory_order.sql",
	"0020_chat_presence.sql",
	"0021_chat_filter_explicit.sql",
	"0022_chat_layer8.sql",
	"0023_chat_filter_agent_default.sql",
	"0024_service_accounts.sql",
	"0025_service_tokens.sql",
	"0026_service_access.sql",
	"0027_agent_access.sql",
	"0028_ai.sql",
	"0029_mailbox_member_scopes.sql",
	"0030_chat_member_requests.sql",
	"0031_mail_settings.sql",
	"0032_drive_share_requests.sql",
	"0033_resource_access.sql",
	"0034_remove_unused_access_columns.sql",
	"0035_invites.sql",
	"0036_address_format.sql",
	"0037_mailbox_delegates.sql",
	"0038_calendar_scopes.sql",
	"0039_chat_push_settings.sql",
	"0040_mailbox_aliases.sql",
	"0041_calendar_webhooks.sql",
	"0042_feedback.sql",
	"0043_meet_scopes.sql",
	"0044_meet_settings.sql",
	"0045_calendar_settings.sql",
	"0046_webhook_signature_scheme.sql",
	"0047_ai_signin_code.sql",
	"0048_feedback_website.sql",
	"0049_webhook_deliveries.sql",
	"0050_ai_new_mailbox_defaults.sql",
	"0051_webhook_endpoint_owner.sql",
	"0052_mail_drafts.sql",
	"0053_revoke_agent_keys.sql",
	"0054_chat_settings.sql",
	"0055_drop_chat_settings.sql",
	"0056_chat_room_open_access.sql",
	"0057_session_settings.sql",
	"0058_mail_send_approval.sql",
	"0059_principal_erased_at.sql",
	"0060_chat_push_content.sql",
	"0061_offline_settings.sql",
	"0062_shared_drive_everyone_role.sql",
	"0063_team_mailbox_everyone_scopes.sql",
	"0064_version_settings.sql",
	"0065_service_settings.sql",
	"0066_passkeys.sql",
	"0067_passkey_kind.sql",
	"0068_mail_auto_delete.sql",
	"0069_sign_in_settings.sql",
	"0070_commenter_role.sql",
	"0071_comment_settings.sql",
] as const;
