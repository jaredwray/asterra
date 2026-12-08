-- The approval rule of a mailbox. The rule is for one sender in one mailbox: the mail of that sender from the
-- mailbox waits as a pending draft until a person approves it. `approved_recipients` is a JSON list of the
-- addresses, in lowercase, that the sender mails with no approval.
-- The deploy applies the migrations while the Worker from before runs. That Worker names no new column in an
-- INSERT, so each new row gets the defaults.
--
-- An agent or a service account in its own mailbox: the rule is on by default, also for each agent that exists.
-- A person has no rule in the own mailbox, so the columns have no effect on the row of a person.
ALTER TABLE principals ADD COLUMN mail_approval INTEGER NOT NULL DEFAULT 1 CHECK (mail_approval IN (0, 1));
--> statement-breakpoint
ALTER TABLE principals ADD COLUMN approved_recipients TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- The people who get a copy of each message that the agent sends from its own mailbox with no approval: a
-- JSON list of principal ids.
ALTER TABLE principals ADD COLUMN auto_cc TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- A delegate in the mailbox of a person. The owner of the mailbox turns the rule on.
ALTER TABLE mailbox_delegates ADD COLUMN approval INTEGER NOT NULL DEFAULT 0 CHECK (approval IN (0, 1));
--> statement-breakpoint
ALTER TABLE mailbox_delegates ADD COLUMN approved_recipients TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- A member of a team mailbox. An owner or an admin turns the rule on.
ALTER TABLE team_mailbox_members ADD COLUMN approval INTEGER NOT NULL DEFAULT 0 CHECK (approval IN (0, 1));
--> statement-breakpoint
ALTER TABLE team_mailbox_members ADD COLUMN approved_recipients TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- Why a draft waits: `policy` (the outbound policy of the agent refused a recipient) or `mailbox` (the
-- approval rule of the mailbox). It decides who can approve the draft.
ALTER TABLE mail_drafts ADD COLUMN held_by TEXT NOT NULL DEFAULT 'policy' CHECK (held_by IN ('policy', 'mailbox'));
