-- Chat has no default room now: the page of Chat without a room shows the recent activity of the person. This
-- migration removes the table of migration 0054. No release had that table. A second run changes nothing.
DROP TABLE IF EXISTS chat_settings;
