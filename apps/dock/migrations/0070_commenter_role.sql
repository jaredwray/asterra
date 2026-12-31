-- The role `commenter` of Drive, between `viewer` and `editor`: in a shared drive, for a member and for each person of
-- the organization, and in a request to share an item with an agent. SQLite cannot change a CHECK, so each table gets
-- a new table with the same columns, the same rows and the same indexes.
CREATE TABLE shared_drives_next (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	name_key TEXT NOT NULL,
	created_by TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	deleted_at INTEGER,
	everyone_role TEXT CHECK (everyone_role IN ('editor', 'commenter', 'viewer')),
	open_to_agents INTEGER NOT NULL DEFAULT 0,
	open_to_service_accounts INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO shared_drives_next (
	id, name, name_key, created_by, created_at, deleted_at, everyone_role, open_to_agents, open_to_service_accounts
)
SELECT id, name, name_key, created_by, created_at, deleted_at, everyone_role, open_to_agents, open_to_service_accounts
FROM shared_drives;
--> statement-breakpoint
DROP TABLE shared_drives;
--> statement-breakpoint
ALTER TABLE shared_drives_next RENAME TO shared_drives;
--> statement-breakpoint
CREATE INDEX shared_drives_name ON shared_drives (name_key, id) WHERE deleted_at IS NULL;
--> statement-breakpoint
CREATE TABLE shared_drive_members_next (
	drive_id TEXT NOT NULL,
	principal_id TEXT NOT NULL,
	role TEXT NOT NULL CHECK (role IN ('manager', 'editor', 'commenter', 'viewer')),
	PRIMARY KEY (drive_id, principal_id)
) WITHOUT ROWID;
--> statement-breakpoint
INSERT INTO shared_drive_members_next (drive_id, principal_id, role)
SELECT drive_id, principal_id, role FROM shared_drive_members;
--> statement-breakpoint
DROP TABLE shared_drive_members;
--> statement-breakpoint
ALTER TABLE shared_drive_members_next RENAME TO shared_drive_members;
--> statement-breakpoint
CREATE INDEX shared_drive_members_principal ON shared_drive_members (principal_id);
--> statement-breakpoint
CREATE TABLE drive_share_requests_next (
	id TEXT PRIMARY KEY,
	space_id TEXT NOT NULL,
	item_id TEXT NOT NULL,
	item_name TEXT NOT NULL,
	principal_id TEXT NOT NULL,
	requested_by TEXT NOT NULL,
	role TEXT NOT NULL CHECK (role IN ('editor', 'commenter', 'viewer')),
	notified_id TEXT,
	created_at TEXT NOT NULL,
	UNIQUE (space_id, item_id, principal_id)
);
--> statement-breakpoint
INSERT INTO drive_share_requests_next (
	id, space_id, item_id, item_name, principal_id, requested_by, role, notified_id, created_at
)
SELECT id, space_id, item_id, item_name, principal_id, requested_by, role, notified_id, created_at
FROM drive_share_requests;
--> statement-breakpoint
DROP TABLE drive_share_requests;
--> statement-breakpoint
ALTER TABLE drive_share_requests_next RENAME TO drive_share_requests;
--> statement-breakpoint
CREATE INDEX drive_share_requests_principal ON drive_share_requests (principal_id, created_at);
--> statement-breakpoint
CREATE INDEX drive_share_requests_requester ON drive_share_requests (requested_by, created_at);
