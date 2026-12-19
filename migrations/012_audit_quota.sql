-- S10: append-only audit log of security-relevant events. S11: per-user file quota.
-- user_id is a plain column (no FK), so deleting a user never rewrites history.
CREATE TABLE IF NOT EXISTS audit_log (
  id          bigserial PRIMARY KEY,
  user_id     bigint,
  actor       text NOT NULL,            -- 'session', 'key:<id>', 'system', 'anonymous'
  action      text NOT NULL,            -- e.g. auth.login, key.create, approval.decided
  target      text,                     -- what it acted on, e.g. 'key:12', 'provider:openai'
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,   -- never secrets (stripped in core/audit.js)
  ip          text,
  user_agent  text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_user_at ON audit_log (user_id, at DESC);
CREATE INDEX IF NOT EXISTS audit_log_action ON audit_log (action);

-- Append-only: rows can never be changed, and only rows past the 180-day retention can be deleted.
CREATE OR REPLACE FUNCTION audit_log_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'audit_log is append-only';
  END IF;
  IF OLD.at > now() - interval '180 days' THEN
    RAISE EXCEPTION 'audit_log rows are kept for 180 days';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS audit_log_guard ON audit_log;
CREATE TRIGGER audit_log_guard BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_guard();

-- S11: NULL = the server default (TEKNIK_FILE_QUOTA_MB, 2048 MB unless set).
ALTER TABLE users ADD COLUMN IF NOT EXISTS file_quota_mb integer;
CREATE INDEX IF NOT EXISTS files_user_created ON files (user_id, created_at);
