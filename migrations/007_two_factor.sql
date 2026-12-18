-- Two-factor login: TOTP, recovery codes, passkeys (WebAuthn).
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret text;          -- encrypted (core/secrets.js), set once confirmed
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending text;         -- encrypted, during enrollment only
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step bigint;     -- blocks reusing the same code

CREATE TABLE IF NOT EXISTS recovery_codes (
  id         bigserial PRIMARY KEY,
  user_id    bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hash       text NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS recovery_codes_user ON recovery_codes (user_id);

CREATE TABLE IF NOT EXISTS passkeys (
  id            bigserial PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,        -- base64url
  public_key    jsonb NOT NULL,              -- JWK
  alg           integer NOT NULL,            -- COSE alg (-7 ES256, -257 RS256)
  sign_count    bigint NOT NULL DEFAULT 0,
  name          text NOT NULL DEFAULT 'Passkey',
  transports    jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);
CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys (user_id);
