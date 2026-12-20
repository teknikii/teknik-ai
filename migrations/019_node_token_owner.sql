-- Which user a computer belongs to (contracts section 31). Hands-on, /api/status and /api/computers only see the
-- signed-in user's own computers, so another user's chat can never run pc_* tools on the owner's computer.
-- core/api/pair.js fills it from node_pair_codes.user_id; tokens made on the command line get the owner.
ALTER TABLE node_tokens ADD COLUMN IF NOT EXISTS user_id bigint NULL REFERENCES users(id) ON DELETE CASCADE;
-- Existing computers belong to the owner: the user named by the teknik.owner setting when the database has one,
-- else 'owner' (TEKNIK_OWNER's default). auth.checkNodeToken fills any row still empty with TEKNIK_OWNER's id.
UPDATE node_tokens SET user_id = (SELECT id FROM users WHERE name = COALESCE(NULLIF(current_setting('teknik.owner', true), ''), 'owner'))
 WHERE user_id IS NULL;
-- Computers paired with a code: the user who asked for the code.
UPDATE node_tokens t SET user_id = p.user_id FROM node_pair_codes p
 WHERE p.node_token_id = t.id AND p.user_id IS NOT NULL AND t.user_id IS DISTINCT FROM p.user_id;
CREATE INDEX IF NOT EXISTS node_tokens_user_idx ON node_tokens (user_id);
