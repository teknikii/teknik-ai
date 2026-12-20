# Connections: email, calendar and notifications

Teknik Core can connect your email and calendar so the agent (and the Crew) can read, search and draft for you,
watch for what matters, and reach your phone. Everything runs on your own Core; credentials are encrypted at rest
with `TEKNIK_SECRET_KEY` and never returned by the API.

Open **Settings > Connections** in the Teknik app.

## Providers

| Provider | How you connect | Mail | Calendar |
|---|---|---|---|
| Any IMAP / SMTP + CalDAV | Email address + an **app password** (Fastmail, iCloud, Yahoo, Zoho, your own server, Gmail with an app password) | IMAP (TLS 993 or STARTTLS 143), SMTP (465 or 587) | CalDAV address (the app finds your calendar) |
| Google | Sign in with Google (OAuth, needs a one-time setup by the server owner, below) | Gmail API | Google Calendar API |
| Microsoft 365 / Outlook | Sign in with Microsoft (OAuth, one-time setup below) | Microsoft Graph | Microsoft Graph |

The IMAP, SMTP and CalDAV clients are part of Teknik (no extra dependencies), so the server runs on Node 18 or newer.

## What the agent can do

| Tool | What | Asks you first |
|---|---|---|
| `mail_search` | search or list the newest mail | no |
| `mail_read` | read one message in full | no |
| `mail_draft_reply` | write a reply as a **draft** (never sends) | no |
| `mail_send` | send a new mail or a reply | **always** |
| `mail_label` | add a Gmail label, Outlook category or IMAP folder copy | **always** |
| `mail_archive` | move out of the inbox | **always** |
| `cal_list` | events in a range (default the next 7 days) | no |
| `cal_create` | create an event and invite people | **always** |
| `cal_respond` | accept, decline or tentatively accept | **always** |

"Asks you first" uses the same Allow / Deny card as every other tool. Turns without a person watching (schedules,
the Crew working on its own) can never run these: they are refused, not queued. The tools only appear when you have a
connected account with that ability; every tool takes an optional `account` (email address) when you have several.

## Watching

Per account: **Watch for new mail and upcoming events**, then **Watch settings**:

- **What counts:** only important mail (default), every new mail, or nothing (tools only).
- **VIP senders:** addresses or `@domain` that always count.
- **Keywords:** words in the subject or preview that make mail important.
- Newsletters and mailing lists (a `List-Unsubscribe` header or `Precedence: bulk`) never count unless the sender is a VIP.
  With no VIPs and no keywords, every new mail counts.
- **Check every** N minutes (default 5) and **warn before events** (default 30 minutes, 0 = off).
- At most 12 alerts per account per hour (excess is skipped and shown in the check result).

The first check only remembers what is already there, so connecting a full inbox does not flood you. Each item fires
once (deduplicated by Message-ID and by event id + start time). On errors the account backs off (doubling, up to an
hour) and shows the error; Google and Microsoft accounts whose sign-in expired show **Reconnect needed**.

Where alerts go: to the **Crew** when it is installed (a crew member picks the event up), otherwise into an **Inbox**
chat plus a notification on your devices.

## Notifications on your phone and computer

**Settings > Connections > Notifications on this device > Turn on notifications.** Works in Chrome, Edge, Firefox
and Safari. On iPhone and iPad, first add Teknik to the Home Screen (Share > Add to Home Screen) and open it from there;
iOS only allows notifications for installed web apps.

Core signs pushes with VAPID keys it creates in `.env` on first start (`TEKNIK_VAPID_PUBLIC`, `TEKNIK_VAPID_PRIVATE`).
Keep them: replacing them means every device has to turn notifications on again. Optional `TEKNIK_VAPID_SUBJECT`
(a `mailto:` or https URL) is sent to the push services; it defaults to your Core's address.

## One-time setup: Google

1. Open https://console.cloud.google.com and create a project (or pick one).
2. **APIs & Services > Library:** enable the **Gmail API** and the **Google Calendar API**.
3. **APIs & Services > OAuth consent screen:** User type **External**; add your own email as a **test user**
   (Testing mode is fine for personal use and needs no Google review); add the scopes `gmail.modify` and `calendar.events`.
4. **APIs & Services > Credentials > Create credentials > OAuth client ID > Web application.**
5. **Authorized redirect URI:** `https://<your core address>/api/connectors/oauth/google/callback`
   (for example `https://core.example.com/api/connectors/oauth/google/callback`). It is the address you open Teknik at;
   set `TEKNIK_PUBLIC_URL` if Core sits behind a proxy that doesn't pass `X-Forwarded-Host`.
6. Put the client ID and secret into the server `.env`:
   ```
   GOOGLE_CLIENT_ID=....apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=...
   ```
   and restart Teknik Core (`sudo systemctl restart teknik-ai`, or `docker compose up -d` for a Docker install).

Notes: Teknik asks for `gmail.modify` (read, label, archive, drafts, and sending through the approved tool) and
`calendar.events`, plus `openid email` to learn the address. In Testing mode Google expires the sign-in after 7 days;
publish the app (still unverified for personal use) to avoid weekly reconnects.

## One-time setup: Microsoft 365 / Outlook

1. Open https://entra.microsoft.com > **Applications > App registrations > New registration**.
2. Supported account types: **Accounts in any organizational directory and personal Microsoft accounts**.
3. Redirect URI: platform **Web**, `https://<your core address>/api/connectors/oauth/microsoft/callback`
   (for example `https://core.example.com/api/connectors/oauth/microsoft/callback`).
4. **Certificates & secrets > New client secret**; copy the value (not the id).
5. **API permissions > Microsoft Graph > Delegated:** `offline_access`, `openid`, `email`, `User.Read`,
   `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadWrite`.
6. Put them into `.env`:
   ```
   MS_CLIENT_ID=<Application (client) ID>
   MS_CLIENT_SECRET=<secret value>
   ```
   (optional `MS_TENANT=<tenant id>` to allow only your organization; default `common`) and restart Teknik Core.

Until these variables exist the app shows these steps instead of a sign-in button.

## For developers

- Code: `core/connectors/` (`imap.js`, `smtp.js`, `mime.js`, `caldav.js`, `google.js`, `microsoft.js`, `oauth.js`,
  `index.js` accounts, `tools.js`, `watchers.js`), `core/push.js`, API in `core/api/connectors.js` and `core/api/push.js`,
  app tab in `app/js/connections.js`, schema in `migrations/008_connectors_push.sql`.
- The Crew hook: `core/crew` exporting `trigger(userId, memberId, {type, title, summary, data})`; types `mail.new`
  and `event.soon`. `memberId` is the account's `watch.crew_member_id` (or null).
- `notify(userId, {title, body, url, tag})` from `core/push.js` sends to every device of a user (in-app URLs only).
- Tests: `test/connectors-imap.test.js` (real IMAP/SMTP over TLS and CalDAV fakes in `test/connectors-fakes.js`),
  `test/connectors-cloud.test.js` (mock Google + Microsoft, PKCE, refresh, approvals through the agent loop),
  `test/connectors-push.test.js` (decrypts the payload like a browser and verifies VAPID). Database `teknik_ai_test_conn`.
