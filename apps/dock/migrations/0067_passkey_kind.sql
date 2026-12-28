-- Tells a physical security key from the other passkeys (`PasskeyKind` in the contracts), so a person finds the
-- one to remove. It changes no check of a sign-in. A passkey from before this migration is a `passkey`.
ALTER TABLE passkeys ADD COLUMN kind TEXT NOT NULL DEFAULT 'passkey';
