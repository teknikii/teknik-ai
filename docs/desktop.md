# Teknik on the desktop

Teknik is one app for Windows, macOS and Linux (and Android, chat only). It opens to chat, it has a **Code** view
for project folders, and it can run **Teknik Core on this computer** if you choose that. Until v0.8.0 these were
three apps: Teknik, the Teknik Code editor and the Teknik Core tray app. Plan and reasons:
[plans/one-app.md](plans/one-app.md). Build and release details: [desktop/README.md](../desktop/README.md).

Status (2026-12-20): merged on `main` and built in CI for every OS. The first release with it is planned as v0.8.0,
together with the farewell versions of the old apps. Not yet tried on a real desktop: the tray, "Start with my
computer", the Core pack download on Windows and macOS, and the move from the old apps.

## First run: three choices

None is preselected.

1. **Just chat.** Your own AI: an API key from any provider, or a model server already on this computer (Ollama,
   llama.cpp, LM Studio). Chats stay on this computer.
2. **Connect to a Teknik Core.** Type the address of a Core you run or were given access to. There is no default.
   The window then shows that Core's own web app.
3. **Run Teknik Core on this computer.** Teknik downloads Teknik Core (the Core pack, about 60 MB) and then only the
   models you pick. Your chats, Crew and tools stay on this computer and the models run here; your phone can use it
   too. Inside this choice, "Use this computer's GPU for another Teknik Core" pairs it with a Core elsewhere instead.

Change your choice later with Teknik > Change server....

## Code

Open a folder with File > Open folder... (Ctrl/Cmd+Shift+O) or from Code in the chat sidebar. Each folder opens in
its own window: file tree, tabs, search, terminal, git, language servers and an AI panel that shows each change for
you to accept or reject. Details: [code-editor.md](code-editor.md).

### Permission modes

The chip in the message box (in Chat, in the Code view's AI panel and in `teknik chat`) says how much the AI may
do without asking. Click it, or press Shift+Tab in the message box, to switch:

- **Ask**: asks before it edits files or runs commands.
- **Accept edits**: edits project files without asking, asks before commands.
- **Auto**: does safe steps on its own, asks before risky ones. This is the default for new chats and projects.
- **Plan**: reads and plans, changes nothing. When the plan is ready, pick the mode to build in and press
  **Approve plan**.
- **Bypass**: never asks, except before it types a password or card number or pays for something. You see a warning
  the first time you choose it, and a "Bypass on" badge while it is on. Use it only in a project you can restore.

A chat in a project uses the project's mode; a chat outside a project keeps its own. The mode for new chats and
projects, and an optional check of unclear commands by the Quick model, are in Settings > Permissions. "Always allow
here" on an approval card still works in every mode. Details: [plans/permission-modes.md](plans/permission-modes.md).

### Remote folders

"Open remote folder" on the Code view's welcome page opens a folder on another computer over your own `ssh` (a target
like `me@server` or an ssh config alias, and a path), in its own window. Files, search, git, the terminal and
language servers run on that computer through `teknik remote --stdio`; the AI panel, its key and every prompt stay in
the app. The window uses ssh's BatchMode, so it needs a key or an agent (or one `ssh <target>` in a terminal first to
accept the host key); it never asks for a password. If the other computer has no `teknik`, the window offers
"Install teknik on <host>" and installs nothing without that click. "Recent remotes" lists the last 10. The other
computer must be Linux or macOS. Details: contracts section 33.

Not tried on a real desktop or against a real sshd yet: the Rust side is compiled in CI and the window is tested in
a browser against a fake helper.

## Teknik Core on this computer

What the Teknik Core tray app did, now inside Teknik: the "This computer" pages (models, extras, context,
connections, logs, health), a tray icon while it runs, and "Start with my computer" (off until you tick it). Turning
it off stops it and asks whether to keep your data and models. Details: [core-app.md](core-app.md).

**Shared folders.** This computer > Settings > Shared folders lists the folders you can open from your phone or
browser through your Teknik Core: browse, edit, see git status and run commands (contracts section 34). The
workspace is always there. Add a folder by typing its path, as read-only if you like; your whole disk and your
whole home folder are refused. Only this window can add or remove folders: nothing the Core sends can. Coding
sessions started from the app have no switch here yet, so they stay off on this computer; a computer with the
headless install turns them on with `teknik-core settings set sessions on`.

**Desktop control.** This computer > Overview > Desktop control has one switch: "Let the AI use this computer".
It is the only place it can be turned on; Settings > Computers, the phone and other devices can only turn it off.
What happens when you switch it on:

- **Linux (X11):** if xdotool, ImageMagick or xinput is missing, Teknik installs them with your package manager
  (apt-get, dnf, pacman or zypper). Linux asks for your password in its own window. While it installs, the card says
  Installing. If you cancel the password window, or the computer has no such window (pkexec), the card shows the exact
  command to run in a terminal, with Copy and Install buttons. On a Wayland session the card says desktop control
  needs an X11 session (Xorg) and how to pick one on the login screen; nothing is installed then.
- **macOS:** Teknik cannot switch on Accessibility and Screen Recording itself. It opens the System Settings pane and
  the card says what to switch on, with a button per missing pane. Coming back to Teknik checks again.
- **Windows:** nothing to install; it is ready at once.

The card shows Ready, Installing, Needs you (with the button to fix it) or Not available here (with the reason).
Without the desktop app, `teknik-core settings set computer-use on` does the same in a terminal.

## The terminal

The `teknik` command covers the same features in a terminal, and `teknik code` runs the coding agent in a project
folder. `teknik code --desktop <dir>` opens the folder in the Code view instead. Install with
`install/teknik.sh` (Linux, macOS) or `install/teknik.ps1` (Windows). Details: [code-cli.md](code-cli.md).

## Coming from the old apps

- **Teknik (desktop):** updates normally.
- **Teknik Code:** its last version shows "Teknik Code is now part of Teknik" and writes a hand-off file. When you
  open Teknik, your AI settings, Core address and key, and recent folders move over once.
- **Teknik Core app:** its last version offers "Move to Teknik". Teknik then keeps using the same data folder (no
  copy of chats or models), on the same port, and turns "Start with my computer" back on only if it was on.

Neither old app updates after that version. Their downloads stay reachable for two releases.

## Updates

The app checks for updates while "Check for updates automatically" is on (Teknik menu) and always asks before
installing. The feed can be replaced with `TEKNIK_UPDATE_URL` or `"url"` in `updates.json`; the Core pack is then
fetched from next to that feed too.
