# Teknik desktop: one app, redesigned

Status: approved by the owner on 2026-12-21 ("your mockup is glorious"). The clickable mockup is docs/design/one-app-mockup.html. Built in phases RD1 (shell, tokens, menu, palette, sidebar), RD2 (one Settings, Computers and models, first-run sheet) and RD3 (project = folder, editor pane beside the project conversation, one approval list). Since this plan was written, WP-U1 (one window), WP-U2b (native OS features), WP-U3 (OpenCode coding agent in Code) and WP-U4 (ssh askpass and key setup) landed, so those items here are done.

Mockup: `index.html` in this folder (open it, use the dark bar at the bottom right to switch screen, OS, light or dark, and accent; `?clean=1` hides that bar). Screenshots: `shots/<screen>-<os>-<light|dark>.png`. Source before the stand-in font is inlined: `src.html` (`python3 build.py` builds `index.html`, `node shoot.cjs` takes the screenshots).

The owner's words this design answers: "blend them into a perfect one app program that does it all, not a window launcher", "menu hell", "fragmented", "I expected something more native", and the Code complaints (SSH never asked for a password or a key, the AI only told them what to type instead of doing it, it rewrote earlier code).

---

## 1. Audit of what ships today

Read from `app/`, `desktop/code/`, `desktop/computer/`, `desktop/connect/` and `desktop/src-tauri/src/`.

### Places a person can end up

| Surface | Where it lives | What it is |
|---|---|---|
| Start page | `desktop/connect/connect.html` | A centered website card, three choices. Replaces the whole app whenever you pick Teknik > Change server. |
| Login / "Use your own AI" setup | `app/index.html` `#login`, `#setup` | Two more centered cards, a second first-run inside the first one. |
| Main window | `app/index.html` `#shell` | Chat. Sidebar stacks 7 separate navs: Live, Computers, Crew, Images, Code, Projects, Conversations, plus a status pill. |
| Settings dialog | `app/index.html` `#settings`, `app/js/settings.js` | A modal with **16 tabs** (General, Providers, Permissions, Computers, Tools, Connections, Memory, Schedules, API keys, Security, Activity, Your data, Sync and backup, Backups, Install, Account). |
| This computer window | `desktop/computer/*`, opened by `core_here::open_computer_or_offer` | A **second window** with its own look (`ui.css`, own tokens) and **8 pages** (Home, Models, Memory, Context, Connections, Logs, Health, Settings) plus a first-run wizard of 5 steps. |
| Code window | `desktop/code/*`, `src-tauri/src/code/mod.rs open_window` | **One more window per folder**, titled "Teknik Code", own title bar, own command palette, own settings overlay (AI, Editor, Language servers, Updates), own welcome screen. |
| Live sessions | `app/js/live.js` | OpenCode terminal sessions, a separate page with its own permission prompt. |
| Coding session on a computer | `app/js/computer-files.js` | "Start a coding session here" starts OpenCode, shown as yet another kind of thing. |
| Native menu | `src-tauri/src/lib.rs` | Teknik (Change server, This computer, Reload, Check for updates, auto updates, Quit), File (Open folder, which opens a new window), Edit. No View, Window or Help. "Reload" is a browser idea. |
| Tray | `core_here/tray.rs` | Only exists while Core runs here. |

### Duplicated or buried controls

| Thing | Where it appears today |
|---|---|
| Updates | Teknik menu (2 items), This computer > Settings > Updates, Code settings > Updates, chat Settings > Computers > Teknik Core card. **4 places.** |
| Model download and Hugging Face search | This computer > Models (`computer/ui.js pageModels`) and chat Settings > Computers > a computer > Add or replace (`app/js/engines.js`). **Two separate implementations.** |
| Which model to use | Top bar picker, Settings > General "Default model", Settings > Providers, Code settings > AI, This computer > Models roles. **5 places.** |
| Provider and API key setup | connect.html "Just chat" then `#setup`, Settings > Providers, Code settings > AI (its own provider form). **3 forms.** |
| Using a Core from Code | Code settings needs a `tk_` key you first create in the chat app under Settings > API keys, in another window. |
| Memory | Settings > Memory and This computer > Memory. |
| "Connections" | Means email and calendar in Settings, and phone and Core link in This computer. Same word, two meanings. |
| Pairing a computer | Settings > Install > Pair a computer, This computer > Connections, connect.html "Use this computer's GPU for another Core". |
| Hugging Face token | This computer > Models (folded away) and This computer > Settings. |
| Hands-on computer | The banner's select, and Settings > General "Default computer for Hands-on". |
| Command palette | Only inside Code windows. |
| Theme | Code has a theme setting; chat follows the OS only; This computer and connect.html each define their own colours. Four stylesheets define tokens separately, and the accent is `#4fc3ad`/`#1b9a83`, not the brand teal `#13806d`. |

### Three agents, three approval UIs

1. Chat Hands-on runs Core tools on a computer (`app/js/render.js requireApproval`, Allow or Deny).
2. The Code AI panel (`desktop/code/src/ai.js`, `project-ai.js`) has Ask, Edit file and Project modes. Project mode gets **read-only tools** (list, read, search) and returns proposals. It cannot run a command or use a terminal. This is why the owner saw it "just instruct me how to do what I asked".
3. OpenCode sessions (`computer-files.js`, `live.js`) have their own permission prompt.

### SSH

`src-tauri/src/remote/ssh.rs` runs every ssh call with `-o BatchMode=yes`. The comment says why: "the app cannot show a password or host key prompt, so ssh fails". So a server that wants a password, or a first-time host key, fails, and nothing offers to install your public key. That is exactly the owner's report.

### Clicks for common tasks today

| Task | Today |
|---|---|
| Add a model | Teknik menu > This computer... (new window) > Models > scroll past two grids > Download: **4 clicks, a window switch and a scroll**. Or Settings > Computers > computer > Add or replace > search > pick a file > Download: **7**. |
| Connect a Core | Teknik > Change server... (the app is replaced by connect.html) > Connect to a Teknik Core > type address > Connect > password > Sign in: **5 clicks, 2 fields, and you lose what you were doing**. |
| Open a project | Sidebar Code > folder dialog > pick: **2 to 3**, then a different-looking window opens. Over SSH: only works if keys and host are already set up outside Teknik. |
| Set up AI for Code | AI panel Set up AI > Own or Core > provider or new (preset, address, key, Load models, model) > Save: **3 to 8**. Core mode: **+5 and a window switch** to make a `tk_` key. |
| Approve an action | 1 click inline, in that chat only. The OS notification has no buttons. No list of everything waiting. |
| Start Hands-on on a computer | Hands-on switch > computer select > pick: **3**. |

### Top 10 problems

1. Three apps in a trench coat: chat, This computer and Code are separate windows with separate looks, menus and settings, joined by navigation hacks (`__native/*` addresses).
2. Three agents with three approval UIs, and the coding one cannot act (read-only tools, proposals only).
3. Code and chat do not know about each other: a file the chat mentions does not open, a Code chat is not in the chat history except as a "Code" badge, the editor's selection cannot go to a chat.
4. 16 settings tabs, 8 This computer pages and a Code settings overlay: about 28 settings screens, several holding the same control (updates in 4 places, model choice in 5, provider forms in 3).
5. Setting up AI for Code is a separate, harder step even though it shares the provider list, and Core mode needs a key from another window.
6. First run and Change server are a website: centered cards on a blank page that replace the app.
7. SSH projects fail silently on password or first-time host key, and never offer to install a key.
8. Not native: no custom title bar, no system font or accent, no translucent sidebar, no View/Window/Help menus, "Reload" in the app menu, no right-click menus outside Code, no palette in the main window, notifications without actions, no badge, no quick-ask hotkey.
9. The sidebar is seven stacked lists, so it reads as a launcher, not a place to work. Status lives in a tiny pill.
10. Off-brand and inconsistent visuals: four token sets, the wrong teal, 69 radius declarations in `styles.css` alone, big rounded cards for everything.

---

## 2. Information architecture: one model of the product

### The objects

- **Conversation.** The only kind of work item. It has a model and, optionally, a place to work: a computer, a folder on it, or a project. Plain chat, Hands-on, coding, a live terminal session shared from `teknik code`, a Crew task: all conversations, all in one history, all searched together. The same agent runs all of them, with the same tool cards and the same approval card. In a project the coding engine (OpenCode) is the backend; the UI does not change.
- **Project.** A folder somewhere (this computer, a linked computer, or a server over SSH) plus its conversations, its files, its terminals and its notes. A chat project and a code folder are the same thing. Starting a conversation in a project gives the AI that folder.
- **Computer.** This computer is one computer in the list, next to Workshop PC, nas-01 and the VPS. Each shows its models, GPU and the folders the AI may use. Providers (OpenRouter, Ollama) sit in the same list.
- **Model.** Lives on a computer or a provider. One picker everywhere, grouped by where it runs, with "Manage models" leading to Computers and models.

### Cross-links (shown in the mockup)

- A file named in a conversation is a link; it opens in the editor beside the conversation (`project0` screen, then click "Open beside" to get `project`).
- An edit card ("src/schedule.ts +6 -1") opens the file with the change marked, with Keep and Undo. The editor's review bar names the conversation that made the change.
- Select code, press Ctrl+L: the selection is quoted into the conversation ("schedule.ts, lines 14 to 17").
- A tool card that ran a command links to the terminal tab it ran in ("AI terminal", "The AI ran this for ...").
- Right-click a file: Ask about this file, Add to the conversation, Conversations that changed it.
- A live terminal session from `teknik code --share` is a conversation in the list.
- The sidebar strip "Studio PC and 2 more" opens Computers and models; the model picker's "Manage models" goes there too.

### The window

```
+--------------------+----------------------------------------------+
| [lights / logo]    | Project / Conversation title   [where] [model]|  title bar, the sidebar runs into it
| New conversation   |                                              |
| Waiting for you  2 |  conversation            | editor (on demand) |
| Images             |                          | tabs, review bar   |
| Crew               |                          | code               |
| Projects           |                          | terminal           |
|   garden-planner   |                          |                    |
|   Home network     |  composer [place] [file] |                    |
| Conversations      |                          |                    |
|   (all kinds)      |                          |                    |
| Studio PC and 2 ...|                          |                    |
| Alex Kim       [*] |                          |                    |
+--------------------+----------------------------------------------+
```

Inside a project the sidebar's lower half shows that project's conversations and its file tree. Settings replace the sidebar list with settings groups (Back or Esc returns).

### Sidebar

New conversation (Ctrl+N), Search everything (Ctrl+K), Waiting for you (approvals and finished Crew work, one inbox), Images, Crew, Projects, Conversations, and at the foot: where your AI runs (opens Computers and models), you, Settings.

### One Settings, grouped (replaces 16 tabs, 8 pages and the Code overlay)

| Group | What moves in |
|---|---|
| General | Startup, tray, language, updates (the only place) |
| Appearance | Theme, accent (system or teal), see-through sidebar, density, fonts |
| AI and models | Providers, default model per kind of work (conversations, projects, quick ask, images), offline fallback, memory |
| Computers | Opens Computers and models: this computer, linked computers, SSH hosts, providers; models, GPU, folders, Core on or off, logs, health, tuning |
| Permissions | What runs without asking, per computer and per project |
| Tools and connections | Tools, email, calendar, schedules |
| Notifications | Which events notify, and whether they carry Allow and Deny |
| Shortcuts | Every shortcut, editable, including the quick ask hotkey |
| Editor | Font, tabs, autosave, language servers |
| Account and sign-in | Account, two-step, passkeys |
| Keys, SSH and devices | API keys, SSH keys, paired devices, activity |
| Data and backups | Export, sync, backups, the Core server address (Change server lives here as a plain field) |

### Command palette (Ctrl+K)

One list over conversations (titles and contents), projects, files in open projects and every command. Filters: All, Commands, Conversations, Files; `>` for commands only. Every menu item and setting is also a palette command.

### Native app menu

- Teknik: About, Settings (Ctrl+,), Check for updates, Hide, Quit
- File: New conversation, New conversation in this project, Open folder as a project (Ctrl+O), Open over SSH, Open recent, Close tab, Close window
- Edit: the usual, plus Find in conversation, Find in project
- View: Sidebar (Ctrl+B), Editor, Terminal (Ctrl+`), Search everything, Waiting for you, Computers and models, zoom, full screen
- Conversation: Stop, Work on computer..., Change model (Ctrl+Shift+M), Allow (Enter), Deny (Esc), Copy last answer, Export
- Go: Back, Forward, Go to file (Ctrl+P), Go to conversation
- Window, Help

On Windows and Linux this menu sits behind the menu button in the sidebar's title bar area (and Alt). Tray: Quick ask, Open Teknik, items waiting for you, Core status, pause Core, Quit.

### Native features

- Notifications with Allow once, Deny, Open (approvals), and finished work.
- Badge: dock badge on macOS, taskbar overlay on Windows, launcher count on KDE and Unity.
- Quick ask window on a global hotkey (Ctrl+Space, Option+Space, Meta+Space), with the selected text; Ctrl+Enter continues it as a conversation.
- Open in Teknik: file manager context menu and `teknik://` links; a folder opens as a project, a file opens in its project.
- Drag a folder onto the window to make it a project; drop files on a conversation to attach.
- Right-click menus on conversations, projects, files, messages, tool cards.
- Dock and jump list: recent projects and conversations.

### Clicks after

| Task | After |
|---|---|
| Add a model | Model picker > Manage models > Add a model > Download: **4**, same window. Or Ctrl+K "add model", Enter, Download: **1 click**. |
| Connect a Core | Sidebar strip > Add a computer or provider > paste address, Connect: **3 and 1 field**. Nothing you had open closes. |
| Open a project | Ctrl+O or Projects +, pick a folder: **2**, same window. Over SSH: one sheet, password once, Add key and open: **1 after typing**. |
| Set up AI for Code | **0.** Projects use the AI you set up. Change it for one conversation in the picker: 2. |
| Approve an action | **1** (Enter, the button, or Allow once on the notification). Everything waiting is under Waiting for you. |
| Start Hands-on | Place chip in the composer > computer: **2**, or Ctrl+Shift+H. A conversation in a project on a computer already works there: **0**. |

---

## 3. Design direction

- Native first: the OS font, the OS light or dark, the OS accent if you ask for it, the OS title bar controls, Mica or vibrancy on the sidebar where the OS has it, a solid themed sidebar on Linux.
- Compact: 28 to 32px rows, 13 to 14px text, no centered cards, sheets attached to the title bar for first run and Open a project.
- Brand is the logomark and the teal. The logomark always uses the brand teal (it never takes the OS accent).
- The one loud thing: the Hands-on frame. When a conversation is working on a computer, the title bar gets a solid accent chip ("Working on nas-01, Stop") and a 2px accent frame runs round the conversation, and the approval card glows the same colour. Everything else stays quiet.

## 4. Tokens

All CSS custom properties, set on `:root` by OS and theme. The Rust side reads OS values at start and on change and writes them to `document.documentElement` as `data-os`, `data-theme` and an inline `--accent` when the person picked "Match system".

### Type

| Token | Value | OS mapping |
|---|---|---|
| `--font-ui` | per OS | Windows `"Segoe UI Variable Text", "Segoe UI"`; macOS `-apple-system, BlinkMacSystemFont` (SF Pro); Linux the desktop font from the settings portal (`org.freedesktop.appearance`, or gsettings `font-name` / KDE `kdeglobals` `font`), fallback `"Noto Sans", Cantarell, system-ui` |
| `--font-mono` | `"Cascadia Code", "SF Mono", "JetBrains Mono", "DejaVu Sans Mono", ui-monospace` | Editor font setting overrides |
| `--fs-xs / sm / md / lg / xl` | 11 / 12 / 13 / 15 / 20px | `--fs-md` is 14px on Windows (Fluent body), 13px on macOS and Linux; all scale with the OS text size (WebView zoom from the OS scale factor) |
| `--lh` | 1.45 | |
| `--w-regular / medium / strong` | 400 / 500 / 600 | |

### Colour (light / dark)

| Token | Light | Dark | Notes |
|---|---|---|---|
| `--brand` | `#13806d` | `#3fb59c` | Logomark only, never the OS accent |
| `--accent` | `#13806d` | `#3fb59c` | Replaced by the OS accent when chosen: Windows `UISettings.GetColorValue(Accent)`, macOS `NSColor.controlAccentColor`, Linux portal `accent-color` (GNOME 47+, KDE) |
| `--accent-hover` | `color-mix(accent 86%, ink)` | same | Derived, so OS accents work |
| `--accent-soft` | `color-mix(accent 14%, transparent)` | same | |
| `--accent-line` | `color-mix(accent 45%, transparent)` | same | |
| `--sel` | `color-mix(accent 16%, transparent)` | same | Selected rows |
| `--on-accent` | `#ffffff` | `#05201b` | |
| `--ink` | `#0f2e2a` | `#e3eeeb` | |
| `--ink-2` | `#4f6963` | `#9db3ad` | Secondary text |
| `--ink-3` | `#7d918b` | `#6c857e` | Hints, counts |
| `--pane` | `#fbfcfc` | `#0d1f1c` | Main content |
| `--surface` | `#ffffff` | `#122824` | Inputs, lists, cards |
| `--surface-2` | `#f2f6f5` | `#16302b` | |
| `--surface-3` | `#e9efed` | `#1c3832` | Hover, tracks |
| `--line` | `#d3dedb` | `#24433d` | |
| `--line-soft` | `#e4ebe9` | `#1b3530` | |
| `--side-bg` | `rgba(233,241,238,.74)` | `rgba(7,20,18,.72)` | Over Mica (Windows 11, `window-vibrancy::apply_mica`) or vibrancy (macOS, `NSVisualEffectMaterial::Sidebar`) |
| `--side-solid` | `#edf2f0` | `#0a1917` | Linux, Windows 10, and when see-through is off |
| `--warn`, `--warn-soft` | `#9a5b06`, `#fbefd8` | `#e3ab52`, 13% | "Changes the backup repository" |
| `--danger` | `#b3372e` | `#f0857a` | |
| `--ok` | `#23855a` | `#5cc98f` | |
| `--code-bg` | `#f3f6f5` | `#0a1a17` | |
| `--syn-*` | keyword, string, function, comment, number, type | | Editor theme from the same palette |
| `--scrim` | `rgba(15,46,42,.18)` | `rgba(0,0,0,.42)` | Behind sheets |

`forced-colors: active` (Windows high contrast) drops all of these for system colours.

### Spacing, size, radius

| Token | Value |
|---|---|
| `--sp-0 ... --sp-9` | 2, 4, 6, 8, 12, 16, 20, 24, 32, 48px |
| `--row` | Windows 32, macOS 28, Linux 30px |
| `--control` | Windows 32, macOS 26, Linux 30px |
| `--titlebar` | Windows 44, macOS 48 (room for the traffic lights), Linux 46px |
| `--side-w` | 256px, resizable |
| `--chat-split` | 540px conversation width when the editor is open |
| `--r-win` | Windows 8, macOS 12, Linux 8px (from the OS where it can be read) |
| `--r-sheet` | 12px |
| `--r-pop` | Windows 8, macOS 10, Linux 6px |
| `--r-ctl` | Windows 4, macOS 6, Linux 5px |
| `--r-chip` | 5px |

### Elevation

| Token | Use |
|---|---|
| `--e-pop` | Menus, model picker, context menus, toasts (with a blurred translucent surface) |
| `--e-sheet` | Sheets, palette, quick ask |
| `--e-win` | Mockup only, other windows |

### Motion

| Token | Value | Use |
|---|---|---|
| `--dur-1` | 90ms | Hover, press |
| `--dur-2` | 160ms | Toggles, menus opening |
| `--dur-3` | 240ms | Sheets, editor sliding in beside the conversation |
| `--ease` | `cubic-bezier(.2,.7,.2,1)` | |
| `--ease-out` | `cubic-bezier(.16,1,.3,1)` | Sheets |

`prefers-reduced-motion` turns all of them off. Nothing moves on its own except the working spinner and the caret.

---

## 5. What to change, file by file

### Native shell (`desktop/src-tauri`)

- `src/lib.rs`: one window, no `connect.html` start page. Build the full app menu above (Teknik, File, Edit, View, Conversation, Go, Window, Help) with accelerators, and send menu events to the page as commands instead of navigating. Remove "Reload" and "Change server". `File > Open folder` opens a project in the main window, not `code::open_window`. Window builder: `decorations(false)` plus custom controls on Windows and Linux, `title_bar_style(Overlay)` and `hidden_title(true)` with a traffic light inset on macOS; apply Mica / vibrancy with `window-vibrancy`.
- New `src/os_theme.rs`: read accent colour, light or dark, UI font and text scale per OS, listen for changes, push them to the page.
- `src/code/mod.rs`: `open_window` and the `code-*` windows go away; keep the fs, search, git, pty and lsp commands and grant them to the main window for local projects only (capabilities). The single-instance handler with `--code <dir>` opens that project in the main window.
- `src/remote/ssh.rs`: stop forcing `BatchMode=yes` for the first connection. Use an askpass helper (`SSH_ASKPASS` pointing at Teknik) so ssh can ask for a password and host key through a Teknik sheet; offer "Add my key" (copy `~/.ssh/id_ed25519.pub` or make one, then append to `authorized_keys`) and then keep BatchMode for later runs.
- `src/core_here/mod.rs`, `tray.rs`: the "This computer" window and menu item go; Core here is a row in Computers and models. The tray always exists (quick ask), with the waiting count.
- `src/native.rs`: replace `__native/*` navigation with real commands for the one window (open folder, open over SSH, notify with actions, set badge, global shortcut). Add `tauri-plugin-global-shortcut`, `tauri-plugin-notification` (actions), a badge helper, deep links (`teknik://`) and file manager "Open in Teknik".
- `src/updates.rs`, `prefs.rs`: updates are read and set from Settings > General only.
- `src/migrate.rs`: move Code recent folders into projects.

### Web app (`app/`)

- `index.html`: remove `#login` and `#setup` cards (sign-in and first run become sheets), remove the `#settings` dialog (Settings becomes a page), remove the Chat / Hands-on mode switch and `#cowork-banner` (the composer's place chip and the title bar chip replace them). Sidebar: New conversation, Search, Waiting for you, Images, Crew, Projects, Conversations, foot strip. Add the title bar region (`data-tauri-drag-region`) and window controls.
- `styles.css`, `phase4.css`, `computer.css`, `crew.css`, `studio.css`, `link.css`, `live.css`: one `tokens.css` from section 4, then component styles using only tokens. Drop the radius zoo; compact rows.
- `app.js`: one router for conversation, project (conversation + editor), computers, settings, images, crew; a command registry that the palette, the app menu, shortcuts and right-click menus all read.
- `js/render.js`: tool cards become links (file, terminal tab); the approval card gains keyboard (Enter, Esc), "Always allow here", and goes into the Waiting for you list.
- `js/projects.js`: projects gain a location (computer, folder, or SSH host), files and terminals; chat projects and Code folders merge.
- `js/settings.js`, `security.js`, `connections.js`, `cloud-panel.js`, `audit.js`, `tools-panel.js`: re-grouped into the 12 Settings groups; delete duplicates (updates, models, provider forms, memory).
- `js/engines.js` and `desktop/computer/ui.js`: merge into one Computers and models page and one model download / Hugging Face search component.
- `js/live.js`, `js/computer-files.js`: live terminal sessions and coding sessions render as conversations through the same thread and approval components.
- New `js/palette.js` (from `desktop/code/src/palette.js`), `js/editor-pane.js` (hosts the Code editor beside a conversation).

### Code view (`desktop/code/`)

- `index.html`, `styles.css`: the window shell, title bar, welcome screen and settings overlay go. What stays is the editor, tabs, review bar, terminal and git panel, mounted as the editor pane of a project.
- `src/ai.js`, `project-ai.js`, `ai-config.js`, `providers.js`, `settings.js` (AI section): removed. The AI panel is the project conversation; the agent gets edit and terminal tools with approvals, the same as Hands-on, so it does the work instead of describing it, and edits are diffs against the current file instead of rewrites.
- `src/editor.js`: Ctrl+L quotes the selection into the active conversation; the review bar names the conversation that made a change.
- `src/remote-dialog.js`: replaced by the Open a project sheet (SSH with password once, key install, host fingerprint check).
- `src/theme.js`: reads the shared tokens.

### This computer and first run

- `desktop/computer/*`: retired. Models, GPU, folders, startup and tuning live in Computers and models; logs and health are actions on a computer; memory and connections move into Settings.
- `desktop/connect/*`: retired. First run is the four-step sheet (where your AI runs, models, folders, shortcuts) inside the main window; "Change server" is a field in Settings > Data and backups and an "Add a computer or provider" action.

---

## RD3 as built (2026-12-21)

- **Where the editor lives.** The mockup draws the editor as a pane beside the project conversation in the main page.
  It is built that way, but on the bundled Code view page, not inside the chat page: the chat page can be a remote
  Teknik Core origin, and remote origins never get code, file or terminal IPC (the invoke gate allows Code commands
  only from the bundled `code/` page). So `code/index.html` wears the project layout (project sidebar with its
  conversations, Waiting for you and files; title bar crumbs, folder and branch chips; the conversation, with the
  editor pane opening beside it for a file, a review or a terminal) and links both ways with the chat through
  `window.teknikNative` navigations (contract section 40). Moving between them is one window, one sidebar look.
- **Projects** are one list: folders here and over SSH (Rust merges its two recent files) and Teknik's own projects.
  "+" opens the Open a project sheet (this computer, a linked computer, over SSH; or a project without a folder).
- **The project conversation** is the coding agent (OpenCode, WP-U3); its sessions are the project's conversations
  in the sidebar. Ctrl+L quotes the selection, tool cards open the file or the AI terminal, the review bar names the
  conversation that made the change, the file menu lists the conversations that changed a file.
- **One approval card** (`app/js/approval-card.js`) for Hands-on, the coding agent, live sessions and Waiting for you;
  Waiting for you is a page in the chat (`/waiting`) and a sheet in the project page.
- **Ctrl+K** is Search everything in both pages. In the project page the keyboard shortcuts list moved to Ctrl+/ and
  the palette, Ctrl+N is New conversation (New file is Ctrl+Alt+N), Ctrl+E shows or hides the editor.
