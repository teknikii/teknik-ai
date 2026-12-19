// Engines: the computers that run your models (Teknik Engine). Pick an Engine, then swap models between
// roles (Main, Coder, Quick), edit tuning, delete, restart, or add/replace a model from Hugging Face.
// Core mode only; owner only. Every change asks the Engine and is audit-logged on the Core.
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
    root.replaceChildren(el('h3', { text: 'Engines' }),
      el('p', { class: 'muted', text: 'The computers that run your models. Swap, edit, replace or delete models on each one from here.' }),
      ...(r.data.length ? r.data.map((e) => el('div', { class: 'eng-card' },
        el('h4', { text: e.name }),
        el('div', { class: 'eng-muted', text: `Online, Engine ${e.version || '?'}${e.models.length ? `, serving ${e.models.join(', ')}` : ''}${e.sandbox === 'none' ? ', no sandbox' : ''}` }),
        el('div', { class: 'eng-row' }, e.models_admin
          ? el('button', { class: 'btn', onclick: () => manage(e.name) }, 'Manage models')
          : el('span', { class: 'eng-muted', text: 'Update this Engine to manage its models from here (rerun its installer).' }))))
        : [el('p', { class: 'muted', text: 'No Engine is online. Install one from the Install tab, or start Teknik Core on your computer.' })]));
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
                el('button', { class: 'btn primary', onclick: () => call('PATCH', `/models/${encodeURIComponent(m.id)}`, { confirm: true, tuning: { ctx: Number(ctx.value), nCpuMoe: Number(ncm.value), ngl: Number(ngl.value), extraArgs: extra.value.trim() ? extra.value.trim().split(/\s+/) : [], ...(m.vision ? { vision: vis.checked } : {}) } }, 'Saved; the Engine restarted') }, 'Save'),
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
      el('div', { class: 'eng-row' }, el('button', { class: 'btn', onclick: list }, 'All Engines'), el('h3', { text: name })),
      note ? el('p', { class: 'eng-muted', text: note }) : null,
      el('p', { class: 'eng-muted', text: `Main: ${r.roles.main || 'none'}, Coder: ${r.roles.coder || 'none'}, Quick: ${r.roles.fast || 'none'}${r.freeDisk ? `. ${size(r.freeDisk)} free` : ''}` }),
      ...cards,
      el('div', { class: 'eng-row' }, el('button', { class: 'btn', onclick: () => call('POST', '/restart', { confirm: true }, 'The Engine restarted') }, 'Restart the Engine')),
      el('h3', { text: 'Add or replace a model' }),
      el('div', { class: 'eng-search' }, q, el('button', { class: 'btn primary', onclick: () => search(false) }, 'Search'), el('button', { class: 'btn', onclick: () => search(true) }, 'Uncensored')),
      el('p', { class: 'eng-muted', text: 'Search results are never filtered; 18+ and Uncensored badges come from the model tags and names.' }),
      results].filter(Boolean)); // replaceChildren would print a null as text
  }

  await list();
  return root;
}
