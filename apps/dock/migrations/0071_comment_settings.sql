-- The setting of suggestions in docs. One row. An owner or an admin changes it in Admin › General.
-- agents_accept: 1 when each agent and each service account without a value of its own can accept suggestions.
CREATE TABLE comment_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	agents_accept INTEGER NOT NULL DEFAULT 0 CHECK (agents_accept IN (0, 1)),
	updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO comment_settings (id) VALUES (1);
--> statement-breakpoint
-- The value of one agent or one service account. NULL: the default of the organization.
-- The column has no effect on the row of a person.
ALTER TABLE principals ADD COLUMN accept_suggestions INTEGER CHECK (accept_suggestions IN (0, 1));
