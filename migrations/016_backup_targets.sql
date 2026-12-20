-- Settings > Backups can use a Teknik Cloud server (any address) or a WebDAV folder (Nextcloud, a NAS, any WebDAV).
-- For WebDAV: url = the folder, username = the WebDAV user, token_enc = its (app) password, encrypted with
-- TEKNIK_SECRET_KEY like every other stored secret; key_enc = the backup key derived from the passphrase.
ALTER TABLE cloud_links ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'cloud';
