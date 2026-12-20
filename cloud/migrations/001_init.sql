-- Teknik Cloud: free, end-to-end encrypted sync + backup. The server stores only ciphertext.
CREATE TABLE IF NOT EXISTS accounts (
  id              bigserial PRIMARY KEY,
  username        text NOT NULL UNIQUE,
  password_hash   text NOT NULL,                 -- scrypt of the LOGIN password (the sync passphrase never reaches us)
  kdf_salt        text NOT NULL,                 -- random, base64; the client derives its key with it
  kdf_iterations  integer NOT NULL,
  key_check       text,                          -- a known string encrypted by the client; lets clients spot a wrong passphrase
  quota_bytes     bigint,                        -- null = the server default (CLOUD_QUOTA_MB)
  items_bytes     bigint NOT NULL DEFAULT 0,
  backups_bytes   bigint NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_active_at  timestamptz NOT NULL DEFAULT now(),
  idle_warned_at  timestamptz
);

CREATE TABLE IF NOT EXISTS sessions (
  id            bigserial PRIMARY KEY,
  account_id    bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  hash          text NOT NULL UNIQUE,            -- sha256 of the bearer token
  device_name   text NOT NULL DEFAULT 'device',
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account_id);

-- One server-wide sequence orders every change; a client keeps the highest seq it has seen as its cursor.
CREATE SEQUENCE IF NOT EXISTS item_seq;
CREATE TABLE IF NOT EXISTS items (
  account_id   bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  collection   text NOT NULL,
  id           text NOT NULL,
  rev          integer NOT NULL,
  seq          bigint NOT NULL,
  deleted      boolean NOT NULL DEFAULT false,
  ciphertext   text NOT NULL,                    -- base64, opaque
  size         integer NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, collection, id)
);
CREATE INDEX IF NOT EXISTS items_changes ON items (account_id, seq);

-- Backup blobs live on disk (CLOUD_DATA_DIR/backups/<account>/<id>), only metadata here.
CREATE TABLE IF NOT EXISTS backups (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'core',
  size        bigint NOT NULL,
  sha256      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS backups_account ON backups (account_id, kind, created_at DESC);
