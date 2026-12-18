-- Phase 4: MCP servers, plugins and Projects.

-- MCP servers the owner connects. Secrets (HTTP headers, stdio env) are encrypted with core/secrets.js.
CREATE TABLE IF NOT EXISTS mcp_servers (
  id            bigserial PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plugin_id     bigint,                      -- set when a plugin created this server
  name          text NOT NULL,
  slug          text NOT NULL,
  transport     text NOT NULL CHECK (transport IN ('http', 'stdio')),
  url           text,                        -- http
  headers_enc   text,                        -- http: encrypted JSON {name: value}
  header_names  jsonb NOT NULL DEFAULT '[]'::jsonb,
  command       text,                        -- stdio (runs on the home PC through teknik-node)
  args          jsonb NOT NULL DEFAULT '[]'::jsonb,
  env_enc       text,                        -- stdio: encrypted JSON {NAME: value}
  env_names     jsonb NOT NULL DEFAULT '[]'::jsonb,
  enabled       boolean NOT NULL DEFAULT true,
  tool_settings jsonb NOT NULL DEFAULT '{}'::jsonb,  -- {toolName: {enabled: bool, auto: bool}}
  tools_cache   jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{name, description, input_schema, read_only}]
  last_error    text,
  refreshed_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, slug)
);

-- Installed plugins (teknik-plugin.json manifests).
CREATE TABLE IF NOT EXISTS plugins (
  id            bigserial PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug          text NOT NULL,
  name          text NOT NULL,
  version       text NOT NULL DEFAULT '0.0.0',
  description   text,
  manifest      jsonb NOT NULL,
  source        text NOT NULL,               -- URL of the manifest or a folder path on the server
  base_url      text,                        -- where relative tool endpoints resolve
  enabled       boolean NOT NULL DEFAULT true,
  settings_enc  text,                        -- encrypted JSON of the owner's plugin settings
  tool_settings jsonb NOT NULL DEFAULT '{}'::jsonb,  -- {toolName: {enabled: bool, auto: bool}}
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, slug)
);
ALTER TABLE mcp_servers DROP CONSTRAINT IF EXISTS mcp_servers_plugin_fk;
ALTER TABLE mcp_servers ADD CONSTRAINT mcp_servers_plugin_fk FOREIGN KEY (plugin_id) REFERENCES plugins(id) ON DELETE CASCADE;

-- Projects: chats grouped with shared instructions and files.
CREATE TABLE IF NOT EXISTS projects (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  instructions  text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS projects_user ON projects (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS project_files (
  project_id    uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id       uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  added_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, file_id)
);

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES projects(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS conversations_project ON conversations (project_id, updated_at DESC);
