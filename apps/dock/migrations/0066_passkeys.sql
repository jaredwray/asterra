-- The passkeys (WebAuthn credentials) of people. `credential_id` is the id that the authenticator made, in
-- base64url. `public_key` is the SubjectPublicKeyInfo in base64url, and `algorithm` is its COSE number. A public key
-- is not a secret. `sign_count` is the counter of the last sign-in. A synced passkey always sends 0.
-- `principal_id` has no foreign key, as in `invites`: the fresh reset of the Worker from before does not drop this
-- table before it drops `principals`. Each sign-in checks the person in `principals`.
CREATE TABLE passkeys (
	id TEXT PRIMARY KEY,
	principal_id TEXT NOT NULL,
	credential_id TEXT NOT NULL UNIQUE,
	public_key TEXT NOT NULL,
	algorithm INTEGER NOT NULL,
	sign_count INTEGER NOT NULL DEFAULT 0,
	name TEXT NOT NULL,
	created_at TEXT NOT NULL,
	last_used_at TEXT
);
--> statement-breakpoint
CREATE INDEX passkeys_principal ON passkeys (principal_id, created_at);
--> statement-breakpoint
-- The challenges that wait for an answer of an authenticator. Each one works one time, for 5 minutes. Only the
-- SHA-256 is stored. `principal_id` is the person who adds a passkey, and NULL for a sign-in. `session_hash` is the
-- session that started to add the passkey, and NULL for an API token and for a sign-in.
CREATE TABLE passkey_challenges (
	challenge_hash TEXT PRIMARY KEY,
	principal_id TEXT,
	session_hash TEXT,
	expires_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX passkey_challenges_expiry ON passkey_challenges (expires_at);
