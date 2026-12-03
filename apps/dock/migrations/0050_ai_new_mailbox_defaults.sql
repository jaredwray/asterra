-- The defaults of the AI features for new mailboxes. A new mailbox of a person and a new team mailbox copy them
-- when the mailbox starts. A change does not change a mailbox that exists.
-- The previous Worker does not read these columns. Both are off, so a new mailbox starts as before.
ALTER TABLE ai_settings ADD COLUMN auto_label_new_mailboxes INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE ai_settings ADD COLUMN signin_code_new_mailboxes INTEGER NOT NULL DEFAULT 0;
