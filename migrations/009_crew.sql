-- Phase 11: Teknik Crew. Persistent named AI members with their own threads, notes, routines and a task board.
CREATE TABLE IF NOT EXISTS crew_members (
  id            bigserial PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  role          text NOT NULL DEFAULT '',          -- job title shown on the card
  personality   text NOT NULL DEFAULT '',          -- how they work and talk (goes into the system prompt)
  face          text NOT NULL DEFAULT 'hook',      -- id of one of the built-in faces
  model         text,                              -- alias or provider:model; null = the owner's default
  tools         jsonb NOT NULL DEFAULT '[]'::jsonb, -- allowed tool names; 'prefix_*' allows a family (mail_*, mcp__github__*)
  notes         jsonb NOT NULL DEFAULT '[]'::jsonb, -- their own memory: up to 20 strings of 300 chars
  always_allow  jsonb NOT NULL DEFAULT '[]'::jsonb, -- tools the owner allowed for good (Always allow)
  template      text,
  enabled       boolean NOT NULL DEFAULT true,
  status        text NOT NULL DEFAULT 'idle',      -- idle | working | waiting
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS crew_members_user_name ON crew_members (user_id, lower(name));

-- A member's own thread, and the shared crew room, are ordinary conversations.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS crew_id bigint REFERENCES crew_members(id) ON DELETE CASCADE;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS crew_room boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS conversations_crew ON conversations (crew_id) WHERE crew_id IS NOT NULL;
-- In the crew room, which member said an assistant message.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS crew_id bigint REFERENCES crew_members(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS crew_routines (
  id            bigserial PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_id     bigint NOT NULL REFERENCES crew_members(id) ON DELETE CASCADE,
  name          text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('schedule', 'watch')),
  when_text     text,                              -- what the owner typed ("weekdays at 8am")
  cron          text,                              -- schedule: 5-field cron in tz
  tz            text NOT NULL DEFAULT 'UTC',
  watch         jsonb NOT NULL DEFAULT '[]'::jsonb, -- watch: event types ('mail','calendar','schedule','webhook')
  prompt        text NOT NULL DEFAULT '',
  template      text,                              -- 'morning_brief' builds its own prompt
  options       jsonb NOT NULL DEFAULT '{}'::jsonb, -- e.g. {topics:[...]} for the brief
  enabled       boolean NOT NULL DEFAULT true,
  running       boolean NOT NULL DEFAULT false,
  last_run_at   timestamptz,
  last_status   text,
  next_run_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS crew_routines_due ON crew_routines (next_run_at) WHERE enabled AND kind = 'schedule';

CREATE TABLE IF NOT EXISTS crew_tasks (
  id              bigserial PRIMARY KEY,
  user_id         bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_id       bigint REFERENCES crew_members(id) ON DELETE SET NULL,
  title           text NOT NULL,
  detail          text NOT NULL DEFAULT '',
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'waiting_approval', 'done', 'refused')),
  created_by      text NOT NULL DEFAULT 'owner' CHECK (created_by IN ('owner', 'member')),
  approval        jsonb,                           -- {tool, arguments, call_id, conversation_id, live}
  result          text,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS crew_tasks_user_status ON crew_tasks (user_id, status, updated_at DESC);
