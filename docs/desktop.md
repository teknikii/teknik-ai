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

## Teknik Core on this computer

What the Teknik Core tray app did, now inside Teknik: the "This computer" pages (models, extras, context,
connections, logs, health), a tray icon while it runs, and "Start with my computer" (off until you tick it). Turning
it off stops it and asks whether to keep your data and models. Details: [core-app.md](core-app.md).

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
