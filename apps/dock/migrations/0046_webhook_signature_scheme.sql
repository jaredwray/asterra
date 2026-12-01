-- The form of the `webhook-signature` header that an endpoint gets.
-- `standard`: Standard Webhooks. `stripe`: `t=<timestamp>,v1=<hex>`, for a receiver that verifies only that form.
-- The previous Worker does not read this column. It signs each POST as Standard Webhooks.
ALTER TABLE webhook_endpoints ADD COLUMN signature_scheme TEXT NOT NULL DEFAULT 'standard'
	CHECK (signature_scheme IN ('standard', 'stripe'));
