// Computers: the machines running Teknik Core that run your models ("engines" in the API). Pick one, then swap models between
// roles (Main, Coder, Quick), edit tuning, delete, restart, or add/replace a model from Hugging Face.
// Core mode only; owner only. Every change asks that computer and is audit-logged on the Core.
import { request } from './backend-core.js';
import { el } from './render.js';

const ROLE = { main: 'Main', coder: 'Coder', fast: 'Quick' };
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round((n || 0) / 1e6))} MB`);
let styled = false;
function style() {
  if (styled) return; styled = true;
  document.head.append(el('style', { text: `
.eng-card { border: 1px solid var(--border); border-radius: 16px; padding: 14px 16px; margin: 0 0 12px; background: var(--panel); }
.eng-card h4 { margin: 0 0 4px; font-size: 15px; overflow-wrap: anywhere; }
.eng-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 8px; }
.eng-muted { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.eng-chip { border: 1px solid var(--border); background: var(--panel-2); color: var(--text); padding: 4px 12px; border-radius: 999px; font-size: 13px; cursor: pointer; }
.eng-chip[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: #062019; cursor: default; }
.eng-badge { display: inline-block; font-size: 12px; padding: 2px 8px; border-radius: 999px; background: var(--panel-2); color: var(--muted); }
.eng-badge.warn { color: #e0b252; } .eng-badge.bad { color: var(--danger, #f07a6b); } .eng-badge.ok { color: var(--accent); }
.eng-form { display: grid; gap: 8px; margin-top: 10px; }
.eng-form label { display: grid; gap: 4px; font-size: 13px; color: var(--muted); }
.eng-form input, .eng-search input, .eng-sheet select { background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; color: var(--text); min-width: 0; }
.eng-search { display: flex; gap: 8px; flex-wrap: wrap; }
.eng-search input { flex: 1 1 200px; }
.eng-hit { display: block; width: 100%; text-align: left; border: 1px solid var(--border); background: var(--panel-2); color: var(--text); border-radius: 12px; padding: 10px 12px; margin-top: 8px; cursor: pointer; }
.eng-quant { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; padding: 6px 8px; border-radius: 10px; background: var(--panel-2); margin-top: 6px; }
.eng-bar { height: 8px; border-radius: 999px; background: var(--panel-2); overflow: hidden; margin-top: 8px; }
.eng-bar > span { display: block; height: 100%; background: var(--accent); }
.eng-tabs { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0 12px; }
.eng-tabs button { border: 1px solid var(--border); background: var(--panel-2); color: var(--muted); padding: 6px 12px; border-radius: 999px; font-size: 13px; cursor: pointer; }
.eng-tabs button[aria-current="page"] { color: var(--text); border-color: var(--accent); }
.eng-banner { border: 1px solid #e0b252; border-radius: 14px; padding: 12px 14px; margin: 0 0 12px; background: var(--panel); }
.eng-cmd { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
.eng-cmd code { flex: 1; min-width: 0; overflow-x: auto; white-space: nowrap; background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; font-size: 12.5px; }
.eng-kv { display: grid; grid-template-columns: minmax(110px, max-content) 1fr; gap: 6px 12px; font-size: 13.5px; }
.eng-kv dt { color: var(--muted); } .eng-kv dd { margin: 0; overflow-wrap: anywhere; }
.eng-check { display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; align-items: start; padding: 10px 0; border-top: 1px solid var(--border); }
.eng-check:first-child { border-top: 0; }
.eng-log { background: var(--panel-2); border: 1px solid var(--border); border-radius: 12px; padding: 10px; max-height: 420px; overflow: auto; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; word-break: break-word; }
` }));
}

const badges = (l) => (l ? [l.vision && el('span', { class: 'eng-badge', text: 'Reads images' }), l.uncensored && el('span', { class: 'eng-badge warn', text: 'Uncensored' }), l.adult && el('span', { class: 'eng-badge bad', text: '18+' }), l.gated && el('span', { class: 'eng-badge', text: 'Needs a token' })].filter(Boolean) : []);
const fit = (f, label) => el('span', { class: `eng-badge ${f === 'gpu' ? 'ok' : f === 'no' ? 'bad' : 'warn'}`, text: label || '' });

export async function enginesPanel(settings) {
  style();
  const toast = settings.toast || ((m) => console.log(m));
  const root = el('div', { class: 'panel' });
  const say = (m) => toast(m);
  async function list() {
    const r = await request('GET', '/api/engines');
    // WP-R4: computers whose folders the app can open (contracts section 34); app.js opens the page on the event.
    const pcs = await request('GET', '/api/computers').catch(() => null);
    const withFiles = new Set(((pcs && pcs.data) || []).filter((c) => c.online && c.files).map((c) => c.name));
    const openFiles = (n) => el('button', { class: 'btn', 'data-open-files': n, onclick: () => window.dispatchEvent(new CustomEvent('teknik:open-computer', { detail: { name: n } })) }, 'Open files');
    root.replaceChildren(el('h3', { text: 'Computers' }),
      el('p', { class: 'muted', text: 'The computers that run your models. Swap, edit, replace or delete models on each one from here.' }),
      ...(r.data.length ? r.data.map((e) => el('div', { class: 'eng-card' },
        el('h4', { text: e.name }),
        el('div', { class: 'eng-muted', text: e.offline ? `Teknik Core ${e.version || '?'}, offline` : `Online, Teknik Core ${e.version || '?'}${e.models.length ? `, serving ${e.models.join(', ')}` : ''}${e.sandbox === 'none' ? ', no sandbox' : ''}` }),
        e.offline ? el('div', { class: 'eng-muted', text: updateLine(e.last_update) || 'Restarting...' }) : null,
        e.update_available ? el('div', { class: 'eng-row' }, el('span', { class: 'eng-badge warn', text: `Update available: ${e.latest_version}` })) : null,
        el('div', { class: 'eng-row' }, e.offline ? null : e.models_admin
          ? [el('button', { class: 'btn primary', onclick: () => overview(e.name) }, 'Open'), el('button', { class: 'btn', onclick: () => manage(e.name) }, 'Manage models')]
          : el('button', { class: 'btn', onclick: () => overview(e.name) }, 'Open'), !e.offline && withFiles.has(e.name) ? openFiles(e.name) : null)))
        : [el('p', { class: 'muted', text: 'No computer is online. Start Teknik Core on your computer, or add one from the Install tab.' })]));
  }

  async function manage(name, note) {
    let r;
    try { r = await request('GET', `/api/engines/${encodeURIComponent(name)}/models`); } catch (e) { say(e.message); return list(); }
    const call = async (method, path, body, ok) => {
      try { const out = await request(method, `/api/engines/${encodeURIComponent(name)}${path}`, body); if (ok) say(ok); await manage(name); return out; } catch (e) { say(e.message); return null; }
    };
    const cards = r.models.map((m) => {
      const edit = el('div');
      const card = el('div', { class: 'eng-card' },
        el('div', { class: 'eng-row' }, el('h4', { text: m.name }), ...badges(m.labels || { vision: m.vision })),
        el('div', { class: 'eng-muted', text: `${m.repo || 'already on this computer'}${m.quant ? `, ${m.quant}` : ''}, ${size(m.size)}${m.present ? '' : ', files missing'}` }),
        el('div', { class: 'eng-row' }, fit(m.fit, m.fitLabel), el('span', { class: 'eng-muted', text: `context ${m.tuning.ctx}${m.tuning.nCpuMoe ? `, ${m.tuning.nCpuMoe} MoE layers in RAM` : ''}` })),
        el('div', { class: 'eng-row' }, el('span', { class: 'eng-muted', text: 'Use as' }), ...['main', 'coder', 'fast'].map((role) => {
          const on = m.roles.includes(role);
          return el('button', { class: 'eng-chip', 'aria-pressed': String(on), disabled: on || !m.present, onclick: () => call('POST', '/models/assign', { id: m.id, role, confirm: true }, `${m.name} is now the ${ROLE[role]} model`) }, ROLE[role]);
        })),
        el('div', { class: 'eng-row' },
          el('button', { class: 'btn', onclick: () => {
            const t = m.tuning;
            const ctx = el('input', { type: 'number', min: '512', step: '512', value: t.ctx });
            const ncm = el('input', { type: 'number', min: '0', value: t.nCpuMoe });
            const ngl = el('input', { type: 'number', min: '0', value: t.ngl });
            const extra = el('input', { placeholder: '--temp 0.7', value: (t.extraArgs || []).join(' ') });
            const vis = el('input', { type: 'checkbox', checked: t.vision !== false });
            edit.replaceChildren(el('div', { class: 'eng-form' },
              el('label', {}, 'Context (tokens)', ctx), el('label', {}, 'MoE layers kept in RAM (n-cpu-moe)', ncm), el('label', {}, 'Layers on the GPU (ngl)', ngl),
              el('label', {}, 'Extra llama.cpp flags (sampling and performance only)', extra),
              m.vision ? el('label', { class: 'eng-row' }, vis, 'Read images') : null,
              el('div', { class: 'eng-row' },
                el('button', { class: 'btn primary', onclick: () => call('PATCH', `/models/${encodeURIComponent(m.id)}`, { confirm: true, tuning: { ctx: Number(ctx.value), nCpuMoe: Number(ncm.value), ngl: Number(ngl.value), extraArgs: extra.value.trim() ? extra.value.trim().split(/\s+/) : [], ...(m.vision ? { vision: vis.checked } : {}) } }, 'Saved; the model server restarted') }, 'Save'),
                el('button', { class: 'btn', onclick: () => call('PATCH', `/models/${encodeURIComponent(m.id)}`, { confirm: true, tuning: { auto: true } }, 'Tuned for that computer') }, 'Auto'))));
          } }, 'Edit'),
          el('button', { class: 'btn danger', onclick: () => {
            const held = m.roles.map((x) => ROLE[x]).join(' and ');
            if (!confirm(`Delete ${m.name} (${size(m.size)}) from ${name}?${held ? ` It is the ${held} model; that role will be empty until you pick another.` : ''}`)) return;
            call('DELETE', `/models/${encodeURIComponent(m.id)}`, { confirm: true, force: m.roles.length > 0 }, 'Deleted');
          } }, 'Delete')),
        edit);
      return card;
    });

    // Add or replace from Hugging Face (never filtered; badges say what a model is).
    const q = el('input', { type: 'search', placeholder: 'Search Hugging Face: qwen3 coder, llama 3.1 8b...' });
    const results = el('div');
    const search = async (uncensored) => {
      results.replaceChildren(el('p', { class: 'eng-muted', text: 'Searching...' }));
      try {
        const res = await request('GET', `/api/engines/${encodeURIComponent(name)}/search?${uncensored ? 'uncensored=1' : `q=${encodeURIComponent(q.value)}`}`);
        results.replaceChildren(...(res.items.length ? res.items.map((it) => el('button', { class: 'eng-hit', onclick: () => openRepo(it) },
          el('div', { class: 'eng-row' }, el('strong', { text: it.id }), ...badges(it.labels)),
          el('div', { class: 'eng-muted', text: `${it.downloads.toLocaleString()} downloads${it.role === 'coder' ? ', good for Coder' : ''}` }))) : [el('p', { class: 'eng-muted', text: 'No GGUF models found.' })]));
      } catch (e) { results.replaceChildren(el('p', { class: 'eng-muted', text: e.message })); }
    };
    const openRepo = async (it) => {
      results.replaceChildren(el('p', { class: 'eng-muted', text: 'Reading the model...' }));
      let d; try { d = await request('GET', `/api/engines/${encodeURIComponent(name)}/repo?repo=${encodeURIComponent(it.id)}`); } catch (e) { results.replaceChildren(el('p', { class: 'eng-muted', text: e.message })); return; }
      let pick = d.quants.find((x) => x.recommended) || d.quants[0];
      const role = el('select', {}, el('option', { value: '', text: 'Just download it' }), ...['main', 'coder', 'fast'].map((x) => el('option', { value: x, text: `Replace ${ROLE[x]}`, selected: it.role === x ? 'selected' : null })));
      const prog = el('div');
      results.replaceChildren(el('div', { class: 'eng-card eng-sheet' },
        el('h4', { text: it.id }), el('div', { class: 'eng-row' }, ...badges(it.labels)),
        d.info ? el('div', { class: 'eng-muted', text: `${d.info.arch}, ${d.info.blockCount} layers${d.info.expertCount > 1 ? `, ${d.info.expertCount} experts` : ''}${d.mmproj ? ', reads images' : ''}` }) : null,
        ...d.quants.map((x) => el('label', { class: 'eng-quant' }, el('input', { type: 'radio', name: `q-${it.id}`, checked: x === pick, onchange: () => { pick = x; } }),
          el('strong', { text: x.quant }), el('span', { class: 'eng-muted', text: size(x.size) }), fit(x.plan.fits, x.plan.label), x.recommended ? el('span', { class: 'eng-badge ok', text: 'Recommended' }) : null)),
        el('div', { class: 'eng-row' }, role, el('button', { class: 'btn primary', onclick: async () => {
          if (pick.plan.fits === 'no' && !confirm('That one is too big for that computer. Download it anyway?')) return;
          let start; try { start = await request('POST', `/api/engines/${encodeURIComponent(name)}/models`, { repo: it.id, quant: pick.quant, role: role.value || undefined, confirm: true }); } catch (e) { say(e.message); return; }
          for (;;) {
            const j = await request('GET', `/api/engines/${encodeURIComponent(name)}/jobs/${start.job.id}`).catch((e) => ({ status: 'error', error: e.message }));
            const pc = j.progress && j.progress.total ? Math.round((j.progress.done / j.progress.total) * 100) : 0;
            prog.replaceChildren(el('div', { class: 'eng-bar' }, el('span', { style: `width:${pc}%` })), el('div', { class: 'eng-muted', text: j.progress ? `${size(j.progress.done)} of ${size(j.progress.total)}` : '' }));
            if (j.status === 'done') { say(role.value ? `Downloaded and switched ${ROLE[role.value]}. The old model stays until you delete it.` : 'Downloaded'); return manage(name); }
            if (j.status === 'error') { say(j.error); return; }
            await new Promise((res) => setTimeout(res, 1000));
          }
        } }, 'Download')), prog));
    };

    root.replaceChildren(...[
      head(name, 'models'),
      note ? el('p', { class: 'eng-muted', text: note }) : null,
      el('p', { class: 'eng-muted', text: `Main: ${r.roles.main || 'none'}, Coder: ${r.roles.coder || 'none'}, Quick: ${r.roles.fast || 'none'}${r.freeDisk ? `. ${size(r.freeDisk)} free` : ''}` }),
      ...cards,
      el('div', { class: 'eng-row' }, el('button', { class: 'btn', onclick: () => call('POST', '/restart', { confirm: true }, 'The model server restarted') }, 'Restart the model server')),
      el('h3', { text: 'Add or replace a model' }),
      el('div', { class: 'eng-search' }, q, el('button', { class: 'btn primary', onclick: () => search(false) }, 'Search'), el('button', { class: 'btn', onclick: () => search(true) }, 'Uncensored')),
      el('p', { class: 'eng-muted', text: 'Search results are never filtered; 18+ and Uncensored badges come from the model tags and names.' }),
      results].filter(Boolean)); // replaceChildren would print a null as text
  }

  // ---------- one computer: overview (status, update, model server, autostart), health, logs, speed ----------
  const enc = encodeURIComponent;
  let engines = [];
  async function info(name) { const r = await request('GET', '/api/engines'); engines = r.data; return { e: r.data.find((x) => x.name === name), latest: r.latest_version }; }
  function head(name, active) {
    const tab = (id, label, fn) => el('button', { type: 'button', 'aria-current': active === id ? 'page' : null, onclick: () => fn(name) }, label);
    return el('div', {},
      el('div', { class: 'eng-row' }, el('button', { class: 'btn', onclick: list }, 'All computers'), el('h3', { text: name })),
      el('div', { class: 'eng-tabs', role: 'tablist' }, tab('overview', 'Overview', overview), tab('models', 'Models', manage), tab('health', 'Health', health), tab('logs', 'Logs', logsView), tab('speed', 'Speed', speed)));
  }
  const hasOp = (e, op) => !!(e && (e.ops || []).includes(op));
  const copyBtn = (text) => el('button', { class: 'btn', type: 'button', onclick: async (ev) => { try { await navigator.clipboard.writeText(text); ev.target.textContent = 'Copied'; } catch { ev.target.textContent = 'Select and copy'; } } }, 'Copy');
  function tooOld(e) {
    const cmd = `curl -fsSL ${location.origin}/install/core.sh | bash`;
    return el('div', { class: 'eng-banner' },
      el('strong', { text: `Teknik Core on ${e ? e.name : 'this computer'} is too old to update from here: run this once on that computer` }),
      el('div', { class: 'eng-muted', text: `It keeps your models, settings and token (it reads them from that computer). After this one update, ${e ? e.name : 'it'} updates from Teknik.` }),
      el('div', { class: 'eng-cmd' }, el('code', { text: cmd }), copyBtn(cmd)));
  }
  function updateLine(u) {
    if (!u || !u.phase) return '';
    const v = `${u.from || '?'} to ${u.to || '?'}`;
    return { restarting: `Updating ${v}: restarting...`, swapped: `Updating ${v}: restarting...`, healthy: `Updated ${v}.`, done: `Updated ${v}.`,
      rolled_back: `The update ${v} was rolled back: ${u.error || 'it did not come back up'}.`, failed: `The update ${v} failed: ${u.error || ''}` }[u.phase] || `${u.phase} ${v}`;
  }
  async function pollUpdate(name, to) {
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      let r; try { r = await info(name); } catch { continue; }
      const u = r.e && r.e.last_update;
      if (r.e && !r.e.offline && u && u.to === to && ['healthy', 'done', 'rolled_back', 'failed'].includes(u.phase)) { say(updateLine(u)); return overview(name); }
      if (r.e && !r.e.offline && r.e.version === to) { say(`Updated to ${to}.`); return overview(name); }
    }
    say('Teknik Core on that computer has not come back yet. Check it there: teknik-core status');
    return overview(name);
  }

  async function overview(name) {
    let r; try { r = await info(name); } catch (e) { say(e.message); return list(); }
    const e = r.e; if (!e) { say(`${name} is not online`); return list(); }
    const body = [];
    if (!hasOp(e, 'engine.update')) body.push(tooOld(e));
    // Update card
    const upd = el('div', { class: 'eng-card' }, el('h4', { text: 'Teknik Core' }));
    const lastLine = updateLine(e.last_update);
    upd.append(el('div', { class: 'eng-muted', text: `Installed ${e.version || '?'}, newest ${r.latest || '?'}${e.update_available ? '' : ' (up to date)'}` }));
    if (lastLine) upd.append(el('div', { class: 'eng-muted', text: `Last update: ${lastLine}` }));
    if (hasOp(e, 'engine.update')) {
      const comps = el('div', { class: 'eng-muted', text: 'Checking for newer versions...' });
      const btnRow = el('div', { class: 'eng-row' });
      upd.append(comps, btnRow);
      request('GET', `/api/engines/${enc(name)}/update`).then((c) => {
        const en = c.engine || {};
        comps.replaceChildren(
          en.changelog && en.available ? el('div', { text: `What is new: ${en.changelog}` }) : null,
          ...((c.components || []).filter((x) => x.installed).map((x) => el('div', { text: `${x.name}: ${x.current || '?'}${x.available ? `, ${x.latest} available` : ' (up to date)'}` }))));
        if (en.updatable === false) btnRow.append(el('span', { class: 'eng-muted', text: 'This is the Teknik Core desktop app; it updates itself.' }));
        if (en.available && en.updatable !== false) btnRow.append(el('button', { class: 'btn primary', onclick: async () => {
          if (!confirm(`Update ${name} from ${en.current} to ${en.latest}? It restarts; if it does not reconnect within a minute, the previous version comes back by itself.`)) return;
          try { const u = await request('POST', `/api/engines/${enc(name)}/update`, { confirm: true }); say(u.phase === 'up_to_date' ? 'Already up to date' : `Updating to ${u.to}...`); if (u.phase === 'restarting') { upd.append(el('div', { class: 'eng-muted', text: `Updating ${u.from} to ${u.to}: restarting...` })); pollUpdate(name, u.to); } } catch (err) { say(err.message); }
        } }, `Update Teknik Core to ${en.latest}`));
        const avail = (c.components || []).filter((x) => x.available);
        if (avail.length && hasOp(e, 'components.update')) btnRow.append(el('button', { class: 'btn', onclick: async () => {
          if (!confirm(`Update ${avail.map((x) => x.name).join(', ')}? The model server restarts; anything that does not come back healthy is put back.`)) return;
          try { const j = await request('POST', `/api/engines/${enc(name)}/components/update`, { confirm: true }); await job(name, j.job.id, comps, 'Updating components'); } catch (err) { say(err.message); }
        } }, 'Update components'));
        if (e.last_update && hasOp(e, 'engine.update.rollback')) btnRow.append(el('button', { class: 'btn', onclick: async () => {
          if (!confirm('Go back to the previous Teknik Core version? It restarts.')) return;
          try { const u = await request('POST', `/api/engines/${enc(name)}/update/rollback`, { confirm: true }); say(`Going back to ${u.to}...`); pollUpdate(name, u.to); } catch (err) { say(err.message); }
        } }, 'Previous version'));
      }).catch((err) => comps.replaceChildren(el('span', { text: `Could not check: ${err.message}` })));
    }
    body.push(upd);
    // Status card
    if (hasOp(e, 'engine.status')) {
      const st = el('div', { class: 'eng-card' }, el('h4', { text: 'Status' }), el('div', { class: 'eng-muted', text: 'Reading...' }));
      body.push(st);
      request('GET', `/api/engines/${enc(name)}/status`).then((s) => {
        const g = s.hardware.gpu;
        const kv = (rows) => el('dl', { class: 'eng-kv' }, ...rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
        st.replaceChildren(el('h4', { text: 'Status' }), kv([
          ['Model server', `${s.services.modelServer}${s.services.modelServerHealthy ? ', answering' : ', not answering'}`],
          ['GPU', `${g.name || 'none found'}${g.vramTotal ? `, ${size(g.vramUsed)} of ${size(g.vramTotal)} used` : ''}${g.busyPercent !== null && g.busyPercent !== undefined ? `, ${g.busyPercent}% busy` : ''}${g.tempC ? `, ${g.tempC} C` : ''}`],
          ['Memory', `${size(s.hardware.ramTotal - s.hardware.ramFree)} of ${size(s.hardware.ramTotal)} used${s.hardware.cpuTempC ? `, CPU ${s.hardware.cpuTempC} C` : ''}`],
          ['Backend', s.backend],
          ['Components', Object.entries(s.components).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'],
          ['Starts with the computer', s.autostart],
        ]),
        el('div', { class: 'eng-row' },
          ...['start', 'stop', 'restart'].map((a) => el('button', { class: 'btn', onclick: async () => { if (a === 'stop' && !confirm('Stop the model server? Chats using this computer stop working until you start it again.')) return; try { await request('POST', `/api/engines/${enc(name)}/model-server`, { confirm: true, action: a }); say(`Model server: ${a} done`); overview(name); } catch (err) { say(err.message); } } }, `${a[0].toUpperCase()}${a.slice(1)} model server`)),
          el('button', { class: 'btn', onclick: async () => { const on = s.autostart !== 'enabled'; try { await request('POST', `/api/engines/${enc(name)}/autostart`, { confirm: true, on }); say(on ? 'It now starts with the computer' : 'It no longer starts with the computer'); overview(name); } catch (err) { say(err.message); } } }, s.autostart === 'enabled' ? 'Do not start with the computer' : 'Start with the computer'),
          hasOp(e, 'bugreport.create') ? el('button', { class: 'btn', onclick: () => bugReport(name) }, 'Bug report') : null));
      }).catch((err) => st.replaceChildren(el('h4', { text: 'Status' }), el('div', { class: 'eng-muted', text: err.message })));
    }
    root.replaceChildren(head(name, 'overview'), ...body);
  }

  async function job(name, id, into, label) {
    for (;;) {
      const j = await request('GET', `/api/engines/${enc(name)}/jobs/${id}`).catch((err) => ({ status: 'error', error: err.message }));
      const pc = j.progress && j.progress.total ? Math.round((j.progress.done / j.progress.total) * 100) : 0;
      into.replaceChildren(el('div', { text: `${label}...` }), el('div', { class: 'eng-bar' }, el('span', { style: `width:${pc}%` })));
      if (j.status === 'done') return j.result;
      if (j.status === 'error') { say(j.error); return null; }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  async function bugReport(name) {
    try {
      const res = await request('POST', `/api/engines/${enc(name)}/bugreport`, {}, { raw: true });
      const blob = await res.blob(); const a = el('a', { href: URL.createObjectURL(blob), download: (res.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'teknik-bugreport.tar.gz' });
      document.body.append(a); a.click(); a.remove(); say('Bug report downloaded (secrets removed)');
    } catch (err) { say(err.message); }
  }

  async function health(name) {
    let e; try { e = (await info(name)).e; } catch (err) { say(err.message); return list(); }
    const box = el('div', { class: 'eng-card' }, el('div', { class: 'eng-muted', text: 'Checking the GPU, sandbox, services, settings, models, disk and the Core link...' }));
    root.replaceChildren(head(name, 'health'), hasOp(e, 'doctor.run') ? box : tooOld(e));
    if (!hasOp(e, 'doctor.run')) return;
    let d; try { d = await request('GET', `/api/engines/${enc(name)}/doctor`); } catch (err) { box.replaceChildren(el('div', { class: 'eng-muted', text: err.message })); return; }
    const cls = { ok: 'ok', warn: 'warn', fail: 'bad' };
    box.replaceChildren(
      el('h4', { text: d.status === 'ok' ? 'Everything looks good' : d.status === 'warn' ? 'Works, with warnings' : 'Something needs fixing' }),
      ...d.checks.map((c) => el('div', { class: 'eng-check' },
        el('span', { class: `eng-badge ${cls[c.status]}`, text: c.status === 'ok' ? 'OK' : c.status === 'warn' ? 'Warning' : 'Problem' }),
        el('div', {}, el('strong', { text: c.title }), el('div', { class: 'eng-muted', text: c.detail }),
          c.status !== 'ok' && c.fix ? el('div', { class: 'eng-muted', text: `Fix: ${c.fix}` }) : null,
          c.autofix ? el('button', { class: 'btn', onclick: async () => { try { const r = await request('POST', `/api/engines/${enc(name)}/doctor/fix`, { confirm: true, id: c.id }); say(r.did); health(name); } catch (err) { say(err.message); } } }, 'Fix it') : null))),
      el('div', { class: 'eng-row' }, el('button', { class: 'btn', onclick: () => health(name) }, 'Check again')));
  }

  async function logsView(name, unit = 'engine') {
    let e; try { e = (await info(name)).e; } catch (err) { say(err.message); return list(); }
    if (!hasOp(e, 'logs.get')) { root.replaceChildren(head(name, 'logs'), tooOld(e)); return; }
    const pre = el('div', { class: 'eng-log', text: 'Loading...' });
    const pick = (u, label) => el('button', { class: 'eng-chip', 'aria-pressed': String(unit === u), onclick: () => logsView(name, u) }, label);
    root.replaceChildren(head(name, 'logs'), el('div', { class: 'eng-row' }, pick('engine', 'Teknik Core'), pick('swap', 'Model server'), el('button', { class: 'btn', onclick: () => logsView(name, unit) }, 'Refresh')),
      el('p', { class: 'eng-muted', text: 'Tokens and keys are removed before the log leaves that computer.' }), pre);
    try { const r = await request('GET', `/api/engines/${enc(name)}/logs?unit=${unit}&lines=300`); pre.textContent = r.lines.join('\n') || 'The log is empty.'; pre.scrollTop = pre.scrollHeight; } catch (err) { pre.textContent = err.message; }
  }

  async function speed(name) {
    let e; try { e = (await info(name)).e; } catch (err) { say(err.message); return list(); }
    if (!hasOp(e, 'bench.run')) { root.replaceChildren(head(name, 'speed'), tooOld(e)); return; }
    const box = el('div', { class: 'eng-card' });
    const show = (r) => box.replaceChildren(el('h4', { text: 'Speed test' }),
      r && r.results && r.results.length ? el('div', {}, el('div', { class: 'eng-muted', text: `Last run ${new Date(r.at).toLocaleString()}` }),
        ...r.results.map((x) => el('div', { class: 'eng-check' }, el('span', { class: `eng-badge ${x.error ? 'bad' : x.tokensPerSecond >= 20 ? 'ok' : 'warn'}`, text: x.error ? 'Failed' : `${x.tokensPerSecond} tok/s` }),
          el('div', {}, el('strong', { text: `${ROLE[x.role] || x.role}: ${x.model}` }), el('div', { class: 'eng-muted', text: x.error || `Reads prompts at ${x.promptTokensPerSecond || '?'} tok/s, loads in ${x.loadS} s. ${x.advice}` })))))
        : el('p', { class: 'eng-muted', text: 'No speed test yet. It runs each model role once to load it, then measures the second answer.' }),
      el('div', { class: 'eng-row' }, el('button', { class: 'btn primary', onclick: async () => {
        try { const j = await request('POST', `/api/engines/${enc(name)}/bench`, { confirm: true }); const res = await job(name, j.job.id, box, 'Measuring (loading each model takes a moment)'); show(res); } catch (err) { say(err.message); }
      } }, 'Run speed test')));
    root.replaceChildren(head(name, 'speed'), box);
    try { show(await request('GET', `/api/engines/${enc(name)}/bench`)); } catch (err) { box.replaceChildren(el('div', { class: 'eng-muted', text: err.message })); }
  }

  await list();
  return root;
}
