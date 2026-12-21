// One model download and Hugging Face search component (RD2), used by every place that adds a model:
//   - This computer (here.js), through the runtime's control API (/hf/search, /hf/repo, /hf/add, /hf/link)
//   - a linked computer (engines.js), through Teknik Core (/api/engines/<name>/search, /repo, /models, /jobs/<id>)
//   - the first-run sheet (setup-sheet.js), where a pick only fills a role and the last step downloads it.
// The caller passes an adapter; this file never knows which API it talks to. Results are never filtered: 18+ and
// Uncensored badges come from the model tags and names.
import { el } from './render.js';

export const ROLE_LABEL = { main: 'Main', coder: 'Coder', fast: 'Quick' };
export const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round((b || 0) / 1e6))} MB`);
export const pct = (a, b) => (a && b ? Math.min(100, Math.round((a / b) * 100)) : 0);

/** How well a model fits the computer it is for: gpu, partial, cpu or no. */
export function fitBadge(fits, label) {
  const b = { gpu: ['ok', label || 'Fits on the GPU'], partial: ['warn', label || 'GPU and memory'], cpu: ['warn', label || 'CPU only, slower'], no: ['bad', label || 'Too big for this computer'] }[fits] || ['', label || ''];
  return el('span', { class: `mbadge ${b[0]}`, text: b[1] });
}
/** What a model is: reads images, uncensored, 18+, needs a token. */
export function labelBadges(l) {
  if (!l) return [];
  return [l.vision ? el('span', { class: 'mbadge', text: 'Reads images' }) : null, l.uncensored ? el('span', { class: 'mbadge warn', text: 'Uncensored' }) : null,
    l.adult ? el('span', { class: 'mbadge bad', text: '18+' }) : null, l.gated ? el('span', { class: 'mbadge', text: 'Needs a token' }) : null].filter(Boolean);
}
/** A progress bar with "x of y" under it. */
export function meter(done, total, text) {
  return el('div', { class: 'mmeter-wrap' }, el('div', { class: 'mmeter' }, el('span', { style: `width:${pct(done, total)}%` })),
    el('div', { class: 'mprogress', text: text || `${fmtBytes(done || 0)} of ${fmtBytes(total || 0)}` }));
}

/** The quantizations of one model, each with its size and fit; returns {node, picked()}. */
export function quantList(quants, { name = 'quant', pick = null } = {}) {
  let chosen = pick || quants.find((q) => q.recommended) || quants[0];
  const node = el('div', { class: 'mquants', role: 'radiogroup', 'aria-label': 'Size' }, quants.map((q) => el('label', { class: 'mquant' },
    el('input', { type: 'radio', name, value: q.quant, checked: q === chosen || (chosen && q.quant === chosen.quant), onchange: () => { chosen = q; } }),
    el('strong', { text: q.quant }), el('span', { class: 'mmuted', text: fmtBytes(q.size) }), fitBadge(q.plan.fits, q.plan.label),
    q.recommended ? el('span', { class: 'mbadge ok', text: 'Recommended' }) : null)));
  return { node, picked: () => chosen };
}

/**
 * Search Hugging Face and add a model. adapter:
 *   search(query, uncensored) -> {items:[{id, downloads, likes, updated, labels, role}]}
 *   repo(id) -> {info, mmproj, quants:[{quant, size, plan:{fits,label}, recommended}]}
 *   add({repo, quant, role}) -> resolves when started (or when done; progress(cb) may report)
 * opts: {toast, pickOnly: role label (fills a role instead of downloading), onPicked(pick), onAdded(), roles: true}
 */
export function hfFinder(adapter, opts = {}) {
  const toast = opts.toast || (() => {});
  const root = el('div', { class: 'mfinder', 'data-action': 'models.search-box' });
  let query = opts.query || ''; let results = null; let busy = false; let sheet = null; let status = '';
  const input = el('input', { type: 'search', class: 'input', placeholder: 'Search Hugging Face: qwen3 coder, llama 3.1 8b, gemma 3', 'aria-label': 'Search Hugging Face',
    value: query, oninput: (e) => { query = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); run(false); } } });
  async function run(uncensored) {
    busy = true; sheet = null; render();
    try { results = await adapter.search(uncensored ? '' : query, uncensored); } catch (e) { toast(e.message, 'error'); results = null; }
    busy = false; render();
  }
  async function open(item) {
    sheet = { item, loading: true }; render();
    try { sheet.detail = await adapter.repo(item.id); } catch (e) { sheet.error = e.message; }
    sheet.loading = false; render();
  }
  function repoView() {
    const { item, detail: d } = sheet;
    const back = el('button', { type: 'button', class: 'btn btn-sm', text: 'Back to results', onclick: () => { sheet = null; render(); } });
    if (sheet.loading) return el('div', { class: 'mrepo' }, el('p', { class: 'mmuted', text: 'Reading the model...' }));
    if (sheet.error) return el('div', { class: 'mrepo' }, el('p', { class: 'merror', text: sheet.error }), back);
    const q = quantList(d.quants, { name: `q-${item.id}` });
    const role = el('select', { class: 'input', 'aria-label': 'Use it as' }, el('option', { value: '', text: 'Just download it' }),
      ...['main', 'coder', 'fast'].map((r) => el('option', { value: r, text: `Use as ${ROLE_LABEL[r]}`, selected: item.role === r ? 'selected' : null })));
    const prog = el('div', { class: 'mprog' });
    const go = el('button', { type: 'button', class: 'btn btn-primary', text: opts.pickOnly ? `Use for ${opts.pickOnly}` : 'Download', 'data-action': 'models.add' });
    go.addEventListener('click', async () => {
      const pick = q.picked();
      if (pick.plan.fits === 'no' && !confirm(`That one is too big for this computer. ${opts.pickOnly ? 'Pick' : 'Download'} it anyway?`)) return;
      if (opts.pickOnly) { opts.onPicked({ item, quant: pick, detail: d }); return; }
      go.disabled = true;
      try {
        await adapter.add({ repo: item.id, quant: pick.quant, role: role.value || undefined }, (p) => prog.replaceChildren(meter(p.done, p.total)));
        toast(role.value ? `Downloading. It becomes the ${ROLE_LABEL[role.value]} model when it is done.` : 'Downloading. It shows in the list of models.');
        sheet = null; render(); if (opts.onAdded) opts.onAdded();
      } catch (e) { toast(e.message, 'error'); go.disabled = false; }
    });
    return el('div', { class: 'mrepo', role: 'group', 'aria-label': item.id },
      el('div', { class: 'mrow' }, el('strong', { class: 'mrepo-id', text: item.id }), ...labelBadges(item.labels)),
      d.info ? el('p', { class: 'mmuted', text: `${d.info.arch}, ${d.info.blockCount} layers${d.info.expertCount > 1 ? `, ${d.info.expertCount} experts (MoE)` : ''}${d.info.ctxTrain ? `, trained for ${d.info.ctxTrain} tokens` : ''}${d.mmproj ? `; reads images (+${fmtBytes(d.mmproj.size)})` : ''}` }) : null,
      q.node,
      el('div', { class: 'mrow' }, opts.pickOnly ? null : role, go, back), prog);
  }
  function render() {
    status = busy ? 'Searching...' : '';
    root.replaceChildren(
      el('div', { class: 'mrow msearch' }, input,
        el('button', { type: 'button', class: 'btn btn-primary', 'data-action': 'models.search', disabled: busy, text: 'Search', onclick: () => run(false) }),
        el('button', { type: 'button', class: 'btn', disabled: busy, text: 'Uncensored', onclick: () => run(true) })),
      el('p', { class: 'mmuted small', text: 'Results are never filtered. 18+ and Uncensored badges come from the model tags and names.' }),
      status ? el('p', { class: 'mmuted', text: status }) : null,
      sheet ? repoView() : results ? el('div', { class: 'mhits' }, results.items.length ? results.items.map((it) => el('button', { type: 'button', class: 'mhit', onclick: () => open(it) },
        el('span', { class: 'mrow' }, el('strong', { text: it.id }), ...labelBadges(it.labels)),
        el('span', { class: 'mmuted small', text: `${Number(it.downloads || 0).toLocaleString()} downloads${it.likes != null ? `, ${it.likes} likes` : ''}${it.updated ? `, updated ${String(it.updated).slice(0, 10)}` : ''}${it.role === 'coder' ? ', good for Coder' : ''}` })))
        : el('p', { class: 'mmuted', text: 'No GGUF models found.' })) : null);
    if (document.activeElement === document.body && query) input.focus();
  }
  render();
  root.search = (q) => { query = q; input.value = q; run(false); };
  return root;
}

/**
 * Paste a Hugging Face link: see the sizes with fit, download one. adapter: link(text) -> {ref:{repo}, info, quants, pick},
 * addFile({repo, file, role}).
 */
export function hfLink(adapter, { toast = () => {}, onAdded } = {}) {
  const root = el('div', { class: 'mlink', 'data-action': 'models.link' });
  let text = ''; let detail = null; let error = null; let busy = false;
  const input = el('input', { class: 'input', placeholder: 'https://huggingface.co/owner/repo or owner/repo:Q4_K_M', 'aria-label': 'Hugging Face link', oninput: (e) => { text = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter') check(); } });
  async function check() {
    busy = true; error = null; detail = null; render();
    try { detail = await adapter.link(text); } catch (e) { error = e.message; }
    busy = false; render();
  }
  function render() {
    const d = detail;
    let q = null; let role = null;
    if (d) {
      q = quantList(d.quants, { name: 'link-quant', pick: d.pick });
      role = el('select', { class: 'input', 'aria-label': 'Use it as' }, el('option', { value: '', text: 'Just download it' }), ...['main', 'coder', 'fast'].map((r) => el('option', { value: r, text: `Use as ${ROLE_LABEL[r]}` })));
    }
    const dl = d ? el('button', { type: 'button', class: 'btn btn-primary', text: 'Download', onclick: async () => {
      const pick = q.picked();
      if (pick.plan.fits === 'no' && !confirm('That one is too big for this computer. Download it anyway?')) return;
      try { await adapter.addFile({ repo: d.ref.repo, file: pick.first, role: role.value || undefined }); toast('Downloading. It shows in the list of models.'); detail = null; text = ''; input.value = ''; render(); if (onAdded) onAdded(); }
      catch (e) { toast(e.message, 'error'); }
    } }) : null;
    root.replaceChildren(
      el('p', { class: 'mmuted small', text: 'Paste a Hugging Face link to a GGUF model or file. Teknik reads the model header to show what fits, then downloads with resume and a checksum.' }),
      el('div', { class: 'mrow msearch' }, input, el('button', { type: 'button', class: 'btn', disabled: busy, text: busy ? 'Checking...' : 'Check', onclick: check })),
      error ? el('p', { class: 'merror', text: error }) : null,
      d ? el('div', { class: 'mrepo' }, el('p', { class: 'small' }, el('strong', { text: d.ref.repo }), d.info ? el('span', { class: 'mmuted', text: `  ${d.info.arch}, ${d.info.blockCount} layers${d.info.ctxTrain ? `, trained for ${d.info.ctxTrain} tokens` : ''}` }) : null),
        q.node, el('div', { class: 'mrow' }, role, dl)) : null);
  }
  render();
  return root;
}

/** One sheet over the page (Add a model, Edit a model): returns {node, close}. Esc and the backdrop close it. */
export function sheet(title, body, { onClose, wide = false } = {}) {
  const close = () => { back.remove(); document.removeEventListener('keydown', onKey, true); if (onClose) onClose(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const x = el('button', { type: 'button', class: 'ib', 'aria-label': 'Close', title: 'Close', html: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>', onclick: close });
  const card = el('div', { class: `msheet${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    el('div', { class: 'msheet-head' }, el('h2', { text: title }), x), el('div', { class: 'msheet-body' }, body));
  const back = el('div', { class: 'msheet-back', onclick: (e) => { if (e.target === back) close(); } }, card);
  document.addEventListener('keydown', onKey, true);
  document.body.append(back);
  return { node: back, close };
}
