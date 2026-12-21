# Teknik Cloud

Free, end-to-end encrypted sync and backup for Teknik. Run your own with the steps below, or use a server someone
else runs (the Teknik project runs one at https://cloud.teknik.sh). It is one option: Teknik can also back up to any
WebDAV folder (Nextcloud, a NAS) or to a file you keep.

- **Sync** (Teknik with your own AI): chats, projects, memories and settings between browsers. Provider API keys only if the user turns that on.
- **Backups** (Teknik Core, Settings > Backups): encrypted backups of a Core, daily or by hand, restore by merge or replace.
- **End-to-end encrypted.** Clients derive a key from a *sync passphrase* (PBKDF2-SHA256, 600,000 rounds, random salt per account) and encrypt every item with AES-256-GCM before sending it. The server stores only ciphertext and cannot read or recover anything. Lose the passphrase, lose the data.
- **Never touches AI.** It stores encrypted copies; it does not run or route models.

Code: `cloud/server.js` (the service, only dependency `pg`), `cloud/cli.js` (admin), `cloud/migrations/`, and the shared client
`packages/cloud-client/` (encryption, proof of work, sync engine, HTTP client; copied into `app/js/cloud/` by `bin/sync-providers.sh`).
API: `docs/contracts.md` section 24.

## Run it

Needs Node.js 18+ and PostgreSQL. Create a database, then:

```bash
CLOUD_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/teknik_cloud \
CLOUD_DATA_DIR=/var/lib/teknik-cloud CLOUD_SECRET=$(openssl rand -hex 32) \
node cloud/server.js        # listens on 127.0.0.1:3430, applies migrations on start
```

With Docker (from the repo root): `docker compose --profile cloud up -d --build` (creates the `teknik_cloud` database in the stack's Postgres).
Put it behind HTTPS (nginx example: `cloud/deploy/nginx-cloud.teknik.sh`; systemd unit: `cloud/deploy/teknik-cloud.service`).
In the app (Settings > Sync and backup) and in Core (Settings > Backups), choose "Teknik Cloud server", then
"Another Teknik Cloud server", and enter your address. `GET /` shows a short page about the server; set
`CLOUD_HOME_URL` to send visitors to your own page instead.

## Settings (environment, or `cloud/.env`, or `CLOUD_ENV_FILE`)

| Variable | Default | What |
|---|---|---|
| `CLOUD_DATABASE_URL` | `postgres://localhost/teknik_cloud` | PostgreSQL database |
| `CLOUD_HOST`, `CLOUD_PORT` | `127.0.0.1`, `3430` | where it listens |
| `CLOUD_DATA_DIR` | `cloud/data` | backup blobs (`backups/<account>/<id>`) |
| `CLOUD_QUOTA_MB` | `100` | space per account (sync + backups) |
| `CLOUD_MAX_UPLOAD_MB` | `50` | one backup, or one sync request |
| `CLOUD_MAX_ITEM_KB` | `8192` | one encrypted sync item |
| `CLOUD_GLOBAL_CAP_MB` | `4096` | whole server; past it, sign-ups close and uploads get 507 |
| `CLOUD_BACKUPS_KEEP` | `7` | newest backups kept per account and kind |
| `CLOUD_POW_BITS` | `16` | sign-up proof-of-work difficulty |
| `CLOUD_SIGNUPS` | `open` | `closed` turns off new accounts |
| `CLOUD_SECRET` | random per start | signs sign-up challenges |
| `CLOUD_TRUSTED_PROXIES` | (none) | extra proxy addresses whose `X-Forwarded-For` is trusted (127.0.0.1 always is) |
| `CLOUD_IDLE_WARN_DAYS`, `CLOUD_IDLE_DELETE_DAYS` | `335`, `365` | idle-account policy (below) |
| `CLOUD_LIMIT_SIGNUPS_PER_HOUR`, `CLOUD_LIMIT_REQUESTS_PER_MIN` | `5`, `600` | per-address rate limits |
| `CLOUD_PUBLIC_URL` | (from each request) | this server's outside address, shown on its page |
| `CLOUD_HOME_URL` | (none) | send visitors of `GET /` here instead of the built-in page |
| `CLOUD_SOURCE_URL` | the GitHub repo | the source-code link on the built-in page |
| `CLOUD_RELAY` | `on` | the phone link relay at `/v1/relay` and its `/link` page; `off` turns both off |

## Admin

```bash
node cloud/cli.js stats                 # accounts and space used
node cloud/cli.js idle --dry-run        # who would be warned or deleted
node cloud/cli.js idle                  # apply the idle-account policy
node cloud/cli.js quota <user> <MB|default>
node cloud/cli.js delete <user>
```

**Idle accounts:** any signed-in use (sync, backup, sign-in) counts as activity. After `CLOUD_IDLE_WARN_DAYS` without
activity an account is marked; the account view (`GET /v1/account` `idle_warning`) shows when it will be deleted, and
any activity clears the mark. After `CLOUD_IDLE_DELETE_DAYS`, accounts that were marked at least 14 days earlier are
deleted with their data. The command does not run on its own: run it by hand or from your own timer.

## What the server knows

Username, a scrypt hash of the login password, the key-derivation salt, a "key check" (a fixed string encrypted by the
client, so a wrong passphrase is caught), device names and last-seen times of signed-in devices, and for each item: its
collection name, id, size, revision and change time. Item ids are chosen by the clients (random ids, or a hash for
memories). No email, no IP addresses are stored (they are only held in memory for rate limits).

## Phone link relay

The server also passes messages between a phone and the computer it is linked to, for when they are not on the same
Wi-Fi (contracts section 46.3, `packages/phone-link/relay.cjs`). It needs no account and keeps nothing: each
computer listens on an id made from a token only it holds, and every message is encrypted end to end by the phone and
the computer. The relay sees ids, sizes, timing and addresses (held in memory for limits), never the content.
Limits per id: 1 MB per message, 4 MB queued, 64 MB a minute; 1200 messages a minute per address. The streams stay
open for a long time, so a proxy in front needs buffering off and a long read timeout (the nginx file in
`deploy/` already has both); the relay sends a heartbeat every 20 seconds.
