-- The setting of the version history of docs and sheets. One row. An owner or an admin changes it in Admin › General.
-- max_days: the days that a version stays, from 7 to 365. NULL: no time limit.
CREATE TABLE version_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	max_days INTEGER DEFAULT 90 CHECK (max_days BETWEEN 7 AND 365),
	updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO version_settings (id) VALUES (1);
