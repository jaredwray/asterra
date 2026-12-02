-- Feedback goes to the public website of Asterra (FEEDBACK_SITE_URL in packages/contracts), not to GitHub. The
-- GitHub repository, the GitHub token and the issue of each report go away.
ALTER TABLE feedback_settings DROP COLUMN repo_owner;
--> statement-breakpoint
ALTER TABLE feedback_settings DROP COLUMN repo_name;
--> statement-breakpoint
ALTER TABLE feedback_settings DROP COLUMN github_token;
--> statement-breakpoint
-- The reports now go to a different place, so an owner or an admin turns feedback on again.
UPDATE feedback_settings SET enabled = 0;
--> statement-breakpoint
ALTER TABLE feedback_reports DROP COLUMN issue_number;
--> statement-breakpoint
ALTER TABLE feedback_reports DROP COLUMN issue_url;
--> statement-breakpoint
-- The post of the report on the website, and the link where the person passes the human check. The link holds a
-- token that only lets the person send this post for review.
ALTER TABLE feedback_reports ADD COLUMN post_id TEXT;
--> statement-breakpoint
ALTER TABLE feedback_reports ADD COLUMN confirm_url TEXT;
--> statement-breakpoint
ALTER TABLE feedback_reports ADD COLUMN confirm_expires_at INTEGER;
