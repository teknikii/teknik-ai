# Phone link: a phone reaches a computer with no address typing (Phase 19)

Dated 2026-12-21. Owner: linking the phone to the computer is "horrible, nobody knows what to do" and "asking for url
is stupid". Done means a fresh phone reaches a fresh computer with one scan and no typing, on the same Wi-Fi and from
mobile data.

## 1. Today

Read from the code (`packages/core-runtime/main.js`, `app/js/here.js`, `node/engine/remote.js`, `app/js/connect.js`,
`app/js/setup-sheet.js`):

1. On the computer, This computer > Connections: tick "Allow devices on my network" (Core restarts on 0.0.0.0),
   type a password for other devices, read the address `http://192.168.x.y:47320` off the screen.
2. On the phone, first-run sheet > "On another computer that runs Teknik Core": type that address. The app checks
   `/health`, saves it in `teknik.coreUrl` and navigates the whole WebView to the Core. Then type the password.
3. Away from home: the card "Away from home" lists a VPN, a tunnel, a reverse proxy or a server Core, and asks for
   "your address from outside". Nothing works from mobile data unless the owner set one of those up.

Every step asks the person to type or copy something, and the LAN step sends the password and every chat in plain
http across the Wi-Fi.

## 2. The new flow

**On the computer.** Settings > Computers (and This computer's home page) has "Use Teknik on your phone". It opens
a sheet with a QR code. The code holds a one-time pairing secret (128 bits, single use, 10 minutes), the computer's
public key, its name, its addresses on this network and, when one is chosen, the relay address and this computer's
relay id. Below the code: "Waiting for your phone", the phones already linked (with Unlink), and one choice, "Reach
it away from home", with the relays offered as equal choices (none preselected; the Teknik Cloud server the owner
already backs up to is offered first when there is one).

**On the phone.** First run (and Settings > Computers > Add) leads with "Link to your computer":
- **Scan the code**: the camera opens in the app (`getUserMedia` + `BarcodeDetector`). Where the WebView has no
  `BarcodeDetector`, the sheet says to point the phone's own camera app at the code: the QR is a `teknik://link?...`
  link (an `https://<relay>/link#...` link when a relay is set, which offers "Open in Teknik"), and the Android app
  opens it directly (intent filter). Pasting the link also works.
- **Sign in instead**: sign in to the Teknik Cloud account the computer backs up to. The computers that account
  knows are listed; tap one, the same six-digit code shows on both screens and the computer asks "Allow".
- **Advanced** (closed by default): type an address, the old way.

Once linked the phone opens straight into the computer's chats. Every later start tries the computer's network
addresses first and the relay second, without asking.

## 3. Protocol

Shared code: `packages/phone-link` (browser and Node, WebCrypto only), copied to `app/js/phone-link.js`.

Keys: P-256 ECDH. The computer keeps one static key pair C (stored encrypted with `TEKNIK_SECRET_KEY`). Each phone
makes a static pair P when it links and keeps it in the app's storage.

- **Claim (QR)**: the phone makes an ephemeral pair E and sends `{t:'claim', e:E.pub, x:AES-GCM(k1, {p:P.pub, name})}`
  with `k1 = HKDF(ECDH(E, C) || S)`. Only someone who scanned the code (has S) and who talks to the real computer (C)
  can make or read it. The computer tries its live offers, marks the one that opens as used, and stores the phone.
- **Ask (sign in)**: as claim, without S. The computer holds it until the owner taps Allow. Both screens show
  `code = first 6 digits of SHA-256(C.pub || P.pub || E.pub)`.
- **Hello (every later connection)**: `{t:'hello', e:E.pub, x:AES-GCM(HKDF(ECDH(E, C)), {d:device_id})}`.
- **Session**: the computer answers with its own ephemeral F. Keys = `HKDF(ECDH(E, F) || ECDH(P, C))`, one per
  direction: forward secrecy from E and F, mutual authentication from the static pair. Frames are AES-256-GCM with a
  counter nonce and a replay window.
- Inside the session the phone sends HTTP requests (`method`, `path`, `headers`, body in chunks) and gets the status,
  headers and the body as a stream, so chat streaming (SSE) works unchanged. On the computer the gateway replays
  each request on Core at 127.0.0.1 with the API key it made for that phone. The key never leaves the computer.

Transport: one small mailbox API, the same on the relay and on the computer's own network listener:
`POST /v1/relay/<id>/up {ch, m}` (phone to computer), `GET /v1/relay/<id>/down?ch=` (SSE, computer to phone),
and for the computer only `GET /v1/relay/<id>/listen` and `POST /v1/relay/<id>/send` with a bearer token whose
SHA-256 is the id (no accounts, no state: a relay restart loses nothing). `m` is always ciphertext.

## 4. Where the relay lives, and why

In the Teknik Cloud server (`packages/phone-link/relay.cjs`, mounted by `cloud/server.js` at `/v1/relay`; turn it
off with `CLOUD_RELAY=off`), not Core:
- It must be reachable from mobile data, so it runs on a public host. A desktop Core is behind home NAT; the Cloud
  server is already the small public, self-hostable, end-to-end encrypted service in this repo, with deploy files
  and `docker compose --profile cloud`.
- It keeps no state and needs no database, so it adds nothing to backups or quotas.
- The same mailbox code runs inside Core for the network listener, so the phone has one transport.

Default (owner, 2026-12-21: "Preselect Teknik Cloud"): Teknik Cloud is preselected, so linking from mobile data
needs no choices. This is the one recorded exception in `test/no-hosted-defaults.test.js`
(`packages/phone-link/default-relay.cjs`); everything else stays neutral. The picker lists the default first, then
the other servers in `app/js/cloud-servers.js`, any address, and "Only on the same Wi-Fi". Self-hosters set
`TEKNIK_LINK_RELAY` to their own relay or `off`.

## 5. Threat model

| Threat | Answer |
|---|---|
| Relay operator reads chats or the key | Relay sees ids, channel ids, sizes, timing and IPs only. Every `m` is AES-GCM ciphertext; the API key stays on the computer. Test: relay log has no plaintext |
| Someone photographs the QR | Single use, 10 minutes, only while the sheet is open; the computer lists the new phone with Unlink. Same as any pairing code |
| Replay of a claim or hello | Claims are single use. A replayed hello gets a fresh F; without E's private half no session key |
| Man in the middle on Wi-Fi or relay | Needs C's private key (claim, hello) or S; the phone learns C.pub from the QR or the encrypted Cloud item |
| Sign-in flow abused to add a phone | The owner must tap Allow on the computer, after comparing the six-digit code |
| Network listener on 0.0.0.0 | Serves only the mailbox API, nothing in plain text; past 60 failed first frames a minute it stops answering |
| Lost phone | Unlink on the computer revokes its key at once (open streams close) |
| Junk to fill the relay | Message, mailbox and per-id byte limits; per-address request limits; channels expire |

| Stolen app storage on the phone | The private key is in the Android Keystore (wrapped) or the iOS Keychain; browsers and desktops keep it in app storage and Settings says so |

Not covered: a phone that is already compromised; traffic analysis on the relay.

## 6. Left for a real device

The camera and `BarcodeDetector` in the Android WebView, the `teknik://` intent filter, Windows' firewall prompt for
the network listener, iPhone (WKWebView has no `BarcodeDetector`: the camera app path).

Round 2 (owner answers, 2026-12-21), also for a real phone: the Android Keystore vault in `MainActivity.kt` and the
iOS Keychain commands (`src/vault.rs`) compile only in CI; pictures and the Code view over the link in the Android
and iOS app (contracts 46.6 to 46.8).
