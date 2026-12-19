'use strict';
// Teknik Core dashboard. Talks to the runtime's control API (127.0.0.1 + per-run token).
// In the app the shell provides {control, token} via Tauri's runtime_info command; in a browser
// (development and tests) they come from ?control=...&token=... in the URL.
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
  let C = null; // {control, token}
  let state = null; let page = 'home'; let models = null; const progress = {}; let logs = [];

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
    if (tauri) return tauri.invoke('open_teknik');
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
          running ? el('button', { class: 'btn', onclick: act(() => api('POST', '/engine/stop')) }, 'Stop') : el('button', { class: 'btn primary', disabled: !s.models.installed.length || e.status === 'starting', onclick: act(() => api('POST', '/engine/start')) }, 'Start'),
          el('button', { class: 'btn', disabled: !running, onclick: act(() => api('POST', '/engine/restart'), 'Restarted') }, 'Restart'),
          s.mode === 'local' ? el('button', { class: 'btn primary', onclick: act(openTeknik) }, 'Open Teknik') : null)),
      el('div', { class: 'stats' },
        el('div', { class: 'stat' }, el('div', { class: 'muted small', text: 'Speed' }), el('div', { class: 'v', text: s.speed.lastTps ? `${s.speed.lastTps} tok/s` : '-' }), el('div', { class: 'muted small', text: `${s.speed.requests} ${Number(s.speed.requests) === 1 ? 'answer' : 'answers'}` })),
        live.vramTotal ? el('div', { class: 'stat' }, el('div', { class: 'muted small', text: `GPU memory${s.hardware.gpu ? ` (${s.hardware.gpu.name})` : ''}` }), el('div', { class: 'meter' }, el('span', { style: `width:${pct(live.vramUsed, live.vramTotal)}%` })), el('div', { class: 'small', text: `${fmtBytes(live.vramUsed || 0)} of ${fmtBytes(live.vramTotal)}${live.gpuTempC ? `, ${live.gpuTempC} C` : ''}` })) : null,
        el('div', { class: 'stat' }, el('div', { class: 'muted small', text: 'Memory' }), el('div', { class: 'meter' }, el('span', { style: `width:${pct(live.ramUsed, live.ramTotal)}%` })), el('div', { class: 'small', text: `${fmtBytes(live.ramUsed || 0)} of ${fmtBytes(live.ramTotal || 0)}` })),
        el('div', { class: 'stat' }, el('div', { class: 'muted small', text: 'Runs on' }), el('div', { class: 'v', text: ({ vulkan: 'GPU (Vulkan)', cuda: 'GPU (CUDA)', metal: 'GPU (Metal)', cpu: 'CPU' })[s.engine.backend || s.hardware.backend] || s.hardware.backend }), el('div', { class: 'muted small', text: `${s.hardware.cpuCores} CPU cores` }))));
    const where = s.mode === 'local'
      ? el('div', { class: 'card' }, el('h3', { text: 'This computer is your Teknik Core' }), el('p', { class: 'muted', text: 'Your chats, Crew and tools live here, and the Teknik Engine on this computer runs the models. Open Teknik to chat; your phone can use it too (Connections).' }))
      : el('div', { class: 'card' }, el('h3', { text: `Engine for ${s.attach ? s.attach.core : 'your Core'}` }),
        el('p', { class: 'muted', text: s.node && s.node.connected ? `This computer runs the Teknik Engine "${s.attach.name}" for your Core.` : `Not connected right now${s.node && s.node.lastError ? `: ${s.node.lastError}` : ''}. It retries on its own.` }));
    return [...header('Home'), card, el('div', { style: 'height:14px' }), where];
  }

  function modelCard(m) {
    const p = progress[m.id] || (m.downloading ? { done: m.downloading.done, total: m.downloading.total, bps: m.downloading.bps } : null);
    const badge = { gpu: ['ok', 'Fits on your GPU'], partial: ['warn', m.fitLabel], cpu: ['warn', 'CPU only, slower'], no: ['bad', 'Too big for this computer'] }[m.fits];
    return el('div', { class: 'card model' },
      el('div', { class: 'row' }, el('h3', { text: m.name }), m.default ? el('span', { class: 'badge ok', text: 'Default' }) : null, m.vision ? el('span', { class: 'badge', text: 'Reads images' }) : null),
      el('div', { class: 'muted small', text: m.blurb }),
      el('div', { class: 'row small' }, el('span', { class: `badge ${badge[0]}`, text: badge[1] }), el('span', { class: 'muted', text: fmtBytes(m.size) }), models.recommended === m.id ? el('span', { class: 'badge ok', text: 'Recommended' }) : null),
      p && !p.finished && !p.error ? el('div', {}, el('div', { class: 'meter' }, el('span', { style: `width:${pct(p.done, p.total)}%` })),
        el('div', { class: 'progress', text: p.verifying ? 'Checking the file...' : `${fmtBytes(p.done || 0)} of ${fmtBytes(p.total || m.size)}${p.bps ? `, ${fmtBytes(p.bps)}/s` : ''}` })) : null,
      el('div', { class: 'row' },
        m.installed
          ? [!m.default ? el('button', { class: 'btn', onclick: act(() => api('POST', `/models/${m.id}/default`), `${m.name} is now the default`) }, 'Make default') : null,
            el('button', { class: 'btn danger', onclick: act(async () => { if (confirm(`Delete ${m.name}? You can download it again later.`)) await api('DELETE', `/models/${m.id}`); }) }, 'Delete')]
          : p && !p.finished && !p.error ? el('button', { class: 'btn', onclick: act(() => api('POST', `/models/${m.id}/cancel`)) }, 'Cancel')
            : el('button', { class: 'btn primary', disabled: m.fits === 'no', onclick: act(() => api('POST', `/models/${m.id}/download`)) }, 'Download')));
  }

  function pageModels() {
    return [...header('Models', 'Download the models you want. Teknik picks the GPU settings for your computer.'),
      el('div', { class: 'grid' }, models ? models.data.map(modelCard) : el('p', { class: 'muted', text: 'Loading...' }))];
  }

  function pageConnections() {
    const s = state; const ep = s.endpoint; const out = [...header('Connections')];
    if (s.mode === 'local') {
      const pw = el('input', { type: 'password', autocomplete: 'new-password', placeholder: 'At least 10 characters' });
      out.push(el('div', { class: 'card' }, el('h3', { text: 'Your phone and other devices' }),
        el('p', { class: 'muted', text: 'Let devices on your home network use this Core. Then open the address below on your phone and add it to your home screen.' }),
        el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: s.core.lan, onchange: act(() => api('POST', '/settings', { core: { lan: !s.core.lan } }), 'Saved. Restart Teknik Core to apply') }), 'Allow devices on my network'),
        s.core.lanUrl ? el('div', { class: 'code', text: s.core.lanUrl }) : null,
        el('div', { class: 'field' }, el('span', { class: 'small muted', text: 'Password for signing in from other devices' }), pw),
        el('button', { class: 'btn', onclick: act(() => api('POST', '/core/password', { password: pw.value }), 'Password set') }, 'Set password'),
        el('p', { class: 'muted small', text: 'Away from home? Run Teknik Core for servers (teknik.sh/docs) and pair this computer as its Engine instead.' })));
    } else if (s.mode === 'attach') {
      out.push(el('div', { class: 'card' }, el('h3', { text: 'Your Teknik Core' }), el('div', { class: 'code', text: s.attach.core }),
        el('p', { class: 'muted', text: s.node && s.node.connected ? 'Connected. Your Core sends model work to the Engine on this computer.' : 'Not connected right now. It retries on its own.' }),
        el('button', { class: 'btn danger', onclick: act(async () => { if (confirm('Disconnect from this server?')) await api('POST', '/attach/disconnect'); }) }, 'Disconnect')));
    }
    out.push(el('div', { style: 'height:14px' }), el('div', { class: 'card' }, el('h3', { text: 'Local AI endpoint' }),
      el('p', { class: 'muted', text: 'An OpenAI-compatible address for apps on this computer: chat.teknik.sh, the Teknik Code editor, scripts. Use the model names main, coder or quick.' }),
      el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: ep.enabled, onchange: act(() => api('POST', '/settings', { endpoint: { enabled: !ep.enabled } })) }), 'Turn on the local endpoint'),
      ep.url ? el('div', { class: 'row' }, el('div', { class: 'code', text: ep.url }), el('button', { class: 'btn', onclick: () => copy(ep.url) }, 'Copy')) : null,
      el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: ep.lan, disabled: !ep.enabled, onchange: act(() => api('POST', '/settings', { endpoint: { lan: !ep.lan } })) }), 'Also on my network (needs the key)'),
      ep.lanUrl ? el('div', { class: 'code', text: ep.lanUrl }) : null,
      el('div', { class: 'field' }, el('span', { class: 'small muted', text: 'Key' }), el('div', { class: 'row' }, el('div', { class: 'code', text: ep.key }), el('button', { class: 'btn', onclick: () => copy(ep.key) }, 'Copy'),
        el('button', { class: 'btn', onclick: act(() => api('POST', '/settings', { endpoint: { newKey: true } }), 'New key made') }, 'New key')))));
    return out;
  }

  function pageLogs() {
    const box = el('div', { class: 'logs', id: 'logbox' }, logs.slice(-500).map((l) => el('div', {}, el('span', { class: 'src', text: `${l.t.slice(11, 19)} ${l.src} ` }), l.line)));
    setTimeout(() => { box.scrollTop = box.scrollHeight; });
    return [...header('Logs', 'What the engine is doing. Copy them when you ask for help.'),
      el('div', { class: 'row' }, el('button', { class: 'btn', onclick: () => copy(logs.map((l) => `${l.t} ${l.src} ${l.line}`).join('\n')) }, 'Copy logs')), el('div', { style: 'height:10px' }), box];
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
    return [...header('Settings'),
      el('div', { class: 'card' },
        el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: st.autoStart, onchange: act(() => api('POST', '/settings', { engine: { autoStart: !st.autoStart } })) }), 'Start the AI when Teknik Core starts'),
        tauri ? (() => {
          const box = el('input', { type: 'checkbox', onchange: (ev) => tauri.invoke('set_autostart', { enabled: ev.target.checked }).catch((e) => toast(String(e), true)) });
          tauri.invoke('get_autostart').then((on) => { box.checked = !!on; }).catch(() => {});
          return el('label', { class: 'toggle' }, box, 'Open Teknik Core when I sign in to this computer');
        })() : null,
        el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Engine build' }), backend)),
      el('h2', { text: 'Advanced: model tuning' }), el('p', { class: 'muted small', text: 'Leave empty for automatic. Lower the expert layers number for speed if you have spare GPU memory; raise it if a model runs out of GPU memory.' }),
      el('div', { class: 'grid' }, tuneRows.length ? tuneRows : el('p', { class: 'muted', text: 'Download a model first.' }))];
  }

  // ---------- first run ----------
  let wiz = { step: 0, choice: null };
  function wizard() {
    const steps = el('div', { class: 'steps' }, [0, 1, 2].map((i) => el('span', { class: i <= wiz.step ? 'on' : '' })));
    if (wiz.step === 0) {
      return [el('h1', { text: 'Welcome to Teknik Core' }), el('p', { class: 'muted', text: 'Teknik Core for your computer: run your own AI here. Nothing goes through anyone else.' }), steps,
        el('div', { class: 'grid' },
          el('button', { class: 'choice', onclick: act(async () => { await api('POST', '/setup/local'); wiz.step = 1; }) }, el('h3', { text: 'Use this computer as my Teknik Core' }), el('p', { class: 'muted', text: 'Your chats, Crew and tools live here, and this computer runs the models (the Engine). Best for most people.' })),
          el('button', { class: 'choice', onclick: () => { wiz.choice = 'attach'; render(); } }, el('h3', { text: 'Only run the Engine for my Core' }), el('p', { class: 'muted', text: 'You already run Teknik Core on a server. This computer runs its Teknik Engine and lends it the GPU.' }))),
        wiz.choice === 'attach' ? attachForm() : null];
    }
    if (wiz.step === 1) {
      const rec = models && models.data.find((m) => m.id === models.recommended);
      return [el('h1', { text: 'Pick a model' }), el('p', { class: 'muted', text: `We checked this computer: ${state.hardware.gpu ? `${state.hardware.gpu.name}, ${fmtBytes(state.hardware.gpu.vramTotal)} GPU memory` : 'no usable GPU, models run on the CPU'}, ${fmtBytes(state.hardware.ramTotal)} RAM.` }), steps,
        rec ? el('div', { class: 'card' }, el('h3', { text: `Recommended: ${rec.name}` }), el('p', { class: 'muted', text: rec.blurb }),
          el('button', { class: 'btn primary', onclick: act(async () => { await api('POST', `/models/${rec.id}/download`); wiz.step = 2; }) }, `Download ${rec.name} (${fmtBytes(rec.size)})`)) : null,
        el('p', { class: 'muted small' }, 'Want another one? ', el('a', { href: '#', onclick: (ev) => { ev.preventDefault(); wiz.step = 3; page = 'models'; render(); } }, 'See all models'))];
    }
    const d = models && models.data.find((m) => m.downloading || progress[m.id]);
    const p = d ? (progress[d.id] || d.downloading) : null;
    const done = state.models.installed.length > 0;
    return [el('h1', { text: done ? 'All set' : 'Downloading' }), steps,
      p && !done ? el('div', { class: 'card' }, el('div', { class: 'meter' }, el('span', { style: `width:${pct(p.done, p.total)}%` })), el('div', { class: 'progress', text: `${fmtBytes(p.done || 0)} of ${fmtBytes(p.total || 0)}${p.bps ? `, ${fmtBytes(p.bps)}/s` : ''}` }), el('p', { class: 'muted small', text: 'You can close this window; the download keeps going in the tray.' })) : null,
      done && tauri && !state.settings.autostartAsked ? (() => {
        const box = el('input', { type: 'checkbox', checked: true });
        wiz.autostartBox = box;
        return el('label', { class: 'toggle' }, box, 'Open Teknik Core when I sign in to this computer (recommended, so your AI is always ready)');
      })() : null,
      done ? el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: act(async () => {
        if (wiz.autostartBox) { await tauri.invoke('set_autostart', { enabled: wiz.autostartBox.checked }).catch(() => {}); await api('POST', '/settings', { autostartAsked: true }); }
        await api('POST', '/engine/start'); wiz.step = 3; page = 'home';
      }) }, 'Start my AI')) : null];
  }
  function attachForm() {
    const core = el('input', { placeholder: 'https://ai.example.com', autocomplete: 'url' });
    const code = el('input', { placeholder: 'ABCD-EFGH', autocomplete: 'one-time-code' });
    return el('div', { class: 'card', style: 'margin-top:14px' }, el('h3', { text: 'Pair this Engine with your Core' }),
      el('p', { class: 'muted small', text: 'In Teknik (connected to your Core): Settings, Install, Make a pairing code.' }),
      el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Core address' }), core),
      el('label', { class: 'field' }, el('span', { class: 'small muted', text: 'Pairing code' }), code),
      el('button', { class: 'btn primary', onclick: act(async () => { await api('POST', '/setup/attach', { core: core.value, code: code.value }); wiz.step = 1; }, 'Paired') }, 'Pair'));
  }

  // ---------- render loop ----------
  function render() {
    const main = $('#main'); const nav = $('#nav');
    $('#pill').dataset.state = state.engine.status;
    $('#pill-text').textContent = { running: 'Running', starting: 'Starting', error: 'Error', stopped: 'Stopped' }[state.engine.status] || state.engine.status;
    const inWizard = !state.mode || (wiz.step > 0 && wiz.step < 3);
    nav.hidden = inWizard;
    for (const b of nav.querySelectorAll('button')) b.setAttribute('aria-current', b.dataset.page === page ? 'page' : 'false');
    const content = inWizard ? wizard() : ({ home: pageHome, models: pageModels, connections: pageConnections, logs: pageLogs, settings: pageSettings }[page] || pageHome)();
    main.replaceChildren(...[content].flat().filter(Boolean));
  }
  async function refresh() {
    try { [state, models] = await Promise.all([api('GET', '/state'), api('GET', '/models')]); if (page === 'logs') logs = (await api('GET', '/logs')).data; render(); }
    catch (e) { $('#main').replaceChildren(el('p', { class: 'error center', text: `Teknik Core is not answering: ${e.message}` })); }
  }

  $('#nav').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button'); if (!b) return;
    page = b.dataset.page; if (page === 'logs') logs = (await api('GET', '/logs')).data; render();
  });

  function events() {
    const es = new EventSource(`${C.control}/events?token=${encodeURIComponent(C.token)}`);
    es.addEventListener('state', (e) => { if (state) { state.engine = { ...state.engine, ...JSON.parse(e.data) }; render(); } });
    es.addEventListener('progress', (e) => {
      const p = JSON.parse(e.data); progress[p.id] = p;
      if (p.finished || p.error) { if (p.error && p.error !== 'cancelled') toast(`Download stopped: ${p.error}`, true); refresh(); } else render();
    });
    es.addEventListener('log', (e) => { logs.push(JSON.parse(e.data)); if (logs.length > 2000) logs.shift(); if (page === 'logs') { const box = $('#logbox'); if (box) { const l = logs[logs.length - 1]; box.append(el('div', {}, el('span', { class: 'src', text: `${l.t.slice(11, 19)} ${l.src} ` }), l.line)); box.scrollTop = box.scrollHeight; } } });
    es.addEventListener('models', refresh); es.addEventListener('changed', refresh);
  }

  async function boot() {
    if (tauri) C = await tauri.invoke('runtime_info');
    else { const q = new URLSearchParams(location.search); C = { control: q.get('control'), token: q.get('token') }; }
    if (!C || !C.control) { $('#main').replaceChildren(el('p', { class: 'error center', text: 'Teknik Core did not start. Check the logs folder and try again.' })); return; }
    await refresh();
    if (state && state.mode) wiz.step = 3;
    render(); events();
    setInterval(() => { if (!document.hidden && page === 'home') refresh(); }, 4000);
  }
  boot();
})();
