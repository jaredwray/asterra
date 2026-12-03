-- The delivery log of Admin › Webhooks: one row for each POST of the webhook consumer.
-- `sent_at` is in milliseconds. The row has no foreign key, so it stays after its endpoint is deleted.
-- A cleanup removes rows older than the days of `webhook_log_settings`, and the oldest rows above
-- WEBHOOK_LOG_LIMITS.rows. `url` has no query string.
-- A row has the request body and the start of the response body only when a capture ran: `captured` is 1, and the
-- cleanup removes the bodies at `body_expires_at`. The secrets of the endpoint in the response body are redacted.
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
	request_body TEXT,
	captured INTEGER NOT NULL DEFAULT 0,
	body_expires_at INTEGER
);
--> statement-breakpoint
CREATE INDEX webhook_deliveries_creator ON webhook_deliveries (created_by, seq);
--> statement-breakpoint
CREATE INDEX webhook_deliveries_target ON webhook_deliveries (target_id, seq);
--> statement-breakpoint
CREATE INDEX webhook_deliveries_endpoint ON webhook_deliveries (endpoint_id, seq);
--> statement-breakpoint
CREATE INDEX webhook_deliveries_bodies ON webhook_deliveries (body_expires_at) WHERE body_expires_at IS NOT NULL;
--> statement-breakpoint
-- The settings of the delivery log. One row. An owner or an admin changes it in Admin › Webhooks.
-- `retention_days` 0 turns the log off: the consumer writes no row, and the cleanup removes each row.
-- A capture stores the bodies of the POST requests in its scope until `capture_until` (ms). Null: no capture.
-- `capture_scope`: `all`, `principal` (the creator of the endpoint or the target) or `endpoint`.
CREATE TABLE webhook_log_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	retention_days INTEGER NOT NULL DEFAULT 7 CHECK (retention_days IN (0, 1, 3, 7, 14, 30)),
	capture_until INTEGER,
	capture_started_at INTEGER,
	capture_started_by TEXT,
	capture_scope TEXT CHECK (capture_scope IN ('all', 'principal', 'endpoint')),
	capture_scope_id TEXT,
	updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO webhook_log_settings (id) VALUES (1);
