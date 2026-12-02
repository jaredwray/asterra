-- Feedback from Asterra instances. An instance sends a post, the person passes a human check on the site, and a
-- maintainer approves the post. Then visitors vote it up or down (src/feedback/handlers.ts).
CREATE TABLE feedback_posts (
	-- 16 random bytes, as hex.
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('bug', 'idea')),
	title TEXT NOT NULL,
	description TEXT NOT NULL,
	-- The display name of the person, or null when they did not share it.
	author_name TEXT,
	-- The host of the instance and the report id, as the instance sent them. Not verified. Maintainers only.
	instance_host TEXT NOT NULL,
	report_id TEXT NOT NULL,
	app_version TEXT,
	page TEXT,
	-- The browser. Maintainers only.
	user_agent TEXT,
	-- JSON: [{ "kind": "image" | "video", "url": "https://<instance_host>/dl/feedback/…" }].
	attachments TEXT NOT NULL DEFAULT '[]',
	-- unconfirmed: no human check yet. review: waits for a maintainer. published: public. hidden: a maintainer
	-- refused it.
	status TEXT NOT NULL CHECK (status IN ('unconfirmed', 'review', 'published', 'hidden')),
	-- Unix time in milliseconds.
	created_at INTEGER NOT NULL,
	confirmed_at INTEGER,
	published_at INTEGER,
	-- The counts of feedback_votes. Each vote writes them again from that table.
	up INTEGER NOT NULL DEFAULT 0,
	down INTEGER NOT NULL DEFAULT 0,
	UNIQUE (instance_host, report_id)
);

CREATE INDEX feedback_posts_status ON feedback_posts (status, created_at);

-- One vote of one voter on one post. A voter is a random id that the site gives after a human check. No IP address
-- and no account is stored.
CREATE TABLE feedback_votes (
	post_id TEXT NOT NULL,
	voter_id TEXT NOT NULL,
	value INTEGER NOT NULL CHECK (value IN (-1, 1)),
	created_at INTEGER NOT NULL,
	PRIMARY KEY (post_id, voter_id)
);
