-- Pairing codes: the owner makes a short code in the app, a computer running Teknik Core (desktop)
-- trades it once for a node token. Only a hash of the code is stored.
CREATE TABLE IF NOT EXISTS node_pair_codes (
  id          bigserial PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hash        text NOT NULL UNIQUE,
  name        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  node_token_id bigint
);
CREATE INDEX IF NOT EXISTS node_pair_codes_user ON node_pair_codes (user_id, created_at DESC);
