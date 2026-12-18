-- v0.4 security: per-key scopes and instant revocation.
-- api_keys.scopes NULL = full access (every key made before this migration keeps working as before).
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scopes text[];

-- Tell running Cores the moment a key or node token is revoked (or deleted),
-- so live sockets and streams are cut at once, even when the revoke comes from the CLI.
CREATE OR REPLACE FUNCTION teknik_notify_revoke() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_notify('teknik_revoke', json_build_object('kind', TG_ARGV[0], 'id', OLD.id)::text);
    RETURN OLD;
  END IF;
  IF NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL THEN
    PERFORM pg_notify('teknik_revoke', json_build_object('kind', TG_ARGV[0], 'id', NEW.id)::text);
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS node_tokens_revoke_notify ON node_tokens;
CREATE TRIGGER node_tokens_revoke_notify AFTER UPDATE OR DELETE ON node_tokens
  FOR EACH ROW EXECUTE FUNCTION teknik_notify_revoke('node');

DROP TRIGGER IF EXISTS api_keys_revoke_notify ON api_keys;
CREATE TRIGGER api_keys_revoke_notify AFTER UPDATE OR DELETE ON api_keys
  FOR EACH ROW EXECUTE FUNCTION teknik_notify_revoke('key');
