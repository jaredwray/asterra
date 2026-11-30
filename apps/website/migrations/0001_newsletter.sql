-- The newsletter of the website. One row for each address that asked for product updates.
-- An unsubscribe deletes the row. A pending row stays 30 days after its last mail (src/newsletter/handlers.ts).
-- No IP address, no user agent and no name is stored.
CREATE TABLE newsletter_subscribers (
	-- 16 random bytes, as hex.
	id TEXT PRIMARY KEY,
	-- Trimmed and lower case.
	email TEXT NOT NULL UNIQUE,
	status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed')),
	-- Unix time in milliseconds.
	created_at INTEGER NOT NULL,
	-- The time of the last confirmation mail.
	confirmation_sent_at INTEGER,
	confirmation_send_count INTEGER NOT NULL DEFAULT 0,
	confirmed_at INTEGER
);

CREATE INDEX newsletter_subscribers_sent ON newsletter_subscribers (confirmation_sent_at);
