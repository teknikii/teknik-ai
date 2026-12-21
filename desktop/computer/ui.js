'use strict';
// "This computer" pages: the Teknik Core dashboard. Talks to the runtime's control API (127.0.0.1 + per-run token).
// In the app the shell provides {control, token} via Tauri's runtime_info command; in a browser
// (development and tests) they come from ?control=...&token=... in the URL.
// Two hosts load this same folder:
//   - Teknik (desktop/, the one app): served as computer/index.html in the `computer` window. Titled "This computer";
//     opened at #<section> (docs/contracts.md section 28) and with ?use=local|attach after the start page's
//     "Run Teknik Core on this computer" choice.
//   - the old Teknik Core tray app (core-app/, until the cleanup release): served as index.html at the root.
// Native calls go through NATIVE below, the only place command names appear.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v !== false && v !== null && v !== undefined) n.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) n.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return n;
  };
  const tauri = window.__TAURI__ && window.__TAURI__.core;
  const inTeknik = /\/computer\/(index\.html)?$/.test(location.pathname);
  const params = new URLSearchParams(location.search);
  // Commands this window asks the shell for: the old tray app's names, and Teknik's core_here_* commands
  // (desktop/src-tauri/src/core_here, capabilities/computer.json).
  const NATIVE = inTeknik ? {
    runtimeInfo: 'core_here_info', // -> {control, token}; Err('off' | 'starting' | 'fatal: <reason>')
    runtimeLog: 'core_here_log', // -> [line]
    openTeknik: 'core_here_open_teknik', // chat on this Core in the main window, signed in through /api/auth/desktop
    getAutostart: 'core_here_get_autostart', setAutostart: 'core_here_set_autostart', // {enabled}
    checkUpdates: 'check_updates',
    status: 'core_here_status', // -> {supported, on, phase, message, progress:{done,total}, ...}
    enable: 'core_here_enable', // turn on: download the pack if needed, start it
    disable: 'core_here_disable', // turn off: Teknik asks about the data itself (keep is the default)
  } : {
    runtimeInfo: 'runtime_info', // -> {control, token}; Err('fatal: <reason>') when the runtime cannot start
    runtimeLog: 'runtime_log', // -> [line]
    openTeknik: 'open_teknik',
    getAutostart: 'get_autostart', setAutostart: 'set_autostart', // {enabled}
    checkUpdates: 'check_updates',
    // Farewell build (core-app/src-tauri/src/farewell.rs): Teknik Core now runs inside Teknik.
    farewellInfo: 'farewell_info', // -> {download_url|null, moved}
    farewellDownload: 'farewell_open_download',
    farewellMove: 'farewell_move', // asks first; -> false when cancelled, else the app quits
    farewellStay: 'farewell_stay', // after a move: run here again (refused while Teknik serves the port)
  };
  const native = (name, args) => tauri.invoke(NATIVE[name], args);
  const SECTIONS = ['home', 'models', 'memory', 'context', 'connections', 'logs', 'health', 'settings'];
  // #extras is a part of Models, #folders a part of Settings; any other unknown section opens Home.
  function sectionFromHash() {
    const h = decodeURIComponent((location.hash || '').slice(1)).toLowerCase();
    if (h === 'extras') return { page: 'models', anchor: 'extras' };
    if (h === 'folders') return { page: 'settings', anchor: 'shared-folders' };
    return { page: SECTIONS.includes(h) ? h : 'home', anchor: null };
  }
  if (inTeknik) { document.title = 'This computer'; const b = document.getElementById('brand'); if (b) b.textContent = 'This computer'; }
  let C = null; // {control, token}
  let state = null; let page = sectionFromHash().page; let scrollTo = sectionFromHash().anchor; let models = null; const progress = {}; let logs = [];

  const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);
  const pct = (a, b) => (a && b ? Math.min(100, Math.round((a / b) * 100)) : 0);
  function toast(msg, bad) { const t = $('#toast'); t.textContent = msg; t.classList.toggle('error', !!bad); t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 3500); }
  async function api(method, path, body) {
    const r = await fetch(C.control + path, { method, headers: { 'x-teknik-control': C.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  const act = (fn, okMsg) => async (ev) => {
    const b = ev && ev.currentTarget; if (b) b.disabled = true;
    try { await fn(); if (okMsg) toast(okMsg); } catch (e) { toast(e.message, true); } finally { if (b) b.disabled = false; await refresh(); }
  };
  async function copy(text) { try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Could not copy', true); } }

  async function openTeknik() {
    if (tauri) return native('openTeknik');
    const r = await api('GET', '/open'); if (r.url) window.open(r.url, '_blank', 'noopener');
  }

  // ---------- pages ----------
  function header(title, sub) { return [el('h1', { text: title }), sub ? el('p', { class: 'muted', text: sub }) : null]; }

  function pageHome() {
    const s = state; const e = s.engine; const live = s.live || {};
    const main = s.models.roles.main; const m = models && models.data.find((x) => x.id === main);
    const running = e.status === 'running';
    const card = el('div', { class: 'card' },
      el('div', { class: 'status' },
        el('div', {},
          el('div', { class: 'big', text: running ? 'Your AI is running' : e.status === 'starting' ? 'Starting your AI' : e.status === 'error' ? 'Your AI stopped' : 'Your AI is stopped' }),
          el('div', { class: 'muted', text: m ? `${m.name}${e.error ? `: ${e.error}` : ''}` : 'No model yet. Pick one under Models.' })),
        el('div', { class: 'row' },
          running ? el('button', { class: 'btn', 'data-action': 'server.stop', onclick: act(() => api('POST', '/engine/stop')) }, 'Stop') : el('button', { class: 'btn primary', 'data-action': 'server.start', disabled: !s.models.installed.length || e.status === 'starting', onclick: act(() => api('POST', '/engine/start')) }, 'Start'),
          el('button', { class: 'btn', 'data-action': 'server.restart', disabled: !running, onclick: act(() => api('POST', '/engine/restart'), 'Restarted') }, 'Restart'),
          s.mode === 'local' ? el('button', { class: 'btn primary', onclick: act(openTeknik) }, 'Open Teknik') : null)),
      el('div', { class: 'stats' },
        el('div', { class: 'stat' }, el('div', { class: 'muted small', text: 'Speed' }), el('div', { class: 'v', text: s.speed.lastTps ? `${s.speed.lastTps} tok/s` : '-' }), el('div', { class: 'muted small', text: `${s.speed.requests} ${Number(s.speed.requests) === 1 ? 'answer' : 'answers'}` })),
        live.vramTotal || s.hardware.gpu ? el('div', { class: 'stat', 'data-gpu': '1' }, el('div', { class: 'muted small', text: `GPU memory${s.hardware.gpu ? ` (${s.hardware.gpu.name})` : ''}` }),
          el('div', { class: 'meter' }, el('span', { style: `width:${pct(live.vramUsed, live.vramTotal)}%` })),
          el('div', { class: 'small', text: gpuLine(live) })) : null,
        el('div', { class: 'stat' }, el('div', { class: 'muted small', text: 'Memory' }), el('div', { class: 'meter' }, el('span', { style: `width:${pct(live.ramUsed, live.ramTotal)}%` })), el('div', { class: 'small', text: `${fmtBytes(live.ramUsed || 0)} of ${fmtBytes(live.ramTotal || 0)}` })),
        el('div', { class: 'stat' }, el('div', { class: 'muted small', text: 'Runs on' }), el('div', { class: 'v', text: ({ vulkan: 'GPU (Vulkan)', cuda: 'GPU (CUDA)', metal: 'GPU (Metal)', cpu: 'CPU' })[s.engine.backend || s.hardware.backend] || s.hardware.backend }), el('div', { class: 'muted small', text: `${s.hardware.cpuCores} CPU cores` }))));
    const where = s.mode === 'local'
      ? el('div', { class: 'card' }, el('h3', { text: 'This computer is your Teknik Core' }), el('p', { class: 'muted', text: 'Your chats, Crew and tools live here, and this computer runs the models. Open Teknik to chat; your phone can use it too (Connections).' }))
      : el('div', { class: 'card' }, el('h3', { text: `Joined ${s.attach ? s.attach.core : 'your Teknik Core'}` }),
        el('p', { class: 'muted', text: s.node && s.node.connected ? `This computer ("${s.attach.name}") runs the models for that Teknik Core.` : `Not connected right now${s.node && s.node.lastError ? `: ${s.node.lastError}` : ''}. It retries on its own.` }));
    return [el('div', { hidden: true, 'data-action': 'status' }), ...header('Home'), card, el('div', { style: 'height:14px' }), where];
  }

  // GPU numbers: anything this computer cannot report says so instead of showing 0.
  function gpuLine(live) {
    const used = live.vramUsed != null ? (live.vramTotal ? `${fmtBytes(live.vramUsed)} of ${fmtBytes(live.vramTotal)}` : `${fmtBytes(live.vramUsed)} in use`) : live.vramTotal ? `${fmtBytes(live.vramTotal)}, use not available` : 'not available';
    return [used, live.gpuBusy != null ? `${live.gpuBusy}% busy` : null, live.gpuTempC != null ? `${live.gpuTempC} C` : null].filter(Boolean).join(', ');
  }
  const measuredText = (m) => (m && m.measured ? `Uses ${fmtBytes(m.measured.bytes)} of GPU memory (measured)` : null);

  function modelCard(m) {
    const p = progress[m.id] || (m.downloading ? { done: m.downloading.done, total: m.downloading.total, bps: m.downloading.bps } : null);
    const badge = { easy: ['ok', 'Fits easily'], tight: ['warn', 'Tight, may slow your computer'], gpu: ['ok', 'Fits on your GPU'], partial: ['warn', m.fitLabel], cpu: ['warn', 'CPU only, slower'], no: ['bad', 'Too big for this computer'] }[m.fits] || ['', m.fitLabel || ''];
    return el('div', { class: 'card model' },
      el('div', { class: 'row' }, el('h3', { text: m.name }), m.default ? el('span', { class: 'badge ok', text: 'Default' }) : null, m.vision ? el('span', { class: 'badge', text: 'Reads images' }) : null),
      el('div', { class: 'muted small', text: m.blurb }),
      el('div', { class: 'row small' }, el('span', { class: `badge ${badge[0]}`, text: badge[1] }), el('span', { class: 'muted', text: fmtBytes(m.size) }), models.recommended === m.id ? el('span', { class: 'badge ok', text: 'Recommended' }) : null, m.found ? el('span', { class: 'badge ok', text: 'Found on this computer' }) : null),
      m.measured ? el('div', { class: 'muted small', 'data-measured': '1', text: measuredText(m) }) : null,
      p && !p.finished && !p.error ? el('div', {}, el('div', { class: 'meter' }, el('span', { style: `width:${pct(p.done, p.total)}%` })),
        el('div', { class: 'progress', text: p.verifying ? 'Checking the file...' : `${fmtBytes(p.done || 0)} of ${fmtBytes(p.total || m.size)}${p.bps ? `, ${fmtBytes(p.bps)}/s` : ''}` })) : null,
      el('div', { class: 'row' },
        m.installed
          ? [!m.default ? el('button', { class: 'btn', onclick: act(() => api('POST', `/models/${m.id}/default`), `${m.name} is now the default`) }, 'Make default') : null,
            el('button', { class: 'btn danger', onclick: act(async () => { if (confirm(`Delete ${m.name}? You can download it again later.`)) await api('DELETE', `/models/${m.id}`); }) }, 'Delete')]
          : p && !p.finished && !p.error ? el('button', { class: 'btn', onclick: act(() => api('POST', `/models/${m.id}/cancel`)) }, 'Cancel')
            : m.found ? el('button', { class: 'btn primary', title: m.found[0], onclick: act(() => api('POST', `/models/${m.id}/download`), `${m.name} is ready (used where it is, nothing downloaded)`) }, 'Use the copy already on this computer')
              : el('button', { class: 'btn primary', 'data-action': 'models.add', disabled: m.fits === 'no', onclick: act(() => api('POST', `/models/${m.id}/download`)) }, 'Download')));
  }

  // ---------- Models: yours (roles, edit, delete), recommended, and any model on Hugging Face ----------
  const ROLE_LABEL = { main: 'Main', coder: 'Coder', fast: 'Quick' };
  const fitBadge = (fits, label) => { const b = { easy: ['ok', 'Fits easily'], tight: ['warn', 'Tight, may slow your computer'], over: ['bad', 'Too big with your other picks'], gpu: ['ok', 'Fits on your GPU'], partial: ['warn', label || 'GPU + RAM'], cpu: ['warn', 'CPU only, slower'], no: ['bad', 'Too big for this computer'] }[fits] || ['', label || '']; return el('span', { class: `badge ${b[0]}`, text: b[1] }); };
  const labelBadges = (l) => (l ? [l.vision ? el('span', { class: 'badge', text: 'Reads images' }) : null, l.uncensored ? el('span', { class: 'badge warn', text: 'Uncensored' }) : null, l.adult ? el('span', { class: 'badge bad', text: '18+' }) : null, l.gated ? el('span', { class: 'badge', text: 'Needs a token' }) : null] : []);
  let hfQuery = ''; let hfResults = null; let hfBusy = false; let sheet = null;

  function roleButtons(m) {
    return el('div', { class: 'row small' }, el('span', { class: 'muted', text: 'Use as' }), ['main', 'coder', 'fast'].map((r) => {
      const on = (m.roles || []).includes(r);
      return el('button', { class: `chip${on ? ' on' : ''}`, 'data-action': 'models.role', 'aria-pressed': on ? 'true' : 'false', disabled: !m.installed || on, onclick: act(() => api('POST', `/models/${m.id}/role`, { role: r }), `${m.name} is now the ${ROLE_LABEL[r]} model`) }, ROLE_LABEL[r]);
    }));
  }
  function yourCard(m) {
    const p = progress[m.id] || (m.downloading ? m.downloading : null);
    const downloading = p && !p.finished && !p.error;
    return el('div', { class: 'card model' },
      el('div', { class: 'row' }, el('h3', { text: m.name }), ...labelBadges(m.labels || { vision: m.vision })),
      m.repo ? el('div', { class: 'muted small', text: `${m.repo}${m.quant ? `, ${m.quant}` : ''}` }) : el('div', { class: 'muted small', text: m.blurb || '' }),
      el('div', { class: 'row small' }, fitBadge(m.fits, m.fitLabel), el('span', { class: 'muted', text: fmtBytes(m.size) })),
      m.measured ? el('div', { class: 'muted small', 'data-measured': '1', text: measuredText(m) }) : null,
      downloading ? el('div', {}, el('div', { class: 'meter' }, el('span', { style: `width:${pct(p.done, p.total)}%` })), el('div', { class: 'progress', text: `${fmtBytes(p.done || 0)} of ${fmtBytes(p.total || m.size)}` }),
        el('button', { class: 'btn', onclick: act(() => api('POST', `/models/${m.id}/cancel`)) }, 'Cancel')) : roleButtons(m),
      !downloading && m.installed ? el('div', { class: 'row' },
        el('button', { class: 'btn', onclick: () => { sheet = { kind: 'edit', model: m, tuning: (models.tuning || {})[m.id] || {} }; render(); } }, 'Edit'),
        el('button', { class: 'btn danger', 'data-action': 'models.delete', onclick: act(async () => {
          const held = (m.roles || []).map((r) => ROLE_LABEL[r]).join(' and ');
          if (confirm(`Delete ${m.name} (${fmtBytes(m.size)})?${held ? ` It is your ${held} model; another model takes over.` : ''} You can download it again later.`)) await api('DELETE', `/models/${m.id}`);
        }) }, 'Delete')) : null);
  }

  function hfRow(it) {
    return el('button', { class: 'hf-row', onclick: act(async () => { sheet = { kind: 'repo', item: it, loading: true }; render(); try { sheet.detail = await api('GET', `/hf/repo?id=${encodeURIComponent(it.id)}`); } catch (e) { sheet.error = e.message; } sheet.loading = false; render(); }) },
      el('div', { class: 'row' }, el('strong', { text: it.id }), ...labelBadges(it.labels)),
      el('div', { class: 'muted small', text: `${it.downloads.toLocaleString()} downloads, ${it.likes} likes${it.updated ? `, updated ${it.updated.slice(0, 10)}` : ''}${it.role === 'coder' ? ', good for Coder' : ''}` }));
  }

  async function runSearch(uncensored) {
    hfBusy = true; render();
    try { hfResults = await api('GET', uncensored ? '/hf/search?uncensored=1' : `/hf/search?q=${encodeURIComponent(hfQuery)}`); hfResults.uncensored = !!uncensored; }
    catch (e) { toast(e.message, true); }
    hfBusy = false; render();
  }

  function sheetView() {
    if (!sheet) return null;
    const close = () => { sheet = null; render(); };
    let body;
    if (sheet.kind === 'edit') {
      const t = sheet.tuning || {};
      const ctx = el('input', { type: 'number', min: '512', step: '512', value: t.ctx || '' });
      const ncm = el('input', { type: 'number', min: '0', value: t.nCpuMoe ?? '' });
      const ngl = el('input', { type: 'number', min: '0', value: t.ngl ?? '' });
      const vis = el('input', { type: 'checkbox', checked: t.vision !== false });
      const extra = el('input', { placeholder: '--temp 0.7 --top-p 0.9', value: (t.extraArgs || []).join(' ') });
      body = [el('h2', { text: `Edit ${sheet.model.name}` }), el('p', { class: 'muted small', text: t.auto ? 'Tuned automatically for this computer.' : 'Custom tuning.' }),
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Context (tokens)' }), ctx),
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'MoE layers kept in RAM (n-cpu-moe)' }), ncm),
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Layers on the GPU (ngl)' }), ngl),
        sheet.model.vision ? el('label', { class: 'toggle' }, vis, 'Read images (uses the image reader)') : null,
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Extra llama.cpp flags (sampling and performance only)' }), extra),
        el('div', { class: 'row' },
          el('button', { class: 'btn primary', onclick: act(async () => {
            const tuning = { ctx: Number(ctx.value), nCpuMoe: Number(ncm.value), ngl: Number(ngl.value), extraArgs: extra.value.trim() ? extra.value.trim().split(/\s+/) : [] };
            if (sheet.model.vision) tuning.vision = vis.checked;
            await api('PATCH', `/models/${sheet.model.id}`, { tuning }); sheet = null;
          }, 'Saved') }, 'Save'),
          el('button', { class: 'btn', onclick: act(async () => { await api('PATCH', `/models/${sheet.model.id}`, { tuning: { auto: true } }); sheet = null; }, 'Tuned for this computer') }, 'Auto'),
          el('button', { class: 'btn', onclick: close }, 'Cancel'))];
    } else {
      const d = sheet.detail; const it = sheet.item;
      const role = el('select', {}, el('option', { value: '', text: 'Just download it' }), ...['main', 'coder', 'fast'].map((r) => el('option', { value: r, text: `Use as ${ROLE_LABEL[r]}`, selected: (it.role === r) ? 'selected' : null })));
      let pick = d && d.quants.find((q) => q.recommended);
      body = [el('h2', { text: it.id }), el('div', { class: 'row' }, ...labelBadges(it.labels)),
        sheet.loading ? el('p', { class: 'muted', text: 'Reading the model...' }) : null,
        sheet.error ? el('p', { class: 'error', text: sheet.error }) : null,
        d && d.info ? el('p', { class: 'muted small', text: `${d.info.arch}, ${d.info.blockCount} layers${d.info.expertCount > 1 ? `, ${d.info.expertCount} experts (MoE)` : ''}, trained for ${d.info.ctxTrain} tokens${d.mmproj ? `; reads images (+${fmtBytes(d.mmproj.size)})` : ''}` }) : null,
        d ? el('div', { class: 'quants' }, d.quants.map((q) => el('label', { class: 'quant' },
          el('input', { type: 'radio', name: 'quant', value: q.quant, checked: q.recommended, onchange: () => { pick = q; } }),
          el('strong', { text: q.quant }), el('span', { class: 'muted', text: fmtBytes(q.size) }), fitBadge((q.fit || q.plan).fits, (q.fit || q.plan).label),
          q.recommended ? el('span', { class: 'badge ok', text: 'Recommended' }) : null))) : null,
        // In the first-run wizard a pick only fills the role; the review step downloads it.
        d && wiz.searchFor && wiz.sel ? el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: () => {
          if ((pick.fit || pick.plan).fits === 'no' && !confirm('That one is too big for this computer. Pick it anyway?')) return;
          wiz.sel.roles[wiz.searchFor] = { kind: 'hf', repo: it.id, quant: pick.quant, name: `${it.id.split('/')[1].replace(/-GGUF$/i, '')} (${pick.quant})`, size: pick.size, fitLabel: (pick.fit || pick.plan).label, fits: (pick.fit || pick.plan).fits };
          sheet = null; wiz.searchFor = null; render();
        } }, `Use for ${ROLE_LABEL[wiz.searchFor]}`), el('button', { class: 'btn', onclick: close }, 'Close')) :
        d ? el('div', { class: 'row' }, role, el('button', { class: 'btn primary', onclick: act(async () => {
          if ((pick.fit || pick.plan).fits === 'no' && !confirm('That one is too big for this computer. Download it anyway?')) return;
          await api('POST', '/hf/add', { repo: it.id, quant: pick.quant, role: role.value || undefined }); sheet = null;
        }, 'Downloading. It shows under Your models.') }, 'Download'), el('button', { class: 'btn', onclick: close }, 'Close')) : el('div', { class: 'row' }, el('button', { class: 'btn', onclick: close }, 'Close'))];
    }
    return el('div', { class: 'sheet-back', onclick: (ev) => { if (ev.target === ev.currentTarget) close(); } }, el('div', { class: 'sheet card', role: 'dialog', 'aria-modal': 'true' }, body));
  }

  // Voice and Images: add them any time (also when skipped in the first-run wizard).
  let extras = null; let folders = null;
  function extrasCard() {
    if (!extras) { api('GET', '/extras').then((x) => { extras = x; render(); }).catch(() => {}); return null; }
    const inst = extras.installed || {}; const sel = { voice: extras.voice || inst.voice, images: extras.images || inst.images, imageModel: extras.imageModel };
    const av = extras.available || { voice: { ok: true }, images: { ok: true } };
    const v = el('input', { type: 'checkbox', checked: !!sel.voice && av.voice.ok, disabled: !av.voice.ok }); const im = el('input', { type: 'checkbox', checked: !!sel.images && av.images.ok, disabled: !av.images.ok });
    const why = (r) => (r ? el('p', { class: 'muted small', 'data-unavailable': '1', text: r }) : null);
    const radio = (k, t) => el('label', { class: 'toggle' }, el('input', { type: 'radio', name: 'm-img', checked: sel.imageModel === k, onchange: () => { extras.imageModel = k; } }), `${t} (${inst[k] ? 'installed' : fmtBytes(extras.sizes[k])})`);
    return el('div', { id: 'extras', 'data-section': 'extras' }, el('h2', { text: 'Voice and Images' }), el('div', { class: 'card' },
      el('label', { class: 'toggle' }, v, `Voice: talk and listen, on the CPU (${inst.voice ? 'installed' : fmtBytes(extras.sizes.voice)})`), why(av.voice.reason),
      el('label', { class: 'toggle' }, im, av.images.ok ? 'Images: make pictures' : 'Images: not available on this computer'), why(av.images.reason),
      av.images.ok ? el('div', { class: 'indent' }, radio('zimage', 'Z-Image Turbo, fast'), radio('chroma', 'Chroma1-HD, uncensored, better people')) : null,
      (extras.skipped || []).length ? el('div', {}, extras.skipped.map((x) => el('p', { class: 'error small', text: `${x.part} was skipped: ${x.reason}` }))) : null,
      extras.downloading && extras.downloading.length ? el('p', { class: 'muted small', text: `Downloading: ${extras.downloading.map((d) => d.replace(/^extra:/, '')).join(', ')}` }) : null,
      el('button', { class: 'btn primary', 'data-action': 'extras.set', onclick: act(async () => { await api('POST', '/extras', { voice: v.checked, images: im.checked, imageModel: extras.imageModel }); extras = null; }, 'Saved. Missing files download in the background.') }, 'Save')));
  }
  // Where models live: new downloads go to the models folder; other folders are searched for models already there.
  function foldersCard() {
    if (!folders) { api('GET', '/folders').then((x) => { folders = x; render(); }).catch(() => {}); return null; }
    const add = el('input', { placeholder: '/mnt/Storage2TB/models' });
    return el('div', {}, el('h2', { text: 'Models folder' }), el('div', { class: 'card' },
      el('p', { class: 'muted small', text: 'New models download into the models folder. Models in the other folders are used where they are, never copied.' }),
      el('div', { 'data-action': 'models.folders' }, folders.folders.map((f) => el('div', { class: 'row small' }, el('span', { class: 'code', text: f.path }), f.primary ? el('span', { class: 'badge ok', text: 'Models folder' }) : null,
        el('span', { class: 'muted', text: `${f.models} models${f.free != null ? `, ${fmtBytes(f.free)} free` : ''}` }),
        !f.primary ? el('button', { class: 'btn', onclick: act(async () => { await api('POST', '/folders/primary', { path: f.path }); folders = null; }, 'New models go here now') }, 'Use for new models') : null,
        f.added ? el('button', { class: 'btn', onclick: act(async () => { if (confirm('Stop using models from this folder? The files stay where they are.')) { await api('POST', '/folders/remove', { path: f.path }); folders = null; } }) }, 'Remove') : null))),
      el('div', { class: 'row' }, add, el('button', { class: 'btn', onclick: act(async () => { const r = await api('POST', '/folders/add', { path: add.value }); folders = null; toast(r.adopted.length ? `Found ${r.adopted.length} models` : 'Folder added'); }) }, 'Add folder'),
        el('button', { class: 'btn', onclick: act(async () => { await api('POST', '/folders/primary', { path: add.value }); folders = null; }, 'New models go there now') }, 'Make it the models folder'),
        el('button', { class: 'btn', 'data-action': 'models.rescan', onclick: act(async () => { const r = await api('POST', '/models/rescan'); folders = null; toast(r.adopted.length ? `Found: ${r.adopted.join(', ')}` : 'Nothing new found'); }) }, 'Find models on this computer'))));
  }

  // Any Hugging Face link: paste it, see the quantizations with fit for this computer, download one for a role.
  let link = { text: '', busy: false, detail: null, error: null };
  function linkCard() {
    const inp = el('input', { placeholder: 'https://huggingface.co/owner/repo or owner/repo:Q4_K_M', value: link.text, oninput: (ev) => { link.text = ev.target.value; }, onkeydown: (ev) => { if (ev.key === 'Enter') check(); } });
    async function check() {
      link.busy = true; link.error = null; link.detail = null; render();
      try { link.detail = await api('POST', '/hf/link', { ref: link.text }); } catch (e) { link.error = e.message; }
      link.busy = false; render();
    }
    const d = link.detail;
    let pick = d && d.pick;
    const role = el('select', {}, el('option', { value: '', text: 'Just download it' }), ...['main', 'coder', 'fast'].map((r) => el('option', { value: r, text: `Use as ${ROLE_LABEL[r]}` })));
    return el('div', {}, el('h2', { text: 'Download from a link' }), el('div', { class: 'card', 'data-action': 'models.link' },
      el('p', { class: 'muted small', text: 'Paste a Hugging Face link to a GGUF model or file. Teknik reads the model header to show what fits this computer, then downloads with resume and a checksum.' }),
      el('div', { class: 'row' }, inp, el('button', { class: 'btn primary', disabled: link.busy, onclick: check }, link.busy ? 'Checking...' : 'Check')),
      link.error ? el('p', { class: 'error', text: link.error }) : null,
      d ? el('div', {}, el('p', { class: 'small' }, el('strong', { text: d.ref.repo }), d.info ? el('span', { class: 'muted', text: `  ${d.info.arch}, ${d.info.blockCount} layers${d.info.ctxTrain ? `, trained for ${d.info.ctxTrain} tokens` : ''}` }) : null),
        el('div', { class: 'quants' }, d.quants.map((q) => el('label', { class: 'quant' },
          el('input', { type: 'radio', name: 'link-quant', value: q.quant, checked: q === pick || q.quant === pick.quant, onchange: () => { pick = q; } }),
          el('strong', { text: q.quant }), el('span', { class: 'muted', text: fmtBytes(q.size) }), fitBadge((q.fit || q.plan).fits, (q.fit || q.plan).label),
          q.recommended ? el('span', { class: 'badge ok', text: 'Recommended' }) : null))),
        el('div', { class: 'row' }, role, el('button', { class: 'btn primary', onclick: act(async () => {
          if ((pick.fit || pick.plan).fits === 'no' && !confirm('That one is too big for this computer. Download it anyway?')) return;
          await api('POST', '/hf/add', { repo: d.ref.repo, file: pick.first, role: role.value || undefined }); link = { text: '', busy: false, detail: null, error: null };
        }, 'Downloading. It shows under Your models.') }, 'Download'))) : null));
  }

  function pageModels() {
    if (!models) return [...header('Models'), el('p', { class: 'muted', text: 'Loading...' })];
    const yours = [...models.data.filter((m) => m.installed || m.downloading || (progress[m.id] && !progress[m.id].finished && !progress[m.id].error)), ...(models.yours || [])];
    const rec = models.data.filter((m) => !yours.includes(m));
    const q = el('input', { type: 'search', placeholder: 'Search Hugging Face: qwen3 coder, llama 3.1 8b, gemma 3...', value: hfQuery, oninput: (ev) => { hfQuery = ev.target.value; }, onkeydown: (ev) => { if (ev.key === 'Enter') runSearch(false); } });
    const token = el('input', { type: 'password', placeholder: 'hf_... (only for gated models)', autocomplete: 'off' });
    return [el('div', { hidden: true, 'data-action': 'models.list' }), ...header('Models', 'Pick the model for each role. Any GGUF model on Hugging Face works; Teknik shows what fits this computer.'),
      el('h2', { text: 'Your models' }),
      yours.length ? el('div', { class: 'grid' }, yours.map(yourCard)) : el('p', { class: 'muted', text: 'No models yet. Download a recommended one or search below.' }),
      el('h2', { text: 'Recommended for you' }), el('div', { class: 'grid' }, rec.map(modelCard)),
      extrasCard(), foldersCard(),
      linkCard(),
      el('h2', { text: 'Find on Hugging Face' }),
      el('div', { class: 'card' },
        el('div', { class: 'row' }, q, el('button', { class: 'btn primary', 'data-action': 'models.search', disabled: hfBusy, onclick: () => runSearch(false) }, 'Search'),
          el('button', { class: 'btn', disabled: hfBusy, onclick: () => runSearch(true) }, 'Uncensored')),
        el('p', { class: 'muted small', text: 'Results are never filtered. 18+ and Uncensored badges come from the model tags and names.' }),
        hfBusy ? el('p', { class: 'muted', text: 'Searching...' }) : null,
        hfResults ? el('div', { class: 'hf-list' }, hfResults.items.length ? hfResults.items.map(hfRow) : el('p', { class: 'muted', text: 'No GGUF models found.' })) : null,
        el('details', {}, el('summary', { class: 'small muted', text: 'Hugging Face token' }),
          el('div', { class: 'row' }, token, el('button', { class: 'btn', onclick: act(() => api('POST', '/hf/token', { token: token.value }), 'Saved') }, 'Save token')))),
      sheetView()];
  }

  function pageConnections() {
    const s = state; const ep = s.endpoint; const out = [el('div', { hidden: true, 'data-action': 'connection.status' }), ...header('Connections')];
    if (conn) out.push(el('p', { class: 'muted small', text: conn.core ? `${conn.mode === 'attach' ? 'Joined' : 'Your Core'}: ${conn.core} (${conn.connected ? 'connected' : 'not connected'})` : 'Not linked to a Core' }));
    else api('GET', '/connection').then((c) => { conn = c; render(); }).catch(() => {});
    if (s.mode === 'local') {
      const pw = el('input', { type: 'password', autocomplete: 'new-password', placeholder: 'At least 10 characters' });
      out.push(el('div', { class: 'card' }, el('h3', { text: 'Your phone and other devices' }),
        el('p', { class: 'muted', text: 'Let devices on your home network use this Core. Then open the address below on your phone and add it to your home screen.' }),
        el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: s.core.lan, onchange: act(() => api('POST', '/settings', { core: { lan: !s.core.lan } }), 'Saved. Restart Teknik Core to apply') }), 'Allow devices on my network'),
        s.core.lanUrl ? el('div', { class: 'code', text: s.core.lanUrl }) : null,
        el('div', { class: 'field' }, el('span', { class: 'small muted', text: 'Password for signing in from other devices' }), pw),
        el('button', { class: 'btn', onclick: act(() => api('POST', '/core/password', { password: pw.value }), 'Password set') }, 'Set password')));
    } else if (s.mode === 'attach') {
      out.push(el('div', { class: 'card' }, el('h3', { text: 'Your Teknik Core' }), el('div', { class: 'code', text: s.attach.core }),
        el('p', { class: 'muted', text: s.node && s.node.connected ? 'Connected. That Teknik Core sends model work to this computer.' : 'Not connected right now. It retries on its own.' }),
        el('button', { class: 'btn danger', onclick: act(async () => { if (confirm('Disconnect from this server?')) await api('POST', '/attach/disconnect'); }) }, 'Disconnect')));
    }
    out.push(el('div', { style: 'height:14px' }), remoteCard());
    out.push(el('div', { style: 'height:14px' }), el('div', { class: 'card' }, el('h3', { text: 'Local AI endpoint' }),
      el('p', { class: 'muted', text: 'An OpenAI-compatible address for any app on this computer that speaks the OpenAI API: the Teknik app, Teknik Code, your scripts. Use the model names main, coder or quick.' }),
      el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: ep.enabled, onchange: act(() => api('POST', '/settings', { endpoint: { enabled: !ep.enabled } })) }), 'Turn on the local endpoint'),
      ep.url ? el('div', { class: 'row' }, el('div', { class: 'code', text: ep.url }), el('button', { class: 'btn', onclick: () => copy(ep.url) }, 'Copy')) : null,
      el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: ep.lan, disabled: !ep.enabled, onchange: act(() => api('POST', '/settings', { endpoint: { lan: !ep.lan } })) }), 'Also on my network (needs the key)'),
      ep.lanUrl ? el('div', { class: 'code', text: ep.lanUrl }) : null,
      el('div', { class: 'field' }, el('span', { class: 'small muted', text: 'Key' }), el('div', { class: 'row' }, el('div', { class: 'code', text: ep.key }), el('button', { class: 'btn', onclick: () => copy(ep.key) }, 'Copy'),
        el('button', { class: 'btn', onclick: act(() => api('POST', '/settings', { endpoint: { newKey: true } }), 'New key made') }, 'New key')))));
    return out;
  }

  let conn = null;

  // Away from home: the user's own address (VPN, tunnel or reverse proxy), Tailscale when it is here, or a server Core.
  let remote = null;
  function remoteCard() {
    if (!remote) { api('GET', '/remote').then((r) => { remote = r; render(); }).catch((e) => { remote = { error: e.message, steps: [], tailscale: {} }; render(); }); return el('div', { class: 'card', 'data-action': 'remote.status' }, el('h3', { text: 'Away from home' }), el('p', { class: 'muted', text: 'Checking...' })); }
    const ts = remote.tailscale || {};
    const own = el('input', { type: 'url', placeholder: 'https://core.example.com', value: remote.publicUrl || '', 'aria-label': 'Your address from outside' });
    return el('div', { class: 'card', 'data-action': 'remote.status' }, el('h3', { text: 'Away from home' }),
      remote.error ? el('p', { class: 'error', text: remote.error }) : null,
      el('p', { class: 'muted', text: 'To use Teknik on your phone away from home, reach this computer in any of these ways. Pick the one you already use.' }),
      remote.options && remote.mode !== 'attach' ? el('ul', { class: 'small' }, remote.options.map((o) => el('li', {}, el('strong', { text: `${o.title}: ` }), o.detail))) : null,
      el('div', { class: 'row small' }, el('span', { class: `badge ${ts.running ? 'ok' : 'warn'}`, text: ts.running ? 'Tailscale connected' : ts.installed ? 'Tailscale not connected' : 'Tailscale not found' }),
        ts.dnsName || ts.ip ? el('span', { class: 'muted', text: ts.dnsName || ts.ip }) : null),
      remote.url ? el('div', { class: 'row' }, el('div', { class: 'code', text: remote.url }), el('button', { class: 'btn', onclick: () => copy(remote.url) }, 'Copy')) : null,
      remote.steps && remote.steps.length ? el('ol', { class: 'small' }, remote.steps.map((x) => el('li', { text: x }))) : null,
      remote.serveCommand && ts.installed && !remote.https ? el('div', { class: 'row' }, el('div', { class: 'code', text: remote.serveCommand }), el('button', { class: 'btn', onclick: () => copy(remote.serveCommand) }, 'Copy')) : null,
      remote.mode !== 'attach' ? el('div', { class: 'field' }, el('span', { class: 'small muted', text: 'Your address from outside, if you set one up (shown here and used for links)' }),
        el('div', { class: 'row' }, own, el('button', { class: 'btn', onclick: act(async () => { await api('POST', '/settings', { core: { publicUrl: own.value.trim() } }); remote = null; }, 'Saved') }, 'Save'))) : null,
      el('button', { class: 'btn', onclick: () => { remote = null; render(); } }, 'Check again'));
  }

  // ---------- Memory: what Teknik remembers (your memories, project instructions, Crew notes) ----------
  let mem = null; let memQ = ''; let memErr = null;
  async function loadMem() {
    try { const [o, list] = await Promise.all([api('GET', '/memory?view=overview'), memQ ? api('GET', `/memory?q=${encodeURIComponent(memQ)}`) : null]); mem = { ...o, memories: list ? list.memories : o.memories }; memErr = null; }
    catch (e) { memErr = e.message; mem = { memories: [], projects: [], crew: [] }; }
    render();
  }
  function pageMemory() {
    if (!mem) { loadMem(); return [...header('Memory'), el('p', { class: 'muted', text: 'Loading...' })]; }
    const add = el('input', { placeholder: 'Something Teknik should remember about you' });
    const q = el('input', { type: 'search', placeholder: 'Search memories', value: memQ, onkeydown: (ev) => { if (ev.key === 'Enter') { memQ = ev.target.value; mem = null; render(); } } });
    return [...header('Memory', 'What Teknik remembers about you, your projects and your Crew. It is sent with every chat.'),
      memErr ? el('p', { class: 'error', text: memErr }) : null,
      el('div', { class: 'card' }, el('div', { class: 'row' }, add, el('button', { class: 'btn primary', 'data-action': 'memory.add', onclick: act(async () => { if (add.value.trim()) { await api('POST', '/memory', { text: add.value }); mem = null; } }, 'Remembered') }, 'Remember')),
        el('div', { class: 'row', 'data-action': 'memory.list' }, q)),
      el('h2', { text: 'Your memories' }),
      mem.memories.length ? el('div', { class: 'card' }, mem.memories.map((m) => el('div', { class: 'row mem' }, el('span', { text: m.text }),
        el('button', { class: 'btn', 'data-action': 'memory.edit', onclick: act(async () => { const t = prompt('Change this memory', m.text); if (t && t.trim() && t !== m.text) { await api('PATCH', `/memory/${m.id}`, { text: t }); mem = null; } }, 'Saved') }, 'Edit'),
        el('button', { class: 'btn danger', 'data-action': 'memory.forget', onclick: act(async () => { if (confirm('Forget this?')) { await api('DELETE', `/memory/${m.id}`); mem = null; } }, 'Forgotten') }, 'Forget')))) : el('p', { class: 'muted', text: memQ ? 'Nothing matches.' : 'Nothing yet. Teknik also remembers things when you ask it to in a chat.' }),
      mem.projects.length ? [el('h2', { text: 'Project instructions' }), el('div', { class: 'card' }, mem.projects.map((p) => el('div', {}, el('strong', { text: p.name }), el('p', { class: 'muted small', text: p.instructions }))))] : null,
      mem.crew.length ? [el('h2', { text: 'Crew notes' }), el('div', { class: 'card' }, mem.crew.map((c) => el('div', {}, el('strong', { text: c.name }), el('ul', {}, c.notes.map((n) => el('li', { class: 'small', text: n }))))))] : null];
  }

  // ---------- Context: per model context, KV cache, flash attention, GPU memory; and the chat history policy ----------
  let ctx = null; let hist = null; let histErr = null;
  function pageContext() {
    if (!ctx) { api('GET', '/context').then((c) => { ctx = c; render(); }).catch((e) => toast(e.message, true)); api('GET', '/history-policy').then((h) => { hist = h; render(); }).catch((e) => { histErr = e.message; }); return [...header('Context'), el('p', { class: 'muted', text: 'Loading...' })]; }
    const rows = ctx.models.map((m) => {
      const c = el('input', { type: 'number', min: 512, step: 1024, value: m.ctx });
      const kv = el('select', {}, ctx.kvTypes.map((k) => el('option', { value: k, selected: m.kvCache === k, text: { f16: 'f16 (most exact)', q8_0: 'q8_0 (half the memory)', q4_0: 'q4_0 (smallest)' }[k] })));
      const fa = el('select', {}, ctx.flashAttn.map((k) => el('option', { value: k, selected: m.flashAttn === k, text: `Flash attention: ${k}` })));
      const e = m.estimate;
      return el('div', { class: 'card' }, el('h3', { text: m.name }), el('div', { class: 'muted small', text: `${m.roles.map((r) => ROLE_LABEL[r]).join(', ') || 'no role'}${m.ctxTrain ? `, trained for ${m.ctxTrain} tokens` : ''}` }),
        el('div', { class: 'row' }, el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Context (tokens)' }), c), el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'KV cache' }), kv), el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Flash attention' }), fa)),
        el('div', { class: 'meter' }, el('span', { style: `width:${Math.min(100, Math.round((e.total / (e.vram || e.total)) * 100))}%` })),
        el('div', { class: `small ${e.fits === 'over' ? 'error' : 'muted'}`, text: `${e.label} (model ${fmtBytes(e.weights)}, context ${fmtBytes(e.kv)})` }),
        el('button', { class: 'btn primary', 'data-action': 'context.set', onclick: act(async () => { ctx = await api('POST', '/context', { id: m.id, ctx: Number(c.value), kvCache: kv.value, flashAttn: fa.value }); }, 'Saved. The model server restarted with it.') }, 'Save and restart'));
    });
    const recent = el('input', { type: 'number', min: 0, value: hist ? hist.recent : 0 });
    const summ = el('input', { type: 'checkbox', checked: !!(hist && hist.summarize) });
    return [el('div', { hidden: true, 'data-action': 'context.get' }), ...header('Context', 'How much each model can read at once, and how much of a chat is sent to it.'),
      el('h2', { text: 'Chat history' }),
      el('div', { class: 'card', 'data-action': 'history.get' }, histErr ? el('p', { class: 'error', text: histErr }) : null,
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Newest messages sent word for word (0 = all)' }), recent),
        el('label', { class: 'toggle' }, summ, 'Summarize older messages with the Quick model (instead of leaving them out)'),
        el('p', { class: 'muted small', text: 'Tool approvals are always sent word for word.' }),
        el('button', { class: 'btn', 'data-action': 'history.set', onclick: act(async () => { hist = await api('POST', '/history-policy', { recent: Number(recent.value), summarize: summ.checked }); }, 'Saved') }, 'Save')),
      el('h2', { text: 'Models' }), ctx.models.length ? el('div', { class: 'grid' }, rows) : el('p', { class: 'muted', text: 'Download a model first.' })];
  }

  // ---------- Health ----------
  let health = null;
  function pageHealth() {
    if (!health) { api('GET', '/health').then((h) => { health = h; render(); }).catch((e) => toast(e.message, true)); return [...header('Health'), el('p', { class: 'muted', text: 'Checking...' })]; }
    return [...header('Health', health.ok ? 'Everything looks good.' : 'Something needs a look.'),
      el('div', { class: 'card', 'data-action': 'health.check' }, health.checks.map((c) => el('div', { class: 'row' }, el('span', { class: `badge ${c.ok ? 'ok' : 'warn'}`, text: c.ok ? 'OK' : 'Check' }), el('strong', { text: c.title }), el('span', { class: 'muted small', text: c.detail })))),
      el('button', { class: 'btn', onclick: () => { health = null; render(); } }, 'Check again')];
  }

  function pageLogs() {
    const box = el('div', { class: 'logs', id: 'logbox' }, logs.slice(-500).map((l) => el('div', {}, el('span', { class: 'src', text: `${l.t.slice(11, 19)} ${l.src} ` }), l.line)));
    setTimeout(() => { box.scrollTop = box.scrollHeight; });
    return [...header('Logs', 'What the engine is doing. Copy them when you ask for help.'),
      el('div', { class: 'row' }, el('button', { class: 'btn', 'data-action': 'logs.get', onclick: () => copy(logs.map((l) => `${l.t} ${l.src} ${l.line}`).join('\n')) }, 'Copy logs')), el('div', { style: 'height:10px' }), box];
  }

  // Teknik only: the start page's third choice, turned off again. Teknik itself asks whether to keep the chats and
  // models (keep is the default) before anything stops.
  function turnOffCard() {
    return el('div', { class: 'card', style: 'margin-top:14px', 'data-section': 'turn-off' }, el('h3', { text: 'Teknik Core on this computer' }),
      el('p', { class: 'muted small', text: 'Turning it off stops the AI and the models here and stops it starting with your computer. You choose whether to keep your chats and models here.' }),
      el('button', { class: 'btn danger', onclick: act(() => native('disable')) }, 'Turn off Teknik Core here'));
  }

  let coreSettings = null;
  // Shared folders (docs/contracts.md section 34): folders the Teknik app may open on this computer besides the
  // workspace. Only this window adds or removes them (control API /shared-folders); Teknik Core cannot.
  // The typed path and label are kept here so a re-render (status events) does not clear them.
  let shared = null; const sharedDraft = { path: '', label: '', readOnly: false };
  function sharedFoldersCard() {
    if (!shared) { api('GET', '/shared-folders').then((x) => { shared = x; render(); }).catch(() => {}); }
    const pathIn = el('input', { value: sharedDraft.path, placeholder: 'Folder path, like ~/Projects/app', 'data-shared': 'path', oninput: (ev) => { sharedDraft.path = ev.target.value; } });
    const labelIn = el('input', { value: sharedDraft.label, placeholder: 'Name (optional)', 'data-shared': 'label', oninput: (ev) => { sharedDraft.label = ev.target.value; } });
    const ro = el('input', { type: 'checkbox', checked: sharedDraft.readOnly, 'data-shared': 'read-only', onchange: (ev) => { sharedDraft.readOnly = ev.target.checked; } });
    const rows = shared ? shared.folders.map((f) => el('div', { class: 'row small', 'data-shared-folder': f.path },
      el('strong', { text: f.label || f.path.split(/[\\/]/).filter(Boolean).pop() || f.path }),
      el('span', { class: 'code', text: f.path }),
      el('span', { class: `badge ${f.write ? 'ok' : 'warn'}`, text: f.write ? 'Can change files' : 'Read only' }),
      el('button', { class: 'btn', onclick: (ev) => { if (confirm('Stop sharing this folder? Nothing in it is deleted.')) act(async () => { shared = await api('POST', '/shared-folders/remove', { path: f.path }); }, 'Folder removed')(ev); } }, 'Remove'))) : [];
    return el('div', { class: 'card', id: 'shared-folders', 'data-section': 'shared-folders' },
      el('h3', { text: 'Shared folders' }),
      el('p', { class: 'muted small', text: 'Folders you add here become visible to you from your phone and browser through your Teknik Core, so you can browse, edit and run code in them. Only this computer can add or remove them.' }),
      shared ? el('p', { class: 'muted small', text: `Always shared: your workspace (${shared.workspace}).` }) : null,
      el('div', { 'data-shared': 'list' }, rows.length ? rows : shared ? el('p', { class: 'muted small', text: 'No other folders yet.' }) : null),
      el('div', { class: 'row' },
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Folder' }), pathIn),
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Name' }), labelIn)),
      el('label', { class: 'toggle' }, ro, 'Read only (files can be opened but not changed)'),
      el('p', { class: 'muted small', text: 'Your whole disk and your whole home folder cannot be shared. Pick a folder inside them.' }),
      el('button', { class: 'btn', 'data-shared': 'add', onclick: act(async () => {
        shared = await api('POST', '/shared-folders/add', { path: sharedDraft.path, label: sharedDraft.label.trim() || undefined, readOnly: sharedDraft.readOnly });
        sharedDraft.path = ''; sharedDraft.label = ''; sharedDraft.readOnly = false;
      }, 'Folder shared') }, 'Add folder'));
  }
  function pageSettings() {
    const s = state; const st = s.settings;
    const backend = el('select', { onchange: act(() => api('POST', '/settings', { engine: { backend: backend.value || null } }), 'Saved. The engine downloads the matching build next start.') },
      el('option', { value: '', text: `Automatic (${s.hardware.backend})`, selected: !st.backend }),
      ...['vulkan', 'cuda', 'metal', 'cpu'].map((b) => el('option', { value: b, text: b, selected: st.backend === b })));
    const tuneRows = s.models.installed.map((id) => {
      const t = st.tuning[id] || {};
      const ctx = el('input', { type: 'number', min: 2048, step: 1024, value: t.ctx || '', placeholder: 'auto' });
      const ncm = el('input', { type: 'number', min: 0, max: 99, value: t.nCpuMoe ?? '', placeholder: 'auto' });
      return el('div', { class: 'card' }, el('h3', { text: id }),
        el('div', { class: 'row' }, el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Context (tokens)' }), ctx), el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Expert layers in RAM (--n-cpu-moe)' }), ncm)),
        el('button', { class: 'btn', onclick: act(() => api('POST', '/settings', { tuning: { [id]: { ...(ctx.value ? { ctx: Number(ctx.value) } : {}), ...(ncm.value !== '' ? { nCpuMoe: Number(ncm.value) } : {}) } } }), 'Saved') }, 'Save'));
    });
    const cs = coreSettings;
    if (!cs) api('GET', '/core-settings').then((x) => { coreSettings = x; render(); }).catch(() => {});
    const nm = el('input', { value: cs ? cs.name || '' : '' }); const hft = el('input', { type: 'password', placeholder: cs && cs.hfToken ? cs.hfToken : 'hf_... (only for gated models)', autocomplete: 'off' });
    const ak = el('input', { type: 'password', placeholder: cs && cs.coreApiKey ? cs.coreApiKey : 'tk_... (Teknik: Settings, API keys)', autocomplete: 'off' });
    return [el('div', { hidden: true, 'data-action': 'settings.get' }), ...header('Settings'),
      el('div', { class: 'card' }, el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Name for this computer' }), nm),
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Hugging Face token' }), hft),
        s.mode === 'attach' ? el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Teknik API key (for Memory and chat history from your Core)' }), ak) : null,
        el('button', { class: 'btn', 'data-action': 'settings.set', onclick: act(async () => { coreSettings = await api('POST', '/core-settings', { name: nm.value, ...(hft.value ? { hfToken: hft.value } : {}), ...(ak.value ? { coreApiKey: ak.value } : {}) }); }, 'Saved') }, 'Save')),
      el('div', { style: 'height:14px' }),
      sharedFoldersCard(),
      el('div', { style: 'height:14px' }),
      el('div', { class: 'card' },
        el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: st.autoStart, onchange: act(() => api('POST', '/settings', { engine: { autoStart: !st.autoStart } })) }), 'Start the AI when Teknik Core starts'),
        tauri ? (() => {
          const box = el('input', { type: 'checkbox', 'data-autostart': '1', onchange: (ev) => native('setAutostart', { enabled: ev.target.checked }).catch((e) => toast(String(e), true)) });
          native('getAutostart').then((on) => { box.checked = !!on; }).catch(() => {});
          return el('label', { class: 'toggle' }, box, inTeknik ? 'Start with my computer' : 'Open Teknik Core when I sign in to this computer');
        })() : null,
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Model runtime build' }), backend)),
      el('div', { style: 'height:14px' }),
      (() => {
        const autoUpd = !st.updates || st.updates.auto !== false;
        return el('div', { class: 'card', 'data-section': 'updates' }, el('h3', { text: 'Updates' }),
          el('p', { class: 'muted small', text: `${inTeknik ? 'Teknik' : 'Teknik Core'} only checks for a new version. It always asks before downloading or installing anything.` }),
          el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: autoUpd, onchange: act(() => api('POST', '/settings', { updates: { auto: !autoUpd } }), 'Saved') }), 'Check for updates automatically'),
          tauri ? el('button', { class: 'btn', onclick: () => native('checkUpdates').catch((e) => toast(String(e), true)) }, 'Check for updates') : null);
      })(),
      inTeknik ? turnOffCard() : null,
      el('h2', { text: 'Advanced: model tuning' }), el('p', { class: 'muted small', text: 'Leave empty for automatic. Lower the expert layers number for speed if you have spare GPU memory; raise it if a model runs out of GPU memory.' }),
      el('div', { class: 'grid' }, tuneRows.length ? tuneRows : el('p', { class: 'muted', text: 'Download a model first.' }))];
  }

  // ---------- first run ----------
  // The same steps and choices as the installer picker (packages/core-ops SETUP_STEPS): models per role
  // (Found on this computer, Recommended for you, Search Hugging Face, Uncensored, None), Voice and Images
  // with the image model, the models folder, a name, then a review. Nothing downloads before "Download and set up".
  // Voice, spoken replies and images are not part of the first download (WP-U1): they are offered, unticked and with
  // their sizes, once the main model works (WIZARD_STEPS_AFTER), so the first run fetches only the models picked.
  const WIZARD_STEPS_SHOWN = ['roles', 'folder', 'name', 'review'];
  const WIZARD_STEPS_AFTER = ['extras'];
  // In Teknik's main window (window.teknikNative v2) this page gets the Teknik sidebar (shell/rail.js), so it reads
  // as part of the app; the standalone Teknik Core app has no shell/ folder and no sidebar.
  if (window.teknikNative && window.teknikNative.apiVersion >= 2 && !document.getElementById('tk-rail-js')) {
    const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = '../shell/rail.css'; document.head.append(css);
    const js = document.createElement('script'); js.id = 'tk-rail-js'; js.src = '../shell/rail.js'; document.body.append(js);
  }
  let wiz = { step: 0, choice: null, plan: null, sel: null, searchFor: null };
  async function loadPlan() {
    const plan = await api('GET', '/setup/plan');
    const ex = plan.extras || {};
    const roles = {};
    for (const r of ['main', 'coder', 'fast']) roles[r] = plan.picks[r] ? { ...plan.picks[r] } : { kind: 'none' };
    wiz.plan = plan;
    // Add-ons start unticked, even when their files are already on this computer: the person chooses.
    wiz.sel = { roles, voice: false, speech: false, images: false,
      imageModel: ex.imageModel || (ex.installed && ex.installed.imageModel) || 'zimage', modelsDir: plan.modelsDir, name: plan.name };
  }
  const optKey = (o) => `${o.kind}:${o.id || o.repo || ''}`;
  function wizTotal() {
    const sel = wiz.sel;
    let t = 0;
    for (const o of Object.values(sel.roles)) if (o && (o.kind === 'curated' && !o.found || o.kind === 'hf')) t += o.size || 0;
    return t;
  }
  function wizRole(r) {
    const plan = wiz.plan; const sel = wiz.sel; const opts = plan.roles[r] || [];
    const cur = sel.roles[r];
    const found = opts.filter((o) => o.source === 'found'); const rec = opts.filter((o) => o.source !== 'found');
    const label = (o) => `${o.name}  (${o.kind === 'installed' && !o.external ? 'installed' : o.found || o.external ? 'on this computer, no download' : fmtBytes(o.size)})  ${o.fitLabel || ''}`;
    const src = Object.fromEntries((plan.sources || []).map((x) => [x.id, x.title]));
    const selEl = el('select', { 'aria-label': `${ROLE_LABEL[r]} model`, onchange: (ev) => {
      const v = ev.target.value;
      if (v === 'none') sel.roles[r] = { kind: 'none' };
      else if (v === 'search' || v === 'uncensored') { wiz.searchFor = r; hfResults = null; if (v === 'uncensored') runSearch(true); render(); return; }
      else sel.roles[r] = { ...opts.find((o) => optKey(o) === v) };
      render();
    } },
    found.length ? el('optgroup', { label: src.found || 'Found on this computer' }, found.map((o) => el('option', { value: optKey(o), selected: cur && optKey(cur) === optKey(o), text: label(o) }))) : null,
    el('optgroup', { label: src.recommended || 'Recommended for you' }, rec.map((o) => el('option', { value: optKey(o), selected: cur && optKey(cur) === optKey(o), text: label(o) }))),
    cur && cur.kind === 'hf' ? el('option', { value: optKey(cur), selected: true, text: `${cur.name}  (${fmtBytes(cur.size)})` }) : null,
    el('option', { value: 'search', text: `${src.search || 'Search Hugging Face'}...` }),
    el('option', { value: 'uncensored', text: `${src.uncensored || 'Uncensored models'}...` }),
    el('option', { value: 'none', selected: !cur || cur.kind === 'none', text: src.none || 'None for this role' }));
    return el('label', { class: 'field' }, el('span', { class: 'small muted', text: ROLE_LABEL[r] }), selEl,
      cur && cur.fitLabel ? el('div', { class: 'row small' }, fitBadge(cur.fits || (cur.kind === 'installed' ? 'gpu' : ''), cur.fitLabel)) : null);
  }
  function wizSearch() {
    const r = wiz.searchFor; if (!r) return null;
    const q = el('input', { type: 'search', placeholder: 'qwen3 coder, llama 3.1 8b, gemma 3...', value: hfQuery, oninput: (ev) => { hfQuery = ev.target.value; }, onkeydown: (ev) => { if (ev.key === 'Enter') runSearch(false); } });
    return el('div', { class: 'card' }, el('h3', { text: `Pick a model for ${ROLE_LABEL[r]}` }),
      el('div', { class: 'row' }, q, el('button', { class: 'btn primary', disabled: hfBusy, onclick: () => runSearch(false) }, 'Search'), el('button', { class: 'btn', disabled: hfBusy, onclick: () => runSearch(true) }, 'Uncensored'),
        el('button', { class: 'btn', onclick: () => { wiz.searchFor = null; render(); } }, 'Cancel')),
      hfBusy ? el('p', { class: 'muted', text: 'Searching...' }) : null,
      hfResults ? el('div', { class: 'hf-list' }, hfResults.items.length ? hfResults.items.map(hfRow) : el('p', { class: 'muted', text: 'No GGUF models found.' })) : null);
  }
  function wizard() {
    const steps = el('div', { class: 'steps' }, [0, 1, 2, 3].map((i) => el('span', { class: i <= wiz.step ? 'on' : '' })));
    if (wiz.step === 0 && wiz.only === 'attach') {
      // Teknik's start page already asked: only the pairing form, with a way back to the other setup.
      return [el('h1', { text: "Use this computer's GPU for another Teknik Core" }), el('p', { class: 'muted', text: 'Your chats stay on that Teknik Core. This computer runs its models.' }), steps,
        attachForm(),
        el('button', { class: 'btn', style: 'margin-top:14px', onclick: () => { wiz.only = null; wiz.choice = null; render(); } }, 'Keep my chats on this computer instead')];
    }
    if (wiz.step === 0) {
      return [el('h1', { text: 'Welcome to Teknik Core' }), el('p', { class: 'muted', text: 'Teknik Core for your computer: run your own AI here. Nothing goes through anyone else.' }), steps,
        el('div', { class: 'grid' },
          el('button', { class: 'choice', onclick: act(async () => { await api('POST', '/setup/local'); await loadPlan(); wiz.step = 1; }) }, el('h3', { text: 'Use this computer as your Teknik Core' }), el('p', { class: 'muted', text: 'Your brain and your models both live here: chats, Crew, tools and the AI itself. Best for most people.' })),
          el('button', { class: 'choice', onclick: () => { wiz.choice = 'attach'; render(); } }, el('h3', { text: 'Join another Teknik Core' }), el('p', { class: 'muted', text: 'You already have a Teknik Core on a server, yours or one you were given access to. This computer runs the models for it and lends it the GPU. Pair with a code.' }))),
        wiz.choice === 'attach' ? attachForm() : null];
    }
    if (!wiz.plan || !wiz.sel) { loadPlan().then(render).catch((e) => toast(e.message, true)); return [el('h1', { text: 'Checking this computer' }), steps, el('p', { class: 'muted', text: 'Looking for models already on this computer...' })]; }
    const plan = wiz.plan; const sel = wiz.sel;
    const total = wizTotal(); const over = plan.freeDisk != null && total > plan.freeDisk;
    const totalLine = el('p', { class: over ? 'error' : 'muted', 'data-total': String(total), text: `Download: ${fmtBytes(total)}${plan.freeDisk != null ? `, free disk ${fmtBytes(plan.freeDisk)}` : ''}${over ? '. More than your free disk.' : ''}` });
    if (wiz.step === 1) {
      const hwText = `${state.hardware.gpu ? `${state.hardware.gpu.name}, ${fmtBytes(state.hardware.gpu.vramTotal)} GPU memory` : 'no usable GPU, models run on the CPU'}, ${fmtBytes(state.hardware.ramTotal)} RAM`;
      const folder = el('input', { value: sel.modelsDir, oninput: (ev) => { sel.modelsDir = ev.target.value.trim(); } });
      const name = el('input', { value: sel.name, oninput: (ev) => { sel.name = ev.target.value; } });
      return [el('h1', { text: 'Choose your models' }), el('p', { class: 'muted', text: `This computer: ${hwText}.` }), steps,
        el('section', { 'data-step': 'roles', class: 'card' }, el('h3', { text: 'Models' }), el('p', { class: 'muted small', text: 'One model per role. Models already on this computer are used where they are, never downloaded again.' }),
          el('div', { class: 'grid' }, ['main', 'coder', 'fast'].map(wizRole))),
        wizSearch(), sheetView(),
        el('section', { 'data-step': 'folder', class: 'card' }, el('h3', { text: 'Models folder' }), el('p', { class: 'muted small', text: 'Where new models are downloaded (a big disk like /mnt/Storage2TB/models is fine). Models in other known folders stay where they are.' }), folder,
          (plan.folders || []).length ? el('p', { class: 'muted small', text: `Also looking in: ${plan.folders.filter((f) => !f.primary).map((f) => f.path).join(', ') || 'no other folders'}` }) : null),
        el('section', { 'data-step': 'name', class: 'card' }, el('h3', { text: 'Name' }), el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Name for this computer in Teknik' }), name)),
        totalLine,
        el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: () => { wiz.step = 2; wiz.searchFor = null; render(); } }, 'Review'),
          el('button', { class: 'btn', onclick: () => { wiz.step = 0; render(); } }, 'Back'))];
    }
    if (wiz.step === 2) {
      const line = (k, v) => el('div', { class: 'row' }, el('strong', { text: k }), el('span', { text: v }));
      const roleText = (o) => (!o || o.kind === 'none' ? 'none' : `${o.name} (${o.kind === 'installed' && !o.external ? 'installed' : o.found || o.external ? 'on this computer, no download' : fmtBytes(o.size || 0)})`);
      return [el('h1', { text: 'Review' }), steps,
        el('section', { 'data-step': 'review', class: 'card' },
          line('Main', roleText(sel.roles.main)), line('Coder', roleText(sel.roles.coder)), line('Quick', roleText(sel.roles.fast)),
          line('Folder', sel.modelsDir), line('Name', sel.name || '-'), totalLine,
          el('div', { class: 'row' },
            el('button', { class: 'btn primary', onclick: act(async () => {
              if (over && !confirm('That is more than your free disk. Continue anyway?')) return;
              const roles = Object.fromEntries(Object.entries(sel.roles).map(([r, o]) => [r, !o || o.kind === 'none' ? { kind: 'none' } : o.kind === 'hf' ? { kind: 'hf', repo: o.repo, quant: o.quant } : { kind: o.kind, id: o.id }]));
              await api('POST', '/setup/apply', { roles, modelsDir: sel.modelsDir, name: sel.name });
              wiz.step = 3;
            }) }, 'Download and set up'),
            el('button', { class: 'btn', onclick: () => { wiz.step = 1; render(); } }, 'Back')))];
    }
    const active = Object.entries(progress).filter(([, p]) => p && !p.finished && !p.error && p.total);
    const done = state.models.installed.length > 0 && !active.length && !(state.setup && state.setup.running);
    return [el('h1', { text: done ? 'All set' : 'Downloading' }), steps,
      !done && !active.length ? el('p', { class: 'muted', 'data-setup': 'preparing', text: 'Getting ready to download...' }) : null,
      active.length ? el('div', { class: 'card' }, active.map(([id, p]) => el('div', { 'data-download': id }, el('div', { class: 'small', text: stepName(id) }), el('div', { class: 'meter' }, el('span', { style: `width:${pct(p.done, p.total)}%` })), el('div', { class: 'progress', text: `${fmtBytes(p.done || 0)} of ${fmtBytes(p.total || 0)}${p.bps ? `, ${fmtBytes(p.bps)}/s` : ''}` }))),
        el('p', { class: 'muted small', text: 'You can close this window; the downloads keep going in the tray.' })) : null,
      done && tauri && !state.settings.autostartAsked ? (() => {
        const box = el('input', { type: 'checkbox', checked: false });
        wiz.autostartBox = box;
        return el('label', { class: 'toggle' }, box, inTeknik ? 'Start with my computer, so your AI is always ready' : 'Open Teknik Core when I sign in to this computer (recommended, so your AI is always ready)');
      })() : null,
      done ? addOnsCard() : null,
      done ? el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: act(async () => {
        if (wiz.autostartBox) { await native('setAutostart', { enabled: wiz.autostartBox.checked }).catch(() => {}); await api('POST', '/settings', { autostartAsked: true }); }
        await api('POST', '/engine/start'); wiz.step = 4; page = 'home';
        // In Teknik the last step of "Run Teknik Core on this computer" is chat on this Core, signed in.
        if (inTeknik && tauri && state.mode === 'local') await openTeknik().catch(() => {});
      }) }, 'Start my AI')) : null];
  }
  // Plain names for what is downloading (never a tool name like npm).
  function stepName(id) {
    if (id === 'engine' || id.startsWith('engine:')) return 'Getting the model runner';
    if (id === 'extra:voice server') return 'Getting speech to text';
    if (id === 'extra:image server') return 'Getting the image maker';
    if (id === 'extra:npm' || id === 'extra:kokoro' || id === 'extra:tts') return 'Getting spoken replies';
    if (id.startsWith('extra:')) return `Downloading ${id.slice(6)}`;
    const m = ((models && models.data) || []).find((x) => x.id === id) || ((wiz.plan && Object.values(wiz.plan.picks || {})) || []).find((x) => x && x.id === id);
    return `Downloading ${(m && m.name) || id}`;
  }
  // Add-ons, offered once the main model is there: each unticked, with its size; nothing downloads unless ticked.
  function addOnsCard() {
    const ex = (wiz.plan && wiz.plan.extras) || {}; const inst = ex.installed || {}; const sizes = ex.sizes || {};
    const av = ex.available || { voice: { ok: true }, images: { ok: true }, tts: { ok: true } };
    const sel = wiz.addOns || (wiz.addOns = { voice: false, speech: false, images: false, imageModel: (wiz.sel && wiz.sel.imageModel) || 'zimage' });
    const size = (b, have) => (have ? 'on this computer, no download' : fmtBytes(b || 0));
    const box = (k, text, ok) => el('label', { class: 'toggle' }, el('input', { type: 'checkbox', 'data-addon': k, checked: sel[k], disabled: !ok, onchange: (ev) => { sel[k] = ev.target.checked; } }), text);
    const ttsOk = !av.tts || av.tts.ok;
    return el('section', { 'data-step': 'extras', class: 'card' }, el('h3', { text: 'Add-ons (optional)' }),
      el('p', { class: 'muted small', text: 'Your AI works without these. Tick only what you want; you can add them later under Models.' }),
      box('voice', `Talk to your AI: speech to text (${size(sizes.listen || sizes.voice, inst.complete ? inst.complete.voice : inst.voice)})`, !!((av.whisper || av.voice) && (av.whisper || av.voice).ok)),
      box('speech', `Spoken replies (${size(sizes.speech, (ex.bins || {}).tts)})`, ttsOk),
      box('images', `Make pictures with ${sel.imageModel === 'chroma' ? 'Chroma1-HD' : 'Z-Image Turbo'} (${size(sizes[sel.imageModel], inst[sel.imageModel])})`, !!(av.images && av.images.ok)),
      el('button', { class: 'btn', 'data-action': 'extras.set', onclick: act(async () => {
        if (!sel.voice && !sel.speech && !sel.images) return;
        await api('POST', '/extras', { voice: sel.voice, speech: sel.speech, images: sel.images, imageModel: sel.imageModel });
      }, 'Adding. They download in the background.') }, 'Add the ticked ones'));
  }
  function attachForm() {
    // Prefilled with the Teknik Core this app was last signed in to (the start page keeps it), when there is one.
    let saved = ''; try { saved = localStorage.getItem('teknik.coreUrl') || ''; } catch { /* none */ }
    const core = el('input', { placeholder: 'https://ai.example.com', autocomplete: 'url', value: /^https?:\/\//.test(saved) ? saved : '' });
    const code = el('input', { placeholder: 'ABCD-EFGH', autocomplete: 'one-time-code' });
    return el('div', { class: 'card', style: 'margin-top:14px' }, el('h3', { text: 'Join your Teknik Core' }),
      el('p', { class: 'muted small', text: 'In Teknik (connected to your Core): Settings, Install, Make a pairing code.' }),
      el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Core address' }), core),
      el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Pairing code' }), code),
      el('button', { class: 'btn primary', onclick: act(async () => { await api('POST', '/setup/attach', { core: core.value, code: code.value }); await loadPlan(); wiz.step = 1; }, 'Paired') }, 'Pair'));
  }

  // ---------- render loop ----------
  function render() {
    const main = $('#main'); const nav = $('#nav');
    // Honest status: while the first run downloads, the AI is not "stopped", it is being set up.
    const settingUp = !state.mode || (wiz.step > 0 && wiz.step < 4) || (state.setup && state.setup.running);
    const shown = settingUp && state.engine.status === 'stopped' ? 'setup' : state.engine.status;
    $('#pill').dataset.state = shown === 'setup' ? 'starting' : state.engine.status;
    $('#pill-text').textContent = { running: 'Running', starting: 'Starting', error: 'Error', stopped: 'Stopped', setup: 'Setting up' }[shown] || state.engine.status;
    const inWizard = !state.mode || (wiz.step > 0 && wiz.step < 4);
    nav.hidden = inWizard;
    for (const b of nav.querySelectorAll('button')) b.setAttribute('aria-current', b.dataset.page === page ? 'page' : 'false');
    const content = inWizard ? wizard() : ({ home: pageHome, models: pageModels, memory: pageMemory, context: pageContext, connections: pageConnections, logs: pageLogs, health: pageHealth, settings: pageSettings }[page] || pageHome)();
    main.replaceChildren(...[content].flat().filter(Boolean));
    // #extras: scroll once its card has loaded.
    if (scrollTo && !inWizard) { const t = document.getElementById(scrollTo); if (t) { t.scrollIntoView(); scrollTo = null; } }
  }
  async function refresh() {
    try { [state, models] = await Promise.all([api('GET', '/state'), api('GET', '/models')]); if (page === 'logs') logs = (await api('GET', '/logs')).data; render(); }
    catch (e) { $('#main').replaceChildren(el('p', { class: 'error center', text: `Teknik Core is not answering: ${e.message}` })); }
  }

  $('#nav').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button'); if (!b) return;
    page = b.dataset.page; if (page === 'memory') mem = null; if (page === 'context') ctx = null; if (page === 'health') health = null; if (page === 'connections') conn = null;
    if (page === 'logs') logs = (await api('GET', '/logs')).data; render();
  });

  function events() {
    const es = new EventSource(`${C.control}/events?token=${encodeURIComponent(C.token)}`);
    es.addEventListener('state', (e) => { if (state) { state.engine = { ...state.engine, ...JSON.parse(e.data) }; render(); } });
    es.addEventListener('progress', (e) => {
      const p = JSON.parse(e.data); progress[p.id] = p;
      if (p.finished || p.error) {
        if (p.error && p.error !== 'cancelled') toast(`Download stopped: ${p.error}`, true);
        // Desktop notification while Teknik is in the background (os_notify, capabilities/notify.json, WP-U2b).
        else if (!p.error && inTeknik && tauri && !document.hasFocus()) {
          const m = models && models.data.find((x) => x.id === p.id);
          tauri.invoke('os_notify', { kind: 'download', body: `${(m && m.name) || 'The model'} is ready to use.` }).catch(() => {});
        }
        refresh();
      } else render();
    });
    es.addEventListener('log', (e) => { logs.push(JSON.parse(e.data)); if (logs.length > 2000) logs.shift(); if (page === 'logs') { const box = $('#logbox'); if (box) { const l = logs[logs.length - 1]; box.append(el('div', {}, el('span', { class: 'src', text: `${l.t.slice(11, 19)} ${l.src} ` }), l.line)); box.scrollTop = box.scrollHeight; } } });
    es.addEventListener('models', refresh); es.addEventListener('changed', refresh);
  }

  // The runtime needs a moment on first start (and longer while it sets up its database), so keep
  // asking instead of giving up; show the real error and a copy button if it truly failed.
  // In Teknik, Teknik Core may be off (this window offers to turn it on; ?use= means the start page already did
  // ask), or its pack may still be downloading (first time, or after an app update): show that, and start the
  // 2-minute clock only once it is starting.
  let enabling = false;
  async function teknikStatus() {
    if (!inTeknik) return null;
    try { return await native('status'); } catch { return null; }
  }
  function offScreen(st) {
    if (st && st.supported === false) {
      return el('div', { class: 'center' }, el('h2', { text: 'Teknik Core cannot run on this computer' }),
        el('p', { class: 'muted', text: 'There is no Teknik Core download for this kind of computer. Use a Teknik Core on another computer, or just chat with your own AI.' }));
    }
    return el('div', { class: 'center', 'data-core-here': 'off' }, el('h2', { text: 'Run Teknik Core on this computer' }),
      el('p', { class: 'muted', text: 'Teknik downloads Teknik Core (about 60 MB), then only the models you pick. Your chats, Crew and tools are kept on this computer.' }),
      el('button', { class: 'btn primary', onclick: async (ev) => { const b = ev.currentTarget; b.disabled = true; try { await native('enable'); } catch (e) { toast(String(e), true); b.disabled = false; } } }, 'Turn on'));
  }
  async function waitForRuntime() {
    let started = Date.now();
    for (;;) {
      try { const info = await native('runtimeInfo'); if (info && info.control) return info; }
      catch (e) {
        const msg = String((e && e.message) || e || '');
        if (msg.startsWith('fatal:')) { showStartError(msg.slice(6).trim()); return null; }
      }
      const st = await teknikStatus();
      if (st && !st.on) {
        // The start page's "Run Teknik Core on this computer" sends ?use=: that was the owner's yes.
        if (params.get('use') && !enabling && st.supported !== false) { enabling = true; await native('enable').catch((e) => toast(String(e), true)); continue; }
        $('#main').replaceChildren(offScreen(st));
        await new Promise((r) => setTimeout(r, 1000));
        started = Date.now();
        continue;
      }
      if (st && st.phase === 'error') { showStartError(st.message || 'Teknik Core stopped.'); return null; }
      if (st && st.phase === 'downloading') {
        started = Date.now();
        const p = st.progress || {};
        $('#main').replaceChildren(el('div', { class: 'center', 'data-pack': 'downloading' },
          el('p', { text: 'Downloading Teknik Core...' }),
          p.total ? el('div', { class: 'meter' }, el('span', { style: `width:${pct(p.done, p.total)}%` })) : null,
          p.total ? el('p', { class: 'muted small', text: `${fmtBytes(p.done || 0)} of ${fmtBytes(p.total)}` }) : null,
          el('p', { class: 'muted small', text: 'Models come after this, and only the ones you pick.' })));
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      const secs = Math.round((Date.now() - started) / 1000);
      if (secs >= 120) { showStartError('It is taking longer than 2 minutes to start.'); return null; }
      $('#main').replaceChildren(el('div', { class: 'center muted' },
        el('p', { text: secs < 8 ? 'Starting Teknik Core...' : `Starting Teknik Core... (${secs} s, the first start sets up its database)` })));
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async function showStartError(reason) {
    let lines = [];
    try { lines = await native('runtimeLog'); } catch { /* older shell */ }
    const details = [`Teknik Core ${(window.__TEKNIK_VERSION__ || '')}`.trim(), `Reason: ${reason}`, '', ...lines.slice(-60)].join('\n');
    const copy = el('button', { class: 'btn', type: 'button', text: 'Copy details' });
    copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(details); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select the text below and copy it'; } });
    const retry = el('button', { class: 'btn primary', type: 'button', text: 'Try again' });
    retry.addEventListener('click', () => location.reload());
    $('#main').replaceChildren(el('div', { class: 'start-error' },
      el('h2', { text: 'Teknik Core could not start' }),
      el('p', { class: 'muted', text: reason }),
      el('div', { class: 'cta-row' }, retry, copy),
      el('pre', { class: 'logbox small', text: lines.slice(-30).join('\n') || 'No output from the runtime yet.' })));
  }

  // ---------- farewell (the old tray app only) ----------
  // The banner, and after "Move to Teknik" a page that says where Teknik Core went. Returns true when moved.
  async function farewell() {
    let info = null;
    try { info = await native('farewellInfo'); } catch { return false; } // an older shell without the farewell
    const url = info && info.download_url;
    const download = url ? el('button', { class: 'btn', title: url, onclick: () => native('farewellDownload').catch((e) => toast(String(e), true)) }, 'Download Teknik') : null;
    if (info && info.moved) {
      $('#main').replaceChildren(el('div', { class: 'card', 'data-farewell': 'moved' },
        el('h2', { text: 'Teknik Core has moved to Teknik' }),
        el('p', { class: 'muted', text: 'Teknik runs Teknik Core for you now, with the same chats, settings and models from this computer. Open Teknik to use them. You can uninstall this app.' }),
        el('div', { class: 'row' }, download,
          el('button', { class: 'btn', onclick: async (ev) => { const b = ev.currentTarget; b.disabled = true; try { await native('farewellStay'); location.reload(); } catch (e) { toast(String(e), true); b.disabled = false; } } }, 'Keep using it here'))));
      return true;
    }
    const banner = el('div', { class: 'card', 'data-farewell': 'banner', style: 'max-width:960px;margin:16px auto 0;border-color:var(--accent)' },
      el('h3', { text: 'Teknik Core is now part of Teknik' }),
      el('p', { class: 'muted', text: 'Teknik runs Teknik Core on this computer and adds chat and the Code view in one app. Your chats, settings and models stay where they are and Teknik picks them up.' }),
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: async (ev) => { const b = ev.currentTarget; b.disabled = true; try { if (await native('farewellMove')) $('#main').replaceChildren(el('p', { class: 'muted center', text: 'Moving to Teknik. Open Teknik once it is installed.' })); } catch (e) { toast(String(e), true); } b.disabled = false; } }, 'Move to Teknik'),
        download));
    document.body.insertBefore(banner, $('#main'));
    return false;
  }

  async function boot() {
    if (tauri && !inTeknik && await farewell()) return;
    if (tauri) C = await waitForRuntime();
    else { const q = new URLSearchParams(location.search); C = { control: q.get('control'), token: q.get('token') }; }
    if (!C || !C.control) return; // waitForRuntime already showed why
    await refresh();
    if (state && state.mode) wiz.step = 4;
    else if (state && inTeknik) {
      // The start page already asked which way: go straight to it instead of asking again.
      const use = params.get('use');
      if (use === 'local') { try { await api('POST', '/setup/local'); await refresh(); await loadPlan(); wiz.step = 1; } catch (e) { toast(e.message, true); } }
      else if (use === 'attach') { wiz.choice = 'attach'; wiz.only = 'attach'; }
    }
    render(); events();
    window.addEventListener('hashchange', () => { const s = sectionFromHash(); page = s.page; scrollTo = s.anchor; if (state) render(); });
    setInterval(() => { if (!document.hidden && page === 'home') refresh(); }, 4000);
  }
  boot();
})();
