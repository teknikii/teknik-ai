-- Phase 11 (Duet): email + calendar connectors, watchers, Web Push.
CREATE TABLE IF NOT EXISTS connector_accounts (
  id               bigserial PRIMARY KEY,
  user_id          bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider         text NOT NULL CHECK (provider IN ('imap', 'google', 'microsoft')),
  label            text NOT NULL,
  email            text NOT NULL,
  config           jsonb NOT NULL DEFAULT '{}'::jsonb,   -- non-secret: hosts, ports, caldav url, scopes
  secret           text,                                 -- core/secrets.js blob: passwords or OAuth tokens (JSON)
  watch            jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {enabled, interval_min, notify, vip, keywords, events_ahead_min, max_per_hour, crew_member_id}
  state            jsonb NOT NULL DEFAULT '{}'::jsonb,   -- watcher cursors (uidvalidity, last_uid, baseline)
  status           text NOT NULL DEFAULT 'ok',
  last_error       text,
  last_checked_at  timestamptz,
  next_check_at    timestamptz,
  fail_count       integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS connector_accounts_user ON connector_accounts (user_id);

-- Items a watcher already handled (dedupe by message-id / event id + start).
CREATE TABLE IF NOT EXISTS connector_seen (
  account_id  bigint NOT NULL REFERENCES connector_accounts(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  item_id     text NOT NULL,
  fired       boolean NOT NULL DEFAULT false,
  seen_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, kind, item_id)
);

-- OAuth sign-in in progress (single use, 10 minutes).
CREATE TABLE IF NOT EXISTS connector_oauth_states (
  state       text PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider    text NOT NULL,
  verifier    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id           bigserial PRIMARY KEY,
  user_id      bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint     text NOT NULL UNIQUE,
  p256dh       text NOT NULL,
  auth         text NOT NULL,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_ok_at   timestamptz,
  fail_count   integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions (user_id);
