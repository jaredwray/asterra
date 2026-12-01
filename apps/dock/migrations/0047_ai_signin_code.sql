-- The AI feature `mail.signin_code`: the copy button for sign-in codes in the mail list.
-- The previous Worker does not read these columns. The feature is off until an owner or an admin turns it on.
ALTER TABLE ai_settings ADD COLUMN signin_code_enabled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE ai_settings ADD COLUMN signin_code_model TEXT;
