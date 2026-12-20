-- Teknik Cloud backups (Settings > Backups): one linked Cloud account per user. The Cloud session token and the
-- backup key (derived from the sync passphrase, which is never stored) are encrypted with TEKNIK_SECRET_KEY.
CREATE TABLE IF NOT EXISTS cloud_links (
  user_id          bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  url              text NOT NULL,
  username         text NOT NULL,
  token_enc        text NOT NULL,
  key_enc          text NOT NULL,
  include_secrets  boolean NOT NULL DEFAULT false,  -- provider API keys go into the (encrypted) backup
  include_files    boolean NOT NULL DEFAULT false,  -- uploaded files and images go into the backup
  schedule         text NOT NULL DEFAULT 'daily' CHECK (schedule IN ('off', 'daily')),
  running          boolean NOT NULL DEFAULT false,
  last_backup_at   timestamptz,
  last_status      text,
  next_run_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
