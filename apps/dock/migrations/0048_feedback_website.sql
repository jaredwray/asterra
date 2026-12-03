-- Feedback goes to the public website of Asterra (FEEDBACK_SITE_URL in packages/contracts), not to GitHub.
-- The deploy applies the migrations while the Worker from before runs, and a failed upgrade rolls back to that
-- Worker. That Worker reads and writes the GitHub columns, so this migration keeps them. A later migration removes
-- repo_owner, repo_name, github_token, issue_number and issue_url, after a release that does not use them.
-- The new Worker does not read or write these columns. Each one is nullable or has a default.
-- The GitHub token goes away now. The Worker from before sees no token and feedback off, and sends nothing.
-- The reports also go to a different place, so an owner or an admin turns feedback on again.
-- The Worker from before writes the row only when updated_at did not change since it read the row. A new
-- updated_at stops a change that it read before this migration, so that change cannot put the token back.
UPDATE feedback_settings SET github_token = NULL, enabled = 0, updated_at = updated_at + 1;
--> statement-breakpoint
-- The post of the report on the website, and the link where the person passes the human check. The link holds a
-- token that only lets the person send this post for review.
ALTER TABLE feedback_reports ADD COLUMN post_id TEXT;
--> statement-breakpoint
ALTER TABLE feedback_reports ADD COLUMN confirm_url TEXT;
--> statement-breakpoint
ALTER TABLE feedback_reports ADD COLUMN confirm_expires_at INTEGER;
