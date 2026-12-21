-- Permission modes (docs/plans/permission-modes.md): each project remembers its mode (ask, edits, auto, plan, bypass).
-- NULL = the owner's default (settings.permissions.default_mode, Auto unless changed). A chat outside a project keeps
-- its own mode in conversations.meta.permission_mode.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS permission_mode text;
-- Auto is the default for NEW chats and projects (owner, 2026-12-21). Chats and projects made before this keep the
-- behaviour they were made with: Ask.
UPDATE projects SET permission_mode = 'ask' WHERE permission_mode IS NULL;
UPDATE conversations SET meta = COALESCE(meta, '{}'::jsonb) || '{"permission_mode": "ask"}'::jsonb
  WHERE project_id IS NULL AND NOT (COALESCE(meta, '{}'::jsonb) ? 'permission_mode');
