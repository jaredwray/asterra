-- What each person of the organization can do in a team mailbox (`directory.set_team_mailbox_access`): a JSON list of
-- the scopes of a membership. An empty list: only the members can use the mailbox. A mailbox from before stays closed.
ALTER TABLE team_mailboxes ADD COLUMN everyone_scopes TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- 1 when each agent of the organization also has these scopes, without `mail.send`.
ALTER TABLE team_mailboxes ADD COLUMN open_to_agents INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
-- 1 when each service account of the organization also has these scopes, without `mail.send`.
ALTER TABLE team_mailboxes ADD COLUMN open_to_service_accounts INTEGER NOT NULL DEFAULT 0;
