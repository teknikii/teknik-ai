-- Image Studio: every image made in the studio, with the exact settings used (the bytes live in files).
CREATE TABLE IF NOT EXISTS images (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_id         uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  job_id          text,
  mode            text NOT NULL DEFAULT 'generate' CHECK (mode IN ('generate', 'edit')),
  prompt          text NOT NULL,
  negative_prompt text,
  width           integer,
  height          integer,
  steps           integer,
  cfg_scale       real,
  seed            bigint,
  strength        real,
  source_file_id  uuid REFERENCES files(id) ON DELETE SET NULL,
  model           text,
  engine          text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS images_user_created ON images (user_id, created_at DESC);
