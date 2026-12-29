-- Auto delete: Asterra erases mail that stayed in Trash or Spam for a number of days. An owner or an admin
-- changes it in Admin › Mail. It is off at the start, so no mailbox loses mail on an upgrade.
-- The deploy applies the migrations while the Worker from before runs. That Worker does not read the columns,
-- and the defaults give each column a value.
-- 1: auto delete is on in each mailbox that did not choose its own setting.
ALTER TABLE mail_settings ADD COLUMN auto_delete_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_delete_enabled IN (0, 1));
--> statement-breakpoint
-- The days that mail stays in Trash or Spam.
ALTER TABLE mail_settings ADD COLUMN auto_delete_days INTEGER NOT NULL DEFAULT 30 CHECK (auto_delete_days BETWEEN 1 AND 3650);
--> statement-breakpoint
-- 1: each mailbox of a person and each team mailbox can choose its own setting.
ALTER TABLE mail_settings ADD COLUMN auto_delete_override INTEGER NOT NULL DEFAULT 0 CHECK (auto_delete_override IN (0, 1));
