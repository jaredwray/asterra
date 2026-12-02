-- The delivery log of Admin › Webhooks: one row for each POST of the webhook consumer.
-- `sent_at` is in milliseconds. The row has no foreign key, so it stays after its endpoint is deleted.
-- A cleanup removes rows older than WEBHOOK_LOG_LIMITS.days and the oldest rows above WEBHOOK_LOG_LIMITS.rows.
-- `url` has no query string. `response_body` is the start of the answer, with the secrets of the endpoint redacted.
-- The previous Worker writes no rows.
CREATE TABLE webhook_deliveries (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	sent_at INTEGER NOT NULL,
	endpoint_id TEXT NOT NULL,
	url TEXT NOT NULL,
	label TEXT NOT NULL,
	protocol TEXT NOT NULL CHECK (protocol IN ('webhook', 'mcp_events')),
	subscription_id TEXT NOT NULL,
	created_by TEXT NOT NULL,
	target_id TEXT NOT NULL,
	event_type TEXT NOT NULL,
	webhook_id TEXT NOT NULL,
	attempt INTEGER NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('delivered', 'retrying', 'failed')),
	error TEXT,
	response_status INTEGER,
	response_body TEXT,
	response_truncated INTEGER NOT NULL DEFAULT 0,
	duration_ms INTEGER,
	request_body TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX webhook_deliveries_creator ON webhook_deliveries (created_by, seq);
--> statement-breakpoint
CREATE INDEX webhook_deliveries_target ON webhook_deliveries (target_id, seq);
--> statement-breakpoint
CREATE INDEX webhook_deliveries_endpoint ON webhook_deliveries (endpoint_id, seq);
