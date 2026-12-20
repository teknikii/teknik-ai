-- Device link (contracts section 25): a program (the teknik command, the Code view, the browser extension) shows a
-- short code, the owner approves it in the app, and the program then collects an ordinary scoped API key.
-- Only a sha256 of the device code is stored. The key is created when the program collects it, never before.
CREATE TABLE IF NOT EXISTS device_links (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          bigint REFERENCES users(id) ON DELETE CASCADE,
  device_hash      text NOT NULL UNIQUE,
  user_code        text NOT NULL,
  name             text NOT NULL,
  client           text NOT NULL DEFAULT 'other',
  host             text,
  requested_scopes text[],
  granted_scopes   text[],
  full_access      boolean NOT NULL DEFAULT false,
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'approved', 'denied', 'delivered', 'expired')),
  key_id           bigint REFERENCES api_keys(id) ON DELETE SET NULL,
  ip               text,
  user_agent       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  decided_at       timestamptz,
  last_poll_at     timestamptz
);
CREATE INDEX IF NOT EXISTS device_links_status ON device_links (status, created_at DESC);
CREATE INDEX IF NOT EXISTS device_links_user_code ON device_links (user_code);
