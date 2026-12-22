// Teknik Core on the phone (Android app; docs/plans/android-core.md, docs/contracts.md section 47). The same This
// computer pages and first-run sheet as the desktop app, with the phone's own service behind them instead of the
// desktop app's core_here_* commands. here.js `native()` sends its calls here when this app carries Teknik Core.
//   window.teknikAndroidCore  {supported, engine, abi}: what this build can do (every page; no secrets)
//   window.teknikCore         the message channel, offered to the app's own page only (http://tauri.localhost):
//                             {do: hello|status|start|stop|restart|log, id} -> {id, ...}
// The runtime's control API (127.0.0.1 and the token from "status") does the rest, as on the desktop.
// iPhone: there is no Teknik Core on the phone (an iPhone app cannot run a server like it in the background);
// phoneCoreBlocked() says so, and the setup sheet points to linking a computer.

const caps = () => (typeof window !== 'undefined' && window.teknikAndroidCore && typeof window.teknikAndroidCore === 'object' ? window.teknikAndroidCore : null);
/** This Android build carries Teknik Core (Node, the shim and the bundle). */
export const phoneCore = () => { const c = caps(); return !!(c && c.supported === true); };
/** It also carries the model server (arm64 phones; not the x86_64 emulator build of the smoke test). */
export const phoneEngine = () => { const c = caps(); return !!(c && c.engine === true); };
const channel = () => { const b = typeof window !== 'undefined' ? window.teknikCore : null; return b && typeof b.postMessage === 'function' ? b : null; };
/** True on the app's own page, where Teknik Core on this phone can be started and managed. */
export const phoneCoreHere = () => phoneCore() && !!channel();
/** The device word for copy: "phone" in the phone apps, else "computer". */
export function deviceWord() {
  const n = typeof window !== 'undefined' ? window.teknikNative : null;
  return n && (n.platform === 'android' || n.platform === 'ios') ? 'phone' : 'computer';
}
/** The iPhone app: Teknik Core cannot run here. -> the reason in plain words, or null. */
export function phoneCoreBlocked() {
  const n = typeof window !== 'undefined' ? window.teknikNative : null;
  if (!n || n.platform !== 'ios') return null;
  return 'An iPhone does not let an app run Teknik Core in the background, so the AI cannot run on this phone. Link to a computer that runs it, and use it from here.';
}

let seq = 0;
const waiting = new Map();
let listening = false;
let onSmoke = null;
function listen() {
  const ch = channel();
  if (listening || !ch) return;
  listening = true;
  const on = (e) => {
    let m; try { m = JSON.parse(String(e.data)); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const w = waiting.get(m.id);
    if (w) { waiting.delete(m.id); w(m); }
    if (m.hello && m.smoke === 'core' && onSmoke) onSmoke();
  };
  if (typeof ch.addEventListener === 'function') ch.addEventListener('message', on); else ch.onmessage = on;
}
/** One request on the channel. -> the reply object. */
export function ask(what, ms = 15000) {
  const ch = channel();
  if (!ch) return Promise.reject(new Error('Teknik Core on this phone is managed from the Teknik app'));
  listen();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { waiting.delete(id); reject(new Error('The app did not answer')); }, ms);
    waiting.set(id, (m) => { clearTimeout(t); if (m.error) reject(new Error(m.error)); else resolve(m); });
    ch.postMessage(JSON.stringify({ do: what, id }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ON = ['starting', 'ready', 'stopping'];

async function info() {
  const s = await ask('status');
  if (s.state === 'ready' && s.control && s.token) return { control: s.control, token: s.token };
  if (s.state === 'failed') throw new Error(`fatal: ${s.message || 'Teknik Core stopped unexpectedly.'}`);
  throw new Error(s.state === 'off' ? 'off' : 'starting');
}
async function control(method, path) {
  const C = await info();
  const r = await fetch(C.control + path, { method, headers: { 'x-teknik-control': C.token, 'content-type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
/** Ready, starting it first when it is off. -> {control, token}. Gives up after `ms`. */
export async function readyCore(ms = 180000) {
  const end = Date.now() + ms;
  let startedAt = 0;
  for (;;) {
    try { return await info(); } catch (e) {
      const msg = String(e.message || e);
      // Right after Start the service may not have said "starting" yet: an old "stopped" is not the answer.
      if (msg.startsWith('fatal:') && startedAt && Date.now() - startedAt > 8000) throw new Error(msg.slice(6).trim());
      if ((msg === 'off' || msg.startsWith('fatal:')) && !startedAt) { startedAt = Date.now(); await ask('start'); }
    }
    if (Date.now() > end) throw new Error('Teknik Core is taking too long to start. Open Logs under This phone.');
    await sleep(1000);
  }
}

/**
 * The desktop app's core_here_* calls (here.js NATIVE), answered by this phone.
 * status -> {supported, on, phase, message, progress, engine}; info -> {control, token} or throws off | starting |
 * fatal: <reason>; enable/disable start and stop the service; engine {action}: restart-core restarts the service,
 * start | stop | restart the model server; log -> [line]; openTeknik opens this phone's own Teknik Core signed in.
 */
export async function androidNative(name, args = {}) {
  switch (name) {
    case 'status': {
      const s = await ask('status');
      return { supported: s.supported !== false, on: ON.includes(s.state), phase: s.state, message: s.message || null, progress: null, engine: s.engine === true, device: 'phone' };
    }
    case 'info': return info();
    case 'enable': await ask('start'); return null;
    case 'disable': await ask('stop'); return null;
    case 'engine':
      if (args.action === 'restart-core') { await ask('restart', 40000); return null; }
      if (['start', 'stop', 'restart'].includes(args.action)) return control('POST', `/engine/${args.action}`);
      throw new Error('unknown action');
    case 'log': return (await ask('log')).log || [];
    case 'openTeknik': await openPhoneCore(); return null;
    // Starting Teknik Core with the phone is not offered yet: it runs while the person asks it to.
    case 'getAutostart': return false;
    case 'setAutostart': return null;
    default: throw new Error(`not on this phone: ${name}`);
  }
}

/**
 * A Teknik Core's own page in the Android app (this phone's Core on 127.0.0.1, or another): This phone lives in the
 * app's own page, so it opens there (the desktop app does the same through __native/computer). null elsewhere.
 */
export function phoneComputer() {
  if (!phoneCore() || channel()) return null;
  return { openComputer(section) {
    const s = typeof section === 'string' && /^[a-z]{1,20}$/.test(section) && section !== 'home' ? `/${section}` : '';
    window.location.href = `http://tauri.localhost/index.html#/models/this${s}`;
  } };
}

/**
 * The app page loaded: say hello on the channel. The smoke test build (CoreBridge.kt, -PteknikSmoke=true) answers
 * {smoke: "core"}, and `smoke()` then starts Teknik Core as "On this phone" does and opens its chats.
 */
export function initPhoneCore({ smoke } = {}) {
  if (!phoneCoreHere()) return;
  onSmoke = typeof smoke === 'function' ? smoke : null;
  listen();
  ask('hello').catch(() => {});
}

// ---------- opening this phone's Teknik Core ----------
// Every step goes to the app's log (CoreBridge.kt: tag TeknikCore, "page: ...") and to window.__teknikCoreSteps, so
// the smoke test (android-smoke.sh core-ready) can say where it stopped. Never a token or a sign-in address in them.
const STEPS_KEPT = 30;
const clean = (t) => String(t == null ? '' : t).replace(/([?&](t|token)=)[^&\s]+/gi, '$1...').replace(/\s+/g, ' ').slice(0, 300);
/** Say how far opening Teknik Core got (the app's log, and the page for the smoke test's DevTools look). */
export function note(text) {
  const line = clean(text);
  if (typeof window !== 'undefined') {
    const list = Array.isArray(window.__teknikCoreSteps) ? window.__teknikCoreSteps : (window.__teknikCoreSteps = []);
    list.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
    if (list.length > STEPS_KEPT) list.splice(0, list.length - STEPS_KEPT);
  }
  const ch = channel();
  if (ch) { try { ch.postMessage(JSON.stringify({ do: 'note', text: line, id: 0 })); } catch { /* the app has gone */ } }
}
// One control call with a time limit; the runtime has only just said ready, so a refused connection is tried again.
async function call(C, method, path, ms) {
  let last;
  for (let i = 0; i < 3; i++) {
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), ms) : null;
    try {
      const r = await fetch(C.control + path, { method, headers: { 'x-teknik-control': C.token }, signal: ac ? ac.signal : undefined });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(`${method} ${path}: ${j.error || `HTTP ${r.status}`}`), { answered: true });
      return j;
    } catch (e) {
      if (e.answered) throw e;
      last = e && e.name === 'AbortError' ? new Error(`${method} ${path}: no answer in ${Math.round(ms / 1000)} s`) : new Error(`${method} ${path}: ${e && e.message || e}`);
      if (e && e.name === 'AbortError') throw last;
      await sleep(1500);
    } finally { if (t) clearTimeout(t); }
  }
  throw last;
}

/**
 * Open this phone's Teknik Core, signed in: wait until it is ready (starting it when it is off), set it up for this
 * phone when `setup` (the smoke test; the first-run sheet did it already otherwise), wait for its address, go there.
 * The model server is not needed: the x86_64 build has none, and a stopped AI ("AI is stopped") still has its
 * chats. -> never returns when it opens; throws with the step that failed.
 */
export async function openPhoneCore({ setup = false, wait = 300000, openWait = 180000 } = {}) {
  let step = 'waiting for Teknik Core';
  try {
    note(step);
    const C = await readyCore(wait);
    step = 'reading its settings'; note(`ready; ${step}`);
    const st = await call(C, 'GET', '/state', 20000);
    if (st.mode !== 'local') {
      if (!setup) throw new Error('Teknik Core on this phone is not set up yet. Set it up under This phone.');
      step = 'setting it up for this phone'; note(step);
      await call(C, 'POST', '/setup/local', 300000);
    }
    // Its chats start with the runtime (or with the set-up just above): /open has no address until they run.
    step = 'waiting for its chats'; note(step);
    const end = Date.now() + openWait;
    let url = null;
    for (;;) {
      ({ url } = await call(C, 'GET', '/open', 20000));
      if (url) break;
      if (Date.now() > end) throw new Error('its chats did not start. Open Logs under This phone.');
      await sleep(1000);
    }
    step = 'opening its chats'; note(step);
    if (smokeRun) { smokeRun = false; try { channel().postMessage(JSON.stringify({ do: 'smoke-done', id: 0 })); } catch { /* gone */ } }
    window.location.href = url;
    return null;
  } catch (e) {
    note(`failed while ${step}: ${e && e.message || e}`);
    throw e;
  }
}

let smokeRun = false;
let smokeOnce = null;
/**
 * What the smoke test does (and what the first-run sheet does without the model step): start, set up, sign in.
 * The smoke build says "smoke" to every page load until the page is on its way to Teknik Core (smoke-done), so a page
 * that reloaded meanwhile starts again; within one page it runs once.
 */
export function smokeCore() {
  if (smokeOnce) return smokeOnce;
  smokeRun = true;
  note('smoke: start');
  smokeOnce = openPhoneCore({ setup: true }).finally(() => { smokeOnce = null; });
  return smokeOnce;
}

// ---------- the words: "this computer" becomes "this phone" ----------
const WORDS = [[/\bthis computer\b/g, 'this phone'], [/\bThis computer\b/g, 'This phone'], [/\bthis computer's\b/g, "this phone's"]];
/** The text in a phone's words (only in the Android app with Teknik Core in it; elsewhere unchanged). */
export function phoneText(t) {
  if (!phoneCoreHere() || typeof t !== 'string') return t;
  let out = t; for (const [re, to] of WORDS) out = out.replace(re, to); return out;
}
function rewrite(node) {
  if (node.nodeType === 3) { const t = phoneText(node.data); if (t !== node.data) node.data = t; return; }
  if (node.nodeType !== 1) return;
  for (const a of ['aria-label', 'title', 'placeholder']) { const v = node.getAttribute(a); if (v) { const t = phoneText(v); if (t !== v) node.setAttribute(a, t); } }
  for (const c of node.childNodes) rewrite(c);
}
/**
 * The This computer pages on a phone: everything shown under `root` says "this phone" (they are the desktop's pages,
 * shared). Returns a stop function. Does nothing outside the Android app's own page.
 */
export function phoneWords(root) {
  if (!phoneCoreHere() || !root || typeof MutationObserver !== 'function') return () => {};
  rewrite(root);
  const mo = new MutationObserver((list) => { for (const m of list) for (const n of m.addedNodes) rewrite(n); });
  mo.observe(root, { childList: true, subtree: true });
  return () => mo.disconnect();
}
