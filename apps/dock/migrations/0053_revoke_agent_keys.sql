-- An agent has no API keys. An app connects as the agent with OAuth, and webhooks send events to it. A script
-- that needs a token uses a service account. This migration revokes each live API key of an agent. The keys of
-- people and the tokens of service accounts do not change.
-- A webhook, a socket or a push device that a revoked key made stops at its next credential check.
-- revoked_by is NULL: no person revoked the key. The row stays, so the audit log can still name the key.
-- The deploy applies the migrations while the Worker from before runs. That Worker can still create a key for
-- an agent. The new Worker refuses each key of an agent at sign-in, so such a key does not work.
UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE revoked_at IS NULL
	AND principal_id IN (SELECT id FROM principals WHERE kind = 'agent' AND service = 0);
