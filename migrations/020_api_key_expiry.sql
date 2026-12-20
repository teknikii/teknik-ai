-- API keys that end by themselves (contracts section 36): a coding session started on a linked computer gets a key
-- that lasts 24 hours at most. NULL = no end (every key made before this migration, and keys people make).
-- auth.checkApiKey refuses a key past expires_at; an hourly sweep sets revoked_at on those, which fires the
-- teknik_revoke NOTIFY from migration 010 so live streams on the key are cut.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS expires_at timestamptz;
CREATE INDEX IF NOT EXISTS api_keys_expiry_idx ON api_keys (expires_at) WHERE expires_at IS NOT NULL AND revoked_at IS NULL;
