-- webhooks.read lets a caller read the webhook endpoints that it owns.
-- Nothing else writes principals.agent_scopes after an account is created, so this migration gives the
-- scope to each agent. A service account gets no webhook scope. A list that is not a JSON array does
-- not change. A second run changes nothing.
-- A live key of a person that already holds each human scope from before this migration gets the scope
-- too, so that key stays a full key. A narrow key stays narrow. The Worker from before drops a scope
-- that it does not know, so it can run while the deploy applies this migration.
UPDATE principals SET agent_scopes = json_insert(agent_scopes, '$[#]', 'webhooks.read')
WHERE kind = 'agent' AND service = 0
	AND json_valid(agent_scopes) AND json_type(agent_scopes) = 'array'
	AND NOT EXISTS (SELECT 1 FROM json_each(principals.agent_scopes) WHERE value = 'webhooks.read');
--> statement-breakpoint
UPDATE api_keys SET scopes = json_insert(scopes, '$[#]', 'webhooks.read')
WHERE revoked_at IS NULL
	AND json_valid(scopes) AND json_type(scopes) = 'array'
	AND EXISTS (SELECT 1 FROM principals p WHERE p.id = api_keys.principal_id AND p.kind = 'human')
	AND NOT EXISTS (SELECT 1 FROM json_each(api_keys.scopes) WHERE value = 'webhooks.read')
	AND (SELECT COUNT(DISTINCT value) FROM json_each(api_keys.scopes) WHERE value IN (
		'account.read', 'account.keys', 'directory.read', 'directory.write',
		'mail.read', 'mail.modify', 'mail.send', 'mail.share', 'mail.webhooks',
		'drive.read', 'drive.write', 'drive.share', 'drive.webhooks',
		'chat.read', 'chat.write', 'chat.webhooks',
		'calendar.read', 'calendar.write', 'calendar.share', 'calendar.webhooks',
		'feedback.write', 'meet.read', 'meet.write'
	)) = 23;
