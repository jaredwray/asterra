import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";
import { sealSecret } from "../src/platform/index.ts";
import { TEST_REALTIME } from "./realtime-fake.ts";

// The same migrations that `wrangler d1 migrations apply` runs on deploy.
await applyD1Migrations(env.DIRECTORY, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);

// Storage is shared by the tests of a file, so each test starts with an empty directory. Mailboxes and
// raw messages are keyed by principal id, and each test makes new principals, so they need no reset.
// The rooms of Chat have new ids in each test. Only their index is in the directory.
// The search index of Chat is one object for the tests of a file. It searches the rooms of the caller
// only, and each test makes new principals and new rooms, so it needs no reset.
beforeEach(async () => {
	// The two secrets of Meet, sealed as a save in Admin › Meet seals them.
	const [appSecret, turnToken] = await Promise.all([
		sealSecret(env as Env, { purpose: "meet_settings.app_secret", row: "1" }, TEST_REALTIME.appSecret),
		sealSecret(env as Env, { purpose: "meet_settings.turn_key_token", row: "1" }, TEST_REALTIME.turnToken),
	]);
	await env.DIRECTORY.batch([
		env.DIRECTORY.prepare("DELETE FROM webhook_deliveries"),
		// The log settings are for the organization, so each test starts with the defaults and no capture.
		env.DIRECTORY.prepare(
			`UPDATE webhook_log_settings SET retention_days = 7, capture_until = NULL, capture_started_at = NULL,
			capture_started_by = NULL, capture_scope = NULL, capture_scope_id = NULL, updated_at = 0`,
		),
		env.DIRECTORY.prepare("DELETE FROM webhook_subscriptions"),
		env.DIRECTORY.prepare("DELETE FROM webhook_endpoints"),
		env.DIRECTORY.prepare("DELETE FROM webhooks"),
		env.DIRECTORY.prepare("DELETE FROM chat_webhooks"),
		env.DIRECTORY.prepare("DELETE FROM oauth_grants"),
		env.DIRECTORY.prepare("DELETE FROM oauth_requests"),
		env.DIRECTORY.prepare("DELETE FROM oauth_clients"),
		env.DIRECTORY.prepare("DELETE FROM chat_members"),
		env.DIRECTORY.prepare("DELETE FROM chat_rooms"),
		env.DIRECTORY.prepare("DELETE FROM shared_drive_members"),
		env.DIRECTORY.prepare("DELETE FROM shared_drives"),
		env.DIRECTORY.prepare("DELETE FROM mailbox_delegates"),
		env.DIRECTORY.prepare("DELETE FROM mail_draft_log"),
		env.DIRECTORY.prepare("DELETE FROM mail_drafts"),
		env.DIRECTORY.prepare("DELETE FROM team_mailbox_aliases"),
		env.DIRECTORY.prepare("DELETE FROM team_mailbox_members"),
		env.DIRECTORY.prepare("DELETE FROM team_mailboxes"),
		env.DIRECTORY.prepare("DELETE FROM invites"),
		env.DIRECTORY.prepare("DELETE FROM passkeys"),
		env.DIRECTORY.prepare("DELETE FROM passkey_challenges"),
		env.DIRECTORY.prepare("DELETE FROM sessions"),
		env.DIRECTORY.prepare("DELETE FROM sign_in_codes"),
		env.DIRECTORY.prepare("DELETE FROM api_keys"),
		env.DIRECTORY.prepare("DELETE FROM addresses"),
		env.DIRECTORY.prepare("DELETE FROM principals WHERE kind = 'agent'"),
		env.DIRECTORY.prepare("DELETE FROM principals"),
		env.DIRECTORY.prepare("DELETE FROM mail_domains"),
		// The mail settings are for the organization, so each test starts with the defaults.
		env.DIRECTORY.prepare(
			"UPDATE mail_settings SET screener_default = 0, address_format_enabled = 1, address_format = 'first.last', pending_draft_days = 7, auto_delete_enabled = 0, auto_delete_days = 30, auto_delete_override = 0",
		),
		// The Web Push settings are for the organization, so each test starts with push off and no key pair.
		env.DIRECTORY.prepare(
			"UPDATE chat_push_settings SET enabled = 0, subject = NULL, public_key = NULL, private_key = NULL, keys_created_at = NULL, content = 'location'",
		),
		// Feedback is for the organization, so each test starts with feedback off and no reports.
		env.DIRECTORY.prepare("DELETE FROM feedback_attachments"),
		env.DIRECTORY.prepare("DELETE FROM feedback_reports"),
		env.DIRECTORY.prepare("UPDATE feedback_settings SET enabled = 0, updated_at = 0"),
		// Meet is set up from Admin › Meet with the values of the stand-in (test/realtime-fake.ts).
		env.DIRECTORY.prepare(
			"UPDATE meet_settings SET app_id = ?, app_secret = ?, turn_key_id = ?, turn_key_token = ?, updated_at = 0",
		).bind(TEST_REALTIME.appId, appSecret, TEST_REALTIME.turnKeyId, turnToken),
		// The session settings are for the organization, so each test starts with no absolute limit.
		env.DIRECTORY.prepare("UPDATE session_settings SET max_days = NULL, updated_at = 0"),
		// The offline setting is for the organization, so each test starts with offline mode off.
		env.DIRECTORY.prepare("UPDATE offline_settings SET offline = 'off', updated_at = 0"),
		// The setting of the version history is for the organization, so each test starts with 90 days.
		env.DIRECTORY.prepare("UPDATE version_settings SET max_days = 90, updated_at = 0"),
		// The services are for the organization, so each test starts with each service on.
		env.DIRECTORY.prepare(
			"UPDATE service_settings SET mail = 1, calendar = 1, chat = 1, meet = 1, drive = 1, updated_at = 0",
		),
		// The limit of passkey sign-ins is for the organization, so each test starts with the default.
		env.DIRECTORY.prepare("UPDATE sign_in_settings SET passkey_starts_per_minute = 60, updated_at = 0"),
		// The setting of suggestions is for the organization, so each test starts with it off.
		env.DIRECTORY.prepare("UPDATE comment_settings SET agents_accept = 0, updated_at = 0"),
		// The limit of the invitations of an agent delegate starts at its defaults.
		env.DIRECTORY.prepare(
			"UPDATE calendar_settings SET delegate_invites_per_hour = 60, delegate_invites_per_day = 200, updated_at = 0",
		),
	]);
});
