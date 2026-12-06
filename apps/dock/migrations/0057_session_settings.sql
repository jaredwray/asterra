-- The session settings of the organization. One row. An owner or an admin changes it in Admin › General.
CREATE TABLE session_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	-- The absolute limit of a browser session, in days from the sign-in. NULL for no limit. A session also ends
	-- after 30 days without use (`sessions.expires_at`), with each value of this column.
	max_days INTEGER CHECK (max_days BETWEEN 1 AND 365),
	updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO session_settings (id) VALUES (1);
