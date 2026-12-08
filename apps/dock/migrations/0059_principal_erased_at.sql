-- The time at which the erase layer started to erase the data of a deleted principal: its mailbox, its drive,
-- its calendar and its own object. NULL while the data is there. Nothing writes it before the erase layer. An
-- undelete (`backups.undelete_principal`) refuses a principal with `erased_at`: only a rebuild from a backup
-- brings its data back. The erase layer sets it before it erases, only on a deleted row, and never clears it
-- (identity README, the delete of a principal).
-- The deploy applies the migrations while the Worker from before runs. That Worker names no new column, so
-- each row gets NULL.
ALTER TABLE principals ADD COLUMN erased_at TEXT;
