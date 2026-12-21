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

## B2. The extension drives the owner's own browser

- The extension connects to Core as a browser endpoint (a node token scoped to `browser`, paired from Settings > Computers like a computer) and appears as "Chrome on <computer>" / "Firefox on <computer>".
- Chrome: `chrome.debugger` (CDP) for snapshot, click, type, screenshots. Firefox: content scripts + `tabs.captureVisibleTab` (no debugger API).
- Per-site permission through `optional_host_permissions`; the AI works only in a "Teknik" tab group (Chrome) or tabs it opened, marked with a badge and an in-page bar with Stop.
- Never reads other tabs unless the owner shares them.

## B3. Desktop computer use

- Engine tools `computer_screenshot`, `computer_click(x, y, button?)`, `computer_type(text)`, `computer_key(keys)`, `computer_scroll(x, y, dy)`, `computer_move(x, y)`.
- Off by default, turned on per computer in Settings > Computers with a clear warning; while active, a visible indicator and a stop hotkey on the computer.
- Windows: a small PowerShell/C# helper (SendInput, screen capture). macOS: needs Accessibility and Screen Recording permission (explain and deep-link); `screencapture` + CGEvent via a small Swift helper built in CI. Linux: X11 via `xdotool` + `import`/`grim`; Wayland: say what is not possible (portals ask every time).
- Needs a model that can see images; the app says so when the chosen model cannot.

## B4. Extension upgrades

- Keyboard shortcut for a quick ask (`commands` API), editable in the browser's shortcut settings.
- Ask across open tabs (pick tabs; their text goes in as context).
- Connect straight to Teknik Core on this computer (127.0.0.1, paired by code), not only to a server.
- "Open in Teknik": carry the page and the side-panel chat into a full chat in the app.

## Work packages and owners

| WP | Branch | Scope |
|---|---|---|
| B0 + B1, then B3 | `wp/browser-hands-on` | `core/tools.js` browser and computer DEFS + routing, `node/` engine side, app approval cards and screenshots, docs, tests |
| B4, then B2 | `wp/extension-v3` | `extension/`, a `core/browser-endpoint.js` module for the extension endpoint (the only core file it owns; a one-line hook into routing), docs, tests |

B2 uses the B0 contract as written here; the two branches meet in review. Done when: a Hands-on chat can open a JavaScript site on a linked computer, search it, fill a form with approval and show screenshots; the same chat set to "your browser" does it in the owner's Chrome and Firefox with the stop bar; computer use clicks a button in a desktop app on Windows, macOS and Linux X11 (CI or VM where possible); the extension's shortcut, tabs and local Core work in Chrome and Firefox.
