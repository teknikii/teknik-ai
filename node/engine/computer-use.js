'use strict';
// Desktop computer use (Phase 18, B3; docs/plans/browser-control.md): computer_screenshot, computer_click,
// computer_type, computer_key, computer_scroll, computer_move on this computer's screen.
//
// Off unless someone at this computer turned it on (engine.json `computerUse: true`, `teknik-core settings set
// computer-use on`); Core can turn it off but never on. While it acts:
// - an indicator shows on the screen (Windows: a small always-on-top bar; macOS: a floating panel; Linux: a desktop
//   notification when one can be shown), and the app shows "Controlling <computer>";
// - a stop hotkey ends it: Ctrl+Alt+Shift+Esc (macOS: Control+Option+Shift+Esc). Moving the mouse into the top-left
//   corner of the screen also stops it (checked before every action), and so does Stop in the chat.
// Per OS:
// - Windows: one PowerShell process with a small C# helper (SendInput for the mouse and keyboard, screen capture,
//   RegisterHotKey for the stop key, the indicator bar). No download, nothing to install.
// - macOS: JavaScript for Automation (osascript) calling CoreGraphics for events and `screencapture` + `sips`. Needs
//   the Accessibility and Screen Recording permissions for the app that runs Teknik Core; status() says which is
//   missing with the System Settings link. No compiled helper (unsigned helpers need their own permission grants).
// - Linux on X11: xdotool for input, ImageMagick `import` (or scrot) for screenshots, `xinput test-xi2` for the
//   stop key. Wayland: not possible for a normal app (input injection is blocked and screen capture asks every time
//   through the portal); status() says so.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const SHOT_MAX_WIDTH = 1280;
const HOTKEY = { win32: 'Ctrl+Alt+Shift+Esc', linux: 'Ctrl+Alt+Shift+Esc', darwin: 'Control+Option+Shift+Esc' };
const IDLE_MS = 30000; // the indicator goes away this long after the last action
const TOOLS = ['computer_screenshot', 'computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_move'];
const TYPE_MAX = 5000;

const which = (bin, env = process.env) => {
  for (const d of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const f = path.join(d, bin);
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* next */ }
  }
  return null;
};
function run(cmd, args, { input, timeout = 20000, encoding = 'utf8', env } = {}) {
  return new Promise((resolve, reject) => {
    const c = execFile(cmd, args, { timeout, encoding, maxBuffer: 64 * 1024 * 1024, env, windowsHide: true }, (err, stdout, stderr) => {
      if (err) { err.message = `${path.basename(cmd)}: ${String(stderr || err.message).trim().split('\n')[0]}`; reject(err); } else resolve(stdout);
    });
    if (input !== undefined) { c.stdin.end(input); }
  });
}
const num = (v, name) => { const n = Number(v); if (!Number.isFinite(n)) throw new Error(`${name} must be a number`); return n; };

// "ctrl+shift+t" -> {mods: ['ctrl','shift'], key: 't'}; names in lower case.
function parseKeys(keys) {
  const parts = String(keys || '').toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('keys is required, like "enter" or "ctrl+c"');
  const alias = { control: 'ctrl', option: 'alt', opt: 'alt', command: 'cmd', meta: 'cmd', super: 'cmd', win: 'cmd', windows: 'cmd', return: 'enter', escape: 'esc', del: 'delete', pgup: 'pageup', pgdn: 'pagedown', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right' };
  const norm = parts.map((p) => alias[p] || p);
  const mods = norm.slice(0, -1); const key = norm[norm.length - 1];
  for (const m of mods) if (!['ctrl', 'alt', 'shift', 'cmd'].includes(m)) throw new Error(`unknown modifier ${m}`);
  return { mods, key };
}
// The stop combination itself is never sent by the AI.
const isStopCombo = ({ mods, key }) => key === 'esc' && ['ctrl', 'alt', 'shift'].every((m) => mods.includes(m));

// ---------- Linux X11 ----------
const X_KEYS = { enter: 'Return', esc: 'Escape', tab: 'Tab', backspace: 'BackSpace', delete: 'Delete', space: 'space', up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next', insert: 'Insert', capslock: 'Caps_Lock', menu: 'Menu', printscreen: 'Print' };
const X_MODS = { ctrl: 'ctrl', alt: 'alt', shift: 'shift', cmd: 'super' };
function xKeys(keys) {
  const k = parseKeys(keys);
  const key = X_KEYS[k.key] || (/^f([1-9]|1[0-9]|2[0-4])$/.test(k.key) ? k.key.toUpperCase() : k.key);
  return [...k.mods.map((m) => X_MODS[m]), key].join('+');
}
function linuxBackend(env) {
  // Looked up again on every status check, so tools installed while Teknik runs count at once.
  let xdotool = null; let importBin = null; let scrot = null;
  const look = () => { xdotool = which('xdotool', env); importBin = which('import', env); scrot = which('scrot', env); };
  look();
  const problem = () => {
    if (env.XDG_SESSION_TYPE === 'wayland' || (env.WAYLAND_DISPLAY && !env.DISPLAY)) return 'This computer runs a Wayland desktop. Wayland does not let normal apps move the mouse or type into other apps, and screenshots go through a prompt every time, so computer use cannot work here. Log in with an X11 session ("GNOME on Xorg" or similar) to use it, or use the browser tools instead.';
    if (!env.DISPLAY) return 'No desktop is running for this user (DISPLAY is not set), so there is no screen to control.';
    look();
    if (!xdotool) return 'Computer use on Linux needs xdotool. Turn desktop control on in the Teknik app on this computer (This computer) and it installs it.';
    if (!importBin && !scrot) return 'Computer use on Linux needs ImageMagick or scrot for screenshots. Turn desktop control on in the Teknik app on this computer (This computer) and it installs it.';
    return null;
  };
  const x = (...a) => run(xdotool, a, { env });
  return {
    method: 'xdotool', problem,
    async screenSize() { const out = await x('getdisplaygeometry'); const [w, h] = out.trim().split(/\s+/).map(Number); return { width: w, height: h }; },
    async screenshot(maxW) {
      let buf;
      if (importBin) buf = await run(importBin, ['-silent', '-window', 'root', '-resize', `${maxW}x>`, '-quality', '70', 'jpeg:-'], { env, encoding: 'buffer' });
      else {
        const f = path.join(os.tmpdir(), `teknik-shot-${process.pid}-${Date.now()}.jpg`);
        try { await run(scrot, ['-o', '-q', '70', f], { env }); buf = fs.readFileSync(f); } finally { fs.rmSync(f, { force: true }); }
      }
      return { mime: 'image/jpeg', buf };
    },
    async cursor() { const out = await x('getmouselocation', '--shell'); const m = /X=(\d+)\s+Y=(\d+)/.exec(out); return m ? { x: Number(m[1]), y: Number(m[2]) } : null; },
    move: (px, py) => x('mousemove', '--sync', String(px), String(py)),
    async click(px, py, button) {
      await x('mousemove', '--sync', String(px), String(py));
      if (button === 'double') return x('click', '--repeat', '2', '--delay', '80', '1');
      return x('click', String({ left: 1, middle: 2, right: 3 }[button] || 1));
    },
    type: (text) => x('type', '--delay', '12', '--', text),
    key: (keys) => x('key', '--', xKeys(keys)),
    async scroll(px, py, dy) { await x('mousemove', '--sync', String(px), String(py)); const n = Math.min(Math.abs(Math.round(dy)) || 1, 50); return x('click', '--repeat', String(n), '--delay', '30', dy < 0 ? '4' : '5'); },
    // Stop key: raw key events from every keyboard except the XTEST one xdotool types through.
    watchHotkey(onStop, log) {
      const xinput = which('xinput', env);
      if (!xinput) { log('computer use: xinput is missing, so the stop key is off on this computer (Stop in the chat and the screen corner still work)'); return () => {}; }
      let xtest = null;
      execFile(xinput, ['list', '--id-only', 'Virtual core XTEST keyboard'], { env }, (e, out) => { if (!e) xtest = String(out).trim(); });
      const c = spawn(xinput, ['test-xi2', '--root'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      const down = new Set(); let ev = null; let buf = '';
      c.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          const t = /EVENT type \d+ \((RawKeyPress|RawKeyRelease)\)/.exec(line);
          if (t) { ev = { kind: t[1], src: null, code: null }; continue; }
          if (!ev) continue;
          const dev = /device:\s*\d+\s*\((\d+)\)/.exec(line); if (dev) ev.src = dev[1];
          const det = /detail:\s*(\d+)/.exec(line);
          if (det) {
            ev.code = Number(det[1]);
            const fromAi = xtest && ev.src === xtest && !env.TEKNIK_COMPUTER_HOTKEY_ANY_SOURCE;
            if (!fromAi) {
              if (ev.kind === 'RawKeyPress') down.add(ev.code); else down.delete(ev.code);
              const has = (a) => a.some((k) => down.has(k));
              // keycodes (evdev + 8): Esc 9, Ctrl 37/105, Alt 64/108, Shift 50/62
              if (ev.kind === 'RawKeyPress' && ev.code === 9 && has([37, 105]) && has([64, 108]) && has([50, 62])) onStop('hotkey');
            }
            ev = null;
          }
        }
      });
      c.on('error', () => {});
      return () => { try { c.kill(); } catch { /* gone */ } };
    },
    indicator(on, hotkey) {
      if (!on) return;
      const ns = which('notify-send', env);
      if (ns) execFile(ns, ['-a', 'Teknik', '-u', 'critical', '-t', '8000', 'Teknik is controlling this computer', `Press ${hotkey} or move the mouse into the top-left corner to stop.`], { env }, () => {});
    },
  };
}

// ---------- macOS (JavaScript for Automation) ----------
const MAC_KEYCODES = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, '=': 24, 9: 25, 7: 26, '-': 27, 8: 28, 0: 29, ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35, enter: 36, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, tab: 48, space: 49, '`': 50, backspace: 51, esc: 53, f5: 96, f6: 97, f7: 98, f3: 99, f8: 100, f9: 101, f11: 103, f10: 109, f12: 111, home: 115, pageup: 116, delete: 117, f4: 118, end: 119, f2: 120, pagedown: 121, f1: 122, left: 123, right: 124, down: 125, up: 126 };
const MAC_FLAGS = { cmd: 0x100000, shift: 0x20000, alt: 0x80000, ctrl: 0x40000 };
function macBackend(env) {
  const jxa = (body) => run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import('CoreGraphics'); ObjC.import('AppKit'); ObjC.import('ApplicationServices');\n${body}`], { env, timeout: 20000 });
  const post = (type, x, y, button = 0) => `$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, ${type}, $.CGPointMake(${x}, ${y}), ${button}));`;
  let perms = null; let permsAt = 0;
  async function checkPerms(force = false) {
    if (!force && perms && Date.now() - permsAt < 15000) return perms;
    try {
      const out = await jxa('JSON.stringify({ax: $.AXIsProcessTrusted(), screen: typeof $.CGPreflightScreenCaptureAccess === "function" ? $.CGPreflightScreenCaptureAccess() : true})');
      perms = JSON.parse(out.trim()); permsAt = Date.now();
    } catch (e) { perms = { error: e.message }; permsAt = Date.now(); }
    return perms;
  }
  return {
    method: 'osascript',
    problem: () => {
      if (!perms) { checkPerms().catch(() => {}); return null; }
      if (perms.error) return `macOS did not run the automation script (${perms.error}).`;
      const need = [];
      if (!perms.ax) need.push('Accessibility (System Settings > Privacy & Security > Accessibility, x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility)');
      if (!perms.screen) need.push('Screen Recording (System Settings > Privacy & Security > Screen Recording, x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture)');
      return need.length ? `macOS needs permission for the app that runs Teknik Core: ${need.join('; ')}. Switch on Teknik there (Teknik on this computer opens the panes when you turn desktop control on).` : null;
    },
    checkPerms, permsNow: () => perms,
    async screenSize() { const out = await jxa('var f = $.NSScreen.mainScreen.frame; JSON.stringify({width: f.size.width, height: f.size.height})'); return JSON.parse(out.trim()); },
    async screenshot(maxW) {
      const f = path.join(os.tmpdir(), `teknik-shot-${process.pid}-${Date.now()}.jpg`);
      try {
        await run('/usr/sbin/screencapture', ['-x', '-t', 'jpg', f], { env });
        await run('/usr/bin/sips', ['-Z', String(maxW), '-s', 'formatOptions', '70', f], { env });
        return { mime: 'image/jpeg', buf: fs.readFileSync(f) };
      } finally { fs.rmSync(f, { force: true }); }
    },
    async cursor() { const out = await jxa('var p = $.CGEventGetLocation($.CGEventCreate(null)); JSON.stringify({x: p.x, y: p.y})'); return JSON.parse(out.trim()); },
    move: (x, y) => jxa(post('$.kCGEventMouseMoved', x, y)),
    click: (x, y, button) => {
      const [d, u, b] = button === 'right' ? ['$.kCGEventRightMouseDown', '$.kCGEventRightMouseUp', 1] : button === 'middle' ? ['$.kCGEventOtherMouseDown', '$.kCGEventOtherMouseUp', 2] : ['$.kCGEventLeftMouseDown', '$.kCGEventLeftMouseUp', 0];
      const once = `${post(d, x, y, b)} ${post(u, x, y, b)}`;
      const dbl = `var e1 = $.CGEventCreateMouseEvent(null, ${d}, $.CGPointMake(${x}, ${y}), 0); $.CGEventSetIntegerValueField(e1, $.kCGMouseEventClickState, 2); $.CGEventPost($.kCGHIDEventTap, e1); var e2 = $.CGEventCreateMouseEvent(null, ${u}, $.CGPointMake(${x}, ${y}), 0); $.CGEventSetIntegerValueField(e2, $.kCGMouseEventClickState, 2); $.CGEventPost($.kCGHIDEventTap, e2);`;
      return jxa(`${post('$.kCGEventMouseMoved', x, y)} ${once} ${button === 'double' ? `delay(0.08); ${dbl}` : ''}`);
    },
    type: (text) => jxa(`var s = ${JSON.stringify(text)}; for (var i = 0; i < s.length; i++) { var c = s.charAt(i); [true, false].forEach(function (down) { var e = $.CGEventCreateKeyboardEvent(null, 0, down); $.CGEventKeyboardSetUnicodeString(e, 1, c); $.CGEventPost($.kCGHIDEventTap, e); }); delay(0.012); }`),
    key: (keys) => {
      const k = parseKeys(keys);
      const code = MAC_KEYCODES[k.key];
      if (code === undefined) throw new Error(`unknown key ${k.key}`);
      const flags = k.mods.reduce((n, m) => n | MAC_FLAGS[m], 0);
      return jxa(`[true, false].forEach(function (down) { var e = $.CGEventCreateKeyboardEvent(null, ${code}, down); $.CGEventSetFlags(e, ${flags}); $.CGEventPost($.kCGHIDEventTap, e); });`);
    },
    scroll: (x, y, dy) => jxa(`${post('$.kCGEventMouseMoved', x, y)} var e = $.CGEventCreateScrollWheelEvent(null, 1, 1, ${-Math.round(dy) * 3}); $.CGEventPost($.kCGHIDEventTap, e);`),
    // A floating panel that says it is in control, and the stop key, in one long-running osascript.
    watchHotkey(onStop, log) {
      const script = `ObjC.import('Cocoa');
var app = $.NSApplication.sharedApplication; app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
var panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(20, 60, 460, 34), $.NSWindowStyleMaskBorderless | $.NSWindowStyleMaskNonactivatingPanel, $.NSBackingStoreBuffered, false);
panel.level = $.NSStatusWindowLevel; panel.backgroundColor = $.NSColor.colorWithSRGBRedGreenBlueAlpha(0.31, 0.76, 0.68, 0.95); panel.ignoresMouseEvents = true;
var label = $.NSTextField.labelWithString('Teknik is controlling this computer. Control+Option+Shift+Esc stops it.'); label.frame = $.NSMakeRect(12, 8, 440, 18); panel.contentView.addSubview(label);
$.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler($.NSEventMaskKeyDown, function (e) { var f = e.modifierFlags; if (e.keyCode == 53 && (f & 0x40000) && (f & 0x80000) && (f & 0x20000)) { $.NSFileHandle.fileHandleWithStandardOutput.writeData($('stop\\n').dataUsingEncoding($.NSUTF8StringEncoding)); } });
$.NSFileHandle.fileHandleWithStandardInput.readInBackgroundAndNotify;
$.NSNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock($.NSFileHandleReadCompletionNotification, null, null, function (n) { var d = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(n.userInfo.objectForKey($.NSFileHandleNotificationDataItem), $.NSUTF8StringEncoding)); if (!d) { $.exit(0); } if (d.indexOf('show') >= 0) panel.orderFrontRegardless; if (d.indexOf('hide') >= 0) panel.orderOut(null); $.NSFileHandle.fileHandleWithStandardInput.readInBackgroundAndNotify; });
app.run;`;
      const c = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { env, stdio: ['pipe', 'pipe', 'ignore'] });
      c.stdout.on('data', (d) => { if (String(d).includes('stop')) onStop('hotkey'); });
      c.on('error', (e) => log(`computer use: the stop key helper did not start (${e.message})`));
      c.stdin.on('error', () => {});
      this._panel = c;
      return () => { try { c.kill(); } catch { /* gone */ } };
    },
    indicator(on) { try { if (this._panel) this._panel.stdin.write(on ? 'show\n' : 'hide\n'); } catch { /* gone */ } },
  };
}

// ---------- Windows (PowerShell + C#) ----------
const WIN_HELPER = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Drawing; using System.Drawing.Imaging; using System.IO; using System.Threading; using System.Windows.Forms;
public static class TkInput {
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint vk);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint a, uint b);
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr h; public uint msg; public IntPtr w, l; public uint time; public int x, y; }
  public static void Dpi() { SetProcessDPIAware(); }
  static void Send(INPUT i) { SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT))); }
  public static void Mouse(uint flags, int data) { INPUT i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = (uint)data; Send(i); }
  public static void Move(int x, int y) { SetCursorPos(x, y); }
  public static void Key(ushort vk, bool up) { INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.dwFlags = up ? 2u : 0u; Send(i); }
  public static void Char(char c) { foreach (bool up in new[] { false, true }) { INPUT i = new INPUT(); i.type = 1; i.u.ki.wScan = c; i.u.ki.dwFlags = 4u | (up ? 2u : 0u); Send(i); } }
  public static string Shot(int maxW) {
    Rectangle b = SystemInformation.VirtualScreen;
    using (Bitmap bmp = new Bitmap(b.Width, b.Height)) {
      using (Graphics g = Graphics.FromImage(bmp)) g.CopyFromScreen(b.Left, b.Top, 0, 0, b.Size);
      int w = Math.Min(maxW, b.Width); int h = (int)Math.Round((double)b.Height * w / b.Width);
      using (Bitmap small = new Bitmap(bmp, new Size(w, h))) using (MemoryStream ms = new MemoryStream()) {
        ImageCodecInfo jpg = null; foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpg = c;
        EncoderParameters p = new EncoderParameters(1); p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 70L);
        small.Save(ms, jpg, p); return Convert.ToBase64String(ms.ToArray());
      }
    }
  }
  public static void Hotkey() { new Thread(() => { if (!RegisterHotKey(IntPtr.Zero, 1, 0x1 | 0x2 | 0x4 | 0x4000, 0x1B)) { Console.Out.WriteLine("{\"event\":\"hotkey_failed\"}"); Console.Out.Flush(); return; } MSG m; while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { if (m.msg == 0x0312) { Console.Out.WriteLine("{\"event\":\"stop\"}"); Console.Out.Flush(); } } }) { IsBackground = true }.Start(); }
  static Form bar;
  public static void Bar(bool on) {
    if (bar == null) { new Thread(() => { bar = new Form(); bar.FormBorderStyle = FormBorderStyle.None; bar.TopMost = true; bar.ShowInTaskbar = false; bar.BackColor = Color.FromArgb(79, 195, 173); bar.Width = 520; bar.Height = 30; bar.StartPosition = FormStartPosition.Manual; bar.Location = new Point(Screen.PrimaryScreen.WorkingArea.Left + 20, Screen.PrimaryScreen.WorkingArea.Top + 20); bar.Opacity = 0.92; Label l = new Label(); l.Text = "Teknik is controlling this computer. Ctrl+Alt+Shift+Esc stops it."; l.Dock = DockStyle.Fill; l.TextAlign = ContentAlignment.MiddleCenter; l.ForeColor = Color.Black; bar.Controls.Add(l); Application.Run(bar); }) { IsBackground = true }.Start(); Thread.Sleep(300); }
    if (bar != null) bar.Invoke((MethodInvoker)(() => { if (on) bar.Show(); else bar.Hide(); }));
  }
}
'@
[TkInput]::Dpi()
[TkInput]::Hotkey()
[Console]::Out.WriteLine('{"event":"ready"}'); [Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $c = $line | ConvertFrom-Json
    $out = @{ id = $c.id; ok = $true }
    switch ($c.op) {
      'size' { $b = [System.Windows.Forms.SystemInformation]::VirtualScreen; $out.width = $b.Width; $out.height = $b.Height; $out.left = $b.Left; $out.top = $b.Top }
      'shot' { $out.data = [TkInput]::Shot([int]$c.maxW) }
      'cursor' { $p = [System.Windows.Forms.Cursor]::Position; $out.x = $p.X; $out.y = $p.Y }
      'move' { [TkInput]::Move([int]$c.x, [int]$c.y) }
      'mouse' { [TkInput]::Mouse([uint32]$c.flags, [int]$c.data) }
      'key' { [TkInput]::Key([uint16]$c.vk, [bool]$c.up) }
      'text' { foreach ($ch in $c.text.ToCharArray()) { [TkInput]::Char($ch); Start-Sleep -Milliseconds 8 } }
      'bar' { [TkInput]::Bar([bool]$c.on) }
    }
  } catch { $out = @{ id = $c.id; ok = $false; error = $_.Exception.Message } }
  [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress)); [Console]::Out.Flush()
}
`;
const WIN_VK = { enter: 0x0d, esc: 0x1b, tab: 0x09, backspace: 0x08, delete: 0x2e, space: 0x20, up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, insert: 0x2d, capslock: 0x14, menu: 0x5d, printscreen: 0x2c, ctrl: 0x11, alt: 0x12, shift: 0x10, cmd: 0x5b };
function winVk(k) {
  if (WIN_VK[k] !== undefined) return WIN_VK[k];
  if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
  const f = /^f([1-9]|1[0-9]|2[0-4])$/.exec(k); if (f) return 0x6f + Number(f[1]);
  const punct = { ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde };
  if (punct[k] !== undefined) return punct[k];
  throw new Error(`unknown key ${k}`);
}
function winBackend(env) {
  let child = null; let seq = 0; const waiting = new Map(); let buf = ''; let onEvent = () => {}; let ready = null;
  const ps = () => path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  function start() {
    if (child) return ready;
    // The script runs from a file so stdin stays free for the commands.
    const script = path.join(os.tmpdir(), 'teknik-input-helper.ps1');
    fs.writeFileSync(script, `\ufeff${WIN_HELPER.replace(/\r?\n/g, '\r\n')}`);
    child = spawn(ps(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('the Windows input helper did not start in time')), 60000);
      onEvent = (e) => { if (e.event === 'ready') { clearTimeout(t); resolve(); } };
      child.on('error', (e) => { clearTimeout(t); reject(e); });
    });
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.event) { onEvent(j); if (j.event === 'stop' && backend.onStop) backend.onStop('hotkey'); continue; }
        const w = waiting.get(j.id); if (w) { waiting.delete(j.id); if (j.ok) w.resolve(j); else w.reject(new Error(j.error || 'failed')); }
      }
    });
    child.on('exit', () => { child = null; for (const w of waiting.values()) w.reject(new Error('the Windows input helper stopped')); waiting.clear(); });
    return ready;
  }
  async function call(op, args = {}) {
    await start();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, op, ...args })}\r\n`);
      setTimeout(() => { if (waiting.delete(id)) reject(new Error(`the Windows input helper did not answer ${op}`)); }, 30000);
    });
  }
  const M = { move: 0x0001, ldown: 0x0002, lup: 0x0004, rdown: 0x0008, rup: 0x0010, mdown: 0x0020, mup: 0x0040, wheel: 0x0800 };
  const backend = {
    method: 'powershell',
    problem: () => (fs.existsSync(ps()) ? null : 'Windows PowerShell was not found, so computer use cannot run on this computer.'),
    async screenSize() { const r = await call('size'); return { width: r.width, height: r.height, left: r.left, top: r.top }; },
    async screenshot(maxW) { const r = await call('shot', { maxW }); return { mime: 'image/jpeg', buf: Buffer.from(r.data, 'base64') }; },
    async cursor() { const r = await call('cursor'); return { x: r.x, y: r.y }; },
    move: (x, y) => call('move', { x, y }),
    async click(x, y, button) {
      await call('move', { x, y });
      const [d, u] = button === 'right' ? [M.rdown, M.rup] : button === 'middle' ? [M.mdown, M.mup] : [M.ldown, M.lup];
      for (let i = 0; i < (button === 'double' ? 2 : 1); i++) { await call('mouse', { flags: d, data: 0 }); await call('mouse', { flags: u, data: 0 }); }
    },
    type: (text) => call('text', { text }),
    async key(keys) {
      const k = parseKeys(keys);
      const vks = [...k.mods.map(winVk), winVk(k.key)];
      for (const vk of vks) await call('key', { vk, up: false });
      for (const vk of vks.reverse()) await call('key', { vk, up: true });
    },
    async scroll(x, y, dy) { await call('move', { x, y }); await call('mouse', { flags: M.wheel, data: (-Math.round(dy) * 120) & 0xffffffff }); },
    watchHotkey(onStop) { backend.onStop = onStop; start().catch(() => {}); return () => { try { if (child) child.kill(); } catch { /* gone */ } }; },
    indicator(on) { call('bar', { on }).catch(() => {}); },
  };
  return backend;
}

function backendFor(platform, env) {
  if (platform === 'win32') return winBackend(env);
  if (platform === 'darwin') return macBackend(env);
  if (platform === 'linux') return linuxBackend(env);
  return { method: null, problem: () => `Computer use is not available on ${platform}.` };
}

/**
 * opts: {isOn() -> bool, log, env, platform, onChange(), backend (tests)}
 * Returns {run(name, args, {signal}), status(), stop(why), close()}.
 */
function createComputerUse(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const log = opts.log || (() => {});
  const onChange = opts.onChange || (() => {});
  const isOn = () => { try { return opts.isOn() === true; } catch { return false; } };
  const be = opts.backend || backendFor(platform, env);
  const hotkey = HOTKEY[platform] || HOTKEY.linux;
  let scale = null; // {sx, sy, left, top} from the latest screenshot
  let active = false; let idleTimer = null; let unwatch = null; let stoppedAt = 0; let lastSet = null;
  const aborts = new Set();

  function status() {
    const on = isOn();
    const problem = on ? be.problem() : null;
    return { on, ready: on && !problem, platform, method: be.method, problem, hotkey, active };
  }
  function setActive(v) {
    if (v === active) return;
    active = v;
    try { be.indicator && be.indicator(v, hotkey); } catch { /* best effort */ }
    if (v && !unwatch && be.watchHotkey) unwatch = be.watchHotkey((why) => stop(why), log);
    onChange();
  }
  function touch() {
    setActive(true);
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => setActive(false), IDLE_MS); idleTimer.unref && idleTimer.unref();
  }
  // The stop key, the screen corner or Stop in the chat: end what runs, refuse new actions for a few seconds.
  function stop(why = 'stop') {
    const was = active || aborts.size > 0;
    stoppedAt = Date.now();
    for (const fn of aborts) fn(why);
    setActive(false);
    if (was) log(`computer use: stopped (${why})`);
  }

  async function shot() {
    const size = await be.screenSize();
    const img = await be.screenshot(SHOT_MAX_WIDTH);
    const dims = require('./browser').jpegSize(img.buf);
    const w = dims.width || Math.min(size.width, SHOT_MAX_WIDTH); const h = dims.height || Math.round(size.height * (w / size.width));
    scale = { sx: size.width / w, sy: size.height / h, left: size.left || 0, top: size.top || 0, w, h };
    return { mime: img.mime, data: img.buf.toString('base64'), width: w, height: h };
  }
  const toScreen = (x, y) => {
    if (!scale) throw new Error('take a computer_screenshot first: coordinates are pixels in the latest screenshot');
    const px = num(x, 'x'); const py = num(y, 'y');
    if (px < 0 || py < 0 || px > scale.w || py > scale.h) throw new Error(`x, y must be inside the screenshot (0-${scale.w}, 0-${scale.h})`);
    return [Math.round(px * scale.sx + scale.left), Math.round(py * scale.sy + scale.top)];
  };

  async function act(name, a) {
    switch (name) {
      case 'computer_screenshot': return { ok: true, image: await shot(), note: `Screenshot ${scale.w}x${scale.h}; use these pixel coordinates.` };
      case 'computer_click': { const [x, y] = toScreen(a.x, a.y); const b = ['left', 'right', 'middle', 'double'].includes(a.button) ? a.button : 'left'; await be.click(x, y, b); lastSet = { x, y }; break; }
      case 'computer_move': { const [x, y] = toScreen(a.x, a.y); await be.move(x, y); lastSet = { x, y }; break; }
      case 'computer_scroll': { const [x, y] = toScreen(a.x, a.y); await be.scroll(x, y, num(a.dy, 'dy')); lastSet = { x, y }; break; }
      case 'computer_type': {
        if (typeof a.text !== 'string' || !a.text) throw new Error('text is required');
        if (a.text.length > TYPE_MAX) throw new Error(`text is longer than ${TYPE_MAX} characters`);
        await be.type(a.text); break;
      }
      case 'computer_key': { if (isStopCombo(parseKeys(a.keys))) throw new Error('that is the stop key; it is never pressed for you'); await be.key(String(a.keys)); break; }
      default: throw new Error(`unknown tool ${name}`);
    }
    await new Promise((r) => setTimeout(r, 350));
    let preview = null; try { preview = await shot(); } catch { /* screen busy */ }
    return { ok: true, ...(preview ? { preview } : {}), note: `${name.replace('computer_', '')} done.` };
  }

  /** Never rejects: {ok:false, error, code?}. */
  async function runTool(name, args, { signal } = {}) {
    const s = status();
    if (!s.on) return { ok: false, code: 'off', error: 'Computer use is off on this computer. Only someone at this computer can turn it on: in the Teknik app there, This computer, Desktop control (or teknik-core settings set computer-use on in a terminal).' };
    if (s.problem) return { ok: false, code: 'unavailable', error: s.problem };
    if (Date.now() - stoppedAt < 5000) return { ok: false, code: 'stopped', error: 'Computer use was just stopped at this computer. Ask the owner before you go on.' };
    // The screen corner: the owner pushed the mouse into the top-left corner (and the AI did not put it there).
    if (name !== 'computer_screenshot' && be.cursor) {
      const c = await be.cursor().catch(() => null);
      if (c && c.x <= 2 && c.y <= 2 && !(lastSet && lastSet.x <= 2 && lastSet.y <= 2)) { stop('screen corner'); return { ok: false, code: 'stopped', error: 'The owner moved the mouse into the corner of the screen to stop computer use. Ask before you go on.' }; }
    }
    touch();
    let abort;
    const stopP = new Promise((_, reject) => { abort = (why) => reject(Object.assign(new Error(`Stopped (${why}).`), { code: 'stopped' })); });
    stopP.catch(() => {});
    aborts.add(abort);
    const onAbort = () => abort('Stop in the chat');
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    try {
      return await Promise.race([act(name, args && typeof args === 'object' ? args : {}), stopP]);
    } catch (e) {
      return { ok: false, error: String(e.message || e).split('\n')[0].slice(0, 600), code: e.code || null };
    } finally {
      aborts.delete(abort);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
  function close() { clearTimeout(idleTimer); setActive(false); if (unwatch) { unwatch(); unwatch = null; } }
  // The permission check on macOS runs in the background; status() has the answer from then on.
  if (be.checkPerms && isOn()) be.checkPerms().then(onChange).catch(() => {});
  // Setup (computer-use-setup.js): look again now (macOS permissions after System Settings), and what macOS said.
  async function recheck() { if (be.checkPerms) await be.checkPerms(true).catch(() => {}); onChange(); return status(); }
  const macPerms = () => (be.permsNow ? be.permsNow() : null);
  return { run: runTool, status, stop, close, recheck, macPerms, TOOLS };
}

module.exports = { createComputerUse, parseKeys, xKeys, winVk, isStopCombo, linuxBackend, TOOLS, HOTKEY, WIN_HELPER };
