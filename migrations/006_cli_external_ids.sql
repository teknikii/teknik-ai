-- Teknik Code (terminal): link OpenCode sessions and their messages to Core conversations.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS external_id text;
CREATE UNIQUE INDEX IF NOT EXISTS conversations_user_external ON conversations (user_id, external_id) WHERE external_id IS NOT NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS external_id text;
CREATE UNIQUE INDEX IF NOT EXISTS messages_conversation_external ON messages (conversation_id, external_id) WHERE external_id IS NOT NULL;
