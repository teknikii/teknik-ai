-- v0.3: bring-your-own AI providers in Core. API keys are encrypted (AES-256-GCM, key from .env TEKNIK_SECRET_KEY).
CREATE TABLE IF NOT EXISTS providers (
  id             bigserial PRIMARY KEY,
  user_id        bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name           text NOT NULL,
  slug           text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('openai', 'anthropic')),
  preset         text,
  base_url       text NOT NULL,
  key_enc        text,
  key_last4      text,
  default_model  text,
  thinking       boolean NOT NULL DEFAULT false,
  enabled        boolean NOT NULL DEFAULT true,
  models         jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, slug)
);
