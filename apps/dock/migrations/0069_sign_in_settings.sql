-- The sign-in settings of the organization. One row. An owner or an admin changes it in Admin › General.
CREATE TABLE sign_in_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	-- The passkey sign-ins that one network can start in one minute (`PASSKEY_LIMITS` in the contracts).
	passkey_starts_per_minute INTEGER NOT NULL DEFAULT 60 CHECK (passkey_starts_per_minute BETWEEN 5 AND 1000),
	updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO sign_in_settings (id) VALUES (1);
