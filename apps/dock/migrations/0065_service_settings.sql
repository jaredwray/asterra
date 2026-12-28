-- The core services of the organization. One row. An owner or an admin changes it in Admin › General. 1: the service
-- is on. 0: it is off. A service that is off keeps its data. Docs and Sheets are part of drive.
CREATE TABLE service_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	mail INTEGER NOT NULL DEFAULT 1 CHECK (mail IN (0, 1)),
	calendar INTEGER NOT NULL DEFAULT 1 CHECK (calendar IN (0, 1)),
	chat INTEGER NOT NULL DEFAULT 1 CHECK (chat IN (0, 1)),
	meet INTEGER NOT NULL DEFAULT 1 CHECK (meet IN (0, 1)),
	drive INTEGER NOT NULL DEFAULT 1 CHECK (drive IN (0, 1)),
	updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO service_settings (id) VALUES (1);
