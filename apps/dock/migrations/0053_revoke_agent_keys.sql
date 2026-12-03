-- This migration does nothing now.
-- Its first version revoked each live API token of an agent. An instance that applied that version has
-- no live agent tokens from before that time. Such an instance must make new API tokens for its agents.
-- People, agents and service accounts can all have API tokens again, so the statement is gone.
-- The file stays, with its name, because an instance that applied it has the name in d1_migrations.
-- The upgrade refuses a release that does not know a migration that the database has.
SELECT 1;
