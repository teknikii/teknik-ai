# Teknik security: threat model and controls

Last reviewed: 2026-12-18 (Phase 8). Scope: Teknik Core, Teknik (the web/desktop/phone app), Teknik Core on the computer on the owner's computer,
the Chrome extension, Teknik Cloud (`cloud/`), the project's public site and the self-host stack. Anyone can run
every piece on their own server; hosted copies run by the Teknik project are one choice among others.

## 1. What we protect (assets)

| Asset | Where it lives |
|---|---|
| Chats, memories, projects, files, crew notes | Postgres `teknik_ai`, `data/files/` |
| Provider API keys, MCP/plugin/connector secrets, OAuth tokens, 2FA secrets | Postgres, AES-256-GCM with `TEKNIK_SECRET_KEY` (`core/secrets.js`) |
| `TEKNIK_SECRET_KEY`, DB password, VAPID keys | `.env` (mode 600) |
| Owner login (password hash, sessions, passkeys, recovery codes) | Postgres (scrypt / SHA-256 hashes) |
| API keys (`tk_`), node tokens (`tn_`) | Postgres, SHA-256 hash only; shown once |
| The owner's computer (files, shell) | Reached only through Teknik Core on the computer, inside `~/TeknikWork` |
| Email and calendar accounts | Via connector tokens (Phase 11) |

## 2. Who might attack (actors)

- Random internet clients hitting a Core, a Teknik Cloud server or the public site.
- A malicious web page the owner visits (CSRF, cross-origin reads).
- A prompt-injected model: hostile text in a web page, email, file or tool result that tries to make the AI do something.
- A malicious or compromised MCP server, plugin, provider, or connector account.
- Someone holding a leaked API key, node token, backup, or `.env`.
- (Out of scope) the hosting provider and root on the server.

## 3. Trust boundaries

```
 browser / app / extension --HTTPS--> nginx --> Core (127.0.0.1:3420) --> Postgres, data/files
                                                 |  \--> providers (OpenAI-compatible, Anthropic)   [untrusted output]
                                                 |  \--> MCP HTTP servers, plugins, connectors     [owner-installed, semi-trusted]
                                                 \--WebSocket (computer dials out)--> Teknik Core (headless) --> llama-swap, workspace, stdio MCP
```

- **Browser to Core:** session cookie (HttpOnly, SameSite=Lax, Secure behind TLS) or Bearer key.
- **Core to computer:** the computer trusts Core. Whoever controls Core can ask the computer to run tools; approvals are enforced in Core, the sandbox on the computer's computer.
- **Model output is untrusted.** Every tool call is checked against the conversation's enabled tools and the approval policy before running.

## 4. Controls, and where they live

| Control | Code |
|---|---|
| Login: scrypt password, 10 fails / 15 min / IP | `core/auth.js` `login`, `core/api/account.js` |
| Two-factor: TOTP (single use per step), passkeys (origin, rpId, counter), recovery codes, single-use 5 min tickets, account lockout | `core/auth.js` (2FA section), migration 007 |
| CSRF: cookie requests that change state need `x-teknik-app: 1`; SameSite=Lax | `core/server.js` |
| CORS: `*` without credentials, so other sites can never use the session cookie | `core/server.js` `cors` |
| **API key scopes** (`chat`, `conversations`, `files`, `tools`, `crew`, `connectors`, `admin`); unmapped paths need `admin`; a key cannot mint a broader key; security settings need a browser session | `core/auth.js` `scopeFor/hasScope`, `core/server.js`, `core/api/account.js`, migration 010 |
| **Instant revocation:** revoking a node token disconnects that PC within a second; revoking a key cuts its open streams; works from the CLI too (Postgres NOTIFY), plus a 60 s recheck | migration 010 triggers, `core/auth.js` `startRevokeListener`, `core/nodes.js` `revokeToken/recheckTokens` |
| Secrets at rest: AES-256-GCM, only `last4`/names returned | `core/secrets.js`, `core/providers.js`, `core/mcp`, `core/plugins`, `core/connectors` |
| Tool approvals: `pc_shell`, `pc_write_file`, MCP tools (unless marked auto), outward connector tools; non-stream and scheduled runs refuse approval tools | `core/agent.js`, `core/tools.js`, crew/connector `needsApproval` |
| `fetch_url` SSRF guard: blocks every IANA special-purpose IPv4/IPv6 range, IPv4 hidden in IPv6, and non-IP answers; checked at connect time (DNS rebinding) and on every redirect | `core/safe-fetch.js` |
| Audit log: append-only (database trigger), 180 days, no secrets | `core/audit.js`, migration 012 |
| Per-user file quota + cleanup of unreferenced files | `core/files.js`, `core/api/audit.js` |
| PC workspace containment (realpath, no symlink escape) and bubblewrap sandbox for `pc_shell` | `node/teknik-engine.js` |
| Node path allowlist (only model/audio/image endpoints proxied) | `node/teknik-engine.js` `ALLOWED` |
| Files served with CSP `sandbox`, `nosniff`, owner-only | `core/api/account.js` (`/api/files/:id`) |
| App CSP: `script-src 'self'`, `frame-ancestors 'none'` | `core/static.js`, `deploy/nginx-chat.teknik.sh` |
| Code browser: refs resolved to SHAs, `--` separators, no option injection, no path escape, size caps | `site/src/git.js` (tests: `test/site-code.test.js`) |
| Backups: DB, files, `.env`, secrets every 6 h, root-only 600 | `ops/teknik-db-backup.sh` |
| Health monitoring | `ops/teknik-health.sh`, `GET /api/admin/health` |

## 5. PC sandbox

<a id="pc-sandbox"></a>
`pc_shell` runs inside bubblewrap when available: the whole filesystem read-only, only `~/TeknikWork` writable,
a private `/tmp`, its own PID namespace. If bubblewrap is missing or blocked, Teknik Core on the computer reports `sandbox: 'none'`
and the app shows a warning on the Hands-on mode banner: commands then run with the computer user's full access.

To turn the sandbox on, the simplest fix is to rerun the computer installer: it installs bubblewrap and, on Ubuntu 24.04+,
adds the AppArmor profile `teknik-bwrap`. By hand on Ubuntu/Debian:
```bash
sudo apt install bubblewrap
# Ubuntu 24.04+ blocks unprivileged user namespaces for unknown programs; allow bwrap:
sudo tee /etc/apparmor.d/teknik-bwrap >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile teknik-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/teknik-bwrap
systemctl --user restart teknik-engine   # teknik-node on installs from before the rename
```
Fedora: `sudo dnf install bubblewrap`. Arch: `sudo pacman -S bubblewrap`. To refuse shell commands entirely when
the sandbox is unavailable, set `"sandbox": "bwrap"` in `~/.config/teknik/node.json`.

## 5b. Addresses the owner types in

- **Core's public address.** Without `TEKNIK_PUBLIC_URL`, Core builds links (pairing codes, installer scripts, OAuth
  callbacks, the TOTP issuer, the WebAuthn origin) from the request's `Host` header. `X-Forwarded-Proto` and
  `X-Forwarded-Host` are honoured only from 127.0.0.1/::1 or an address in `TEKNIK_TRUSTED_PROXIES`, so a client
  can't make Core hand out someone else's address by sending those headers itself. Hosts are checked against a strict
  pattern. Public servers should still set `TEKNIK_PUBLIC_URL`; Core logs a warning at start when it is unset.
- **WebDAV backups may use private addresses.** Core normally refuses to fetch LAN, loopback and link-local addresses
  for the model (`core/safe-fetch.js`). The WebDAV folder in Settings > Backups is the exception: only the owner
  (admin scope) can set it, it is typed in by them, and a NAS on the home network is the common case. Core sends only
  encrypted backups there and reads back only `teknik-key.json` and `.tkc` files it named itself. The WebDAV password
  is stored encrypted with `TEKNIK_SECRET_KEY`, like other secrets.
- **Backup files.** An encrypted file (`.tkbackup`) is PBKDF2-SHA256 (600,000 rounds) + AES-256-GCM; a plain one is
  readable JSON and says so in the UI. Core's import takes the passphrase in a header, never in the URL, so it stays
  out of access logs.

## 6. Monitoring

`ops/teknik-health.sh` checks teknik-ai, teknik-site, Core and site HTTP, the SearXNG container, Postgres, TLS expiry
for ai/chat/teknik.sh (warn under 14 days), disk (warn at 90%) and the age of the last backup (warn over 8 h).
It writes `data/health/status.json` (read by `GET /api/admin/health`, admin scope) and logs to the journal with tag
`teknik-health`: an `err` line when a check starts failing, `notice` when it recovers, no repeats.
Install: `sudo install -m 755 ops/teknik-health.sh /usr/local/sbin/teknik-health.sh` and in `/etc/cron.d/teknik-health`:
`*/5 * * * * root /usr/local/sbin/teknik-health.sh >/dev/null 2>&1`. Read: `journalctl -t teknik-health`.

## 7. Known gaps and recommendations

| # | Gap | Risk | Recommendation |
|---|---|---|---|
| S1 | Prompt injection: a web page, email or file can tell the model to call tools | AI tries an action the owner did not mean | Approvals stay on for every outward/PC tool; never auto-approve `mail_send`/`pc_shell` on crew members that read untrusted mail; show the tool input in full on approval cards (done) |
| S2 | ~~stdio MCP servers on the PC start without bubblewrap~~ FIXED 2026-12-20: they run in the same bwrap sandbox as `pc_shell` (read-only root, workspace + a private HOME `$TEKNIK_HOME/mcp-home` writable, no shell); a broken sandbox refuses to start them; `test/mcp-sandbox.test.js` | only when the sandbox is `none` (no bwrap), as with shell commands; the app warns | |
| S3 | Core compromise = PC tool access (approvals are enforced in Core) | full Hands-on mode power to whoever owns Core | Optional node-side confirmation/allowlist; keep 2FA on; keep Core patched |
| S4 | API keys skip 2FA by design | a leaked full-access key is as strong as a session (except security settings) | Use scoped keys (chat-only for tools that only chat); revoke unused keys |
| S5 | Login throttle uses `X-Forwarded-For` | spoofable if Core were exposed without nginx | Core binds 127.0.0.1; self-host compose keeps Core behind Caddy; trust XFF only from the proxy |
| S6 | Backups hold the DB dump and `.env` (with `TEKNIK_SECRET_KEY`) side by side | stealing one backup decrypts stored secrets | Encrypt the backup set (age/gpg) before any offsite copy; offsite is paused today |
| S7 | Plugins and MCP HTTP servers can reach internal addresses (owner-installed, by design) | a malicious plugin can probe the server's localhost | Install plugins only from trusted sources; consider running plugin HTTP through `safe-fetch` with an opt-in for local plugins |
| S8 | ~~`safe-fetch` misses a few special ranges~~ **DONE 2026-12-19** | | `isPrivate` now covers every IANA IPv4 and IPv6 special-purpose range (incl. 192.0.0/24, 192.0.2/24, 192.88.99/24, 198.18/15, 198.51.100/24, 203.0.113/24, 240/4, 100::/64, 2001::/23, 2001:db8::/32, fec0::/10), checks IPv4 inside IPv6 (mapped, compatible, NAT64, 6to4), refuses anything that is not a clean IP; numeric host tricks (2130706433, 0x7f.1, 0177.0.0.1) are normalized by the URL parser first. Tests: `test/security-gaps-core.test.js` |
| S9 | Session cookie `Secure` depends on `X-Forwarded-Proto` | plain-HTTP self-hosts send it without Secure | Self-host docs require HTTPS; Caddy profile sets it |
| S10 | ~~No audit log~~ **DONE 2026-12-19** | | `audit_log` table (migration 012), append-only by trigger (no UPDATE; DELETE only past 180 days), daily prune, written by `core/audit.js` (credential-looking fields stripped). Logged: sign-ins and failures, 2FA and passkey changes, recovery codes, session revokes, API keys, providers, MCP servers, plugins, connections, approvals, settings, crew hire/remove, file cleanup and quota. `GET /api/audit` (admin scope), Settings > Activity |
| S11 | ~~No per-user file quota~~ **DONE 2026-12-19** | | Per-user quota (default 2 GB, `TEKNIK_FILE_QUOTA_MB`, owner override `PUT /api/admin/users/:name/quota`), 413 "Storage full" on upload and on generated images, usage in Settings > Activity, cleanup of files older than 30 days that no message or project references (dry run, then confirmed delete, logged) |

## 8. Reporting

Security issues: open a private advisory on GitHub (`teknikii/teknik-ai`, Security tab), not a public issue.
