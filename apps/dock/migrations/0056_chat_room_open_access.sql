-- The open access of a public room (`chat.set_room_access`). 1 when each agent, or each service account, can read
-- the room and post in it without a membership. Each room object writes its own row, so a room from before keeps 0
-- until its next change. The room object decides each access: the index is a copy for the public list.
ALTER TABLE chat_rooms ADD COLUMN open_to_agents INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE chat_rooms ADD COLUMN open_to_service_accounts INTEGER NOT NULL DEFAULT 0;
