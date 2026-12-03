-- The pending drafts of agents. An agent sent mail that its outbound policy refused, and the message waits for
-- the approval of a person. The mailbox object of the mailbox that the message goes out from holds the draft.
-- This table is the index: it tells which mailbox holds a draft, and which drafts wait. The mailbox object
-- writes each row from its outbox, so a row can be a short time behind the object. A row stays after the
-- decision, for the draft log. The table has no subject and no body.
-- The deploy applies the migrations while the Worker from before runs. That Worker does not read the tables.
CREATE TABLE mail_drafts (
	id TEXT PRIMARY KEY,
	mailbox_id TEXT NOT NULL,
	-- The agent or the service account that wrote the message.
	agent_id TEXT NOT NULL,
	-- A draft that got no decision in time is rejected, with the reason expired.
	status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'canceled')),
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX mail_drafts_agent ON mail_drafts (agent_id, status, created_at);
--> statement-breakpoint
CREATE INDEX mail_drafts_waiting ON mail_drafts (status, created_at);
--> statement-breakpoint
-- The draft log: one row for each state change of a pending draft. An owner or an admin reads it with
-- mail.list_draft_log. `actor_id` is null for Asterra itself, which ends a draft that got no decision in time.
-- `recipients_json` has the recipients at the time of the change, as { to, cc, bcc }.
CREATE TABLE mail_draft_log (
	id TEXT PRIMARY KEY,
	draft_id TEXT NOT NULL,
	mailbox_id TEXT NOT NULL,
	agent_id TEXT NOT NULL,
	action TEXT NOT NULL CHECK (action IN ('created', 'approved', 'edited', 'rejected', 'expired', 'canceled')),
	actor_id TEXT,
	actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent', 'system')),
	actor_name TEXT NOT NULL,
	at INTEGER NOT NULL,
	recipients_json TEXT NOT NULL,
	reason TEXT
);
--> statement-breakpoint
CREATE INDEX mail_draft_log_at ON mail_draft_log (at, id);
--> statement-breakpoint
CREATE INDEX mail_draft_log_draft ON mail_draft_log (draft_id, at, id);
--> statement-breakpoint
CREATE INDEX mail_draft_log_agent ON mail_draft_log (agent_id, at, id);
--> statement-breakpoint
CREATE INDEX mail_draft_log_mailbox ON mail_draft_log (mailbox_id, at, id);
--> statement-breakpoint
-- The days that a pending draft waits for a decision. An owner or an admin changes it in Admin › Mail.
ALTER TABLE mail_settings ADD COLUMN pending_draft_days INTEGER NOT NULL DEFAULT 7 CHECK (pending_draft_days BETWEEN 1 AND 30);
