-- Phone link (contracts section 46, docs/plans/phone-link.md): a phone reaches this computer with one scan and no
-- typing. One identity per Core: its P-256 key pair (private half encrypted with TEKNIK_SECRET_KEY), the relay it
-- uses (or none) and its relay token (encrypted). Linked phones: their public key and the API key the gateway uses
-- for them (encrypted; the phone never sees it). Unlinking revokes that key.
CREATE TABLE IF NOT EXISTS phone_link_identity (
  id              int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  pub             text NOT NULL,
  priv_enc        text NOT NULL,
  relay_url       text,
  relay_token_enc text NOT NULL,
  cloud_rev       bigint NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS phone_links (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         text NOT NULL,
  platform     text,
  phone_pub    text NOT NULL,
  via          text NOT NULL DEFAULT 'scan' CHECK (via IN ('scan', 'sign-in')),
  key_id       bigint REFERENCES api_keys(id) ON DELETE SET NULL,
  key_enc      text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  last_via     text,
  revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS phone_links_user ON phone_links (user_id, created_at DESC);
