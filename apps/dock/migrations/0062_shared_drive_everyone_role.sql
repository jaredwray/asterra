-- The role of each person of the organization in a shared drive (`drive.set_shared_drive_access`), or NULL when only
-- the members can use the drive. Each drive object writes its own row, so a drive from before keeps NULL until a
-- manager opens it. The drive object decides each access: the index is a copy for the lists.
ALTER TABLE shared_drives ADD COLUMN everyone_role TEXT CHECK (everyone_role IN ('editor', 'viewer'));
