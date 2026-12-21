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

/** How well a model fits the computer it is for: easy, tight or no (packages/hf-models/fit.js); gpu, partial, cpu (older). */
export function fitBadge(fits, label) {
  const b = { easy: ['ok', label || 'Fits easily'], tight: ['warn', label || 'Tight, may slow your computer'], over: ['bad', label || 'Too big with your other picks'],
    gpu: ['ok', label || 'Fits on the GPU'], partial: ['warn', label || 'GPU and memory'], cpu: ['warn', label || 'CPU only, slower'], no: ['bad', label || 'Too big for this computer'] }[fits] || ['', label || ''];
  return el('span', { class: `mbadge ${b[0]}`, text: b[1] });
}
/** A quantization's fit for the badge and the "too big" check: the fit rule's verdict when the Core sent one. */
export const quantFit = (q) => (q.fit ? q.fit : q.plan);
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
    el('strong', { text: q.quant }), el('span', { class: 'mmuted', text: fmtBytes(q.size) }), fitBadge(quantFit(q).fits, quantFit(q).label),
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
      if (quantFit(pick).fits === 'no' && !confirm(`That one is too big for this computer. ${opts.pickOnly ? 'Pick' : 'Download'} it anyway?`)) return;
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
      if (quantFit(pick).fits === 'no' && !confirm('That one is too big for this computer. Download it anyway?')) return;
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

// ---------- the memory budget (setup sheet and Computers and models) ----------
// The same rule as packages/hf-models/fit.js budgetOf (the runtime sends the numbers: memory summary and each option's
// `loaded` bytes): Main, Coder, Quick and the image maker load ONE AT A TIME (llama-swap swaps them), so the budget
// holds the largest; speech to text and spoken replies stay loaded beside it, so they add. A model picked for two roles
// counts once. A gap is always kept free for the operating system and open apps (memory.reserve), never usable.
const OS_NAME = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', android: 'Android' };
export const osName = (os) => OS_NAME[os] || 'the system';
const keyOf = (p) => p.id || `${p.repo}:${p.quant || ''}`;
/** picks: {main, coder, fast: option objects (with loaded) or {kind:'none'}, voice, speech, images: 'zimage'|'chroma'|null} */
export function budgetFrom(mem, picks) {
  const segs = []; const seen = new Map();
  for (const role of ['main', 'coder', 'fast']) {
    const p = picks[role];
    if (!p || p.kind === 'none' || !(p.id || p.repo)) continue;
    const k = keyOf(p);
    if (seen.has(k)) { seen.get(k).roles.push(role); continue; }
    const s = { key: k, kind: 'chat', roles: [role], name: p.name || k, bytes: p.loaded || (p.size || 0) * 1.1, swaps: true };
    seen.set(k, s); segs.push(s);
  }
  const ex = mem.extras || {};
  if (picks.images) segs.push({ key: 'images', kind: 'images', roles: ['images'], name: picks.images === 'chroma' ? 'Chroma1-HD' : 'Z-Image Turbo', bytes: ex[picks.images] || 0, swaps: true });
  if (picks.voice) segs.push({ key: 'voice', kind: 'voice', roles: ['voice'], name: 'Speech to text', bytes: ex.voice || 0, swaps: false });
  if (picks.speech) segs.push({ key: 'speech', kind: 'speech', roles: ['speech'], name: 'Spoken replies', bytes: ex.speech || 0, swaps: false });
  const counted = segs.filter((x) => !(mem.kind === 'gpu' && !x.swaps));
  const swapping = counted.filter((x) => x.swaps); const staying = counted.filter((x) => !x.swaps);
  const largest = swapping.reduce((a, x) => (x.bytes > a.bytes ? x : a), { bytes: 0 });
  const stay = staying.reduce((a, x) => a + x.bytes, 0);
  const overhead = counted.length ? mem.overhead || 1e9 : 0;
  const used = largest.bytes + stay + overhead;
  const limit = mem.kind === 'gpu' ? mem.usable + (mem.spill || 0) : mem.usable;
  const comfortable = mem.kind === 'gpu' ? mem.usable : mem.comfortable + overhead;
  for (const x of segs) { x.counted = counted.includes(x) && (!x.swaps || x === largest); x.inRam = mem.kind === 'gpu' && !x.swaps; }
  return { segments: segs, largest: largest.key ? largest : null, stay, overhead, used, usable: mem.usable, left: Math.max(0, mem.usable - used), over: used > limit, tight: used > comfortable };
}

/** A role's option judged against what is left after the other picks (voice and spoken replies stay loaded). */
export function fitLeft(mem, opt, staying) {
  if (!opt || !opt.loaded || !opt.fits || opt.fits === 'no' || mem.kind === 'gpu' || !staying) return opt && opt.fits;
  const need = opt.loaded + (mem.overhead || 1e9) + staying;
  if (need > mem.usable) return 'over';
  return opt.fits;
}

/** What this computer has: the chip, the memory the AI can use (after the gap for the OS and apps), and free disk. */
export function hardwareSummary(mem) {
  if (!mem) return null;
  const sys = osName(mem.os);
  const line = mem.kind === 'gpu'
    ? `${mem.chip || 'GPU'}: ${fmtBytes(mem.vram)} GPU memory, ${fmtBytes(mem.usable)} for models (${fmtBytes(mem.reserve)} kept free). ${fmtBytes(mem.ram)} memory.`
    : mem.phone ? `This phone: ${fmtBytes(mem.total)} memory, shared by everything it runs. ${fmtBytes(mem.usable)} for the AI, ${fmtBytes(mem.reserve)} kept free for ${sys} and your apps. Models run on the CPU.`
      : `${mem.chip || (mem.kind === 'unified' ? 'This computer' : 'No GPU, models run on the CPU')}: ${fmtBytes(mem.total)} memory${mem.kind === 'unified' ? ', shared by the CPU and GPU' : ''}. ${fmtBytes(mem.usable)} for the AI, ${fmtBytes(mem.reserve)} kept free for ${sys} and your apps.`;
  return el('div', { class: 'mhw', 'data-hw': mem.phone ? 'phone' : mem.kind },
    el('span', { class: 'mhw-line', text: line }),
    mem.freeDisk != null ? el('span', { class: 'mhw-disk', text: `${fmtBytes(mem.freeDisk)} free disk` }) : null);
}

/**
 * The budget bar: the gap kept free for the computer first (fixed), then what is loaded (the largest swapping model,
 * then what stays loaded), then what is free. A legend under it names every pick, shared and swapped ones too.
 * opts: {onShare(role), onSmaller(role)} for the over budget message.
 */
export function budgetBar(mem, b, opts = {}) {
  if (!mem) return null;
  const scale = mem.kind === 'gpu' ? mem.vram : mem.total;
  const w = (bytes) => `${Math.max(0, Math.min(100, (bytes / scale) * 100)).toFixed(2)}%`;
  const sys = osName(mem.os);
  const reserveText = mem.kind === 'gpu' ? `${fmtBytes(mem.reserve)} kept free for your display` : `${fmtBytes(mem.reserve)} kept free for ${sys} and your apps`;
  const loaded = b.segments.filter((x) => x.counted);
  const usedBar = loaded.reduce((a, x) => a + x.bytes, 0) + b.overhead;
  const freeBytes = Math.max(0, scale - mem.reserve - usedBar);
  const segs = [el('span', { class: 'mbar-seg reserve', style: `width:${w(mem.reserve)}`, title: reserveText, 'data-seg': 'reserve' })];
  for (const x of loaded) segs.push(el('span', { class: `mbar-seg ${x.kind}`, style: `width:${w(x.bytes)}`, title: `${x.name}, ${fmtBytes(x.bytes)}`, 'data-seg': x.key }));
  if (b.overhead) segs.push(el('span', { class: 'mbar-seg runtime', style: `width:${w(b.overhead)}`, title: `Model runner, ${fmtBytes(b.overhead)}`, 'data-seg': 'runtime' }));
  if (freeBytes > 0 && !b.over) segs.push(el('span', { class: 'mbar-seg free', style: `width:${w(freeBytes)}`, 'data-seg': 'free' }));
  const roleNames = (x) => x.roles.map((r) => ({ main: 'Main', coder: 'Coder', fast: 'Quick', images: 'Images', voice: 'Voice', speech: 'Spoken replies' })[r] || r);
  const legend = [el('li', { class: 'reserve', 'data-legend': 'reserve' }, el('span', { class: 'sw' }), el('span', { text: reserveText }))];
  for (const x of b.segments) {
    const names = roleNames(x);
    const shared = x.kind === 'chat' && x.roles.length > 1 ? `, ${names.slice(1).join(' and ')} shared with ${names[0]}` : '';
    const how = x.inRam ? 'runs on the CPU, in memory' : x.counted || !x.swaps ? (x.swaps ? 'loaded when used' : 'stays loaded') : `loads in place of ${b.largest ? b.largest.name : 'the largest'}`;
    legend.push(el('li', { class: x.kind, 'data-legend': x.key }, el('span', { class: 'sw' }), el('span', { text: `${names[0]}: ${x.name}, ${fmtBytes(x.bytes)}${shared}. ${how[0].toUpperCase()}${how.slice(1)}.` })));
  }
  const state = b.over ? 'over' : b.tight ? 'tight' : 'ok';
  const head = b.over ? `Over budget: ${fmtBytes(b.used)} needed, ${fmtBytes(b.usable)} is free for the AI.` : b.tight ? `Tight: ${fmtBytes(b.used)} of ${fmtBytes(b.usable)}. Your computer may slow down.` : `${fmtBytes(b.used)} of ${fmtBytes(b.usable)} used at a time. ${fmtBytes(b.left)} to spare.`;
  const over = b.over ? el('div', { class: 'mbar-over', role: 'alert', 'data-budget': 'over' },
    el('span', { text: `${b.largest ? b.largest.name : 'A pick'} is too big with your other picks. Share the Main model or pick a smaller one.` }),
    opts.onShare && b.largest && b.largest.roles.some((r) => r !== 'main') ? el('button', { type: 'button', class: 'btn btn-sm', 'data-action': 'budget.share', text: 'Share the Main model', onclick: () => opts.onShare(b.largest.roles.find((r) => r !== 'main')) }) : null,
    opts.onSmaller && b.largest ? el('button', { type: 'button', class: 'btn btn-sm', 'data-action': 'budget.smaller', text: 'Pick a smaller one', onclick: () => opts.onSmaller(b.largest.roles[0]) }) : null) : null;
  return el('section', { class: `mbudget ${state}`, 'data-budget-state': state, 'aria-label': 'Memory for models' },
    el('div', { class: 'mbudget-head' }, el('b', { text: 'Memory for models' }), el('span', { class: 'mbudget-sum', text: head })),
    el('div', { class: 'mbar', role: 'img', 'aria-label': head }, ...segs),
    el('ul', { class: 'mbar-legend' }, ...legend),
    el('p', { class: 'mmuted small mbudget-how', text: 'Models load one at a time: the one answering stays in memory and another role swaps in when it is needed. Speech to text and spoken replies stay loaded beside it. There is no setting to keep several loaded together.' }),
    over);
}
