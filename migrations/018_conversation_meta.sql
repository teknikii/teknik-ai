-- Conversation meta (contracts section 27): small facts about where a conversation came from. Only `folder` for now:
-- the project folder of a Code view or terminal conversation, shown in the app ("Open in Code"). Core never opens it.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS meta jsonb NOT NULL DEFAULT '{}';
