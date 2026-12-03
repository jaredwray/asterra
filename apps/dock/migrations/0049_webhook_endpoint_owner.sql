-- The owner of a webhook endpoint: the principal that the endpoint is for.
-- A sponsor can create an endpoint for an agent. Then the agent is the owner: it sees, changes and deletes the
-- endpoint. `created_by` stays the person whose access each POST checks.
-- NULL: the creator is the owner. Each endpoint from before this migration keeps its creator as the owner.
-- The previous Worker does not read this column. It shows an endpoint only to its creator.
ALTER TABLE webhook_endpoints ADD COLUMN owner_id TEXT;
