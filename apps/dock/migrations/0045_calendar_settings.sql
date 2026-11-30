-- The calendar settings of the organization. One row. An owner or an admin changes it in Admin › Calendar.
CREATE TABLE calendar_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	-- The most attendees that one agent or service account can add in one hour to the calendar of one person.
	delegate_invites_per_hour INTEGER NOT NULL DEFAULT 60 CHECK (delegate_invites_per_hour BETWEEN 1 AND 1000),
	-- The most attendees that one agent or service account can add in one day to the calendar of one person.
	delegate_invites_per_day INTEGER NOT NULL DEFAULT 200 CHECK (delegate_invites_per_day BETWEEN 1 AND 10000),
	updated_at INTEGER NOT NULL DEFAULT 0,
	CHECK (delegate_invites_per_day >= delegate_invites_per_hour)
);
--> statement-breakpoint
INSERT INTO calendar_settings (id) VALUES (1);
