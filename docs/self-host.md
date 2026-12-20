# Self-host Teknik

Run your own Teknik Core: the API, the web app, shared history, memory, tools and private web search.
The AI itself runs on a PC with a GPU that connects to your Core, or at a provider you already pay for.

## One command

On a fresh Ubuntu or Debian server (1 CPU and 1 GB of RAM is enough):

```bash
curl -fsSL https://teknik.sh/install/self-host.sh | bash
```

It will:

1. Install Docker if it is missing.
2. Put Teknik in `/opt/teknik` (a git checkout of this repo).
3. Ask for a domain (optional) and a web app password.
4. Write `/opt/teknik/.env` (mode 600) with random secrets.
5. Start the stack: Teknik Core, PostgreSQL, SearXNG, and Caddy for automatic HTTPS if you gave a domain.
6. Print your address, an API key and a computer token. They are shown once.

With a domain, point its DNS (an A record) at the server first; Caddy gets the certificate on its own and ports 80
and 443 must be open. Without a domain, Teknik serves plain http on port 3420 of the server's IP.

### Unattended

```bash
curl -fsSL https://teknik.sh/install/self-host.sh | bash -s -- \
  --domain ai.example.com --password 'a long password' --yes
```

| Option | Meaning |
|---|---|
| `--domain NAME` | HTTPS on `https://NAME` (Caddy) |
| `--no-domain` | plain http on the server IP, port 3420 |
| `--password PASS` | web app password (or env `TEKNIK_ADMIN_PASSWORD`) |
| `--port N` | host port when there is no domain (default 3420) |
| `--bind ADDR` | host address Core listens on; `127.0.0.1` if you run your own nginx or Caddy in front |
| `--dir PATH` | install folder (default `/opt/teknik`) |
| `--branch`, `--repo` | which code to install (default `main` of `teknikii/teknik-ai`) |
| `--yes` | never ask |

## After installing

```bash
cd /opt/teknik
docker compose ps                                              # what is running
docker compose logs -f core                                    # Core logs
docker compose exec core node bin/teknik.js key create laptop  # another API key
docker compose exec core node bin/teknik.js engine-token create pc2
echo 'new password here' | docker compose exec -T core node bin/teknik.js password set
```

**Upgrade:** run the install command again. It pulls the latest code and rebuilds; data stays in the Docker
volumes (`teknik_db-data` for PostgreSQL, `teknik_core-files` for uploads).

**Backups:** `docker compose exec -T db pg_dump -U teknik teknik > teknik.sql` plus the `teknik_core-files` volume.

## Add a computer running Teknik Core (optional)

The models can run on a computer with a GPU (Teknik Core on the computer) instead of a cloud provider. On Windows, macOS or a
Linux desktop, install Teknik Core for your computer and choose "Only run the computer for my Core", then pair it with a
code from Settings, Install. On a Linux machine without a desktop, use the computer token the installer printed:

```bash
curl -fsSL https://YOUR-CORE/install/core.sh | bash -s -- --token tn_...
```

Your Core serves this installer with its own address filled in, so the computer connects to your Core, not anyone else's
(`/install/node.sh` is the old address of the same script).
Options: `--models main,coder,fast`, `--voice`, `--images`, `--all`. The computer dials out to your Core; nothing at
home is opened to the internet.

## Use an API key instead of a GPU

Any OpenAI-compatible endpoint works today through `TEKNIK_DIRECT_BACKENDS` in `/opt/teknik/.env`:

```bash
TEKNIK_DIRECT_BACKENDS=[{"name":"openrouter","url":"https://openrouter.ai/api","apiKey":"sk-or-..."}]
```

`url` is the address *without* `/v1` (Core adds `/v1/chat/completions`). Run the install command again to apply.
Models the endpoint lists become available by name; to make the `teknik` alias use one, add a `models.json`
(see `core/default-models.json`). A Settings page for providers, including Anthropic, is on the roadmap (Phase 2).

## What runs where

| Container | Image | Port | Data |
|---|---|---|---|
| core | built from this repo (`Dockerfile`) | `TEKNIK_BIND:TEKNIK_HOST_PORT` -> 3420 | `/data/files` volume |
| db | `postgres:16-alpine` | internal only | `db-data` volume |
| searxng | `searxng/searxng` | internal only | none (`deploy/searxng/settings.yml`) |
| caddy | `caddy:2-alpine` (profile `https`) | 80, 443 | `caddy-data` volume (certificates) |

`.env` keys: `TEKNIK_PUBLIC_URL`, `TEKNIK_DOMAIN`, `TEKNIK_BIND`, `TEKNIK_HOST_PORT`, `COMPOSE_PROFILES`,
`POSTGRES_PASSWORD`, `TEKNIK_SECRET_KEY`, `SEARXNG_SECRET`, `TEKNIK_DIRECT_BACKENDS`.

## Without Docker

1. Node.js 18 or newer and PostgreSQL 14 or newer.
2. `git clone https://github.com/teknikii/teknik-ai.git && cd teknik-ai && npm install`
3. Create a database and a `.env`:
   ```bash
   DATABASE_URL=postgres://USER:PASS@127.0.0.1:5432/teknik_ai
   TEKNIK_PUBLIC_URL=https://ai.example.com   # optional: without it Core uses the address each request came in on
   TEKNIK_PORT=3420
   ```
4. `node bin/teknik.js password set`, `node bin/teknik.js key create laptop`, `node bin/teknik.js engine-token create my-computer`
5. Run `npm start` as a service (see `deploy/teknik-ai.service`) behind nginx or Caddy with response buffering off and
   WebSocket upgrades on (see `deploy/nginx-ai.teknik.sh`). Migrations run on start.
6. Optional web search: run SearXNG with JSON output on and set `TEKNIK_SEARXNG_URL`.

## Testing the stack

`.github/workflows/selfhost.yml` builds the image, starts the stack with `deploy/compose.ci.yml` (a mock
OpenAI-compatible provider, no GPU or keys), logs in, and checks a chat reply; a second job runs
`install/self-host.sh` twice (install, then upgrade). Locally:

```bash
docker compose -f docker-compose.yml -f deploy/compose.ci.yml up -d --build --wait
```
(with an `.env` like the one the workflow writes).
