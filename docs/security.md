# Teknik security: threat model and controls

Last reviewed: 2026-12-21 (ssh questions and key setup in 5c; remote work added 2026-12-20; Phase 8 before that). Scope: Teknik Core, Teknik (the web/desktop/phone app), Teknik Core on the computer on the owner's computer,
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
| Tool approvals by permission mode (Ask, Accept edits, Auto, Plan, Bypass; section 5d): `pc_shell`, `pc_write_file`, MCP tools (unless marked auto), outward connector tools; non-stream and scheduled runs refuse anything that would ask | `packages/permissions`, `core/agent.js`, `core/permissions.js`, `core/tools.js`, crew/connector `needsApproval` |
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

## 5c. Remote work: other computers, ssh, the phone

Plan: [plans/remote.md](plans/remote.md). Contracts: sections 31 to 36 of [contracts.md](contracts.md). None of it
uses a relay or an account of ours: every address is an ssh target the user typed or their own Core.

### What crosses which wire

| Feature | Wire | What crosses | What never crosses |
|---|---|---|---|
| Hands-on picks a computer | App to Core (HTTPS); Core to computer (WebSocket the computer opens, `tn_` token) | The chosen computer's name (`meta.computer`, `default_computer`); tool calls to that one computer | Nothing new |
| `teknik code --ssh` | The system `ssh`, with a reverse tunnel (`-R`) back to a proxy on this computer | A one-off token T (32 random bytes) and `http://127.0.0.1:<port>` on the remote; AI requests coming back through the tunnel | The `tk_` key, a provider key, the Core or provider address |
| Remote folders in the Code view | `ssh -T host teknik remote --stdio` (JSON lines), plus `ssh -t` for the terminal | File contents, search hits, git output, language server messages | Any AI key, prompt or AI traffic: the AI panel runs in the local app |
| A linked computer's folders from the app | App to Core (`/api/computers/:name/*`); Core to computer (`files` frames) | Paths inside a shared folder, file text (2 MB cap), commands and their output (100 KB cap) | Anything outside the folders that computer shares |
| Live sessions (`--share`) | The terminal to Core (POST events, a server-sent event stream of commands); app to Core the same way | Session events (text, tool calls with a 4000-character preview, permission requests), messages and approvals from the app | The terminal's own AI key, files beyond the previews |
| Coding sessions started from the app | Core to computer (`session_start` frame) | A 24 h key minted for that session, the folder, an optional first message, the owner's custom instructions | Long-lived keys and every other setting |

### The ssh tunnel (`teknik code --ssh`)

- Teknik runs the system `ssh` binary, so `~/.ssh/config`, keys, agents and `known_hosts` apply as usual. It never
  reads, copies or stores private keys or passwords, never passes `-i` or `StrictHostKeyChecking=no`, and changes
  `~/.ssh` only in key setup (below), after a yes. Targets that start with `-` or hold spaces, quotes or shell
  characters are refused, and the target always comes after `--`, so it cannot become an ssh option.
- The proxy listens on `127.0.0.1` only and checks T in constant time. Requests are capped at 25 MB. For a Core
  profile it forwards only this allowlist, with the real key added on the way out:

  | Methods | Paths |
  |---|---|
  | POST, GET | `/v1/chat/completions` (POST), `/v1/models` (GET) |
  | GET | `/api/status`, `/api/me`, `/api/settings`, `/api/memories`, `/api/files/*`, `/api/projects*` |
  | GET, POST, PUT, PATCH | `/api/conversations*` (no DELETE) |
  | POST | `/api/tools/{web_search,fetch_url,remember,recall,generate_image}/run` |
  | any | `/api/schedules*`, `/api/crew*`, `/api/approvals*`, `/api/live*` |

  Everything else is 403 `not_through_tunnel`, in particular `/api/keys*`, `PATCH /api/settings`, `/api/engines*`,
  `/api/computers*`, `/api/device*`, `/api/security*`, `/api/admin*`, `/api/providers*` and every `pc_*` tool. For an
  own-AI profile, chat goes to the provider and the plugin's `/api` calls are answered from the local store.
- The remote side gets T through a ticket file (`~/.config/teknik/tunnels/<id>.json`, mode 600) that it reads and
  deletes at once and refuses after 2 minutes or when others can read it. T sits in OpenCode's environment there, so
  root on the remote could read it; it is useless once ssh exits and limited by the allowlist meanwhile.
- Nothing is installed on the remote without a yes (a prompt, `--install` or `--yes`). Node, when missing, comes only
  from nodejs.org and only after a second yes.

### ssh questions in the app, and key setup (WP-U4)

- Password, key passphrase and unknown host key questions in the desktop app come from ssh itself through
  `SSH_ASKPASS` (`teknik-askpass`, a small program next to the app). Each ssh run gets its own listener on
  127.0.0.1 and a 32-byte random token in ssh's environment; a connection without the token is answered "no" and
  never reaches a window. Only the window that started the run sees and answers its questions. Answers go to ssh
  once and are kept nowhere (not on disk, not in a log, not in the recent list); a question left open is cancelled
  after 10 minutes. Other local processes of the same user could read ssh's environment (and so the token) while it
  runs; they can already read that user's ssh files, so this adds nothing for them.
- An unknown host key is shown exactly as ssh words it (fingerprint included) with "Do not connect" focused; only the
  person's "Trust and connect" sends "yes". A changed host key is refused by ssh before any question, and Teknik shows
  how to check it (`ssh-keygen -R <host>` only once the change is understood). There is no override button, and
  `StrictHostKeyChecking` is never changed.
- Key setup ("Use an SSH key for this computer", `teknik remote key-setup`) reads only `~/.ssh/*.pub`. A new key is
  made by the system `ssh-keygen` (ed25519, `~/.ssh/id_ed25519`, never over an existing file); its passphrase is
  typed by the person and reaches ssh-keygen through askpass (never on a command line, so never in a process list),
  and is then dropped. Only the public key line is sent to the remote, appended to `~/.ssh/authorized_keys` with
  modes 700/600 (or by `ssh-copy-id`), once. The private key never leaves `~/.ssh`.
- Without the askpass program the app falls back to BatchMode: ssh fails with an explained message and asks nothing.

### Shared folders (a linked computer's files from the app)

- Owner only, scope `computers`. Other users get 403, and a computer that is not the caller's own is 404.
- Each computer decides what it shares. The workspace (`~/TeknikWork`) is always shared. More folders are added only
  on that computer: `teknik-core settings folders add <path> [--read-only]` (stored in `~/.config/teknik/engine.json`),
  or This computer > Settings > Shared folders in the desktop app. The whole disk and the home folder itself are
  refused. Core can never add a folder; no admin operation reads or writes the list.
- Every path is resolved against the folder's real path, and anything whose real path leaves it (`..`, absolute
  paths, symlinks) is refused with `outside_root`.
- Limits: reads and writes 2 MB, lists 2000 entries, git diffs 200 KB, command output 100 KB, commands time out
  after 1 to 600 s (default 120). Commands run like `pc_shell`: inside bubblewrap with that folder writable. In a
  read-only folder a command runs only inside bubblewrap with the folder bound read-only; without the sandbox it is
  refused.
- A run always needs `confirm:true`, and so does overwriting a file without the hash it was read at. Writes and runs
  are in the audit log (`computer.files.write`, `computer.run` with the exit code), never the file text or the output.

### Live sessions

- A session is visible only to the user who shared it. Host routes need the same key id that created it. A
  `--share=view` session takes no messages and no approvals (409 `view_only`).
- Sharing stops with `/unshare`, Ctrl+C, "Stop sharing" in the app, or by revoking the terminal's key, which closes
  its stream at once. At most 5 sessions per user. Starting, input (length only), decisions and stopping are audited.

### Coding sessions started from the app

- Off by default on every computer. Only that computer can turn them on (`teknik-core settings set sessions on`, which
  writes `sessions: true` to its `engine.json`); Core cannot. The desktop app's built-in Teknik Core has no switch for
  it, so sessions stay off there. The app asks for confirmation before each start, and Core requires `confirm:true`.
- Each session gets its own API key: scopes `chat`, `conversations` and `tools` (no `admin`), named
  "Session on <computer> (<folder>)", expiring after 24 h. The key exists only in the session's process environment
  (never on disk, never in argv). It is revoked when the session ends, when sharing stops, when the start fails or
  times out, and by an hourly sweep once it expires; an expired key is refused even before the sweep.
- Because the key has no `admin` scope, the session cannot read the settings. Core sends the owner's custom
  instructions in the `session_start` frame (and no other setting), so the session's context still has them.
- At most 3 sessions per computer, and the user's live session limit applies too.

### Whose computer is it

- Each computer token belongs to a user (`node_tokens.user_id`, migration 019; older tokens belong to the owner).
  Hands-on, `pc_*` tools, stdio MCP servers, `/api/engines` and `/api/computers` only ever use the caller's own
  computers, and a user who owns none gets no computer tools.
- Hands-on never falls back to another computer: if the chosen one is offline the turn runs without computer tools.
  "Always allow" from an approval is stored per computer (`pc_shell@<name>`).
- Models are shared differently. Every user may chat with the models on the Core owner's computers while the owner's
  setting `share_computer_models` is on (the default; Settings > Permissions, "Share my computers' models"; only the
  owner can change it). A computer that belongs to any other user serves only that user.

### What is not tested for real yet

The ssh paths are tested with a fake `ssh` (`test/fixtures/fake-ssh.js`) and a fake remote helper, not against a
real `sshd`. The desktop remote folder code is built in CI (Rust) and its JavaScript side is tested in a browser
against the fake helper, but it has not been run on a real desktop. The Windows ssh parts (ssh.exe without
ControlMaster, the Node ustar writer) are covered by unit tests only.

## 5d. The owner's own browser (phase 18 B2)

Plan: [plans/browser-control.md](plans/browser-control.md). Contract: section 43 of [contracts.md](contracts.md).
The browser extension can take `browser_*` commands from the owner's Teknik Core, so a Hands-on chat can work in the
browser the owner is signed in to. That browser holds their logins, so the rules are strict and enforced twice:
in Core (`core/browser-endpoint.js`) and in the extension (`extension/lib/endpoint.js`).

- **Pairing and the token.** Paired with the same single-use 10-minute code as a computer. The token (`tb_`, 32 random
  bytes, stored hashed in `node_tokens`) only opens `/api/browser/*`: Core's computer socket takes only `tn_` and the
  API takes only `tk_`. A computer's token is refused on the browser routes. Revoking the row, Unpair in the
  extension or `DELETE /api/browser/endpoints/:id` disconnects at once (pg NOTIFY plus a 60 s recheck). A browser only
  ever serves the user who made the code.
- **Pairing by approval (2026-12-22).** The extension can also pair with the `tk_` key it got from a device link
  (contracts sections 25 and 43). Only a key that a device link made for client `extension` may do this, so a key
  made by hand, or one the CLI or Code view got, cannot add a browser. The owner allowed that link in the signed-in
  app, after checking the code on both screens.
- **Approve in the Teknik app.** On the desktop app's own Core (`TEKNIK_DESKTOP_SECRET` set), a device link asked from
  this computer (loopback, no `X-Forwarded-For`) is allowed in the app instead of on a password page. Any program on
  the computer can start such a request, but only the owner's Allow in the signed-in app completes it (session only;
  a key, even a full one, is 403), the code is shown on both screens, and the link is single use and lives 10
  minutes. The pop-up sheet only appears for such local requests; anything else waits in the list and on `/link`.
- **Side panel chats.** A chat in the extension's side panel is tied to that one browser (`meta.browser_endpoint`).
  Its browser steps go only there, follow the chat's permission mode, and passwords, cards and payments ask in every
  mode, Bypass included. Allow on a step that goes to a site asks the browser for that site and its `www.` twin only.
- **Off unless turned on.** Nothing connects until the owner pairs and leaves "Let Teknik use this browser" on.
  Turning it off closes the connection.
- **Which tabs.** Only Teknik tabs: the "Teknik" tab group in Chrome, tabs Teknik opened, and tabs the owner shared
  from the side panel. Other tabs are never listed, read or driven, even if Core names one. `browser_tabs` lists and
  closes only Teknik tabs.
- **Which sites.** Only sites this browser granted (optional host permissions, one site at a time, or every site if the
  owner chooses). Anything else is refused before the page is touched, also when a click moves the tab to another
  site; the side panel offers an Allow button. Browser pages (`chrome://`, `about:`) are refused.
- **Approvals.** In Core, before the command is sent: a site not visited in this chat, a link to another site, a
  control that submits, sends, buys, posts, deletes or changes settings, and typing with submit ask the owner unless
  they allowed the site (`PUT /api/browser/sites`). A password, one-time code or payment card field, and text that
  looks like a card number (Luhn check), always ask, and the approval card never shows the typed text. With no way to
  ask (no chat), these steps are refused.
- **Untrusted pages.** Snapshots, titles and tab lists come back between random markers with a line that it is
  untrusted data; a page cannot close the block (markers in the page text are removed). When a page asks for
  passwords or payment details, the result says to tell the owner instead. Snapshots hide password values.
- **Visible and stoppable.** While Teknik acts on a tab it shows an "AI" badge and a bar on the page with Stop. Stop
  (only a real click counts, never a page script), Chrome's Cancel on its own debugging bar, or Stop in the chat ends
  the action in flight and refuses the rest of that turn. After 2 minutes without commands the bar and badge go away
  and Chrome's debugger detaches.
- **Audit.** `browser.pair`, `browser.unpair`, `browser.sites`, `browser.stop` and every `browser.action` with its
  decision (ran, approved, denied, failed, stopped), the site and the browser's name. Typed text is never logged,
  only its length.
- **Chrome's debugger permission.** Chrome uses `chrome.debugger` for real input events and the accessibility tree,
  and shows its own "started debugging this browser" bar while attached. The extension attaches only to Teknik tabs
  while it works.
- **Limits.** A page can still show the model misleading text; approvals and the untrusted marking are the defence,
  so keep approvals on for sites with money or accounts. Firefox has no debugger API: clicks there are DOM clicks and
  screenshots need access to every site. Firefox is covered by static checks of its build and unit tests of the
  content-script path (and that path run in Chromium), not by a real Firefox run.

## 5e. Permission modes and Bypass

The mode decides which steps ask. Plan: [plans/permission-modes.md](plans/permission-modes.md). One function decides
for Core, the app, the Code view and the terminal: `decide()` in `packages/permissions`.

- **Auto** is the default for new chats and projects. Chats and projects made before migration 021 stay on Ask.
  Auto runs a command without asking only when its rule-based classifier calls it lower-risk. The classifier reads
  the command alone, never the conversation, so a model cannot talk its own step into being approved. Anything it
  cannot parse cleanly, an interpreter running a file, and anything outside the project asks.
- **The model check** is opt-in: Settings > Permissions, "Check unclear commands with the Quick model". It sends only
  the command text and the project folder to the owner's own Quick model. Only an exact `SAFE` allows the step; an
  error, a timeout (15 s) or any other answer asks. The command text can still be shaped by a prompt injection to
  look harmless, which is why the check is off by default and never covers the commands the rules call risky.
- **Plan** refuses every change (edits, commands that do not only read, sends, browser clicks) instead of asking, so
  an injected instruction cannot get a change through a tired "Allow". The owner leaves Plan by approving the plan.
- **Bypass** runs every command and changes any file without asking. That includes deleting files, `git push`,
  installs, sends over the network and steps outside the project. It still asks before a browser step types a
  password or a card number, or pays or orders something. Those are found from the field (`type=password`,
  `autocomplete`, field words), from typed text that passes the Luhn check as a card number, and from the button or
  page (pay, buy, checkout).
  - Risks: a prompt injection in a web page, an email, a file or a dependency's output can make the AI run anything
    the sandbox allows. On a computer whose sandbox is `none` (no bubblewrap) that means anything the owner's account
    can do. "Always allow here" and Crew settings cannot narrow Bypass.
  - Controls:
    - Bypass shows a warning the first time it is chosen (`settings.permissions.bypass_ok` records that it was
      accepted). Until then Shift+Tab skips it.
    - A "Bypass on" badge stays on the picker, in the colour used for warnings.
    - Every mode change and plan approval is in the audit log (`permission.mode`, `permission.plan_approved`).
    - The mode is per chat or per project, so Bypass in one project does not reach the others.
  - Recommendations: use Bypass only in a project folder you can restore (git, a backup), on a computer whose
    sandbox is on, and not in chats that read untrusted mail or web pages.
- Reads of files that may hold secrets (`.env`, private keys, `.ssh`, `.aws`, `.npmrc`, credential files) ask in
  every mode except Bypass. Commands that print the environment or read keychains are risky in Auto.
- Unattended runs (schedules, crew without a stream, the non-stream API) never wait for an answer. A step that would
  ask is refused at once. In Auto and Bypass the steps those modes allow now run unattended; Ask and Plan behave as
  before.

## 5f. Phone link (phase 19)

A phone reaches a computer with no address: it scans a code the computer shows, or signs in to the same Teknik Cloud
account and the owner taps Allow. Plan and threat model: [plans/phone-link.md](plans/phone-link.md); wire format:
contracts section 46.

- **The code** holds a 128-bit secret that works once, for 10 minutes, only while the sheet is open, plus the
  computer's public key. A claim opens only with that secret and the computer's private key, so a photo of an old
  code, the relay or a stranger on the Wi-Fi cannot link a phone. After 60 failed first frames in a minute the
  computer stops answering them for that minute.
- **Signed in** phones are held until the owner taps Allow on the computer, after checking that both screens show
  the same six digits (a hash of both public keys and the phone's one-time key, so a phone in the middle changes it).
  Making codes, allowing, unlinking and choosing a relay need the password sign-in; API keys get 403.
- **End to end.** Every message is AES-256-GCM with keys from both ephemeral and both static P-256 pairs; replays and
  reordered frames are refused. The relay only sees ids, channel ids, sizes, timing and addresses (in memory, for
  limits). Tests check that the relay never sees the request paths, bodies or the password.
- **What a phone can do.** The computer replays the phone's requests on Core at 127.0.0.1 with an API key it made
  for that phone ("Phone: <name>", full access, kept encrypted on the computer). The phone never holds that key or
  the password. `/api/auth/desktop` and `/v1/relay` are blocked through the link, and only a short list of headers
  passes. Unlink revokes the key and ends the phone's open sessions at once.
- **The network listener** (desktop app only, port 47325 on all addresses) serves the mailbox API and nothing else,
  so nothing readable crosses the Wi-Fi. Windows asks once whether to allow it through the firewall.
- **The relay** is in the Teknik Cloud server, stateless, with no accounts: a computer listens on an id made from a
  token only it holds. Limits: 1 MB a message, 4 MB queued and 64 MB a minute per id, 1200 messages a minute per
  address, idle channels closed after 2 minutes. `CLOUD_RELAY=off` turns it off on a server.
- **Default relay.** Teknik Cloud (`https://cloud.teknik.sh`) is preselected so linking from mobile data needs no
  choices: the one owner exception to "never force our hosted services" (owner, 2026-12-21: "Preselect Teknik
  Cloud"). The relay only ever carries ciphertext. The owner can pick another relay or "Only on the same Wi-Fi";
  self-hosters set `TEKNIK_LINK_RELAY` (a URL or `off`). Core connects to it only while a code is open or a phone is
  linked. `test/no-hosted-defaults.test.js` allows this one file and still checks every other default.
- **The gateway only talks to its own Core.** It replays requests on the port the Core server is listening on, never
  a guessed one (a test found the old fallback could reach another Core on the same host); while Core is starting it
  answers "still starting".
- **Pictures, downloads and the Code view** on a linked phone go through the same link and the same per-phone key:
  pictures become `blob:` URLs on the phone (revoked when no longer shown); the Code view's file, terminal and git
  calls are the ones the browser Code view makes to Core.
- **The phone's private key** is kept by the OS where it can be: Android encrypts it with an AES key held in the
  Android Keystore (not exportable), iPhone keeps it in the Keychain (Keychain defaults: readable while the phone
  is unlocked, not synced to iCloud Keychain). Only the app's own bundled pages may ask for it (the Android channel checks the
  origin; the iOS commands are gated and granted to the main window only). Browsers and desktops keep it in the app's
  storage, and Settings says which one is used.
- **Not covered:** a phone that is already compromised (its key links it until it is unlinked) and traffic analysis
  on the relay.

## 6. Monitoring

`ops/teknik-health.sh` checks teknik-ai, teknik-site, Core and site HTTP, the SearXNG container, Postgres, TLS expiry
for ai/chat/teknik.sh (warn under 14 days), disk (warn at 90%) and the age of the last backup (warn over 8 h).
It writes `data/health/status.json` (read by `GET /api/admin/health`, admin scope) and logs to the journal with tag
`teknik-health`: an `err` line when a check starts failing, `notice` when it recovers, no repeats.
Install: `sudo install -m 755 ops/teknik-health.sh /usr/local/sbin/teknik-health.sh` and in `/etc/cron.d/teknik-health`:
`*/5 * * * * root /usr/local/sbin/teknik-health.sh >/dev/null 2>&1`. Read: `journalctl -t teknik-health`.

## 6b. The AI's browser and desktop computer use (phase 18 B0, B1, B3)

What is at stake: the owner's accounts and money (a browser that can submit forms), the computer's files and apps
(computer use acts as the signed-in user), and everything on the screen (screenshots go to the model provider).

Threats and the controls for them:

| Threat | Control | Where |
|---|---|---|
| A web page tells the AI what to do (prompt injection) | Page text comes back between two random markers (`<<<untrusted page content 3fa9...>>>`) with a note that it is data, not instructions; a page cannot close the block because markers inside the text are defused. Screenshots sent to the model carry the same warning. Approvals below still apply whatever the model decides. | `core/browser.js` `wrapUntrusted`, `core/agent.js` |
| The AI goes somewhere new, or follows a link off the site | Going to a site not seen in this chat, and following a link to another site, ask the owner unless the site is in `browser_sites` ("Always allow here"). | `core/browser.js` `classify` |
| The AI submits, sends, buys, posts, deletes or changes settings | A click or select on a control whose name matches those words, a submit button, Enter after typing (`submit: true`), and a control the AI has not seen in a snapshot all ask. | `classify`, the engine's `refFacts` (tag, type, autocomplete, in a form, submits) |
| The AI types a password or card number | Password fields, card fields (`autocomplete` cc-*, names) and any text that passes a Luhn check always ask, only "Allow once" or "Refuse", even on an allowed site, even with computer use. The app hides typed text in the tool summary, the Input block and the approval card. The audit log keeps the length only. | `classify`, `app/js/render.js`, `core/tools.js` |
| The owner cannot stop it | Stop in the chat aborts the turn and sends `tool_cancel`; the engine ends the action at once. Computer use also stops on the hotkey (Ctrl+Alt+Shift+Esc, macOS Control+Option+Shift+Esc), on the mouse in the top-left screen corner, and refuses actions for 5 s after a stop. The AI cannot press the stop combination. | `core/nodes.js`, `node/teknik-engine.js`, `node/engine/computer-use.js` |
| Someone with Core turns on computer use remotely | Only someone at the computer can turn it on: the This computer page in the desktop app (control API on 127.0.0.1 with the per-run token, which only the bundled page gets) or `teknik-core settings set computer-use on` (prints a warning). The turn-on code is only on the object `startNode` returns, not behind any frame; `browser_admin` from Core accepts `computer_use_off` only. Tested: every other op is refused and leaves it off. | `node/engine/computer-use-setup.js`, `packages/core-runtime/control.js`, `node/teknik-engine.js` |
| The automatic Linux install runs something unexpected | The install is a fixed argv per package manager (apt-get, dnf, pacman, zypper) run with `execFile` through `pkexec`, never a shell; only the package names from a fixed table go in, chosen by which tools are missing. Linux's own password prompt asks every time; cancelling installs nothing and shows the command instead. | `node/engine/computer-use-setup.js` |
| The AI's browser leaks the owner's sign-ins | It runs in its own profile under the workspace, never the owner's browser profile; "Clear browser data" deletes it. Only http and https pages; other schemes and redirects to them are refused (two checks). File downloads are not accepted. | `node/engine/browser.js` |
| A tampered browser download | The headless shell and playwright-core are pinned by version and checked against sha256 / sha512 and size before anything is extracted; a mismatch installs nothing. Nothing downloads until the owner says yes. | `node/engine/browser.js` `download` |
| The browser escapes to the filesystem | With bubblewrap on (as for `pc_shell`) the browser runs read-only except its profile, with a private /tmp and its own process namespace; Chromium's own sandbox stays on (`--no-sandbox` only when the engine runs as root). | `bwrapWrapper` |
| Screenshots reveal private things to the model provider | Only a screenshot the AI asked for goes to the model; previews after each action are shown to the owner only. Computer use is off by default and the Settings warning says it sees the whole screen. | `core/tools.js` `runHands` |
| Nobody can tell later what happened | Every action is in the audit log (`browser.action`, `computer.action`: tool, where, computer, site, ref, text length, x/y, done or not, approved or not); downloads, clearing data and turning computer use off are logged too. | `core/tools.js`, `core/api/computers.js` |

The owner's own browser (`your-browser`, B2) applies the same rules in `core/browser-endpoint.js`; Core does not ask a
second time for that target.

### What is not tested for real yet

Linux X11 computer use runs in the tests against an Xvfb screen, but the stop hotkey (`xinput`) was not run. The
Windows helper (PowerShell and C#) and the macOS path (JavaScript for Automation, permissions) have not been run on
those systems. The bubblewrap wrapper for the browser and the real headless shell download are covered by unit
tests only. Computer use cannot work on Wayland, and the app says so.

## 7. Known gaps and recommendations

| # | Gap | Risk | Recommendation |
|---|---|---|---|
| S1 | Prompt injection: a web page, email or file can tell the model to call tools | AI tries an action the owner did not mean | Approvals stay on for every outward/PC tool in Ask; Auto only lets rule-classified lower-risk commands through and Bypass lets everything through except passwords, cards and payments (section 5d); never auto-approve `mail_send`/`pc_shell` on crew members that read untrusted mail; show the tool input in full on approval cards (done) |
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
