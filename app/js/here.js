// This computer (RD2): Teknik Core running on the computer the desktop app is on, shown as one row of Computers and
// models. Desktop app only, and only in the bundled page (tauri://localhost/index.html): the core_here_* commands
// are allowed there and nowhere else (desktop/src-tauri/src/native.rs, command_allowed; capabilities/computer.json).
// Remote pages, including a Teknik Core on 127.0.0.1, never get them; they open this page through __native/computer.
//
// Talks to the runtime's control API (127.0.0.1 + a per-run token from core_here_info). Sections (contracts
// section 28): home, models, memory, context, connections, logs, health, settings; #extras is a part of Models and
// #folders a part of Settings. Native calls go through NATIVE below, the only place command names appear.
import { el, copyText } from './render.js';
import { phoneCoreHere, androidNative, phoneWords } from './android-core.js';
import { computerPanel, controlLinkApi } from './phone-link-ui.js';
import { ROLE_LABEL, fmtBytes, pct, fitBadge, labelBadges, meter, hfFinder, hfLink, sheet as openSheet, budgetFrom, budgetBar, hardwareSummary } from './models-ui.js';

export const NATIVE = {
  info: 'core_here_info', // -> {control, token}; Err('off' | 'starting' | 'fatal: <reason>')
  log: 'core_here_log', // -> [line]
  openTeknik: 'core_here_open_teknik', // chat on this Core in the main window, signed in through /api/auth/desktop
  getAutostart: 'core_here_get_autostart', setAutostart: 'core_here_set_autostart', // {enabled}
  status: 'core_here_status', // -> {supported, on, phase, message, progress:{done,total}}
  enable: 'core_here_enable', // turn on: download the pack if needed, start it
  disable: 'core_here_disable', // turn off: Teknik asks about the data itself (keep is the default)
  engine: 'core_here_engine', // {action: start | stop | restart | restart-core}; restart-core restarts the whole runtime
};
const tauri = () => (window.__TAURI__ && window.__TAURI__.core) || null;
// The Android app answers the same calls for Teknik Core on the phone (android-core.js, contracts section 47).
export const native = (name, args) => (phoneCoreHere() ? androidNative(name, args) : tauri().invoke(NATIVE[name], args));
// A page that a Teknik Core serves (also the one on 127.0.0.1 in the desktop app) can see window.__TAURI__ (the app
// sets withGlobalTauri for the Code view), but every core_here_* call from it is refused (native.rs command_allowed).
// Treating it as the bundled page left This computer at "Starting Teknik Core..." forever and hid Start with my
// computer. app.js tells this module once it knows (detect()).
let servedByCore = false;
export function setServedByCore(v) { servedByCore = !!v; }
/** True in the desktop app's bundled page, where This computer can be shown. */
export function hereAvailable() {
  if (phoneCoreHere()) return !servedByCore; // the Android app's own page, with Teknik Core in it
  const n = window.teknikNative;
  return !!(tauri() && !servedByCore && (!n || !n.features || n.features.coreHere !== false));
}

/**
 * One calm message at a time (WP-U5): the same text within a few seconds is shown once, wherever it comes from
 * (the first-run sheet and This computer both listen to the same downloads).
 */
const recent = new Map();
export function calmToast(toast) {
  return (msg, kind) => {
    const k = `${kind || ''}:${msg}`; const now = Date.now();
    if (recent.has(k) && now - recent.get(k) < 8000) return;
    recent.set(k, now); toast(msg, kind);
  };
}
/** "Download stopped: <reason>" in plain words: never a raw error code, and the next step. */
export function downloadStopped(err) {
  const e = String(err || '');
  if (/ENOSPC|no space/i.test(e)) return 'Download stopped: the disk is full. Free some space or pick a smaller model.';
  if (/401|403|gated|token/i.test(e)) return 'Download stopped: this model needs a Hugging Face token. Add one under Models.';
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|network|fetch failed|socket/i.test(e)) return 'Download stopped: the connection dropped. Press Download again to resume.';
  return 'Download stopped. Press Download again to resume, or pick another model.';
}

/**
 * What is wrong with Teknik Core here, in one calm message with the next step, or null. Used by the head of This
 * computer (the only place that shows it; the list row only shows a dot).
 * -> {tone: 'warn'|'bad', title, text, actions: ['start'|'restart'|'smaller'|'models'|'logs'], detail}
 */
export function coreProblem(state, models) {
  if (!state || !state.engine) return null;
  const e = state.engine; const main = state.models && state.models.roles && state.models.roles.main;
  const all = models ? [...(models.data || []), ...(models.yours || [])] : [];
  const m = all.find((x) => x.id === main);
  const name = m ? m.name : 'The model';
  const big = m && (m.fits === 'no' || m.fits === 'tight');
  if (e.problem && e.problem.kind === 'memory') return { tone: 'bad', title: 'The model is too big for this computer', text: `${name} ran out of memory while loading. Use a smaller model that fits easily, then try again.`, actions: ['smaller', 'models'], detail: e.problem.detail };
  if (e.status === 'error') return { tone: 'bad', title: 'Your AI stopped', text: big ? `${name} is ${m.fits === 'no' ? 'too big' : 'a tight fit'} for this computer, which is the likely reason. Use a smaller model, or start it again.` : 'It stopped unexpectedly. Start it again; if it keeps stopping, open the logs.', actions: big ? ['smaller', 'start'] : ['start', 'logs'], detail: e.error };
  if (e.status === 'running' && m && m.fits === 'no') return { tone: 'warn', title: 'Your Main model is too big for this computer', text: `${name} needs more memory than Teknik keeps for the AI. It can freeze your computer.`, actions: ['smaller', 'models'] };
  const tps = state.speed && state.speed.lastTps;
  if (e.status === 'running' && big && tps && tps < 3) return { tone: 'warn', title: 'Answers are very slow', text: `${name} barely fits this computer (${tps} tokens a second). A smaller model answers much faster.`, actions: ['smaller'] };
  return null;
}

export const SECTIONS = ['home', 'models', 'memory', 'context', 'connections', 'logs', 'health', 'settings'];
const SECTION_LABEL = { home: 'Overview', models: 'Models', memory: 'Memory', context: 'Context', connections: 'Connections', logs: 'Logs', health: 'Health', settings: 'Settings' };
/** 'extras' is a part of Models, 'folders' a part of Settings; anything else opens Overview. */
export function sectionOf(name) {
  const h = String(name || '').toLowerCase();
  if (h === 'extras') return { page: 'models', anchor: 'extras' };
  if (h === 'folders') return { page: 'settings', anchor: 'shared-folders' };
  return { page: SECTIONS.includes(h) ? h : 'home', anchor: null };
}

// ---------- the Core pack: Teknik Core here is updated with the app ----------
// After an app update, the runtime starts the newest older pack while the app's own version downloads
// (core_here/runtime.rs prepare); it is used from the next start of Teknik Core. core_here_status says which pack
// runs (packVersion), the app's version and whether the new pack is ready (updateReady).
export function cmpVersion(a, b) {
  const p = (v) => String(v || '').split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
  const x = p(a); const y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}
/** {from, to, ready} when Teknik Core here runs an older pack than the app, else null. */
export function packUpdate(st) {
  if (!st || !st.on || !st.packVersion || !st.appVersion) return null;
  return cmpVersion(st.packVersion, st.appVersion) < 0 ? { from: st.packVersion, to: st.appVersion, ready: !!st.updateReady } : null;
}
export function packUpdateText(u) {
  return u.ready ? `Version ${u.from}. Version ${u.to} is downloaded: restart Teknik Core to use it.`
    : `Version ${u.from}. Version ${u.to} is downloading and is used from the next start. If it does not arrive, restart Teknik Core to try again.`;
}
/** Restart the whole runtime (it starts the newest pack). */
export function restartCore() { return native('engine', { action: 'restart-core' }); }

/** The control API client for {control, token}. */
export function controlApi(C) {
  return async function api(method, path, body) {
    const r = await fetch(C.control + path, { method, headers: { 'x-teknik-control': C.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };
}

/** Teknik Core here as Teknik sees it (core_here_status), or null outside the desktop app. */
export async function hereStatus() { try { return await native('status'); } catch { return null; } }

// The runtime needs a moment on first start (and longer while it sets up its database), so keep asking instead of
// giving up; show the real error and a copy button if it truly failed. Teknik Core may be off (offer Turn on;
// autoEnable means the person already said yes, in the first-run sheet), or its pack may still be downloading.
export async function waitForRuntime(show, { autoEnable = false, toast = () => {}, alive = () => true } = {}) {
  let started = Date.now(); let enabling = false;
  for (;;) {
    if (!alive()) return null;
    try { const info = await native('info'); if (info && info.control) return info; }
    catch (e) {
      const msg = String((e && e.message) || e || '');
      if (msg.startsWith('fatal:')) { await showStartError(show, msg.slice(6).trim()); return null; }
    }
    const st = await hereStatus();
    if (st && !st.on) {
      if (autoEnable && !enabling && st.supported !== false) { enabling = true; await native('enable').catch((e) => toast(String(e), 'error')); continue; }
      show(offScreen(st, toast));
      await sleep(1000); started = Date.now(); continue;
    }
    if (st && st.phase === 'error') { await showStartError(show, st.message || 'Teknik Core stopped.'); return null; }
    if (st && st.phase === 'downloading') {
      started = Date.now();
      const p = st.progress || {};
      show(el('div', { class: 'hc-center', 'data-pack': 'downloading' }, el('p', { text: 'Downloading Teknik Core...' }),
        p.total ? meter(p.done, p.total) : null,
        el('p', { class: 'mmuted small', text: 'Models come after this, and only the ones you pick.' })));
      await sleep(500); continue;
    }
    const secs = Math.round((Date.now() - started) / 1000);
    if (secs >= 120) { await showStartError(show, 'It is taking longer than 2 minutes to start.'); return null; }
    show(el('div', { class: 'hc-center mmuted' }, el('p', { text: secs < 8 ? 'Starting Teknik Core...' : `Starting Teknik Core... (${secs} s, the first start sets up its database)` })));
    await sleep(500);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function offScreen(st, toast) {
  if (st && st.supported === false) {
    return el('div', { class: 'hc-center' }, el('h2', { text: 'Teknik Core cannot run on this computer' }),
      el('p', { class: 'mmuted', text: 'There is no Teknik Core download for this kind of computer. Use a Teknik Core on another computer, or a provider.' }));
  }
  return el('div', { class: 'hc-center', 'data-core-here': 'off' }, el('h2', { text: 'Run Teknik Core on this computer' }),
    el('p', { class: 'mmuted', text: phoneCoreHere() ? 'Teknik Core is already in the app. Turn it on, then pick models: only those download. Your chats, Crew and tools are kept on this phone.' : 'Teknik downloads Teknik Core (about 60 MB), then only the models you pick. Your chats, Crew and tools are kept on this computer.' }),
    el('button', { type: 'button', class: 'btn btn-primary', text: 'Turn on', onclick: async (ev) => { const b = ev.currentTarget; b.disabled = true; try { await native('enable'); } catch (e) { toast(String(e), 'error'); b.disabled = false; } } }));
}

async function showStartError(show, reason) {
  let lines = [];
  try { lines = await native('log'); } catch { /* older shell */ }
  const details = [`Teknik Core ${(window.__TEKNIK_VERSION__ || '')}`.trim(), `Reason: ${reason}`, '', ...lines.slice(-60)].join('\n');
  const copy = el('button', { class: 'btn', type: 'button', text: 'Copy details' });
  copy.addEventListener('click', async () => { try { await copyText(details); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select the text below and copy it'; } });
  const retry = el('button', { class: 'btn btn-primary', type: 'button', text: 'Try again' });
  retry.addEventListener('click', () => location.reload());
  show(el('div', { class: 'hc-start-error' }, el('h2', { text: 'Teknik Core could not start' }), el('p', { class: 'mmuted', text: reason }),
    el('div', { class: 'mrow' }, retry, copy), el('pre', { class: 'hc-logs small', text: lines.slice(-30).join('\n') || 'No output from the runtime yet.' })));
}

/** Plain names for what is downloading (never a tool name like npm). */
export function stepName(id, models) {
  if (id === 'engine' || id.startsWith('engine:')) return 'Getting the model runner';
  if (id === 'extra:voice server') return 'Getting speech to text';
  if (id === 'extra:image server') return 'Getting the image maker';
  if (id === 'extra:npm' || id === 'extra:kokoro' || id === 'extra:tts') return 'Getting spoken replies';
  if (id.startsWith('extra:')) return `Downloading ${id.slice(6)}`;
  const m = (models || []).find((x) => x && x.id === id);
  return `Downloading ${(m && m.name) || id}`;
}

/**
 * This computer's page, mounted into `root` (the detail pane of Computers and models).
 * ctx: {toast, onState(state) (for the list row and the strip), onSection(section) (to keep the address)}.
 */
export function mountHere(root, { section = 'home', toast: rawToast = () => {}, onState = () => {}, onSection = () => {}, onStartOver = null } = {}) {
  let C = null; let api = null; let state = null; let models = null; let es = null; let timer = null; let closed = false;
  const first = sectionOf(section); let page = first.page; let scrollTo = first.anchor;
  const progress = {}; let logs = [];
  const toast = calmToast(rawToast);
  const say = (m, bad) => toast(m, bad ? 'error' : '');
  const act = (fn, okMsg) => async (ev) => {
    const b = ev && ev.currentTarget; if (b) b.disabled = true;
    try { await fn(); if (okMsg) say(okMsg); } catch (e) { say(e.message, true); } finally { if (b && b.isConnected) b.disabled = false; await refresh(); }
  };
  const copy = async (text) => { try { await copyText(text); say('Copied'); } catch { say('Could not copy', true); } };
  const show = (node) => { if (!closed) root.replaceChildren(node); };
  const unWords = phoneWords(root); // on an Android phone these pages say "this phone" (android-core.js)
  const card = (...kids) => el('div', { class: 'hc-card' }, ...kids);
  const h2 = (text, extra) => el('div', { class: 'hc-h2' }, el('h3', { text }), extra || null);
  const toggleRow = (title, sub, checked, onChange, attrs = {}) => {
    const input = el('input', { type: 'checkbox', 'aria-label': title, checked: !!checked, ...attrs });
    input.addEventListener('change', () => onChange(input.checked, input));
    return el('label', { class: 'hc-trow' }, el('span', { class: 'hc-trow-t' }, el('b', { text: title }), sub ? el('small', { text: sub }) : null), el('span', { class: 'switch' }, input, el('span')));
  };

  // ---------- head: name, what it is, Logs and Start/Stop, the numbers ----------
  function head() {
    const s = state; const e = s.engine; const live = s.live || {};
    const running = e.status === 'running';
    const settingUp = !s.mode || (s.setup && s.setup.running);
    const shown = settingUp && e.status === 'stopped' ? 'setup' : e.status;
    const pill = el('span', { class: 'hc-pill', 'data-state': shown === 'setup' ? 'starting' : e.status, id: 'pill' },
      el('span', { class: 'dot' }), el('span', { id: 'pill-text', text: { running: 'Running', starting: 'Starting', error: 'Error', stopped: 'Stopped', setup: 'Setting up' }[shown] || e.status }));
    const main = s.models.roles.main; const m = models && models.data.find((x) => x.id === main);
    const line = s.mode === 'attach'
      ? `Lends its GPU to ${s.attach ? s.attach.core : 'your Teknik Core'}${s.node && s.node.connected ? '' : `, not connected right now${s.node && s.node.lastError ? `: ${s.node.lastError}` : ''}`}.`
      : 'This computer runs Teknik Core. Your conversations, projects and Crew live here.';
    const prob = coreProblem(s, models);
    const status = el('div', { class: 'hc-status', 'data-action': 'status' },
      el('div', { class: 'hc-big', text: running ? 'Your AI is running' : e.status === 'starting' ? 'Starting your AI' : e.status === 'error' ? 'Your AI stopped' : settingUp ? 'Setting up your AI' : 'Your AI is stopped' }),
      el('div', { class: 'mmuted small', text: m ? m.name : 'No model yet. Add one under Models.' }),
      prob ? problemCard(prob) : null, packSlot());
    const unifiedMem = (s.hardware.gpu && s.hardware.gpu.vendor === 'apple') || s.hardware.backend === 'metal';
    const stats = el('div', { class: 'hc-stats' },
      // Apple Silicon: one memory shared by the CPU and GPU (WP-U5: no made-up "GPU memory" figure).
      !unifiedMem && (live.vramTotal || s.hardware.gpu) ? el('div', { class: 'hc-stat', 'data-gpu': '1' }, el('div', { class: 'k', text: `GPU memory${s.hardware.gpu ? `, ${s.hardware.gpu.name}` : ''}` }),
        el('div', { class: 'v', text: gpuLine(live) }), el('div', { class: 'mmeter' }, el('span', { style: `width:${pct(live.vramUsed, live.vramTotal)}%` }))) : null,
      el('div', { class: 'hc-stat' }, el('div', { class: 'k', text: unifiedMem ? `Memory, shared with the GPU${s.hardware.gpu && s.hardware.gpu.name ? `, ${s.hardware.gpu.name}` : ''}` : 'Memory' }), el('div', { class: 'v', text: `${fmtBytes(live.ramUsed || 0)} of ${fmtBytes(live.ramTotal || 0)}` }), el('div', { class: 'mmeter' }, el('span', { style: `width:${pct(live.ramUsed, live.ramTotal)}%` }))),
      el('div', { class: 'hc-stat' }, el('div', { class: 'k', text: 'Speed, last answer' }), el('div', { class: 'v', text: s.speed.lastTps ? `${s.speed.lastTps} tokens a second` : 'No answer yet' }), el('div', { class: 'k', text: `${s.speed.requests} ${Number(s.speed.requests) === 1 ? 'answer' : 'answers'}` })),
      el('div', { class: 'hc-stat' }, el('div', { class: 'k', text: 'Runs on' }), el('div', { class: 'v', text: ({ vulkan: 'GPU (Vulkan)', cuda: 'GPU (CUDA)', metal: 'GPU (Metal)', cpu: 'CPU' })[e.backend || s.hardware.backend] || s.hardware.backend }), el('div', { class: 'k', text: `${s.hardware.cpuCores} CPU cores` })));
    const tabs = el('div', { class: 'hc-tabs', role: 'tablist', id: 'nav', 'aria-label': 'This computer' }, SECTIONS.map((id) => el('button', {
      type: 'button', role: 'tab', 'data-page': id, 'aria-selected': String(page === id), 'aria-current': page === id ? 'page' : 'false', text: SECTION_LABEL[id], onclick: () => go(id) })));
    return el('div', { class: 'hc-head' },
      el('div', { class: 'hc-title' },
        el('div', {}, el('h1', {}, el('span', { text: 'This computer' }), pill), el('p', { class: 'hc-line' }, el('span', { class: `dot ${running ? 'on' : ''}` }), line)),
        el('div', { class: 'mrow' },
          el('button', { type: 'button', class: 'btn', text: 'Logs', onclick: () => go('logs') }),
          running ? el('button', { type: 'button', class: 'btn', 'data-action': 'server.stop', text: 'Stop', onclick: act(() => api('POST', '/engine/stop')) })
            : el('button', { type: 'button', class: 'btn btn-primary', 'data-action': 'server.start', text: 'Start', disabled: !s.models.installed.length || e.status === 'starting', onclick: act(() => api('POST', '/engine/start')) }),
          el('button', { type: 'button', class: 'btn', 'data-action': 'server.restart', text: 'Restart', disabled: !running, onclick: act(() => api('POST', '/engine/restart'), 'Restarted') }),
          s.mode === 'local' ? el('button', { type: 'button', class: 'btn', text: 'Open its chats', title: 'Conversations on this Teknik Core, signed in', onclick: act(() => native('openTeknik')) }) : null)),
      status, stats, tabs);
  }
  // A newer Teknik Core for this app (the pack): what runs, what comes, and Restart.
  function packSlot() {
    const slot = el('div', { class: 'hc-pack', 'data-pack-update': '' });
    hereStatus().then((st) => {
      const u = packUpdate(st); if (!u) return;
      slot.dataset.packUpdate = u.ready ? 'ready' : 'downloading';
      slot.replaceChildren(el('p', { class: 'mmuted small', text: `Teknik Core update. ${packUpdateText(u)}` }),
        el('button', { type: 'button', class: 'btn btn-sm', text: 'Restart Teknik Core', onclick: async () => { await restartCore().catch(() => {}); setTimeout(refresh, 1500); } }));
    });
    return slot;
  }
  // The one place a problem with Teknik Core here is shown: what happened and the next step.
  function problemCard(p) {
    const btn = (id) => ({
      start: el('button', { type: 'button', class: 'btn btn-sm btn-primary', 'data-problem': 'start', text: 'Start', onclick: act(() => api('POST', '/engine/start')) }),
      restart: el('button', { type: 'button', class: 'btn btn-sm', 'data-problem': 'restart', text: 'Restart', onclick: act(() => api('POST', '/engine/restart'), 'Restarted') }),
      smaller: el('button', { type: 'button', class: 'btn btn-sm btn-primary', 'data-problem': 'smaller', text: 'Use a smaller model', onclick: act(async () => {
        const r = await api('POST', '/models/use-smaller');
        say(r.downloading ? `Downloading ${r.name}. It takes over when it is done.` : `${r.name} is your Main model now.`);
      }) }),
      models: el('button', { type: 'button', class: 'btn btn-sm', 'data-problem': 'models', text: 'Open Models', onclick: () => go('models') }),
      logs: el('button', { type: 'button', class: 'btn btn-sm', 'data-problem': 'logs', text: 'Logs', onclick: () => go('logs') }),
    })[id];
    return el('div', { class: `hc-problem${p.tone === 'bad' ? ' bad' : ''}`, role: 'status', 'data-problem-kind': p.title, title: p.detail || '' },
      el('b', { text: p.title }), el('p', { text: p.text }), ...p.actions.map(btn));
  }
  function gpuLine(live) {
    const used = live.vramUsed != null ? (live.vramTotal ? `${fmtBytes(live.vramUsed)} of ${fmtBytes(live.vramTotal)}` : `${fmtBytes(live.vramUsed)} in use`) : live.vramTotal ? `${fmtBytes(live.vramTotal)}, use not available` : 'not available';
    return [used, live.gpuBusy != null ? `${live.gpuBusy}% busy` : null, live.gpuTempC != null ? `${live.gpuTempC} C` : null].filter(Boolean).join(', ');
  }
  const measuredText = (m) => (m && m.measured ? `Uses ${fmtBytes(m.measured.bytes)} of GPU memory (measured)` : null);

  // ---------- models: a table (yours), add a model (recommended, search, link), voice and images, folders ----------
  function roleSelect(m) {
    const sel = el('select', { class: 'input hc-role', 'aria-label': `Default for, ${m.name}`, 'data-action': 'models.role', disabled: !m.installed },
      el('option', { value: '', text: 'Not set', selected: !(m.roles || []).length }),
      ...['main', 'coder', 'fast'].map((r) => el('option', { value: r, text: ROLE_LABEL[r], selected: (m.roles || [])[0] === r ? 'selected' : null })));
    sel.addEventListener('change', act(async () => { if (sel.value) await api('POST', `/models/${m.id}/role`, { role: sel.value }); }, null));
    return sel;
  }
  function modelRow(m) {
    const p = progress[m.id] || (m.downloading ? m.downloading : null);
    const downloading = p && !p.finished && !p.error;
    const more = el('button', { type: 'button', class: 'ib', 'aria-label': `More for ${m.name}`, title: 'More', html: '<svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="18" cy="12" r="1"/></svg>' });
    more.addEventListener('click', () => editSheet(m));
    return el('div', { class: 'hc-mrow', role: 'row', 'data-model': m.id },
      el('div', { class: 'c-name', role: 'cell' }, el('b', { text: m.name }), m.quant ? el('span', { class: 'mmuted small', text: ` ${m.quant}` }) : null, ...labelBadges(m.labels || { vision: m.vision }),
        m.measured ? el('div', { class: 'mmuted small', 'data-measured': '1', text: measuredText(m) }) : null),
      el('div', { class: 'c-role', role: 'cell' }, downloading ? el('span', { class: 'mmuted', text: 'Not set' }) : roleSelect(m)),
      el('div', { class: 'c-size', role: 'cell', text: fmtBytes(m.size) }),
      el('div', { class: 'c-fit', role: 'cell' }, downloading ? meter(p.done, p.total || m.size, `${fmtBytes(p.done || 0)}${p.bps ? `, ${fmtBytes(p.bps)}/s` : ''}`) : fitBadge(m.fits, m.fitLabel)),
      el('div', { class: 'c-act', role: 'cell' }, downloading ? el('button', { type: 'button', class: 'btn btn-sm', text: 'Cancel', onclick: act(() => api('POST', `/models/${m.id}/cancel`)) })
        : m.installed ? [el('button', { type: 'button', class: 'btn btn-sm', 'data-action': 'models.remove', 'aria-label': `Remove ${m.name}`, text: 'Remove', onclick: removeModel(m) }), more] : null));
  }
  // Remove one model: its size, what it frees, and that it stops first if it is loaded.
  const removeModel = (m) => act(async () => {
    const held = (m.roles || []).map((r) => ROLE_LABEL[r]).join(' and ');
    if (!confirm(`Remove ${m.name} (${fmtBytes(m.size)})? This frees ${fmtBytes(m.size)} of disk.${held ? ` It is your ${held} model${state.engine.status === 'running' ? ' and stops first' : ''}; another model takes over.` : ''} Your own copy in another folder is only forgotten, never deleted.`)) return;
    await api('DELETE', `/models/${m.id}`);
    say(`Removed ${m.name}`);
  });
  // The memory budget for what this computer has now: the roles' models (one loaded at a time) and the add-ons.
  function budgetCard() {
    const mem = models && models.memory; if (!mem) return null;
    const all = [...models.data, ...(models.yours || [])];
    const pick = (r) => { const id = (models.roles || {})[r]; const x = id && all.find((y) => y.id === id); return x ? { ...x } : null; };
    const inst = (extras && extras.installed) || {};
    const b = budgetFrom(mem, { main: pick('main'), coder: pick('coder'), fast: pick('fast'), voice: !!(extras && (extras.voice || inst.voice)), speech: !!(extras && extras.speech), images: extras && (extras.images || inst.images) ? (extras.imageModel || inst.imageModel || 'zimage') : null });
    return el('div', { class: 'hc-budget', 'data-section': 'budget' }, hardwareSummary(mem), budgetBar(mem, b),
      el('p', { class: 'mmuted small' }, el('a', { href: '#', text: 'Change how much memory is kept free', onclick: (ev) => { ev.preventDefault(); go('settings', 'memory-reserve'); } })));
  }
  function yours() { return [...models.data.filter((m) => m.installed || m.downloading || (progress[m.id] && !progress[m.id].finished && !progress[m.id].error)), ...(models.yours || [])]; }
  function modelTable() {
    const list = yours();
    return el('div', { class: 'hc-table', role: 'table', 'aria-label': 'Models on this computer', 'data-action': 'models.list' },
      el('div', { class: 'hc-mrow hc-thead', role: 'row' }, ...['Model', 'Default for', 'Size', 'Fit on this computer', ''].map((t) => el('div', { role: 'columnheader', text: t }))),
      ...(list.length ? list.map(modelRow) : [el('div', { class: 'hc-empty', text: 'No models yet. Add one: Teknik shows what fits this computer.' })]));
  }
  // A recommended model: size, fit and one button.
  function recRow(m) {
    const p = progress[m.id] || (m.downloading ? m.downloading : null);
    const busy = p && !p.finished && !p.error;
    return el('div', { class: 'hc-rec' },
      el('div', { class: 'hc-rec-t' }, el('b', { text: m.name }), el('span', { class: 'mmuted small', text: m.blurb || '' }),
        el('span', { class: 'mrow small' }, fitBadge(m.fits, m.fitLabel), el('span', { class: 'mmuted', text: fmtBytes(m.size) }), models.recommended === m.id ? el('span', { class: 'mbadge ok', text: 'Recommended' }) : null, m.found ? el('span', { class: 'mbadge ok', text: 'Found on this computer' }) : null)),
      busy ? meter(p.done, p.total || m.size) : m.found ? el('button', { type: 'button', class: 'btn btn-primary', title: m.found[0], text: 'Use the copy on this computer', onclick: act(() => api('POST', `/models/${m.id}/download`), `${m.name} is ready (used where it is, nothing downloaded)`) })
        : el('button', { type: 'button', class: 'btn btn-primary', 'data-action': 'models.add', disabled: m.fits === 'no', text: 'Download', onclick: act(() => api('POST', `/models/${m.id}/download`)) }));
  }
  const hfAdapter = () => ({
    search: (q, unc) => api('GET', unc ? '/hf/search?uncensored=1' : `/hf/search?q=${encodeURIComponent(q)}`),
    repo: (id) => api('GET', `/hf/repo?id=${encodeURIComponent(id)}`),
    add: (b) => api('POST', '/hf/add', { repo: b.repo, quant: b.quant, role: b.role }),
    link: (text) => api('POST', '/hf/link', { ref: text }),
    addFile: (b) => api('POST', '/hf/add', { repo: b.repo, file: b.file, role: b.role }),
  });
  let addOpen = null;
  function addSheet(tab = 'recommended') {
    const body = el('div', { class: 'hc-add' });
    const tabs = [['recommended', 'Recommended for this computer'], ['search', 'Find on Hugging Face'], ['link', 'Paste a link']];
    let cur = tab;
    const draw = () => {
      const rec = models.data.filter((m) => !yours().includes(m));
      body.replaceChildren(
        el('div', { class: 'seg', role: 'tablist' }, tabs.map(([id, label]) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(cur === id), text: label, onclick: () => { cur = id; draw(); } }))),
        cur === 'recommended' ? el('div', { class: 'hc-recs' }, rec.length ? rec.map(recRow) : el('p', { class: 'mmuted', text: 'You have every recommended model.' }))
          : cur === 'search' ? hfFinder(hfAdapter(), { toast, onAdded: () => { if (addOpen) addOpen.close(); refresh(); } })
            : hfLink(hfAdapter(), { toast, onAdded: () => { if (addOpen) addOpen.close(); refresh(); } }));
    };
    draw();
    addOpen = openSheet('Add a model', body, { wide: true, onClose: () => { addOpen = null; } });
    addOpen.redraw = draw;
  }
  function editSheet(m) {
    const t = (models.tuning || {})[m.id] || {};
    const ctx = el('input', { class: 'input', type: 'number', min: '512', step: '512', value: t.ctx || '' });
    const ncm = el('input', { class: 'input', type: 'number', min: '0', value: t.nCpuMoe ?? '' });
    const ngl = el('input', { class: 'input', type: 'number', min: '0', value: t.ngl ?? '' });
    const vis = el('input', { type: 'checkbox', checked: t.vision !== false });
    const extra = el('input', { class: 'input', placeholder: '--temp 0.7 --top-p 0.9', value: (t.extraArgs || []).join(' ') });
    let s = null;
    const done = (fn, msg) => act(async () => { await fn(); if (s) s.close(); }, msg);
    const held = (m.roles || []).map((r) => ROLE_LABEL[r]).join(' and ');
    const body = el('div', { class: 'hc-form' },
      el('p', { class: 'mmuted small', text: `${m.repo ? `${m.repo}${m.quant ? `, ${m.quant}` : ''}. ` : ''}${t.auto ? 'Tuned automatically for this computer.' : 'Custom tuning.'}` }),
      el('label', { class: 'field' }, el('span', { text: 'Context (tokens)' }), ctx),
      el('label', { class: 'field' }, el('span', { text: 'MoE layers kept in RAM (n-cpu-moe)' }), ncm),
      el('label', { class: 'field' }, el('span', { text: 'Layers on the GPU (ngl)' }), ngl),
      m.vision ? el('label', { class: 'hc-check' }, vis, 'Read images (uses the image reader)') : null,
      el('label', { class: 'field' }, el('span', { text: 'Extra llama.cpp flags (sampling and performance only)' }), extra),
      el('div', { class: 'mrow' },
        el('button', { type: 'button', class: 'btn btn-primary', text: 'Save', onclick: done(async () => {
          const tuning = { ctx: Number(ctx.value), nCpuMoe: Number(ncm.value), ngl: Number(ngl.value), extraArgs: extra.value.trim() ? extra.value.trim().split(/\s+/) : [] };
          if (m.vision) tuning.vision = vis.checked;
          await api('PATCH', `/models/${m.id}`, { tuning });
        }, 'Saved') }),
        el('button', { type: 'button', class: 'btn', text: 'Auto', onclick: done(() => api('PATCH', `/models/${m.id}`, { tuning: { auto: true } }), 'Tuned for this computer') }),
        el('span', { class: 'spacer' }),
        el('button', { type: 'button', class: 'btn btn-danger', 'data-action': 'models.delete', text: 'Delete', onclick: done(async () => {
          if (confirm(`Delete ${m.name} (${fmtBytes(m.size)})?${held ? ` It is your ${held} model; another model takes over.` : ''} You can download it again later.`)) await api('DELETE', `/models/${m.id}`);
        }) })));
    s = openSheet(m.name, body);
  }

  let extras = null; let folders = null;
  function extrasCard() {
    if (!extras) { api('GET', '/extras').then((x) => { extras = x; render(); }).catch(() => {}); return null; }
    const inst = extras.installed || {}; const sel = { voice: extras.voice || inst.voice, images: extras.images || inst.images, imageModel: extras.imageModel };
    const av = extras.available || { voice: { ok: true }, images: { ok: true } };
    const v = el('input', { type: 'checkbox', checked: !!sel.voice && av.voice.ok, disabled: !av.voice.ok }); const im = el('input', { type: 'checkbox', checked: !!sel.images && av.images.ok, disabled: !av.images.ok });
    const why = (r) => (r ? el('p', { class: 'mmuted small', 'data-unavailable': '1', text: r }) : null);
    const radio = (k, t) => el('label', { class: 'hc-check' }, el('input', { type: 'radio', name: 'm-img', checked: sel.imageModel === k, onchange: () => { extras.imageModel = k; } }), `${t} (${inst[k] ? 'installed' : fmtBytes(extras.sizes[k])})`);
    return el('div', { id: 'extras', 'data-section': 'extras' }, h2('Voice and images'), card(
      el('label', { class: 'hc-check' }, v, `Voice: talk and listen, on the CPU (${inst.voice ? 'installed' : fmtBytes(extras.sizes.voice)})`), why(av.voice.reason),
      el('label', { class: 'hc-check' }, im, av.images.ok ? 'Images: make pictures' : 'Images: not available on this computer'), why(av.images.reason),
      av.images.ok ? el('div', { class: 'hc-indent' }, radio('zimage', 'Z-Image Turbo, fast'), radio('chroma', 'Chroma1-HD, uncensored, better people')) : null,
      (extras.skipped || []).length ? el('div', {}, extras.skipped.map((x) => el('p', { class: 'merror small', text: `${x.part} was skipped: ${x.reason}` }))) : null,
      extras.downloading && extras.downloading.length ? el('p', { class: 'mmuted small', text: `Downloading: ${extras.downloading.map((d) => d.replace(/^extra:/, '')).join(', ')}` }) : null,
      el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn btn-primary', 'data-action': 'extras.set', text: 'Save', onclick: act(async () => { await api('POST', '/extras', { voice: v.checked, images: im.checked, imageModel: extras.imageModel }); extras = null; }, 'Saved. Missing files download in the background.') }))));
  }
  function foldersCard() {
    if (!folders) { api('GET', '/folders').then((x) => { folders = x; render(); }).catch(() => {}); return null; }
    const add = el('input', { class: 'input', placeholder: '/mnt/Storage2TB/models', 'aria-label': 'A folder with models' });
    return el('div', { 'data-section': 'models-folder' }, h2('Where models are kept'), card(
      el('p', { class: 'mmuted small', text: 'New models download into the models folder. Models in the other folders are used where they are, never copied.' }),
      el('div', { 'data-action': 'models.folders' }, folders.folders.map((f) => el('div', { class: 'hc-frow' }, el('span', { class: 'code', text: f.path }), f.primary ? el('span', { class: 'mbadge ok', text: 'Models folder' }) : null,
        el('span', { class: 'mmuted small', text: `${f.models} models${f.free != null ? `, ${fmtBytes(f.free)} free` : ''}` }),
        !f.primary ? el('button', { type: 'button', class: 'btn btn-sm', text: 'Use for new models', onclick: act(async () => { await api('POST', '/folders/primary', { path: f.path }); folders = null; }, 'New models go here now') }) : null,
        f.added ? el('button', { type: 'button', class: 'btn btn-sm', text: 'Remove', onclick: act(async () => { if (confirm('Stop using models from this folder? The files stay where they are.')) { await api('POST', '/folders/remove', { path: f.path }); folders = null; } }) }) : null))),
      el('div', { class: 'mrow' }, add, el('button', { type: 'button', class: 'btn', text: 'Add folder', onclick: act(async () => { const r = await api('POST', '/folders/add', { path: add.value }); folders = null; say(r.adopted.length ? `Found ${r.adopted.length} models` : 'Folder added'); }) }),
        el('button', { type: 'button', class: 'btn', text: 'Make it the models folder', onclick: act(async () => { await api('POST', '/folders/primary', { path: add.value }); folders = null; }, 'New models go there now') }),
        el('button', { type: 'button', class: 'btn', 'data-action': 'models.rescan', text: 'Find models on this computer', onclick: act(async () => { const r = await api('POST', '/models/rescan'); folders = null; say(r.adopted.length ? `Found: ${r.adopted.join(', ')}` : 'Nothing new found'); }) }))));
  }
  function modelsHead() {
    return h2('Models on this computer', el('div', { class: 'mrow' },
      el('button', { type: 'button', class: 'btn', 'data-action': 'models.find', text: 'Find on Hugging Face', onclick: () => addSheet('search') }),
      el('button', { type: 'button', class: 'btn btn-primary', 'data-action': 'models.open-add', text: 'Add a model', onclick: () => addSheet('recommended') })));
  }
  function pageModels() {
    if (!models) return [el('p', { class: 'mmuted', text: 'Loading...' })];
    const token = el('input', { class: 'input', type: 'password', placeholder: 'hf_... (only for gated models)', autocomplete: 'off', 'aria-label': 'Hugging Face token' });
    return [budgetCard(), modelsHead(), modelTable(), extrasCard(), foldersCard(),
      h2('Hugging Face token'), card(el('p', { class: 'mmuted small', text: 'Only needed for gated models. It stays on this computer.' }),
        el('div', { class: 'mrow' }, token, el('button', { type: 'button', class: 'btn', text: 'Save token', onclick: act(() => api('POST', '/hf/token', { token: token.value }), 'Saved') })))];
  }

  // ---------- overview: the models table, the folders the AI can work in, how Teknik Core behaves here ----------
  function pageHome() {
    if (!models) return [el('p', { class: 'mmuted', text: 'Loading...' })];
    const st = state.settings || {};
    const auto = el('input', { type: 'checkbox', 'data-autostart': '1', 'aria-label': 'Start with my computer' });
    native('getAutostart').then((on) => { auto.checked = !!on; }).catch(() => {});
    auto.addEventListener('change', () => native('setAutostart', { enabled: auto.checked }).catch((e) => say(String(e), true)));
    const behave = el('div', { class: 'hc-card hc-rows', 'data-section': 'behaviour' },
      el('label', { class: 'hc-trow' }, el('span', { class: 'hc-trow-t' }, el('b', { text: 'Start with my computer' })), el('span', { class: 'switch' }, auto, el('span'))),
      toggleRow('Start the AI when Teknik Core starts', null, st.autoStart, (on) => act(() => api('POST', '/settings', { engine: { autoStart: on } }))()),
      state.mode === 'local' ? toggleRow('Let my phone and other devices use it', 'On your home network. Set a password under Connections.', state.core && state.core.lan, (on) => act(() => api('POST', '/settings', { core: { lan: on } }), 'Saved. Restart Teknik Core to apply')()) : null);
    return [budgetCard(), modelsHead(), modelTable(),
      el('div', { class: 'hc-split' },
        el('div', {}, h2('Folders the AI can work in'), el('p', { class: 'mmuted small', text: 'Projects and Hands-on on this computer stay inside these. The AI asks before it changes anything unless you allowed it.' }), sharedFoldersCard(true)),
        el('div', {}, h2('On this computer'), el('p', { class: 'mmuted small', text: 'How Teknik Core behaves here.' }), behave,
          h2('Desktop control'), desktopControlCard()))];
  }

  // ---------- desktop control (contracts section 44) ----------
  // The one place it is turned on: this page talks to the runtime on this computer (control API /computer-use).
  // Linux installs the tools it needs (Linux asks for the password), macOS opens the permission panes, Windows needs
  // nothing. Teknik Core and other devices can only turn it off.
  let cu = null; let cuBusy = false; let cuPoll = null;
  const CU_BADGE = { ready: ['ok', 'Ready'], installing: ['', 'Installing'], checking: ['', 'Checking'], needs_permission: ['warn', 'Needs you'], unsupported: ['bad', 'Not available here'] };
  function cuLoad(recheck) {
    return api('GET', `/computer-use${recheck ? '?recheck=1' : ''}`).then((x) => { cu = x; }).catch((e) => { cu = { error: e.message }; }).then(() => { cuSchedule(); render(); });
  }
  // While it installs or checks, look again every 1.5 s.
  function cuSchedule() {
    clearTimeout(cuPoll);
    if (!closed && cu && ['installing', 'checking'].includes(cu.state)) cuPoll = setTimeout(() => cuLoad(false), 1500);
  }
  const cuPost = (body, okMsg) => async () => {
    cuBusy = true; render();
    try { cu = await api('POST', '/computer-use', body); if (okMsg && cu.state === 'ready') say(okMsg); } catch (e) { say(e.message, true); } finally { cuBusy = false; cuSchedule(); render(); }
  };
  function desktopControlCard() {
    if (!cu) { cuLoad(false); return el('div', { class: 'hc-rows hc-cu', 'data-section': 'desktop-control' }, el('p', { class: 'mmuted small hc-cu-body', text: 'Checking...' })); }
    const box = el('div', { class: 'hc-rows hc-cu', 'data-section': 'desktop-control', 'data-cu-state': cu.error ? 'error' : cu.state });
    if (cu.error) { box.append(el('p', { class: 'mmuted small hc-cu-body', text: `Start Teknik Core first, then turn this on. (${cu.error})` })); return box; }
    box.append(toggleRow('Let the AI use this computer', 'In Hands-on chats it can see the screen and use the mouse and keyboard in any app. Turn it on only while you can watch.', cu.on,
      (on) => cuPost({ on }, on ? 'Desktop control is on' : null)(), { 'data-cu': 'switch', disabled: cuBusy || cu.state === 'installing' }));
    if (!cu.on) return box;
    const [tone, label] = CU_BADGE[cu.state] || ['', cu.state];
    const body = el('div', { class: 'hc-cu-body' }, el('div', { class: 'mrow' }, el('span', { class: `mbadge ${tone}`, 'data-cu': 'badge', text: label }),
      cu.state === 'installing' ? el('span', { class: 'hc-cu-spin', 'aria-hidden': 'true' }) : null));
    const text = cu.state === 'ready'
      ? `To stop it at any time, press ${cu.hotkey || 'the stop key'}, push the mouse into the top-left corner of the screen, or press Stop in the chat.`
      : cu.message;
    if (text) body.append(el('p', { class: 'small hc-cu-msg', 'data-cu': 'message', text }));
    if (cu.command) {
      body.append(el('div', { class: 'hc-cu-cmd' }, el('code', { class: 'code', 'data-cu': 'command', text: cu.command }),
        el('button', { type: 'button', class: 'btn btn-sm', text: 'Copy', onclick: () => copy(cu.command) })));
    }
    const row = el('div', { class: 'mrow' });
    if (cu.state === 'needs_permission' && cu.action === 'install') row.append(el('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-cu': 'install', disabled: cuBusy, text: 'Install', onclick: cuPost({ action: 'install' }, 'Desktop control is ready') }));
    if (cu.state === 'needs_permission' && cu.panes) for (const p of cu.panes) row.append(el('button', { type: 'button', class: 'btn btn-sm', 'data-cu': `pane-${p.id}`, text: `Open ${p.label} settings`, onclick: cuPost({ action: 'pane', pane: p.id }) }));
    if (cu.state === 'needs_permission') row.append(el('button', { type: 'button', class: 'btn btn-sm', 'data-cu': 'check', disabled: cuBusy, text: 'Check again', onclick: async () => { await cuLoad(true); if (cu.state === 'ready') say('Desktop control is ready'); } }));
    if (row.childNodes.length) body.append(row);
    box.append(body);
    return box;
  }
  // macOS: back from System Settings, look at the permissions again.
  const onFocus = () => { if (cu && cu.on && cu.state === 'needs_permission' && api) cuLoad(true); };
  window.addEventListener('focus', onFocus);

  // ---------- connections ----------
  let conn = null; let remote = null; let serve = null;
  // A phone (contracts 47.5): other devices use its AI only after the owner turns this on, here on the phone.
  function phoneServeCard() {
    if (!serve) { api('GET', '/phone-link').then((r) => { serve = r; render(); }).catch((e) => { serve = { error: e.message }; render(); }); }
    const on = !!(serve && serve.serving);
    const box = el('input', { type: 'checkbox', 'data-action': 'phone.serve', checked: on, disabled: !serve || !!serve.error, onchange: act(async () => {
      const r = await api('PUT', '/phone-link/serving', { on: !on });
      serve = { ...(serve || {}), serving: r.serving, network: r.network };
    }, on ? 'Other devices can no longer use this phone' : 'Other devices can link to this phone now') });
    return [h2('Other devices'), card(
      el('p', { class: 'mmuted', text: 'A laptop or another phone can use the AI on this phone, the same way a phone uses a computer: scan a code once, at home or away.' }),
      el('label', { class: 'hc-check' }, box, 'Let other devices use this phone\'s AI'),
      el('p', { class: 'mmuted small', 'data-serve-note': '1', text: 'Off unless you turn it on. While it is on and someone uses it, this phone does the work: the battery drains faster and the phone can get warm. Turning it off, or stopping Teknik Core, ends every link at once.' }),
      on ? el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn btn-primary', id: 'here-phone-link', 'data-action': 'phone.link', text: 'Link a device', onclick: () => openPhoneSheet() })) : null,
      serve && serve.error ? el('p', { class: 'mmuted small', text: serve.error }) : null)];
  }
  function pageConnections() {
    const s = state; const ep = s.endpoint; const out = [el('div', { hidden: true, 'data-action': 'connection.status' })];
    if (conn) out.push(el('p', { class: 'mmuted small', text: conn.core ? `${conn.mode === 'attach' ? 'Joined' : 'Your Core'}: ${conn.core} (${conn.connected ? 'connected' : 'not connected'})` : 'Not linked to a Core' }));
    else api('GET', '/connection').then((c) => { conn = c; render(); }).catch(() => {});
    if (s.mode === 'local' && phoneCoreHere()) {
      out.push(...phoneServeCard());
    } else if (s.mode === 'local') {
      // Phone link (contracts section 46): one scan, no address, at home and away. The browser card below stays for
      // a plain browser on the same network.
      out.push(h2('Your phone'), card(el('p', { class: 'mmuted', text: 'Show a code here and scan it with the Teknik app on your phone. It reaches this computer at home and away, with nothing to type.' }),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn btn-primary', id: 'here-phone-link', 'data-action': 'phone.link', text: 'Link a phone', onclick: () => openPhoneSheet() }))));
      const pw = el('input', { class: 'input', type: 'password', autocomplete: 'new-password', placeholder: 'At least 10 characters', 'aria-label': 'Password for other devices' });
      out.push(h2('A browser on your network'), card(el('p', { class: 'mmuted', text: 'Let a web browser on another device of your home network open this Core with a password. The Teknik app on a phone does not need this.' }),
        el('label', { class: 'hc-check' }, el('input', { type: 'checkbox', checked: s.core.lan, onchange: act(() => api('POST', '/settings', { core: { lan: !s.core.lan } }), 'Saved. Restart Teknik Core to apply') }), 'Allow devices on my network'),
        s.core.lanUrl ? el('div', { class: 'code', text: s.core.lanUrl }) : null,
        el('label', { class: 'field' }, el('span', { text: 'Password for signing in from other devices' }), pw),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', text: 'Set password', onclick: act(() => api('POST', '/core/password', { password: pw.value }), 'Password set') }))));
    } else if (s.mode === 'attach') {
      out.push(h2('Your Teknik Core'), card(el('div', { class: 'code', text: s.attach.core }),
        el('p', { class: 'mmuted', text: s.node && s.node.connected ? 'Connected. That Teknik Core sends model work to this computer.' : 'Not connected right now. It retries on its own.' }),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn btn-danger', text: 'Disconnect', onclick: act(async () => { if (confirm('Disconnect from this server?')) await api('POST', '/attach/disconnect'); }) }))));
    }
    out.push(remoteCard());
    out.push(h2('Local AI endpoint'), card(
      el('p', { class: 'mmuted', text: 'An OpenAI-compatible address for any app on this computer that speaks the OpenAI API: Teknik, the terminal agent, your scripts. Use the model names main, coder or quick.' }),
      el('label', { class: 'hc-check' }, el('input', { type: 'checkbox', checked: ep.enabled, onchange: act(() => api('POST', '/settings', { endpoint: { enabled: !ep.enabled } })) }), 'Turn on the local endpoint'),
      ep.url ? el('div', { class: 'mrow' }, el('div', { class: 'code', text: ep.url }), el('button', { type: 'button', class: 'btn btn-sm', text: 'Copy', onclick: () => copy(ep.url) })) : null,
      el('label', { class: 'hc-check' }, el('input', { type: 'checkbox', checked: ep.lan, disabled: !ep.enabled, onchange: act(() => api('POST', '/settings', { endpoint: { lan: !ep.lan } })) }), 'Also on my network (needs the key)'),
      ep.lanUrl ? el('div', { class: 'code', text: ep.lanUrl }) : null,
      el('div', { class: 'field' }, el('span', { text: 'Key' }), el('div', { class: 'mrow' }, el('div', { class: 'code', text: ep.key }), el('button', { type: 'button', class: 'btn btn-sm', text: 'Copy', onclick: () => copy(ep.key) }),
        el('button', { type: 'button', class: 'btn btn-sm', text: 'New key', onclick: act(() => api('POST', '/settings', { endpoint: { newKey: true } }), 'New key made') })))));
    return out;
  }
  function openPhoneSheet() {
    const p = computerPanel(controlLinkApi((m, path, b) => api(m, path, b)), { toast: (t, kind) => say(t, kind === 'error') });
    const unPhone = phoneWords(p.node);
    openSheet(phoneCoreHere() ? 'Use this phone\'s AI on another device' : 'Use Teknik on your phone', p.node, { wide: true, onClose: () => { unPhone(); p.stop(); } });
  }
  // Away from home: the user's own address (VPN, tunnel or reverse proxy), Tailscale when it is here, or a server Core.
  function remoteCard() {
    if (!remote) { api('GET', '/remote').then((r) => { remote = r; render(); }).catch((e) => { remote = { error: e.message, steps: [], tailscale: {} }; render(); }); return el('div', { 'data-action': 'remote.status' }, h2('Away from home'), card(el('p', { class: 'mmuted', text: 'Checking...' }))); }
    const ts = remote.tailscale || {};
    const own = el('input', { class: 'input', type: 'url', placeholder: 'https://core.example.com', value: remote.publicUrl || '', 'aria-label': 'Your address from outside' });
    return el('div', { 'data-action': 'remote.status' }, h2('Away from home'), card(
      remote.error ? el('p', { class: 'merror', text: remote.error }) : null,
      el('p', { class: 'mmuted', text: 'The Teknik app on a phone needs none of this: link it above. For a browser or other apps away from home, reach this computer in any of these ways. Pick the one you already use.' }),
      remote.options && remote.mode !== 'attach' ? el('ul', { class: 'small' }, remote.options.map((o) => el('li', {}, el('strong', { text: `${o.title}: ` }), o.detail))) : null,
      el('div', { class: 'mrow small' }, el('span', { class: `mbadge ${ts.running ? 'ok' : 'warn'}`, text: ts.running ? 'Tailscale connected' : ts.installed ? 'Tailscale not connected' : 'Tailscale not found' }),
        ts.dnsName || ts.ip ? el('span', { class: 'mmuted', text: ts.dnsName || ts.ip }) : null),
      remote.url ? el('div', { class: 'mrow' }, el('div', { class: 'code', text: remote.url }), el('button', { type: 'button', class: 'btn btn-sm', text: 'Copy', onclick: () => copy(remote.url) })) : null,
      remote.steps && remote.steps.length ? el('ol', { class: 'small' }, remote.steps.map((x) => el('li', { text: x }))) : null,
      remote.serveCommand && ts.installed && !remote.https ? el('div', { class: 'mrow' }, el('div', { class: 'code', text: remote.serveCommand }), el('button', { type: 'button', class: 'btn btn-sm', text: 'Copy', onclick: () => copy(remote.serveCommand) })) : null,
      remote.mode !== 'attach' ? el('label', { class: 'field' }, el('span', { text: 'Your address from outside, if you set one up (shown here and used for links)' }),
        el('div', { class: 'mrow' }, own, el('button', { type: 'button', class: 'btn', text: 'Save', onclick: act(async () => { await api('POST', '/settings', { core: { publicUrl: own.value.trim() } }); remote = null; }, 'Saved') }))) : null,
      el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', text: 'Check again', onclick: () => { remote = null; render(); } }))));
  }

  // ---------- memory ----------
  let mem = null; let memQ = ''; let memErr = null;
  async function loadMem() {
    try { const [o, list] = await Promise.all([api('GET', '/memory?view=overview'), memQ ? api('GET', `/memory?q=${encodeURIComponent(memQ)}`) : null]); mem = { ...o, memories: list ? list.memories : o.memories }; memErr = null; }
    catch (e) { memErr = e.message; mem = { memories: [], projects: [], crew: [] }; }
    render();
  }
  function pageMemory() {
    if (!mem) { loadMem(); return [el('p', { class: 'mmuted', text: 'Loading...' })]; }
    const add = el('input', { class: 'input', placeholder: 'Something Teknik should remember about you', 'aria-label': 'New memory' });
    const q = el('input', { class: 'input', type: 'search', placeholder: 'Search memories', 'aria-label': 'Search memories', value: memQ, onkeydown: (ev) => { if (ev.key === 'Enter') { memQ = ev.target.value; mem = null; render(); } } });
    return [el('p', { class: 'mmuted', text: 'What Teknik on this computer remembers about you, your projects and your Crew. It is sent with every conversation.' }),
      memErr ? el('p', { class: 'merror', text: memErr }) : null,
      card(el('div', { class: 'mrow' }, add, el('button', { type: 'button', class: 'btn btn-primary', 'data-action': 'memory.add', text: 'Remember', onclick: act(async () => { if (add.value.trim()) { await api('POST', '/memory', { text: add.value }); mem = null; } }, 'Remembered') })),
        el('div', { class: 'mrow', 'data-action': 'memory.list' }, q)),
      h2('Your memories'),
      mem.memories.length ? card(...mem.memories.map((m) => el('div', { class: 'hc-frow mem' }, el('span', { class: 'grow', text: m.text }),
        el('button', { type: 'button', class: 'btn btn-sm', 'data-action': 'memory.edit', text: 'Edit', onclick: act(async () => { const t = prompt('Change this memory', m.text); if (t && t.trim() && t !== m.text) { await api('PATCH', `/memory/${m.id}`, { text: t }); mem = null; } }, 'Saved') }),
        el('button', { type: 'button', class: 'btn btn-sm btn-danger', 'data-action': 'memory.forget', text: 'Forget', onclick: act(async () => { if (confirm('Forget this?')) { await api('DELETE', `/memory/${m.id}`); mem = null; } }, 'Forgotten') }))))
        : el('p', { class: 'mmuted', text: memQ ? 'Nothing matches.' : 'Nothing yet. Teknik also remembers things when you ask it to in a conversation.' }),
      mem.projects.length ? [h2('Project instructions'), card(...mem.projects.map((p) => el('div', {}, el('strong', { text: p.name }), el('p', { class: 'mmuted small', text: p.instructions }))))] : null,
      mem.crew.length ? [h2('Crew notes'), card(...mem.crew.map((c) => el('div', {}, el('strong', { text: c.name }), el('ul', {}, c.notes.map((n) => el('li', { class: 'small', text: n }))))))] : null];
  }

  // ---------- context ----------
  let ctxInfo = null; let hist = null; let histErr = null;
  function pageContext() {
    if (!ctxInfo) {
      api('GET', '/context').then((c) => { ctxInfo = c; render(); }).catch((e) => say(e.message, true));
      api('GET', '/history-policy').then((h) => { hist = h; render(); }).catch((e) => { histErr = e.message; });
      return [el('p', { class: 'mmuted', text: 'Loading...' })];
    }
    const rows = ctxInfo.models.map((m) => {
      const c = el('input', { class: 'input', type: 'number', min: 512, step: 1024, value: m.ctx });
      const kv = el('select', { class: 'input' }, ctxInfo.kvTypes.map((k) => el('option', { value: k, selected: m.kvCache === k, text: { f16: 'f16 (most exact)', q8_0: 'q8_0 (half the memory)', q4_0: 'q4_0 (smallest)' }[k] })));
      const fa = el('select', { class: 'input' }, ctxInfo.flashAttn.map((k) => el('option', { value: k, selected: m.flashAttn === k, text: `Flash attention: ${k}` })));
      const e = m.estimate;
      return card(el('h4', { text: m.name }), el('div', { class: 'mmuted small', text: `${m.roles.map((r) => ROLE_LABEL[r]).join(', ') || 'no role'}${m.ctxTrain ? `, trained for ${m.ctxTrain} tokens` : ''}` }),
        el('div', { class: 'mrow' }, el('label', { class: 'field' }, el('span', { text: 'Context (tokens)' }), c), el('label', { class: 'field' }, el('span', { text: 'KV cache' }), kv), el('label', { class: 'field' }, el('span', { text: 'Flash attention' }), fa)),
        el('div', { class: 'mmeter' }, el('span', { style: `width:${Math.min(100, Math.round((e.total / (e.vram || e.total)) * 100))}%` })),
        el('div', { class: `small ${e.fits === 'over' ? 'merror' : 'mmuted'}`, text: `${e.label} (model ${fmtBytes(e.weights)}, context ${fmtBytes(e.kv)})` }),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn btn-primary', 'data-action': 'context.set', text: 'Save and restart', onclick: act(async () => { ctxInfo = await api('POST', '/context', { id: m.id, ctx: Number(c.value), kvCache: kv.value, flashAttn: fa.value }); }, 'Saved. The model server restarted with it.') })));
    });
    const recent = el('input', { class: 'input', type: 'number', min: 0, value: hist ? hist.recent : 0 });
    const summ = el('input', { type: 'checkbox', checked: !!(hist && hist.summarize) });
    return [el('div', { hidden: true, 'data-action': 'context.get' }), el('p', { class: 'mmuted', text: 'How much each model can read at once, and how much of a conversation is sent to it.' }),
      h2('Conversation history'),
      el('div', { class: 'hc-card', 'data-action': 'history.get' }, histErr ? el('p', { class: 'merror', text: histErr }) : null,
        el('label', { class: 'field' }, el('span', { text: 'Newest messages sent word for word (0 = all)' }), recent),
        el('label', { class: 'hc-check' }, summ, 'Summarize older messages with the Quick model (instead of leaving them out)'),
        el('p', { class: 'mmuted small', text: 'Tool approvals are always sent word for word.' }),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', 'data-action': 'history.set', text: 'Save', onclick: act(async () => { hist = await api('POST', '/history-policy', { recent: Number(recent.value), summarize: summ.checked }); }, 'Saved') }))),
      h2('Models'), ctxInfo.models.length ? el('div', { class: 'hc-grid' }, rows) : el('p', { class: 'mmuted', text: 'Download a model first.' })];
  }

  // ---------- health and logs ----------
  let health = null;
  function pageHealth() {
    if (!health) { api('GET', '/health').then((h) => { health = h; render(); }).catch((e) => say(e.message, true)); return [el('p', { class: 'mmuted', text: 'Checking...' })]; }
    return [el('p', { class: 'mmuted', text: health.ok ? 'Everything looks good.' : 'Something needs a look.' }),
      el('div', { class: 'hc-card', 'data-action': 'health.check' }, health.checks.map((c) => el('div', { class: 'hc-frow' }, el('span', { class: `mbadge ${c.ok ? 'ok' : 'warn'}`, text: c.ok ? 'OK' : 'Check' }), el('strong', { text: c.title }), el('span', { class: 'mmuted small', text: c.detail })))),
      el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', text: 'Check again', onclick: () => { health = null; render(); } }))];
  }
  function pageLogs() {
    const box = el('div', { class: 'hc-logs', id: 'logbox' }, logs.slice(-500).map((l) => el('div', {}, el('span', { class: 'src', text: `${l.t.slice(11, 19)} ${l.src} ` }), l.line)));
    setTimeout(() => { box.scrollTop = box.scrollHeight; });
    return [el('p', { class: 'mmuted', text: 'What Teknik Core is doing. Copy them when you ask for help.' }),
      el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', 'data-action': 'logs.get', text: 'Copy logs', onclick: () => copy(logs.map((l) => `${l.t} ${l.src} ${l.line}`).join('\n')) })), box];
  }

  // ---------- settings ----------
  let coreSettings = null;
  // Shared folders (contracts section 34): folders Teknik may open on this computer besides the workspace. Only this
  // page adds or removes them (control API /shared-folders); Teknik Core cannot. The draft survives re-renders.
  let shared = null; const sharedDraft = { path: '', label: '', readOnly: false };
  function sharedFoldersCard(compact) {
    if (!shared) { api('GET', '/shared-folders').then((x) => { shared = x; render(); }).catch(() => {}); }
    const pathIn = el('input', { class: 'input', value: sharedDraft.path, placeholder: 'Folder path, like ~/Projects/app', 'aria-label': 'Folder', 'data-shared': 'path', oninput: (ev) => { sharedDraft.path = ev.target.value; } });
    const labelIn = el('input', { class: 'input', value: sharedDraft.label, placeholder: 'Name (optional)', 'aria-label': 'Name', 'data-shared': 'label', oninput: (ev) => { sharedDraft.label = ev.target.value; } });
    const ro = el('input', { type: 'checkbox', checked: sharedDraft.readOnly, 'data-shared': 'read-only', onchange: (ev) => { sharedDraft.readOnly = ev.target.checked; } });
    const rows = shared ? shared.folders.map((f) => el('div', { class: 'hc-frow', 'data-shared-folder': f.path },
      el('strong', { text: f.label || f.path.split(/[\\/]/).filter(Boolean).pop() || f.path }),
      el('span', { class: 'code', text: f.path }),
      el('span', { class: `mbadge ${f.write ? 'ok' : 'warn'}`, text: f.write ? 'Can change files' : 'Read only' }),
      el('button', { type: 'button', class: 'btn btn-sm', text: 'Remove', onclick: (ev) => { if (confirm('Stop sharing this folder? Nothing in it is deleted.')) act(async () => { shared = await api('POST', '/shared-folders/remove', { path: f.path }); }, 'Folder removed')(ev); } }))) : [];
    return el('div', { class: 'hc-card', id: compact ? 'shared-folders-overview' : 'shared-folders', 'data-section': compact ? null : 'shared-folders' },
      compact ? null : el('h4', { text: 'Shared folders' }),
      compact ? null : el('p', { class: 'mmuted small', text: 'Folders you add here become visible to you from your phone and browser through your Teknik Core, so you can browse, edit and run code in them. Only this computer can add or remove them.' }),
      shared ? el('p', { class: 'mmuted small', text: `Always shared: your workspace (${shared.workspace}).` }) : null,
      el('div', { 'data-shared': 'list' }, rows.length ? rows : shared ? el('p', { class: 'mmuted small', text: 'No other folders yet.' }) : null),
      compact ? el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn btn-sm', text: 'Add a folder', onclick: () => go('settings', 'shared-folders') })) : [
        el('div', { class: 'mrow' },
          el('label', { class: 'field grow' }, el('span', { text: 'Folder' }), pathIn),
          el('label', { class: 'field' }, el('span', { text: 'Name' }), labelIn)),
        el('label', { class: 'hc-check' }, ro, 'Read only (files can be opened but not changed)'),
        el('p', { class: 'mmuted small', text: 'Your whole disk and your whole home folder cannot be shared. Pick a folder inside them.' }),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', 'data-shared': 'add', text: 'Add folder', onclick: act(async () => {
          shared = await api('POST', '/shared-folders/add', { path: sharedDraft.path, label: sharedDraft.label.trim() || undefined, readOnly: sharedDraft.readOnly });
          sharedDraft.path = ''; sharedDraft.label = ''; sharedDraft.readOnly = false;
        }, 'Folder shared') }))]);
  }
  function pageSettings() {
    const s = state; const st = s.settings;
    const backend = el('select', { class: 'input', 'aria-label': 'Model runtime build', onchange: act(() => api('POST', '/settings', { engine: { backend: backend.value || null } }), 'Saved. Teknik Core downloads the matching build next start.') },
      el('option', { value: '', text: `Automatic (${s.hardware.backend})`, selected: !st.backend }),
      ...['vulkan', 'cuda', 'metal', 'cpu'].map((b) => el('option', { value: b, text: b, selected: st.backend === b })));
    const tuneRows = s.models.installed.map((id) => {
      const t = st.tuning[id] || {};
      const c = el('input', { class: 'input', type: 'number', min: 2048, step: 1024, value: t.ctx || '', placeholder: 'auto' });
      const ncm = el('input', { class: 'input', type: 'number', min: 0, max: 99, value: t.nCpuMoe ?? '', placeholder: 'auto' });
      return card(el('h4', { text: id }),
        el('div', { class: 'mrow' }, el('label', { class: 'field' }, el('span', { text: 'Context (tokens)' }), c), el('label', { class: 'field' }, el('span', { text: 'Expert layers in RAM (--n-cpu-moe)' }), ncm)),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', text: 'Save', onclick: act(() => api('POST', '/settings', { tuning: { [id]: { ...(c.value ? { ctx: Number(c.value) } : {}), ...(ncm.value !== '' ? { nCpuMoe: Number(ncm.value) } : {}) } } }), 'Saved') })));
    });
    const cs = coreSettings;
    if (!cs) api('GET', '/core-settings').then((x) => { coreSettings = x; render(); }).catch(() => {});
    const nm = el('input', { class: 'input', value: cs ? cs.name || '' : '', 'aria-label': 'Name for this computer' });
    const hft = el('input', { class: 'input', type: 'password', placeholder: cs && cs.hfToken ? cs.hfToken : 'hf_... (only for gated models)', autocomplete: 'off' });
    const ak = el('input', { class: 'input', type: 'password', placeholder: cs && cs.coreApiKey ? cs.coreApiKey : 'tk_... (Settings, Keys, SSH and devices)', autocomplete: 'off' });
    const auto = el('input', { type: 'checkbox', 'data-autostart': '1', onchange: (ev) => native('setAutostart', { enabled: ev.target.checked }).catch((e) => say(String(e), true)) });
    native('getAutostart').then((on) => { auto.checked = !!on; }).catch(() => {});
    return [el('div', { hidden: true, 'data-action': 'settings.get' }),
      card(el('label', { class: 'field' }, el('span', { text: 'Name for this computer' }), nm),
        el('label', { class: 'field' }, el('span', { text: 'Hugging Face token' }), hft),
        s.mode === 'attach' ? el('label', { class: 'field' }, el('span', { text: 'Teknik API key (for Memory and conversation history from your Core)' }), ak) : null,
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', 'data-action': 'settings.set', text: 'Save', onclick: act(async () => { coreSettings = await api('POST', '/core-settings', { name: nm.value, ...(hft.value ? { hfToken: hft.value } : {}), ...(ak.value ? { coreApiKey: ak.value } : {}) }); }, 'Saved') }))),
      sharedFoldersCard(false),
      card(el('label', { class: 'hc-check' }, el('input', { type: 'checkbox', checked: st.autoStart, onchange: act(() => api('POST', '/settings', { engine: { autoStart: !st.autoStart } })) }), 'Start the AI when Teknik Core starts'),
        el('label', { class: 'hc-check' }, auto, 'Start with my computer'),
        el('label', { class: 'field' }, el('span', { text: 'Model runtime build' }), backend)),
      reserveCard(),
      dangerCard(),
      h2('Advanced: model tuning'), el('p', { class: 'mmuted small', text: 'Leave empty for automatic. Lower the expert layers number for speed if you have spare GPU memory; raise it if a model runs out of GPU memory.' }),
      el('div', { class: 'hc-grid' }, tuneRows.length ? tuneRows : el('p', { class: 'mmuted', text: 'Download a model first.' }))];
  }

  // Advanced: memory kept free for the OS and apps. Never below max(2 GB, 10 percent): the runtime clamps it.
  function reserveCard() {
    const mem = models && models.memory; if (!mem) return null;
    const total = mem.kind === 'gpu' ? mem.ram : mem.total;
    const floor = Math.max(2e9, total * 0.1);
    const input = el('input', { class: 'input', type: 'number', min: String(Math.ceil(floor / 1e8) / 10), step: '0.5', 'aria-label': 'Kept free, in GB', value: ((mem.reserveSetting || (mem.kind === 'gpu' ? mem.ramReserve : mem.reserve)) / 1e9).toFixed(1) });
    return el('div', { class: 'hc-card', id: 'memory-reserve', 'data-section': 'memory-reserve' }, el('h4', { text: 'Memory kept free for your computer' }),
      el('p', { class: 'mmuted small', text: `Teknik never uses this for models, so ${mem.os === 'darwin' ? 'macOS' : mem.os === 'win32' ? 'Windows' : 'the system'} and your apps stay responsive. The default is 4 GB or a quarter of the memory, whichever is more. It cannot go below ${fmtBytes(floor)}.` }),
      el('div', { class: 'mrow' }, el('label', { class: 'field' }, el('span', { text: 'Kept free (GB)' }), input),
        el('button', { type: 'button', class: 'btn', 'data-action': 'reserve.set', text: 'Save', onclick: act(async () => { const gb = Number(input.value); await api('POST', '/settings', { memoryReserve: gb > 0 ? Math.max(floor, gb * 1e9) : null }); }, 'Saved') }),
        el('button', { type: 'button', class: 'btn', text: 'Default', onclick: act(() => api('POST', '/settings', { memoryReserve: null }), 'Back to the default') })));
  }
  // Stop Teknik Core here (Teknik asks about the data), and Start over: delete the models, optionally the
  // conversations, then the first-run sheet makes a new Core.
  function dangerCard() {
    return el('div', { class: 'hc-card hc-danger', 'data-section': 'turn-off' }, el('h4', { text: 'Teknik Core on this computer' }),
      el('p', { class: 'mmuted small', text: phoneCoreHere() ? 'Stop it to free this phone: the AI and the models stop, and so does the notification. Start over deletes the models it downloaded and sets it up again with models that fit.' : 'Stop it to free this computer: the AI and the models stop and it no longer starts with your computer. Start over deletes the models it downloaded and sets it up again with models that fit.' }),
      el('div', { class: 'mrow' },
        el('button', { type: 'button', class: 'btn', 'data-action': 'core.stop', text: 'Stop Teknik Core here', onclick: act(() => native('disable')) }),
        el('button', { type: 'button', class: 'btn btn-danger', 'data-action': 'core.start-over', text: 'Start over', onclick: () => startOverSheet() }),
      ));
  }
  async function startOverSheet() {
    let plan; try { plan = await api('GET', '/reset'); } catch (e) { say(e.message, true); return; }
    const conv = el('input', { type: 'checkbox', 'data-reset': 'conversations' });
    const own = plan.models.filter((m) => !m.external); const ext = plan.models.filter((m) => m.external);
    const go2 = el('button', { type: 'button', class: 'btn btn-danger', 'data-action': 'reset.confirm', text: 'Start over' });
    let sh = null;
    const body = el('div', { class: 'hc-form', 'data-reset': 'sheet' },
      el('p', { text: 'Teknik Core stops on this computer, then these are deleted:' }),
      el('ul', { class: 'reset-list', 'data-reset': 'models' }, own.length ? own.map((m) => el('li', { text: `${m.name}, ${fmtBytes(m.size)}` })) : el('li', { text: 'No downloaded models' }),
        ...plan.extras.map((x) => el('li', { text: `${/whisper/.test(x.path) ? 'Speech to text' : /kokoro/.test(x.path) ? 'Spoken replies' : 'Image maker'} files, ${fmtBytes(x.size)}` }))),
      ext.length ? el('p', { class: 'mmuted small', text: `Your own copies stay where they are (Teknik only stops using them): ${ext.map((m) => m.name).join(', ')}.` }) : null,
      el('p', { class: 'small', text: `Frees about ${fmtBytes(plan.freed)}.` }),
      el('label', { class: 'hc-check' }, conv, `Also delete my conversations, Crew, memories and settings here${plan.conversations && plan.conversations.size ? ` (${fmtBytes(plan.conversations.size)})` : ''}`),
      el('p', { class: 'mmuted small', text: 'Nothing outside Teknik\'s own folders is touched. Afterwards you pick new models that fit this computer.' }),
      el('div', { class: 'mrow' }, go2, el('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => sh.close() })));
    go2.addEventListener('click', async () => {
      go2.disabled = true;
      try {
        const r = await api('POST', '/reset', { conversations: conv.checked });
        sh.close();
        say(`Started over: ${fmtBytes(r.freed)} freed.`);
        if (r.restart) await native('engine', { action: 'restart-core' }).catch(() => {});
        if (onStartOver) onStartOver(r); else refresh();
      } catch (e) { say(e.message, true); go2.disabled = false; }
    });
    sh = openSheet('Start over', body);
  }

  // ---------- render loop ----------
  const PAGES = { home: pageHome, models: pageModels, memory: pageMemory, context: pageContext, connections: pageConnections, logs: pageLogs, health: pageHealth, settings: pageSettings };
  function render() {
    if (closed || !state) return;
    const keep = root.querySelector('.hc-body');
    const top = keep ? keep.scrollTop : 0;
    // Keep a field being typed in: re-rendering under the cursor would lose it.
    const focus = document.activeElement && root.contains(document.activeElement) && document.activeElement.matches('input:not([type=checkbox]):not([type=radio]), textarea') ? document.activeElement : null;
    if (focus && keep) { const h = root.querySelector('.hc-head'); if (h) h.replaceWith(head()); if (addOpen && addOpen.redraw) addOpen.redraw(); return; }
    const body = el('div', { class: 'hc-body', 'data-page': page }, ...[(PAGES[page] || pageHome)()].flat(3).filter(Boolean));
    root.replaceChildren(el('div', { class: 'hc' }, head(), body));
    body.scrollTop = top;
    if (scrollTo) { const t = root.querySelector(`#${scrollTo}`); if (t) { t.scrollIntoView({ block: 'start' }); scrollTo = null; } }
    onState(state);
  }
  async function refresh() {
    if (closed || !api) return;
    try { [state, models] = await Promise.all([api('GET', '/state'), api('GET', '/models')]); if (page === 'logs') logs = (await api('GET', '/logs')).data; render(); }
    catch (e) {
      show(el('div', { class: 'hc-center', 'data-core': 'not-answering' }, el('h2', { text: 'Teknik Core is not answering' }),
        el('p', { class: 'mmuted', title: e.message, text: 'It may be restarting. Wait a moment, or restart it.' }),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn btn-primary', text: 'Restart Teknik Core', onclick: async () => { await native('engine', { action: 'restart-core' }).catch(() => {}); setTimeout(refresh, 1500); } }),
          el('button', { type: 'button', class: 'btn', text: 'Try again', onclick: () => refresh() }))));
    }
  }
  async function go(p, anchor = null) {
    page = SECTIONS.includes(p) ? p : 'home'; scrollTo = anchor;
    if (page === 'memory') mem = null; if (page === 'context') ctxInfo = null; if (page === 'health') health = null; if (page === 'connections') { conn = null; remote = null; serve = null; }
    if (page === 'logs' && api) { try { logs = (await api('GET', '/logs')).data; } catch { /* the live log still comes */ } }
    onSection(anchor === 'shared-folders' ? 'folders' : page);
    if (root.querySelector('.hc-body')) root.querySelector('.hc-body').scrollTop = 0;
    render();
  }
  function events() {
    es = new EventSource(`${C.control}/events?token=${encodeURIComponent(C.token)}`);
    es.addEventListener('state', (e) => { if (state) { state.engine = { ...state.engine, ...JSON.parse(e.data) }; render(); } });
    es.addEventListener('progress', (e) => {
      const p = JSON.parse(e.data); progress[p.id] = p;
      if (p.finished || p.error) {
        if (p.error && p.error !== 'cancelled') say(downloadStopped(p.error), true);
        // A desktop notification while Teknik is in the background (os_notify, capabilities/notify.json, WP-U2b).
        else if (!p.error && !document.hasFocus()) {
          const m = models && models.data.find((x) => x.id === p.id);
          tauri().invoke('os_notify', { kind: 'download', body: `${(m && m.name) || 'The model'} is ready to use.` }).catch(() => {});
        }
        refresh();
      } else render();
    });
    es.addEventListener('log', (e) => {
      logs.push(JSON.parse(e.data)); if (logs.length > 2000) logs.shift();
      if (page === 'logs') { const box = root.querySelector('#logbox'); if (box) { const l = logs[logs.length - 1]; box.append(el('div', {}, el('span', { class: 'src', text: `${l.t.slice(11, 19)} ${l.src} ` }), l.line)); box.scrollTop = box.scrollHeight; } }
    });
    es.addEventListener('models', refresh); es.addEventListener('changed', () => { if (cu) cuLoad(false); refresh(); });
  }

  (async () => {
    show(el('p', { class: 'mmuted hc-center', text: 'Connecting to Teknik Core on this computer...' }));
    C = await waitForRuntime(show, { toast, alive: () => !closed });
    if (!C || closed) return;
    api = controlApi(C);
    await refresh();
    if (closed) return;
    events();
    timer = setInterval(() => { if (!document.hidden && page === 'home') refresh(); }, 4000);
  })();

  return {
    go,
    get section() { return page; },
    close() { closed = true; unWords(); if (es) es.close(); clearInterval(timer); clearTimeout(cuPoll); window.removeEventListener('focus', onFocus); if (addOpen) addOpen.close(); },
  };
}
