# Browser and computer use

In a Hands-on chat the AI can use a web browser, and, if you turn it on at a computer, the whole desktop. This page
explains what it can do, what it asks you first, and how to stop it.

## The AI's browser

Every linked computer running a current Teknik Core has a browser the AI can use in Hands-on chats. It opens
pages, reads them, clicks, types, picks from lists, scrolls, goes back, switches tabs and takes screenshots. It
works on sites that need JavaScript, which `fetch_url` cannot read.

- It has its own profile in the workspace (`.teknik-browser/profile`). None of your sign-ins, passwords or cookies
  are there. What it signs in to stays on that computer until you press **Clear browser data**.
- It uses Chrome or Edge if the computer has one. If not, Settings > Computers > your computer offers
  **Download the browser** (a Chromium headless shell, about 120 MB). The file is checked against a pinned checksum
  before it is used. Nothing downloads until you say yes, and the AI asks you first if it needs it during a chat.
- On the computer you sit at (the Teknik app's own Core), it opens in a window you can watch. On a server or another
  computer it runs hidden and you follow it through the pictures in the chat. A computer with no display never opens a
  window. **Show window** in Settings > Computers > your computer changes this: on, off, or back to the default. A
  window needs the full Chromium build (about 190 MB). When only the small hidden build is there, the card offers
  **Download Chromium with a window**.
- After each step a small picture of the page appears in the chat so you can follow along. A screenshot the AI
  asks for is shown full size and sent to the model.
- To turn it off on a computer, run there: `teknik-core settings set browser off`.

### Which browser a chat uses

The Hands-on banner has a **Browser** menu:

- **Its own**: the browser above, on the computer the chat works on (the default).
- **Yours**: your own Chrome or Firefox, through the Teknik extension. It uses your sign-ins, so it works only in
  tabs the extension shows, with a Stop bar on the page. Pair the extension first; paired browsers are listed in
  Settings > Computers under **Your browsers**, where you can unpair them. Until then the banner says "Pair the
  Teknik extension first". Hover over either choice for the full meaning.

### The extension's side panel

Chats in the extension's side panel (the sidebar in Firefox) use the browser the panel is in. Ask "go to google" and
it opens Google there, then reads and clicks in Teknik tabs. It asks the same questions as above, and follows the
chat's permission mode. Passwords, cards and payments always ask, in Bypass too. When you press **Allow** for a new
site, the browser asks once whether Teknik may use that site.

If this browser is not paired yet, the panel says "Teknik cannot use this browser yet" with a button to set it up.

### Connecting the extension to Teknik on this computer

With the Teknik app open on the same computer, choose **Connect to a Teknik Core** in the extension. It finds Teknik
by itself. Press **Connect**: the Teknik app shows "Firefox wants to connect" (or Chrome) with a short code. Check
that the extension shows the same code, then press **Allow**. That one Allow signs the extension in and lets Teknik use
this browser. There is no password and no address to type. If you closed the message, it waits under **Waiting for
you**.

For a Teknik Core on another computer, type its address and approve the code in Teknik there, as before.

### What the AI asks you first

The approval card says why it asks, for example "Teknik wants to go to a new site, shop.example".

- Going to a site it has not visited in this chat, or following a link to another site.
- Clicking or choosing something that submits, sends, buys, posts, deletes or changes settings, and pressing Enter
  after typing.
- Using a part of the page it has not looked at yet.
- Typing into a password or card field, or typing anything that looks like a card number. These always ask, even
  on sites you allowed, and only offer **Allow once** or **Refuse**. The AI never makes up a password or card number.
  What it types is hidden in the chat (you see "e3, 7 characters").

**Always allow here** lets the AI work on that site without these questions from then on (passwords and card numbers
still ask). The list is in your settings as `browser_sites`.

Web pages can contain text written to trick an AI. Teknik marks page text as untrusted, tells the model never to
follow instructions in it, and the questions above still apply whatever the model decides.

## Computer use

Computer use lets the AI see the whole screen and use the mouse and keyboard in any app, with your sign-ins. It is
off on every computer until someone at that computer turns it on. In the Teknik app on that computer: This computer,
Desktop control, "Let the AI use this computer". It installs or asks for what it needs (see Per system below). On a
computer with only the headless install:

```
teknik-core settings set computer-use on
```

Turn it on only while you can watch, and only with a model that reads images (it works from screenshots). If the
model cannot see images, the chat tells you. Settings > Computers shows whether it is on and can turn it off; it
cannot turn it on from another computer.

While the AI is using the computer:

- the app shows "Controlling <computer>" and the computer shows an indicator;
- **Stop** in the chat stops it;
- the stop key on that computer stops it: **Ctrl+Alt+Shift+Esc** (macOS: **Control+Option+Shift+Esc**);
- moving the mouse into the **top-left corner** of the screen stops it.

After a stop it refuses to act for a few seconds, and the AI is told to ask you before going on. The AI can never
press the stop key itself.

### Per system

- **Windows**: works without installing anything (PowerShell and a small built-in helper). A thin bar at the top of
  the screen shows while it acts.
- **macOS**: the app that runs Teknik Core needs two permissions in System Settings > Privacy & Security:
  **Accessibility** (to move the mouse and type) and **Screen Recording** (for screenshots). Settings > Computers says
  which one is missing. Turning it on in the app opens the pane for you and checks again when you come back. A small
  panel shows while it acts.
- **Linux with X11**: needs `xdotool` and ImageMagick, plus `xinput` for the
  stop key and `notify-send` for the indicator. Turning it on (in the app or with `teknik-core settings set
  computer-use on`) installs the missing ones through `pkexec` with apt-get, dnf, pacman or zypper; Linux asks for
  your password. If you cancel, the app shows the command to run yourself.
- **Linux with Wayland**: not possible. Wayland does not let normal apps move the mouse or type into other apps, and
  every screenshot goes through a prompt. Log in with an X11 session ("GNOME on Xorg" or similar), or use the
  browser tools instead.

## What is recorded

Every browser and computer step is in Settings > Activity: the tool, the site, the computer, whether you approved it
and whether it worked. What the AI typed is never recorded, only how many characters.

## What has been tested

The browser was tested against a real Chromium on Linux, and computer use against a real X11 screen (Xvfb). The
Windows and macOS parts of computer use, Chrome or Edge on Windows and macOS, and the browser download have not been
run on those systems yet.
