-- The text of each notification on each transport (chat.update_push_settings). 'location' shows no sender and no
-- message text. 'preview' lets the Asterra app show the sender and the text, after it reads them with its session.
ALTER TABLE chat_push_settings ADD COLUMN content TEXT NOT NULL DEFAULT 'location' CHECK (content IN ('location', 'preview'));
