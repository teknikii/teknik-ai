# Browser and computer control (Phase 18)

Owner 2026-12-21: build all four now, in parallel with the Code view workspace. No store listings (Chrome, Firefox and Edge stay zip / xpi downloads).

Today Hands-on has `pc_shell`, `pc_read_file`, `pc_write_file`, `pc_list_dir` on the owner's computer (`node/teknik-engine.js`, routed by `core/tools.js` through `core/nodes.js`), plus `web_search` and `fetch_url` (plain text, no JavaScript, no logins). The extension (`extension/`, Chrome + Firefox from one source, v0.2.0) only reads: ask about the page, a selection or a screenshot.

## B0. One browser tool contract (shared by B1 and B2)

Tool names (OpenAI tool schema in `core/tools.js` DEFS):

| Tool | Args | Returns |
|---|---|---|
| `browser_open` | `url`, `new_tab?` | title, url, snapshot |
| `browser_snapshot` | | the page as an accessibility-tree text with short refs (`e12`), capped in size |
| `browser_click` | `ref` | snapshot after |
| `browser_type` | `ref`, `text`, `submit?` | snapshot after |
| `browser_select` | `ref`, `value` | snapshot after |
| `browser_scroll` | `direction`, `ref?` | snapshot after |
| `browser_back` | | snapshot after |
| `browser_screenshot` | `full_page?` | image (shown in the chat) |
| `browser_tabs` | `action: list|switch|close`, `index?` | tab list |

`where` for a turn: `computer` (B1, the AI's own browser on a linked computer) or `your-browser` (B2, the owner's real browser through the extension). The chat picks one; the model sees the same tools either way.

Safety, both targets:
- Page content is untrusted data: wrapped as such in tool results, never followed as instructions; a page asking for credentials, payments or approvals is reported to the owner, not acted on.
- Approvals: going to a new site and any `type`/`select`/`click` on a control that submits, sends, buys, posts, deletes or changes settings asks the owner (same approval cards, phone included), unless the owner allowed that site. Typing a password or card number always asks, and the AI never invents one.
- A visible stop: Stop in the chat, and in B2 a stop button on the page. Stopping ends the turn's browser actions at once.
- Every action is in the audit log (Settings > Activity).

## B1. Hands-on browser on a linked computer

- The engine on the computer runs Chromium through `playwright-core`, in its own profile under the Teknik workspace (no owner logins, cookies kept per computer, a "Clear browser data" button).
- Browser binary: the system's Chrome or Edge when present (`channel`), else a pinned Chromium headless shell downloaded on first use with a sha256 check (same style as llama.cpp in `packages/core-runtime/engine/releases.js`). Asks before downloading (owner rule: installers ask).
- Headless by default; screenshots after actions stream to the chat so the owner can watch. A "Show window" option on desktops.
- The engine advertises the `browser_*` tools in its capabilities; `core/tools.js` routes them like `pc_*`.
- Sandbox: the browser runs under the same sandbox policy as `pc_shell` where possible; network goes through the computer's normal network (no Core proxy).

### B0 + B1 status (2026-12-21, branch `wp/browser-hands-on`): built, tested against a real Chromium on Linux

- B0 lives in `core/browser.js` (tool schemas, approval rules, untrusted wrapping, snapshot cap of 24,000 characters,
  per-chat page state) and `core/tools.js` (`approvalFor`, `routeBrowser`, `runHands`). The chat's target is
  `conversations.meta.browser` (`computer`, the default, or `your-browser`), picked in the Hands-on banner.
- `your-browser` goes to `core/browser-endpoint.js` (B2) through a guarded `require`: `execute(tool, args, {userId,
  convId, conv, signal, emit})`. That module asks the owner itself, so Core does not gate `browser_*` for that target
  (one approval, not two); approvals for the computer target stay in Core. With no endpoint module the tools are
  not offered for that target. The picker and Settings > Computers list paired browsers from `GET /api/browser/endpoints`.
- Approvals carry a reason ("Teknik wants to go to a new site, shop.example"). "Always allow here" adds the site to
  `settings.browser_sites` (shared with B2). Password fields, card fields and anything that looks like a card number
  offer only Allow once or Refuse, and the app hides typed text everywhere (summary, Input block, approval card).
- B1 in `node/engine/browser.js`: playwright-core, profile `<workspace>/.teknik-browser/profile`, system Chrome or
  Edge by `channel`, else a distro Chromium, else a pinned Chrome for Testing headless shell 149.0.7827.55 (sha256
  per platform; linux-arm64 from the Playwright CDN). When playwright-core is missing it is fetched from npm with
  its sha512. Nothing downloads until the owner presses Download in Settings > Computers (or approves the step in
  chat). Snapshots are `ariaSnapshot({mode: 'ai'})` with `[ref=eN]` refs. Screenshots: the one the AI asks for goes
  to the model and the chat; small previews after actions are for the owner only. Headless by default, "Show
  window" when the computer has a desktop. Clear browser data deletes the profile.
- Stop: Core sends `tool_cancel` to the engine, which closes the action at once. Audit: `browser.action` and
  `computer.action` with the tool, site, ref and text length, never the text.
- Not verified here: the headless shell download end to end (the checksum code is tested with a local server),
  Chrome or Edge through `channel` on Windows and macOS, and the bubblewrap wrapper (bwrap is not installed on the
  test host).

## B2. The extension drives the owner's own browser

- The extension connects to Core as a browser endpoint (a node token scoped to `browser`, paired from Settings > Computers like a computer) and appears as "Chrome on <computer>" / "Firefox on <computer>".
- Chrome: `chrome.debugger` (CDP) for snapshot, click, type, screenshots. Firefox: content scripts + `tabs.captureVisibleTab` (no debugger API).
- Per-site permission through `optional_host_permissions`; the AI works only in a "Teknik" tab group (Chrome) or tabs it opened, marked with a badge and an in-page bar with Stop.
- Never reads other tabs unless the owner shares them.

### B2 status (2026-12-21, branch `wp/extension-v3`): built, tested in Chromium, Firefox only by static checks and unit tests

- Core: `core/browser-endpoint.js`, one line in `core/server.js`. Wire is SSE down + POST up (contracts section 43):
  `nodes.attach` only upgrades `/node/connect`, and a browser cannot put a bearer token on a WebSocket.
- Token: a `node_tokens` row whose secret starts with `tb_`, made by `POST /api/browser/pair` from the same 8-character
  code as a computer (Settings > Computers > Make a pairing code). `auth.checkNodeToken` only takes `tn_`, so a browser
  token can never join as a computer, and it opens no other API. Revoking it (or `DELETE /api/browser/endpoints/:id`,
  or Unpair in the extension) disconnects at once.
- B0 entry point for the routing in `core/tools.js` (target `your-browser`):
  `require('./browser-endpoint').execute(tool, args, ctx)` returns `{ok, result, file?}` and never throws.
  `ctx = {userId, convId?, conv?, signal?, emit?, approve?, browser?}`. Also `available(userId)`, `list({userId})`,
  `stop({userId})`. The endpoint does its own fine-grained approvals (it knows the element and the site), so the
  routing should not also put `browser_*` in `NEEDS_APPROVAL` for this target, or the owner is asked twice. With
  `ctx.approve` it asks through that; else, with `ctx.convId`, it emits `approval_required` through `ctx.emit` and waits
  with `agent.waitApproval` (so the card, the approvals inbox and the phone work as for `pc_*`); with neither it refuses.
- Approvals: going to a site not visited in this chat, following a link to another site, a control whose name or type
  says it submits, sends, buys, posts, deletes or changes settings, typing with `submit`, all ask unless the owner
  allowed the site (`PUT /api/browser/sites`). A password, one-time code or card field, or text that looks like a card
  number, always asks, and the card shows "(hidden, N characters)" instead of the text.
- Page content comes back between random markers as untrusted data, with a note when the page asks for passwords or
  payment details. Stop (the page bar, Chrome's own Cancel on its debugging bar, or the chat's Stop through the turn's
  signal) ends the action in flight and refuses the rest of that turn. Audit actions: `browser.pair`, `browser.action`
  (`decision` ran, approved, denied, failed, stopped; typed text never, only its length), `browser.stop`,
  `browser.sites`, `browser.unpair`.
- Extension 0.3.0: `lib/endpoint.js` (connection, Teknik tabs, site checks, badge, page bar), `lib/driver-cdp.js`
  (Chrome, `chrome.debugger`), `lib/driver-page.js` + `lib/page-tools.js` (Firefox, content scripts and
  `tabs.captureVisibleTab`, or `browser.tabs.captureTab` for a whole page), `lib/browser-setup.js` (pairing card).
  Teknik tabs are the "Teknik" tab group (Chrome), tabs it opened, and tabs the owner shared from the side panel.
- Firefox limits: clicks are DOM clicks (a few sites ignore them), and screenshots need access to every site.
- Not done here: the app's "your browser" choice in the chat and Settings > Computers listing browsers (they come from
  `GET /api/browser/endpoints`), which belong to the B0/B1 branch.

### Owner test fixes (2026-12-22, branch `wp/browser-ux`, after testing v0.10.4 on CachyOS KDE with Firefox)

- Pairing: the extension finds the desktop app's Core on 127.0.0.1 by itself, signs in as "Firefox extension" or
  "Chrome extension", and the app asks "Firefox wants to connect" with the same code (sheet plus Waiting for you).
  The same Allow pairs the browser with the extension's key (`POST /api/browser/pair` with `tk_`). No password page:
  `/link` on such a Core says to approve in the app. Contracts sections 25 and 43, security 5d.
- Side panel chats drive the browser they live in (`meta.browser_endpoint`), in chat mode too, with the permission
  mode. Allow on a new site also asks the browser for that site. Not paired: one line in the panel.
- The AI's own browser shows a window by default on the computer the owner sits at (`browser-window` auto, the
  desktop app's own Core); hidden elsewhere and without a display. A window needs the full Chromium build, which the
  engine downloads (pinned, checksummed) when asked.
- Hands-on strip: "Works on" and "Browser: Its own / Yours", with the full meaning on hover and a short warning when
  "Yours" cannot work yet. Model failures say "The model on <computer> stopped while loading." with a Logs button.
- Extension 0.4.0. Still to check on a real desktop: the window on KDE Wayland and X11, the full Chromium download, the
  Firefox sidebar's site permission prompt after Allow, and the sheet in the Tauri app.

## B3. Desktop computer use

- Engine tools `computer_screenshot`, `computer_click(x, y, button?)`, `computer_type(text)`, `computer_key(keys)`, `computer_scroll(x, y, dy)`, `computer_move(x, y)`.
- Off by default, turned on per computer in Settings > Computers with a clear warning; while active, a visible indicator and a stop hotkey on the computer.
- Windows: a small PowerShell/C# helper (SendInput, screen capture). macOS: needs Accessibility and Screen Recording permission (explain and deep-link); `screencapture` + CGEvent via a small Swift helper built in CI. Linux: X11 via `xdotool` + `import`/`grim`; Wayland: say what is not possible (portals ask every time).
- Needs a model that can see images; the app says so when the chosen model cannot.

### B3 status (2026-12-21, branch `wp/browser-hands-on`): built; Linux X11 verified under Xvfb, Windows and macOS not run

- `node/engine/computer-use.js`. Off by default: `teknik-core settings set computer-use on` at the computer turns it
  on, Settings > Computers shows the warning and can only turn it off. The engine only lists `computer_*` tools when
  it is on and the platform check passes.
- While it acts: an indicator on the screen, "Controlling <computer>" in the app, a stop hotkey
  (Ctrl+Alt+Shift+Esc, macOS Control+Option+Shift+Esc), the top-left screen corner, and Stop in the chat. After a stop,
  actions are refused for 5 seconds. The AI can never press the stop combination.
- Linux X11: xdotool, ImageMagick `import` or scrot, `xinput test-xi2` for the hotkey, `notify-send` for the indicator.
  The test drives a real Xvfb screen (screenshot, scaled mouse move, key). The hotkey was not run here (no xinput).
- Wayland: explained as unavailable (input injection is blocked, screen capture asks every time).
- macOS: JavaScript for Automation (CoreGraphics events) with `screencapture` and `sips`; permission check with
  System Settings links. We chose no Swift helper: an unsigned helper would need its own Accessibility and Screen
  Recording grants and a notarized build we cannot do in CI yet. Not run on a Mac.
- Windows: one PowerShell process with a C# `Add-Type` helper (SendInput, screen capture, RegisterHotKey, a topmost
  bar). Not run on Windows.
- 2026-12-21, branch `wp/computer-use-setup`: no terminal needed. This computer > Desktop control turns it on at
  the computer: Linux installs xdotool, ImageMagick and xinput through pkexec (apt-get, dnf, pacman, zypper) and
  shows the command if the password prompt is cancelled or pkexec is missing; Wayland is explained (pick Xorg at
  login); macOS opens the Accessibility and Screen Recording panes and re-checks on focus; Windows is just the switch.
  Tested with an injected runner (argv per distro, cancel, no pkexec, Wayland, remote turn-on refused) and the card in
  Chromium; the real pkexec, System Settings and Windows were not run.
- A model that cannot read images: Core notices the upstream error, retries without the image and tells the owner
  "<model> cannot see images ... pick a model that reads images".

## B4. Extension upgrades

- Keyboard shortcut for a quick ask (`commands` API), editable in the browser's shortcut settings.
- Ask across open tabs (pick tabs; their text goes in as context).
- Connect straight to Teknik Core on this computer (127.0.0.1, paired by code), not only to a server.
- "Open in Teknik": carry the page and the side-panel chat into a full chat in the app.

### B4 status (2026-12-21, branch `wp/extension-v3`): built and tested in Chromium

- Quick ask: `commands` entry `quick-ask`, Alt+Shift+K by default, changeable in the browser's shortcut settings.
  It opens `quickask.html` for the tab you are on (the shortcut grants activeTab), streams the answer, and has
  Open in Teknik. A headless browser cannot press a browser shortcut, so the test checks the registration and calls
  the same handler.
- Ask across tabs: the tabs button in the side panel lists this window's web pages; the chosen ones go in one
  `[Page context]` block ("Title: N tabs"), each tab capped at 8000 characters.
- Teknik Core on this computer: "On this computer" in the Core setup looks on 127.0.0.1 (port 47320 for the desktop
  app's Core, then 3420) and signs in by the same approval code as any Core.
- Open in Teknik: chats from the extension already live in Core (`source: chrome`), so it opens `<Core>/c/<id>`;
  before the first message it sends the page first. Hidden with "Just chat" (nothing to open).

## Work packages and owners

| WP | Branch | Scope |
|---|---|---|
| B0 + B1, then B3 | `wp/browser-hands-on` | `core/tools.js` browser and computer DEFS + routing, `node/` engine side, app approval cards and screenshots, docs, tests |
| B4, then B2 (both built 2026-12-21) | `wp/extension-v3` | `extension/`, a `core/browser-endpoint.js` module for the extension endpoint (the only core file it owns; a one-line hook into routing), docs, tests |

B2 uses the B0 contract as written here; the two branches meet in review. Done when: a Hands-on chat can open a JavaScript site on a linked computer, search it, fill a form with approval and show screenshots; the same chat set to "your browser" does it in the owner's Chrome and Firefox with the stop bar; computer use clicks a button in a desktop app on Windows, macOS and Linux X11 (CI or VM where possible); the extension's shortcut, tabs and local Core work in Chrome and Firefox.
