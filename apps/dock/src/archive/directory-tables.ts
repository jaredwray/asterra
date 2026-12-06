import type { BackupTables } from "../platform/index.ts";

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
	mail_domains: "copy",
	team_mailboxes: "copy",
	team_mailbox_members: "copy",
	team_mailbox_aliases: "copy",
	mailbox_delegates: "copy",
	oauth_clients: "copy",
	oauth_grants: "copy",
	session_settings: "copy",
	sessions: { skip: "browser sessions: each person signs in again after a restore" },
	setup_lock: { skip: "the lock of first-run setup" },
	sign_in_codes: { skip: "sign-in codes live for minutes" },
	oauth_requests: { skip: "OAuth requests live for minutes" },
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
