'use strict';
// The AI's own browser on this computer (Phase 18, B1; docs/plans/browser-control.md). Answers the browser_* tools
// of the B0 contract (core/browser.js) with a raw result: {ok, url, title, snapshot?, tabs?, image?, preview?, note?}.
//
// - Chromium through playwright-core, in its own profile under the workspace (<workspace>/.teknik-browser/profile):
//   none of the owner's logins; cookies stay on this computer until "Clear browser data".
// - Which browser: TEKNIK_BROWSER_PATH, else a Chromium headless shell this module downloaded, else the system's
//   Chrome or Edge (playwright `channel`), else a distro Chromium. With none, status() says what install() would
//   download: a pinned Chromium headless shell (sha256 checked) and, when this install has no playwright-core next to
//   it, the pinned playwright-core package from npm (sha512 checked). Nothing downloads until the owner says yes.
// - The window: shown by default on the computer the owner sits at (the one Teknik Core runs on, opts.settings().local,
//   with a display), hidden elsewhere (a server, another computer). engine.json browserWindow true or false overrides.
// - Sandbox: with bubblewrap on (the same policy as pc_shell), the browser runs inside it: the filesystem read-only
//   except its profile, a private /tmp, its own process namespace. Chromium's own sandbox stays on as well.
// - Only http and https pages. Dialogs (alert, confirm, leave page) are dismissed and reported. No downloads.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

// Pinned downloads. The Chromium builds are Chrome for Testing's headless shell (Google), except Linux arm64, which
// only Playwright's CDN builds; the version matches the pinned playwright-core's own Chromium.
const PLAYWRIGHT = {
  version: '1.61.1',
  url: 'https://registry.npmjs.org/playwright-core/-/playwright-core-1.61.1.tgz',
  integrity: 'sha512-h7Qlt6m4REp25qvIdvbDtVmD4LqVXfpRxhORv9L0jzETM05p4fuPJ3dKyuSXQxDSbXnmS79HAgi9589lGSpLkg==',
  size: 9500000,
};
const CFT = 'https://storage.googleapis.com/chrome-for-testing-public/149.0.7827.55';
const SHELL = {
  version: '149.0.7827.55',
  builds: {
    'linux-x64': { url: `${CFT}/linux64/chrome-headless-shell-linux64.zip`, sha256: '410c9407d5de3fea80d9398666be06f2aa09154a3fa7b327dc254e336bb4c4b7', size: 119778157, exe: 'chrome-headless-shell' },
    'linux-arm64': { url: 'https://cdn.playwright.dev/dbazure/download/playwright/builds/chromium/1228/chromium-headless-shell-linux-arm64.zip', sha256: '1652929a70f4afb17aca36fce073fb7ed22262d16825be761b0801972f43ac4f', size: 115342043, exe: 'chrome-headless-shell' },
    'darwin-arm64': { url: `${CFT}/mac-arm64/chrome-headless-shell-mac-arm64.zip`, sha256: '302f82603be06683947594ecd60f849e362a8fe3dd82a89bd4408477c97e75a6', size: 98043456, exe: 'chrome-headless-shell' },
    'darwin-x64': { url: `${CFT}/mac-x64/chrome-headless-shell-mac-x64.zip`, sha256: 'a32029e1861329a431b712d5b864e213d9cf8ef51a82ce4c24b27e25f6605434', size: 103452247, exe: 'chrome-headless-shell' },
    'win32-x64': { url: `${CFT}/win64/chrome-headless-shell-win64.zip`, sha256: '5cfda0c763aa6a867ce2efad0c467e3220e9c5c01c4cba02fd57afe49ede5457', size: 119099822, exe: 'chrome-headless-shell.exe' },
  },
};

// A full Chromium with a window (Chrome for Testing; Linux arm64 from Playwright's CDN), for "Show the window" on a
// computer that has neither Chrome, Edge nor a distro Chromium. Same version as the headless shell. exe: the path
// inside the unpacked zip.
const FULL = {
  version: SHELL.version,
  builds: {
    'linux-x64': { url: `${CFT}/linux64/chrome-linux64.zip`, sha256: '13113b963ac22fffdad898a677591028e4397c46c1daa9e61811258eed6e35b5', size: 185646494, exe: 'chrome-linux64/chrome' },
    'linux-arm64': { url: 'https://cdn.playwright.dev/dbazure/download/playwright/builds/chromium/1228/chromium-linux-arm64.zip', sha256: 'ec044b50ed065adeb4c5ffdb42d1529901cbaf897cdf542bfef8af01d6e0cc79', size: 196280473, exe: 'chrome-linux/chrome' },
    'darwin-arm64': { url: `${CFT}/mac-arm64/chrome-mac-arm64.zip`, sha256: '311211b54c429245e2cec0314ee1e314085e9c00350215b95e1a879350786630', size: 179277110, exe: 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' },
    'darwin-x64': { url: `${CFT}/mac-x64/chrome-mac-x64.zip`, sha256: '4fff3b1bff4ab5acab495438d501fd56ecd326fc2e18670858930386dca864e6', size: 189658978, exe: 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' },
    'win32-x64': { url: `${CFT}/win64/chrome-win64.zip`, sha256: 'ebc0c2b75e2ea98151a7f18ff47037bfcbab44a8660e79b9ffa6520f9b7607ab', size: 192511857, exe: 'chrome-win64/chrome.exe' },
  },
};

const SNAPSHOT_MAX = 120000; // the engine's own cap; Core cuts the model's copy smaller (core/browser.js)
const REF_DETAILS_MAX = 200;
const ACTION_TIMEOUT = 15000;
const NAV_TIMEOUT = 30000;
const VIEWPORT = { width: 1280, height: 800 };
const FULL_PAGE_MAX_HEIGHT = 8000;
const REF = /^[a-z]{0,3}\d{0,6}e\d{1,6}$/i; // e12, or f1e3 in an iframe
const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'spinbutton', 'slider', 'treeitem']);

const isExe = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };

// System Chrome or Edge (what playwright's `channel` launches), then a distro Chromium.
function systemBrowsers(platform = process.platform, env = process.env) {
  const out = [];
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const r of roots) out.push({ engine: 'chrome', channel: 'chrome', exe: path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'), label: 'Google Chrome' });
    for (const r of roots) out.push({ engine: 'msedge', channel: 'msedge', exe: path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), label: 'Microsoft Edge' });
  } else if (platform === 'darwin') {
    out.push({ engine: 'chrome', channel: 'chrome', exe: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', label: 'Google Chrome' });
    out.push({ engine: 'msedge', channel: 'msedge', exe: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', label: 'Microsoft Edge' });
  } else {
    out.push({ engine: 'chrome', channel: 'chrome', exe: '/opt/google/chrome/chrome', label: 'Google Chrome' });
    out.push({ engine: 'msedge', channel: 'msedge', exe: '/opt/microsoft/msedge/msedge', label: 'Microsoft Edge' });
    for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']) out.push({ engine: 'chromium', exe: p, label: 'Chromium' });
  }
  return out;
}

function platformKey(platform = process.platform, arch = process.arch) {
  const k = `${platform}-${arch === 'arm64' ? 'arm64' : 'x64'}`;
  return SHELL.builds[k] ? k : null;
}

// Unpack a .zip or .tgz into out (tar reads both on Windows 10+, macOS and most Linux; unzip as a fallback).
function extract(file, out) {
  fs.mkdirSync(out, { recursive: true });
  if (process.platform === 'win32') return execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', out], { windowsHide: true });
  const tries = /\.zip$/i.test(file) ? [['unzip', ['-q', '-o', file, '-d', out]], ['bsdtar', ['-xf', file, '-C', out]], ['tar', ['-xf', file, '-C', out]]] : [['tar', ['-xzf', file, '-C', out]]];
  for (const [cmd, args] of tries) { try { return execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }); } catch { /* next */ } }
  throw new Error(`could not unpack ${path.basename(file)} (needs unzip, bsdtar or tar)`);
}

// Download url to file while hashing it; refuses a size or hash that does not match. fetchImpl for tests.
async function download(url, file, { sha256, sha512b64, size, fetchImpl = fetch, signal } = {}) {
  const r = await fetchImpl(url, { signal, headers: { 'user-agent': 'TeknikCore' } });
  if (!r.ok) throw new Error(`download failed: HTTP ${r.status} from ${new URL(url).host}`);
  const h256 = crypto.createHash('sha256'); const h512 = crypto.createHash('sha512');
  const out = fs.createWriteStream(file);
  let n = 0;
  try {
    for await (const chunk of r.body) {
      const b = Buffer.from(chunk); n += b.length; h256.update(b); h512.update(b);
      if (size && n > size * 1.05 + 1e6) throw new Error('the download is larger than expected; stopped');
      if (!out.write(b)) await new Promise((res) => out.once('drain', res));
    }
  } finally { await new Promise((res) => out.end(res)); }
  if (sha256 && h256.digest('hex') !== sha256) { fs.rmSync(file, { force: true }); throw new Error(`checksum mismatch for ${path.basename(new URL(url).pathname)}; nothing was installed`); }
  if (sha512b64 && `sha512-${h512.digest('base64')}` !== sha512b64) { fs.rmSync(file, { force: true }); throw new Error(`checksum mismatch for ${path.basename(new URL(url).pathname)}; nothing was installed`); }
  return n;
}

// bubblewrap around the browser: read-only filesystem, its profile and data read-write, private /tmp and processes.
function bwrapWrapper(bwrap, exe, writable) {
  const binds = writable.flatMap((d) => ['--bind', d, d]);
  return ['#!/bin/sh', `exec ${[bwrap, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', ...binds, '--unshare-pid', '--die-with-parent', '--setenv', 'TEKNIK_SANDBOX', 'bwrap', '--', exe].map((a) => `'${String(a).replace(/'/g, "'\\''")}'`).join(' ')} "$@"`, ''].join('\n');
}

// Reads facts about one element for the approval rules in Core (a password field, a submit button, a link target).
function refFacts(el) {
  const t = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  const form = el.form || el.closest('form');
  let submits = false;
  if (t === 'button') submits = !!form && (type === '' || type === 'submit');
  if (t === 'input') submits = type === 'submit' || type === 'image';
  const a = el.closest('a[href]');
  return { tag: t, type: type || undefined, autocomplete: el.getAttribute('autocomplete') || undefined, in_form: !!form, submits, href: a ? a.href : undefined, form_action: form && form.action ? String(form.action) : undefined };
}

/**
 * opts: {wsReal, home, sandbox() -> {kind, bin}, log, env, platform, arch, settings() -> {showWindow}, saveSetting(key, value),
 *        onChange(), fetchImpl, playwright (a module, for tests), systemBrowsers (a list, for tests)}
 */
function createBrowser(opts) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const log = opts.log || (() => {});
  const home = path.join(opts.home || env.TEKNIK_HOME || path.join(os.homedir(), '.local', 'share', 'teknik'), 'browser');
  const profile = path.join(opts.wsReal, '.teknik-browser', 'profile');
  const onChange = opts.onChange || (() => {});
  const settings = () => { try { return opts.settings ? opts.settings() || {} : {}; } catch { return {}; } };
  let ctx = null; let launching = null; let current = null; let launchedHeaded = false; let installing = null;
  let dialogs = []; let lastSandbox = null;
  const running = new Map(); // id -> reject fn (Stop)

  function playwright() {
    if (opts.playwright) return opts.playwright;
    const tries = [env.TEKNIK_PLAYWRIGHT_CORE, env.PLAYWRIGHT_CORE, 'playwright-core', path.join(home, 'node_modules', 'playwright-core')].filter(Boolean);
    for (const t of tries) { try { return require(t); } catch { /* next */ } }
    return null;
  }
  function shellExe() {
    const k = platformKey(platform, opts.arch);
    if (!k) return null;
    const dir = path.join(home, `chrome-headless-shell-${SHELL.version}`);
    const find = (d, depth = 0) => {
      if (depth > 3 || !fs.existsSync(d)) return null;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isFile() && e.name === SHELL.builds[k].exe) return p;
        if (e.isDirectory()) { const f = find(p, depth + 1); if (f) return f; }
      }
      return null;
    };
    return find(dir);
  }
  // The full Chromium this module downloaded for a window, if any.
  function fullExe() {
    const k = platformKey(platform, opts.arch);
    if (!k) return null;
    const f = path.join(home, `chromium-${FULL.version}`, FULL.builds[k].exe);
    return isExe(f) || (platform === 'darwin' && fs.existsSync(f)) ? f : null;
  }
  const hasDisplay = () => platform === 'win32' || platform === 'darwin' || !!(env.DISPLAY || env.WAYLAND_DISPLAY);
  // Which browser launches: {engine, label, channel?, exe, headlessOnly}. With a window wanted, a browser that can
  // show one comes first (the system's Chrome, Edge or Chromium, then a downloaded full Chromium); hidden, the small
  // headless shell comes first.
  function pick(window = false) {
    if (env.TEKNIK_BROWSER_PATH) return isExe(env.TEKNIK_BROWSER_PATH) ? { engine: 'custom', label: path.basename(env.TEKNIK_BROWSER_PATH), exe: env.TEKNIK_BROWSER_PATH } : null;
    const shell = shellExe(); const full = fullExe();
    const shellB = shell ? { engine: 'headless-shell', label: `Chromium headless shell ${SHELL.version}`, exe: shell, headlessOnly: true } : null;
    const fullB = full ? { engine: 'chromium', label: `Chromium ${FULL.version}`, exe: full } : null;
    let sys = null;
    for (const b of (opts.systemBrowsers || systemBrowsers(platform, env))) if (isExe(b.exe) || (platform === 'darwin' && fs.existsSync(b.exe))) { sys = b; break; }
    return (window ? [sys, fullB, shellB] : [shellB, sys, fullB]).find(Boolean) || null;
  }
  const canShowWindow = (b) => !!b && !b.headlessOnly && hasDisplay();
  // The window switch: true (show), false (hidden) or null (auto, the default). Auto shows the window only on the
  // computer the owner sits at: the one Teknik Core runs on (the desktop app's own Core, settings().local), never on a
  // server or another computer, and never without a display.
  function windowMode() { const v = settings().showWindow; return v === true ? 'on' : v === false ? 'off' : 'auto'; }
  function wantWindow() {
    const m = windowMode();
    if (m === 'off' || !hasDisplay()) return false;
    return m === 'on' || !!settings().local;
  }

  function status() {
    const pw = playwright(); const want = wantWindow(); const b = pick(want);
    const missing = [];
    if (!pw) missing.push({ name: `playwright-core ${PLAYWRIGHT.version}`, size: PLAYWRIGHT.size });
    const k = platformKey(platform, opts.arch);
    // Nothing to launch: a window wanted downloads the full Chromium, else the small headless shell.
    if (!b && k) missing.push(want ? { name: `Chromium ${FULL.version}`, size: FULL.builds[k].size } : { name: `Chromium headless shell ${SHELL.version}`, size: SHELL.builds[k].size });
    const ready = !!pw && !!b;
    const shown = want && canShowWindow(b);
    // A window is wanted but only the headless shell is here: it runs hidden until the owner downloads one with a window.
    const windowDownload = want && ready && !canShowWindow(b) && k && !env.TEKNIK_BROWSER_PATH ? { name: `Chromium ${FULL.version}`, size: FULL.builds[k].size } : null;
    return {
      ready, engine: b ? b.engine : null, label: b ? b.label : null,
      show_window: shown, can_show_window: hasDisplay() && (canShowWindow(b) || canShowWindow(pick(true)) || !!windowDownload),
      window: windowMode(), local: !!settings().local,
      window_problem: want && !shown ? (windowDownload ? 'The browser here can only run hidden. Download Chromium with a window to watch it.' : !b ? null : 'This browser can only run hidden.') : null,
      window_download: windowDownload,
      sandbox: lastSandbox || (opts.sandbox && opts.sandbox().kind === 'bwrap' && platform === 'linux' ? 'bwrap' : 'chromium'),
      running: !!ctx, profile,
      download: ready ? null : (missing.length && (b || k) ? { name: missing.map((m) => m.name).join(' and '), size: missing.reduce((n, m) => n + m.size, 0) } : null),
      problem: ready ? null : (!b && !k ? `There is no Chromium build for ${platform} ${opts.arch || process.arch}; install Chrome or Edge.` : null),
    };
  }

  // Download what is missing (asked first: the approval card in the chat or Settings > Computers).
  // window: true downloads the full Chromium (a window) even when the headless shell is here.
  async function install({ window = false } = {}) {
    if (installing) return installing;
    const withWindow = window || wantWindow();
    installing = (async () => {
      fs.mkdirSync(home, { recursive: true });
      const tmp = fs.mkdtempSync(path.join(home, 'dl-'));
      try {
        if (!playwright()) {
          log(`browser: downloading playwright-core ${PLAYWRIGHT.version}`);
          const f = path.join(tmp, 'playwright-core.tgz');
          await download(PLAYWRIGHT.url, f, { sha512b64: PLAYWRIGHT.integrity, size: PLAYWRIGHT.size * 3, fetchImpl: opts.fetchImpl });
          const out = path.join(tmp, 'pw'); extract(f, out);
          const dest = path.join(home, 'node_modules', 'playwright-core');
          fs.rmSync(dest, { recursive: true, force: true }); fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.renameSync(path.join(out, 'package'), dest);
        }
        if (withWindow && !canShowWindow(pick(true)) && !env.TEKNIK_BROWSER_PATH) {
          const k = platformKey(platform, opts.arch);
          if (!k) throw new Error(`there is no Chromium build for ${platform}; install Chrome or Edge instead`);
          const b = FULL.builds[k];
          log(`browser: downloading Chromium ${FULL.version} (${Math.round(b.size / 1e6)} MB)`);
          const f = path.join(tmp, 'chromium.zip');
          await download(b.url, f, { sha256: b.sha256, size: b.size, fetchImpl: opts.fetchImpl });
          const dest = path.join(home, `chromium-${FULL.version}`);
          const out = path.join(tmp, 'chromium'); extract(f, out);
          fs.rmSync(dest, { recursive: true, force: true }); fs.renameSync(out, dest);
          const exe = path.join(dest, b.exe);
          if (fs.existsSync(exe) && platform !== 'win32') fs.chmodSync(exe, 0o755);
        }
        if (!pick()) {
          const k = platformKey(platform, opts.arch);
          if (!k) throw new Error(`there is no Chromium build for ${platform}; install Chrome or Edge instead`);
          const b = SHELL.builds[k];
          log(`browser: downloading Chromium headless shell ${SHELL.version} (${Math.round(b.size / 1e6)} MB)`);
          const f = path.join(tmp, 'shell.zip');
          await download(b.url, f, { sha256: b.sha256, size: b.size, fetchImpl: opts.fetchImpl });
          const dest = path.join(home, `chrome-headless-shell-${SHELL.version}`);
          const out = path.join(tmp, 'shell'); extract(f, out);
          fs.rmSync(dest, { recursive: true, force: true }); fs.renameSync(out, dest);
          const exe = shellExe();
          if (exe && platform !== 'win32') fs.chmodSync(exe, 0o755);
        }
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); installing = null; }
      onChange();
      return status();
    })();
    return installing;
  }

  async function ensure() {
    if (ctx) {
      const want = wantWindow() && canShowWindow(pick(true));
      if (want === launchedHeaded) return ctx;
      await close();
    }
    if (launching) return launching;
    launching = (async () => {
      const want = wantWindow();
      const pw = playwright(); const b = pick(want);
      if (!pw || !b) throw Object.assign(new Error('The browser is not installed on this computer yet.'), { code: 'browser_missing' });
      fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
      const headed = want && canShowWindow(b);
      const args = String(env.TEKNIK_BROWSER_ARGS || '').split(/\s+/).filter(Boolean);
      if (platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0 && !args.includes('--no-sandbox')) args.push('--no-sandbox'); // Chromium refuses its sandbox as root
      const launch = { headless: !headed, args, acceptDownloads: false, viewport: VIEWPORT, timeout: 60000 };
      let exe = b.exe;
      const sb = opts.sandbox ? opts.sandbox() : { kind: 'none' };
      if (platform === 'linux' && sb.kind === 'bwrap' && sb.bin) {
        const wrapper = path.join(home, 'bwrap-browser.sh');
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(wrapper, bwrapWrapper(sb.bin, exe, [path.dirname(profile), home]), { mode: 0o755 });
        exe = wrapper;
      }
      const tryLaunch = (useExe, useChannel) => pw.chromium.launchPersistentContext(profile, { ...launch, ...(useChannel && b.channel && useExe === b.exe ? { channel: b.channel } : { executablePath: useExe }) });
      let c;
      try { c = await tryLaunch(exe, true); lastSandbox = exe !== b.exe ? 'bwrap' : (args.includes('--no-sandbox') ? 'none' : 'chromium'); } catch (e) {
        if (exe === b.exe) throw e;
        log(`browser: did not start inside bubblewrap (${String(e.message).split('\n')[0]}); starting it with Chromium's own sandbox only`);
        c = await tryLaunch(b.exe, true); lastSandbox = args.includes('--no-sandbox') ? 'none' : 'chromium';
      }
      c.setDefaultTimeout(ACTION_TIMEOUT); c.setDefaultNavigationTimeout(NAV_TIMEOUT);
      c.on('page', (p) => { watch(p); current = p; });
      c.on('close', () => { if (ctx === c) { ctx = null; current = null; } });
      for (const p of c.pages()) watch(p);
      current = c.pages()[0] || await c.newPage();
      ctx = c; launchedHeaded = headed;
      log(`browser: started ${b.label} (${headed ? 'window' : 'headless'}, sandbox ${lastSandbox})`);
      onChange();
      return c;
    })();
    try { return await launching; } finally { launching = null; }
  }
  function watch(p) {
    p.on('dialog', (d) => { dialogs.push(`${d.type()}: ${String(d.message()).slice(0, 300)}`); d.dismiss().catch(() => {}); });
  }
  function page() {
    if (current && !current.isClosed()) return current;
    const open = ctx ? ctx.pages().filter((p) => !p.isClosed()) : [];
    current = open[open.length - 1] || null;
    return current;
  }

  async function snapshot(p) {
    const raw = await p.ariaSnapshot({ mode: 'ai', timeout: 10000 });
    let text = String(raw || '');
    let truncated = false;
    if (text.length > SNAPSHOT_MAX) { text = text.slice(0, text.lastIndexOf('\n', SNAPSHOT_MAX)); truncated = true; }
    const refs = {};
    const lines = text.split('\n');
    const picks = [];
    for (const line of lines) {
      const m = /^\s*-\s+([a-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?.*?\[ref=([a-z0-9]+)\]/i.exec(line);
      if (!m) continue;
      const [, role, name, ref] = m;
      refs[ref] = { role, name: name ? name.replace(/\\"/g, '"') : '' };
      if (INTERACTIVE.has(role) && picks.length < REF_DETAILS_MAX) picks.push(ref);
    }
    await Promise.all(picks.map(async (ref) => {
      try { Object.assign(refs[ref], await p.locator(`aria-ref=${ref}`).evaluate(refFacts, null, { timeout: 1500 })); } catch { /* gone or detached */ }
    }));
    return { text, refs, truncated, chars: String(raw || '').length };
  }
  async function shot(p, { full = false, quality = 70 } = {}) {
    let clip;
    if (full) {
      const h = await p.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)).catch(() => 0);
      if (h > FULL_PAGE_MAX_HEIGHT) { full = false; clip = { x: 0, y: 0, width: VIEWPORT.width, height: FULL_PAGE_MAX_HEIGHT }; }
    }
    const buf = await p.screenshot({ type: 'jpeg', quality, fullPage: full, ...(clip ? { clip, fullPage: true } : {}), timeout: 15000 });
    const size = jpegSize(buf);
    return { mime: 'image/jpeg', data: buf.toString('base64'), width: size.width, height: size.height };
  }
  async function settle(p) {
    await p.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    await p.waitForTimeout(250).catch(() => {});
  }
  async function result(p, { withPreview = true, extra = {} } = {}) {
    const out = { ok: true, url: p.url(), title: await p.title().catch(() => ''), snapshot: await snapshot(p), ...extra };
    if (withPreview) { try { out.preview = await shot(p, { quality: 50 }); } catch { /* page busy */ } }
    const notes = [];
    if (dialogs.length) { notes.push(`The page showed ${dialogs.length === 1 ? 'a dialog' : 'dialogs'}, dismissed: ${dialogs.join(' | ')}`); dialogs = []; }
    if (extra.note) notes.unshift(extra.note);
    if (notes.length) out.note = notes.join('\n');
    return out;
  }
  const locate = (p, ref) => {
    if (typeof ref !== 'string' || !REF.test(ref)) throw new Error('ref must be one from the latest snapshot, like e12');
    return p.locator(`aria-ref=${ref}`);
  };
  function httpOnly(u) {
    let x; try { x = new URL(String(u || '')); } catch { throw new Error('url must be a full http or https address'); }
    if (!/^https?:$/.test(x.protocol)) throw new Error('only http and https pages can be opened');
    return x.href;
  }
  // A page that ended up on a file:, chrome: or other address (a redirect or a link) is taken back to a blank page.
  async function guard(p) {
    const u = p.url();
    if (u && !/^(https?:|about:blank)/.test(u)) { await p.goto('about:blank').catch(() => {}); throw new Error('the page tried to open a non-web address; only http and https pages are allowed'); }
  }

  async function act(name, a) {
    if (name === 'browser_open') {
      const url = httpOnly(a.url);
      await ensure();
      let p = page();
      if (a.new_tab || !p) { p = await ctx.newPage(); current = p; }
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
      await settle(p); await guard(p);
      return result(p);
    }
    await ensure();
    const p = page();
    if (!p) throw new Error('no page is open; use browser_open first');
    switch (name) {
      case 'browser_snapshot': return result(p, { withPreview: false });
      case 'browser_click': {
        const before = ctx.pages().length;
        await locate(p, a.ref).click({ timeout: ACTION_TIMEOUT });
        await settle(p);
        const now = page();
        if (now !== p) { await settle(now); await guard(now); return result(now, { extra: { note: 'The click opened a new tab; this is it now.' } }); }
        await guard(p);
        return result(p, { extra: ctx.pages().length > before ? { note: 'The click opened a new tab.' } : {} });
      }
      case 'browser_type': {
        if (typeof a.text !== 'string') throw new Error('text is required');
        const loc = locate(p, a.ref);
        await loc.fill(a.text, { timeout: ACTION_TIMEOUT });
        if (a.submit) { await loc.press('Enter'); await settle(p); await guard(p); }
        return result(p);
      }
      case 'browser_select': {
        const loc = locate(p, a.ref);
        const v = String(a.value ?? '');
        try { await loc.selectOption({ label: v }, { timeout: 5000 }); } catch { await loc.selectOption(v, { timeout: ACTION_TIMEOUT }); }
        await settle(p);
        return result(p);
      }
      case 'browser_scroll': {
        const dir = a.direction === 'up' ? -1 : 1;
        if (a.ref) await locate(p, a.ref).evaluate((el, d) => el.scrollBy(0, d * Math.max(200, el.clientHeight * 0.8)), dir);
        else await p.mouse.wheel(0, dir * Math.round(VIEWPORT.height * 0.8));
        await p.waitForTimeout(300);
        return result(p);
      }
      case 'browser_back': {
        const r = await p.goBack({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
        await settle(p); await guard(p);
        return result(p, { extra: r ? {} : { note: 'There was no earlier page in this tab.' } });
      }
      case 'browser_screenshot': return { ok: true, url: p.url(), title: await p.title().catch(() => ''), image: await shot(p, { full: !!a.full_page }) };
      case 'browser_tabs': {
        const list = () => ctx.pages().filter((x) => !x.isClosed());
        const all = list();
        if (a.action === 'switch' || a.action === 'close') {
          const i = Number(a.index);
          if (!Number.isInteger(i) || !all[i]) throw new Error(`there is no tab ${a.index}; list the tabs first`);
          if (a.action === 'switch') { current = all[i]; await current.bringToFront().catch(() => {}); }
          else { await all[i].close(); if (current === all[i]) current = null; if (!list().length) current = await ctx.newPage(); }
        }
        const cur = page();
        const tabs = await Promise.all(list().map(async (x, i) => ({ index: i, url: x.url(), title: await x.title().catch(() => ''), active: x === cur })));
        return { ok: true, url: cur ? cur.url() : '', title: cur ? await cur.title().catch(() => '') : '', tabs };
      }
      default: throw new Error(`unknown browser tool ${name}`);
    }
  }

  /** Run one browser_* call. Never rejects: {ok:false, error, code?}. signal: Stop ends it at once. */
  async function run(name, args, { signal, install: mayInstall = false } = {}) {
    const a = args && typeof args === 'object' ? args : {};
    const id = crypto.randomUUID();
    let stopped;
    const stop = new Promise((_, reject) => { stopped = reject; });
    stop.catch(() => {});
    running.set(id, stopped);
    const onAbort = () => stopped(Object.assign(new Error('Stopped by the owner.'), { code: 'stopped' }));
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    try {
      if (!status().ready) {
        if (!mayInstall) { const s = status(); return { ok: false, code: 'browser_missing', error: `The browser is not installed on this computer yet${s.download ? ` (needs ${s.download.name}, about ${Math.round(s.download.size / 1e6)} MB)` : ''}. The owner can allow the download in the chat or in Settings > Computers.${s.problem ? ` ${s.problem}` : ''}` }; }
        await Promise.race([install(), stop]);
      }
      return await Promise.race([act(name, a), stop]);
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e).split('\n')[0].slice(0, 600), code: e && e.code ? String(e.code) : null };
    } finally {
      running.delete(id);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
  // Stop every browser action that is running now.
  function stopAll() { for (const fn of running.values()) fn(Object.assign(new Error('Stopped by the owner.'), { code: 'stopped' })); }

  async function close() {
    const c = ctx; ctx = null; current = null;
    if (c) { await c.close().catch(() => {}); onChange(); }
  }
  async function clear() {
    await close();
    fs.rmSync(path.dirname(profile), { recursive: true, force: true });
    return { cleared: true };
  }
  // on: true (show), false (hidden) or null (auto: shown on the computer Teknik Core runs on).
  async function setShowWindow(on) {
    if (opts.saveSetting) opts.saveSetting('browserWindow', on === null || on === undefined || on === 'auto' ? null : !!on);
    await close(); // the next action starts it again the new way
    return status();
  }

  return { run, status, install, clear, close, stopAll, setShowWindow, profile, _snapshot: snapshot };
}

// Width and height of a JPEG (no image library needed).
function jpegSize(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  return { width: 0, height: 0 };
}

module.exports = { createBrowser, systemBrowsers, platformKey, download, extract, bwrapWrapper, refFacts, jpegSize, PLAYWRIGHT, SHELL, FULL, SNAPSHOT_MAX };
