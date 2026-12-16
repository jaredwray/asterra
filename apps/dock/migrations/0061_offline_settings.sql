-- The offline setting of the organization. One row. An owner or an admin changes it in Admin › General.
-- 'off': no device keeps a copy. 'app': a person can turn on offline mode in the Asterra app.
CREATE TABLE offline_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	offline TEXT NOT NULL DEFAULT 'off' CHECK (offline IN ('off', 'app')),
	updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO offline_settings (id) VALUES (1);
