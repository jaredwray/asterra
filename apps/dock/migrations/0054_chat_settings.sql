-- The Chat settings of the organization. One row. An owner or an admin changes it in Admin › Chat.
CREATE TABLE chat_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	-- The id of the default room: Chat opens it when a person opens Chat without a room. NULL for no default
	-- room. The value is not a foreign key: the room index can lose the row. A read accepts the value only while
	-- `chat_rooms` has the room as a public room that is not archived.
	default_room_id TEXT,
	updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO chat_settings (id) VALUES (1);
