'use strict';
// Turning desktop control (computer use) on at this computer, with nothing to type (contracts section 44).
//
// Only code on this computer can call turnOn(): the desktop app's This computer page through the runtime's control API
// (127.0.0.1, per-run token) and `teknik-core settings set computer-use on` in a terminal. Nothing here is reachable
// from Teknik Core: the engine's browser_admin frame still only knows computer_use_off.
//
// What turning on does, per system:
// - Linux (X11): finds the missing tools (xdotool, ImageMagick `import` or scrot, xinput) and installs them through
//   pkexec with the distro's package manager. Linux shows its own password prompt. The command is a fixed argument
//   list per package manager; nothing from outside ends up in it. If pkexec is missing or the prompt is cancelled,
//   the status carries the exact command to run in a terminal. Wayland and "no desktop" are explained, not installed for.
// - macOS: Teknik cannot grant Accessibility or Screen Recording itself. It asks macOS to list Teknik in those panes
//   (the system may show its own prompt) and opens the first missing pane; the app re-checks when it gets focus again.
// - Windows: nothing to install.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// Package names per package manager. Fixed lists; the order is the order they are installed in.
const MANAGERS = {
  apt: { bin: 'apt-get', args: ['install', '-y'], names: { xdotool: 'xdotool', imagemagick: 'imagemagick', xinput: 'xinput' } },
  dnf: { bin: 'dnf', args: ['install', '-y'], names: { xdotool: 'xdotool', imagemagick: 'ImageMagick', xinput: 'xinput' } },
  pacman: { bin: 'pacman', args: ['-S', '--needed', '--noconfirm'], names: { xdotool: 'xdotool', imagemagick: 'imagemagick', xinput: 'xorg-xinput' } },
  zypper: { bin: 'zypper', args: ['--non-interactive', 'install'], names: { xdotool: 'xdotool', imagemagick: 'ImageMagick', xinput: 'xinput' } },
};
const TOOL_ORDER = ['xdotool', 'imagemagick', 'xinput'];
const TOOL_LABEL = { xdotool: 'xdotool', imagemagick: 'ImageMagick', xinput: 'xinput' };

// macOS panes (System Settings > Privacy & Security).
const MAC_PANES = {
  accessibility: { label: 'Accessibility', url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility' },
  screen: { label: 'Screen Recording', url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture' },
};

const defaultWhich = (bin, env = process.env) => {
  for (const d of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const f = path.join(d, bin);
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* next */ }
  }
  return null;
};
const readOsReleaseFile = () => { for (const f of ['/etc/os-release', '/usr/lib/os-release']) { try { return fs.readFileSync(f, 'utf8'); } catch { /* next */ } } return ''; };
// Runs argv (never through a shell). Resolves {code, stdout, stderr}; a program that is missing is code 127.
function defaultRun(argv, { timeout = 15 * 60 * 1000, env } = {}) {
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { timeout, env, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : err.code === 'ENOENT' ? 127 : 1) : 0;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || (err && !stdout ? err.message : '') || '') });
    });
  });
}

/** 'wayland' | 'none' (no desktop) | 'x11' */
function linuxSession(env) {
  if (env.XDG_SESSION_TYPE === 'wayland' || (env.WAYLAND_DISPLAY && !env.DISPLAY)) return 'wayland';
  if (!env.DISPLAY) return 'none';
  return 'x11';
}
/** The tools desktop control needs that are not on PATH, as keys of TOOL_ORDER. */
function linuxMissing(env, which = defaultWhich) {
  const out = [];
  if (!which('xdotool', env)) out.push('xdotool');
  if (!which('import', env) && !which('scrot', env)) out.push('imagemagick');
  if (!which('xinput', env)) out.push('xinput');
  return out;
}
/** The package manager for this Linux: from /etc/os-release, then from what is installed. */
function detectManager(osRelease = '', which = defaultWhich, env = process.env) {
  const val = (k) => { const m = new RegExp(`^${k}=(.*)$`, 'm').exec(osRelease); return m ? m[1].replace(/^["']|["']$/g, '').toLowerCase() : ''; };
  const ids = [val('ID'), ...val('ID_LIKE').split(/\s+/)].filter(Boolean);
  const by = [
    ['apt', /^(debian|ubuntu|linuxmint|pop|elementary|zorin|raspbian|kali|neon)$/],
    ['dnf', /^(fedora|rhel|centos|rocky|almalinux|nobara)$/],
    ['pacman', /^(arch|manjaro|endeavouros|garuda|cachyos)$/],
    ['zypper', /^(opensuse.*|suse|sles)$/],
  ];
  for (const id of ids) for (const [pm, re] of by) if (re.test(id) && which(MANAGERS[pm].bin, env)) return pm;
  for (const pm of Object.keys(MANAGERS)) if (which(MANAGERS[pm].bin, env)) return pm;
  return null;
}
/**
 * The install for the missing tools: {manager, packages, argv (for pkexec), command (to copy into a terminal)}.
 * argv is ['pkexec', '<path of the package manager>', ...fixed args, ...package names].
 */
function installPlan(manager, missing, { pkexec = 'pkexec', binPath = null } = {}) {
  const m = MANAGERS[manager];
  if (!m) return null;
  const packages = TOOL_ORDER.filter((t) => missing.includes(t)).map((t) => m.names[t]);
  if (!packages.length) return null;
  const bin = binPath || `/usr/bin/${m.bin}`;
  return { manager, packages, argv: [pkexec, bin, ...m.args, ...packages], command: ['sudo', m.bin, ...m.args, ...packages].join(' ') };
}
const toolList = (missing) => {
  const names = missing.map((t) => TOOL_LABEL[t]);
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
};

const WAYLAND_TEXT = 'Desktop control needs an X11 session (Xorg). This computer is signed in with Wayland, which does not let apps move the mouse or type into other apps. To switch: sign out, pick your name on the login screen, press the gear button in the corner, choose "GNOME on Xorg" (or "Plasma (X11)"), then sign in again.';
const NO_DESKTOP_TEXT = 'There is no desktop running for this user here, so there is no screen to control.';

/**
 * opts: {platform, env, which, readOsRelease, run(argv) -> {code, stdout, stderr}, getOn(), setOn(bool),
 *        computer: {status(), recheck?(), macPerms?()}, log, onChange()}
 * Returns {status(), turnOn(), turnOff(), install(), recheck(), openPane(name)}.
 */
function createComputerUseSetup(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const which = opts.which || defaultWhich;
  const readOsRelease = opts.readOsRelease || readOsReleaseFile;
  const run = opts.run || defaultRun;
  const log = opts.log || (() => {});
  const onChange = opts.onChange || (() => {});
  const computer = opts.computer || { status: () => ({ ready: false, problem: null }) };
  let installing = false; let last = null; // last: {kind: 'cancelled'|'failed'|'no_pkexec'|'no_manager', ...}

  const plan = (missing) => {
    const pm = detectManager(readOsRelease(), which, env);
    const pk = which('pkexec', env);
    const p = pm ? installPlan(pm, missing, { pkexec: pk || 'pkexec', binPath: which(MANAGERS[pm].bin, env) }) : null;
    return { pm, pk, p };
  };

  function status() {
    const on = opts.getOn() === true;
    const base = { on, platform };
    if (!on) return { ...base, state: 'off', message: null };
    if (installing) return { ...base, state: 'installing', message: `Installing ${toolList(installing)}. Linux may ask for your password.` };
    const cs = computer.status() || {};
    if (platform === 'linux') {
      const session = linuxSession(env);
      if (session === 'wayland') return { ...base, state: 'unsupported', reason: 'wayland', message: WAYLAND_TEXT };
      if (session === 'none') return { ...base, state: 'unsupported', reason: 'no_desktop', message: NO_DESKTOP_TEXT };
      const missing = linuxMissing(env, which);
      if (!missing.length) return cs.problem ? { ...base, state: 'unsupported', message: cs.problem } : { ...base, state: 'ready', message: null, hotkey: cs.hotkey || null };
      const { p } = plan(missing);
      const command = p ? p.command : null;
      const list = toolList(missing);
      if (last && last.kind === 'cancelled') return { ...base, state: 'needs_permission', action: 'install', missing, command, message: `The install was cancelled. Press Install to try again, or run this in a terminal to install ${list} yourself:` };
      if (last && last.kind === 'no_pkexec') return { ...base, state: 'needs_permission', action: 'install', missing, command, message: `This computer has no password prompt for apps (pkexec), so Teknik cannot install ${list} itself. Run this in a terminal, then press Check again:` };
      if (last && last.kind === 'failed') return { ...base, state: 'needs_permission', action: 'install', missing, command, message: `The install did not finish${last.why ? ` (${last.why})` : ''}. Run this in a terminal to see what went wrong, then press Check again:` };
      if (!p) return { ...base, state: 'needs_permission', action: 'check', missing, command: null, message: `Teknik could not tell how this Linux installs software. Install ${list} with your software app, then press Check again.` };
      return { ...base, state: 'needs_permission', action: 'install', missing, command, message: `Desktop control needs ${list}. Press Install and enter your password when Linux asks.` };
    }
    if (platform === 'darwin') {
      const perms = computer.macPerms ? computer.macPerms() : null;
      if (!perms) return { ...base, state: 'checking', message: 'Checking the macOS permissions...' };
      if (perms.error) return { ...base, state: 'unsupported', message: `macOS did not run the permission check (${perms.error}).` };
      const panes = [];
      if (!perms.ax) panes.push({ id: 'accessibility', ...MAC_PANES.accessibility });
      if (!perms.screen) panes.push({ id: 'screen', ...MAC_PANES.screen });
      if (panes.length) {
        return { ...base, state: 'needs_permission', action: 'open_settings', panes,
          message: `In System Settings, switch on Teknik under ${panes.map((x) => x.label).join(' and ')}. If it still shows as off afterwards, quit and reopen Teknik.` };
      }
      return { ...base, state: 'ready', message: null, hotkey: cs.hotkey || null };
    }
    if (cs.problem) return { ...base, state: 'unsupported', message: cs.problem };
    return { ...base, state: 'ready', message: null, hotkey: cs.hotkey || null };
  }

  async function install() {
    if (platform !== 'linux' || installing) return status();
    if (linuxSession(env) !== 'x11') return status();
    const missing = linuxMissing(env, which);
    if (!missing.length) { last = null; return status(); }
    const { pm, pk, p } = plan(missing);
    if (!pm || !p) { last = { kind: 'no_manager' }; onChange(); return status(); }
    if (!pk) { last = { kind: 'no_pkexec' }; log('computer use: pkexec is missing; showing the install command instead'); onChange(); return status(); }
    installing = missing; last = null; onChange();
    log(`computer use: installing ${p.packages.join(' ')} with ${pm} through pkexec`);
    let r;
    try { r = await run(p.argv, { env }); } catch (e) { r = { code: 1, stderr: e.message }; }
    installing = false;
    // pkexec: 126 = the password prompt was dismissed or not authorized, 127 = no agent or authentication failed.
    if (r.code === 126 || r.code === 127) { last = { kind: 'cancelled' }; log('computer use: the password prompt was cancelled'); }
    else if (r.code !== 0) {
      const err = String(r.stderr || r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
      const lock = err.find((l) => /could not get lock|dpkg frontend lock|another process|is locked/i.test(l));
      last = { kind: 'failed', why: lock ? 'another program is installing updates right now; try again in a few minutes' : (err[err.length - 1] || `exit ${r.code}`).slice(0, 200) };
      log(`computer use: install failed (exit ${r.code})`);
    } else {
      const still = linuxMissing(env, which);
      last = still.length ? { kind: 'failed', why: `${toolList(still)} still missing` } : null;
      log(still.length ? `computer use: still missing ${still.join(' ')}` : 'computer use: tools installed');
    }
    if (computer.recheck) await Promise.resolve(computer.recheck()).catch(() => {});
    onChange();
    return status();
  }

  async function openPane(id) {
    const pane = MAC_PANES[id];
    if (platform !== 'darwin' || !pane) throw Object.assign(new Error('no such settings pane'), { status: 400 });
    await run(['/usr/bin/open', pane.url], { env });
    return status();
  }

  async function recheck() {
    if (computer.recheck) await Promise.resolve(computer.recheck()).catch(() => {});
    if (platform === 'linux' && last && !linuxMissing(env, which).length) last = null;
    return status();
  }

  async function turnOn() {
    opts.setOn(true);
    log('computer use: turned on at this computer');
    if (platform === 'linux') { last = null; if (linuxSession(env) === 'x11' && linuxMissing(env, which).length) install().catch(() => {}); }
    if (platform === 'darwin') {
      await recheck();
      const s = status();
      if (s.state === 'needs_permission') {
        // Ask macOS to list Teknik in the panes (it may show its own prompt), then open the first missing one.
        if (opts.macRequest) await Promise.resolve(opts.macRequest(s.panes.map((x) => x.id))).catch(() => {});
        await openPane(s.panes[0].id).catch(() => {});
      }
    }
    onChange();
    return status();
  }
  function turnOff() { opts.setOn(false); last = null; log('computer use: turned off at this computer'); onChange(); return status(); }

  return { status, turnOn, turnOff, install, recheck, openPane };
}

// macOS: ask for both permissions so Teknik shows up in the panes (the system may show its own prompt once).
function macRequestScript(ids) {
  const parts = [];
  if (ids.includes('accessibility')) parts.push('$.AXIsProcessTrustedWithOptions($({AXTrustedCheckOptionPrompt: true}));');
  if (ids.includes('screen')) parts.push('if (typeof $.CGRequestScreenCaptureAccess === "function") $.CGRequestScreenCaptureAccess();');
  return `ObjC.import('CoreGraphics'); ObjC.import('ApplicationServices'); ${parts.join(' ')} 'ok'`;
}

module.exports = { createComputerUseSetup, linuxSession, linuxMissing, detectManager, installPlan, macRequestScript, MANAGERS, MAC_PANES, WAYLAND_TEXT, defaultRun };
