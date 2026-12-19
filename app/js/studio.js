// Image Studio: make and edit images directly with your computer's image model (core mode only).
// The prompt goes straight to the image model; no chat model rewrites or filters it.
import { api } from './api.js';
import { el } from './render.js';

const SIZES = [
  { id: 'square', label: 'Square', w: 1024, h: 1024 },
  { id: 'portrait', label: 'Portrait', w: 832, h: 1216 },
  { id: 'landscape', label: 'Landscape', w: 1216, h: 832 },
  { id: 'custom', label: 'Custom' },
];

const ICON_IMAGES = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><circle cx="9" cy="10" r="1.8"/><path d="M4 17l5-5 4 4 2.5-2.5L20 17"/></svg>';

export function createStudio(ctx) {
  // ctx: { toast, thread, scroll, setTitle, setDrawer, navEl, onEnter(), openChat(convId) }
  const s = {
    enabled: false, info: null, mode: 'generate', size: 'square', w: 1024, h: 1024, sizeTouched: false,
    steps: 20, cfg: 5, randomSeed: true, seed: '', n: 1, strength: 0.6, prompt: '', negative: '',
    source: null, // {file_id, url} when editing
    gallery: [], next: null, loading: false, job: null, poll: null,
  };
  let root = null;

  /* ---------- sidebar entry ---------- */
  function renderNav() {
    const nav = ctx.navEl;
    if (!s.enabled) { nav.hidden = true; return; }
    nav.hidden = false;
    const active = location.pathname.startsWith('/images');
    const a = el('a', { href: '/images', class: 'studio-nav-link' + (active ? ' active' : '') },
      el('span', { class: 'studio-nav-icon', html: ICON_IMAGES }), el('span', { text: 'Images' }),
      s.job && ['queued', 'running'].includes(s.job.status) ? el('span', { class: 'studio-dot', title: 'Making images' }) : null);
    a.addEventListener('click', (e) => { e.preventDefault(); open('/images'); });
    nav.replaceChildren(a);
  }
  function setEnabled(on) { s.enabled = !!on; if (!on) leave(); renderNav(); }

  /* ---------- routing ---------- */
  async function open(path = '/images', { push = true } = {}) {
    if (!s.enabled) return false;
    ctx.setDrawer(false);
    if (push && location.pathname + location.search !== path) history.pushState({ images: path }, '', path);
    ctx.onEnter();
    document.body.classList.add('studio-view');
    renderNav();
    const u = new URL(path, location.origin);
    const edit = u.searchParams.get('edit');
    if (edit) { s.mode = 'edit'; s.source = { file_id: edit, url: `/api/files/${edit}` }; }
    render();
    await Promise.all([loadInfo(), s.gallery.length ? null : loadMore(true)]);
    render();
    return true;
  }
  function leave() {
    if (document.body.classList.contains('studio-view')) document.body.classList.remove('studio-view');
    root = null;
    renderNav();
  }
  const isOpen = () => document.body.classList.contains('studio-view');

  /* ---------- data ---------- */
  async function loadInfo() {
    try {
      const prev = s.info;
      s.info = await api.get('/api/images/info');
      if (!prev) { s.steps = s.info.defaults.steps; s.cfg = s.info.defaults.cfg_scale; }
    } catch (e) { s.info = { available: false, reason: 'error', defaults: { steps: 20, cfg_scale: 5 }, message: e.message }; }
  }
  async function loadMore(reset = false) {
    if (s.loading || (!reset && !s.next)) return;
    s.loading = true;
    try {
      const q = new URLSearchParams({ limit: '30' });
      if (!reset && s.next) q.set('before', s.next);
      const r = await api.get(`/api/images?${q}`);
      s.gallery = reset ? r.data : s.gallery.concat(r.data);
      s.next = r.next_before;
    } catch (e) { ctx.toast(e.message, 'error'); }
    s.loading = false;
    if (isOpen()) renderGallery();
  }

  /* ---------- generate / edit ---------- */
  async function go() {
    if (s.job && ['queued', 'running'].includes(s.job.status)) return;
    if (!s.prompt.trim()) { ctx.toast('Type a prompt first'); focusPrompt(); return; }
    if (s.mode === 'edit' && !s.source) { ctx.toast('Pick an image to edit first'); return; }
    const body = { prompt: s.prompt, negative_prompt: s.negative, steps: s.steps, cfg_scale: s.cfg, n: s.n, seed: s.randomSeed ? -1 : Number(s.seed) };
    if (s.mode === 'generate') { body.width = s.w; body.height = s.h; }
    else { body.image = s.source.file_id; body.strength = s.strength; if (s.sizeTouched && s.size !== 'source') { body.width = s.w; body.height = s.h; } }
    try {
      const r = await api.post(s.mode === 'edit' ? '/api/images/edit' : '/api/images/generate', body);
      s.job = r; renderNav(); renderJob(); poll();
    } catch (e) { ctx.toast(e.message, 'error'); }
  }
  function poll() {
    clearTimeout(s.poll);
    s.poll = setTimeout(async () => {
      if (!s.job) return;
      try { s.job = await api.get(`/api/images/jobs/${s.job.id}`); } catch (e) { s.job = { ...s.job, status: 'failed', error: e.message }; }
      if (['done', 'failed', 'cancelled'].includes(s.job.status)) {
        if (s.job.status === 'done') {
          s.gallery = s.job.images.concat(s.gallery.filter((g) => !s.job.images.some((i) => i.id === g.id)));
          if (s.job.warning) ctx.toast(s.job.warning);
        }
        if (s.job.status === 'failed') ctx.toast(s.job.error || 'Making the image failed', 'error');
        renderNav(); if (isOpen()) { renderJob(); renderGallery(); }
        return;
      }
      renderNav(); if (isOpen()) renderJob();
      poll();
    }, 1000);
  }
  async function cancel() {
    if (!s.job) return;
    try { s.job = await api.del(`/api/images/jobs/${s.job.id}`); } catch (e) { ctx.toast(e.message, 'error'); }
    renderJob(); renderNav();
  }

  /* ---------- render ---------- */
  function focusPrompt() { const t = root && root.querySelector('#studio-prompt'); if (t) t.focus(); }

  function render() {
    ctx.setTitle('Images');
    root = el('div', { class: 'studio' },
      el('section', { class: 'studio-form', 'aria-label': 'Make an image' }),
      el('section', { class: 'studio-gallery', 'aria-label': 'Your images' }));
    ctx.thread.replaceChildren(root);
    ctx.scroll.scrollTop = 0;
    renderForm(); renderGallery();
  }

  function modelLine() {
    const i = s.info;
    if (!i) return el('p', { class: 'studio-model muted', text: 'Checking your image model...' });
    if (!i.available || i.reason) {
      const why = i.reason === 'engine_offline' ? 'Your computer is offline, so images cannot be made right now.'
        : i.reason === 'no_image_model' ? 'Your computer has no image model. Add one: re-run the Teknik Core installer and choose Images.'
          : (i.message || 'The image model is not available right now.');
      return el('p', { class: 'studio-model warn', text: why });
    }
    const name = (i.defaults && i.defaults.label) || (i.model ? i.model.replace(/\.(gguf|safetensors)$/i, '') : 'image model');
    const bits = [el('span', { class: 'studio-chip', text: `${name} on ${i.engine}` })];
    if (!i.exact_settings) bits.push(el('span', { class: 'muted small', text: 'Older Teknik Core on your computer: only prompt and size are used. Update it to use every setting.' }));
    return el('p', { class: 'studio-model' }, ...bits);
  }

  function slider({ id, label, min, max, step, value, fmt, onInput, ends }) {
    const out = el('output', { for: id, text: fmt(value) });
    const input = el('input', { id, type: 'range', min, max, step, value });
    input.addEventListener('input', () => { onInput(Number(input.value)); out.textContent = fmt(Number(input.value)); });
    return el('div', { class: 'studio-field' },
      el('div', { class: 'studio-label' }, el('label', { for: id, text: label }), out),
      input,
      ends ? el('div', { class: 'studio-ends muted small' }, el('span', { text: ends[0] }), el('span', { text: ends[1] })) : null);
  }

  function renderForm() {
    if (!root) return;
    const box = root.querySelector('.studio-form');
    const seg = el('div', { class: 'studio-seg', role: 'tablist' },
      ...[['generate', 'Create'], ['edit', 'Edit']].map(([m, t]) => {
        const b = el('button', { type: 'button', role: 'tab', 'aria-selected': String(s.mode === m), class: s.mode === m ? 'on' : '', text: t });
        b.addEventListener('click', () => { s.mode = m; if (m === 'edit' && !s.sizeTouched) s.size = 'source'; if (m === 'generate' && s.size === 'source') s.size = 'square'; renderForm(); });
        return b;
      }));

    const prompt = el('textarea', { id: 'studio-prompt', rows: 4, placeholder: s.mode === 'edit' ? 'Describe the whole result: subject, the change, style, setting' : 'Describe the image: subject, pose, setting, lighting, style', 'aria-label': 'Prompt' });
    prompt.value = s.prompt;
    prompt.addEventListener('input', () => { s.prompt = prompt.value; });
    prompt.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go(); } });

    const neg = el('textarea', { rows: 2, placeholder: 'Things to leave out (blurry, extra fingers, text...)', 'aria-label': 'Negative prompt' });
    neg.value = s.negative; neg.addEventListener('input', () => { s.negative = neg.value; });
    const negBox = el('details', { class: 'studio-neg', open: s.negative ? true : null }, el('summary', { text: 'Negative prompt' }), neg);

    // Edit: the image to change
    let editBox = null;
    if (s.mode === 'edit') {
      const file = el('input', { type: 'file', accept: 'image/*', hidden: true });
      const drop = el('div', { class: 'studio-drop' + (s.source ? ' has' : ''), tabindex: '0', role: 'button', 'aria-label': 'Choose an image to edit' },
        s.source ? el('img', { src: s.source.url, alt: 'Image to edit' }) : el('div', { class: 'muted', text: 'Drop an image here, paste one, or click to choose. You can also pick "Edit this" on any image below.' }));
      const pick = () => file.click();
      drop.addEventListener('click', pick);
      drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
      drop.addEventListener('dragleave', () => drop.classList.remove('over'));
      drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) useFile(f); });
      file.addEventListener('change', () => { if (file.files[0]) useFile(file.files[0]); });
      editBox = el('div', { class: 'studio-field' }, drop, file,
        slider({ id: 'studio-strength', label: 'How much to change', min: 0.1, max: 0.95, step: 0.05, value: s.strength, fmt: (v) => v.toFixed(2), onInput: (v) => { s.strength = v; }, ends: ['Keep closer', 'Change more'] }));
    }

    // Size
    const sizes = (s.mode === 'edit' ? [{ id: 'source', label: 'Same as image' }] : []).concat(SIZES);
    const sizeRow = el('div', { class: 'studio-chips', role: 'radiogroup', 'aria-label': 'Size' }, ...sizes.map((z) => {
      const b = el('button', { type: 'button', class: 'studio-chip-btn' + (s.size === z.id ? ' on' : ''), role: 'radio', 'aria-checked': String(s.size === z.id), text: z.w ? `${z.label} ${z.w}x${z.h}` : z.label });
      b.addEventListener('click', () => { s.size = z.id; s.sizeTouched = true; if (z.w) { s.w = z.w; s.h = z.h; } renderForm(); });
      return b;
    }));
    let custom = null;
    if (s.size === 'custom') {
      const w = el('input', { type: 'number', min: 256, max: 2048, step: 64, value: s.w, 'aria-label': 'Width' });
      const h = el('input', { type: 'number', min: 256, max: 2048, step: 64, value: s.h, 'aria-label': 'Height' });
      w.addEventListener('change', () => { s.w = Number(w.value) || 1024; });
      h.addEventListener('change', () => { s.h = Number(h.value) || 1024; });
      custom = el('div', { class: 'studio-custom' }, w, el('span', { class: 'muted', text: 'x' }), h, el('span', { class: 'muted small', text: 'multiples of 64' }));
    }

    // Seed + count
    const rnd = el('input', { type: 'checkbox', id: 'studio-random', checked: s.randomSeed ? true : null });
    const seed = el('input', { type: 'number', min: 0, step: 1, value: s.seed, placeholder: 'Seed', 'aria-label': 'Seed', disabled: s.randomSeed ? true : null });
    rnd.addEventListener('change', () => { s.randomSeed = rnd.checked; seed.disabled = rnd.checked; });
    seed.addEventListener('input', () => { s.seed = seed.value; });
    const count = el('div', { class: 'studio-seg small', role: 'radiogroup', 'aria-label': 'How many' }, ...[1, 2, 3, 4].map((k) => {
      const b = el('button', { type: 'button', class: s.n === k ? 'on' : '', role: 'radio', 'aria-checked': String(s.n === k), text: String(k) });
      b.addEventListener('click', () => { s.n = k; renderForm(); });
      return b;
    }));

    const goBtn = el('button', { type: 'button', class: 'btn btn-primary studio-go', id: 'studio-go', text: s.mode === 'edit' ? 'Edit image' : 'Create' });
    goBtn.addEventListener('click', go);
    const reset = el('button', { type: 'button', class: 'studio-link', text: 'Model defaults' });
    reset.addEventListener('click', () => { const d = (s.info && s.info.defaults) || { steps: 20, cfg_scale: 5 }; s.steps = d.steps; s.cfg = d.cfg_scale; renderForm(); });

    box.replaceChildren(...[
      el('div', { class: 'studio-head' }, el('h2', { text: 'Images' }), seg),
      modelLine(),
      editBox,
      el('div', { class: 'studio-field' }, prompt,
        el('p', { class: 'muted small', text: 'Your prompt goes straight to your image model. Nothing rewrites or filters it. Ctrl+Enter to start.' })),
      negBox,
      el('div', { class: 'studio-field' }, el('div', { class: 'studio-label' }, el('span', { text: 'Size' })), sizeRow, custom),
      el('div', { class: 'studio-two' },
        slider({ id: 'studio-steps', label: 'Steps', min: 1, max: 60, step: 1, value: s.steps, fmt: (v) => String(v), onInput: (v) => { s.steps = v; } }),
        slider({ id: 'studio-cfg', label: 'Guidance', min: 0, max: 12, step: 0.5, value: s.cfg, fmt: (v) => v.toFixed(1), onInput: (v) => { s.cfg = v; } })),
      el('div', { class: 'studio-row' },
        el('label', { class: 'studio-check' }, rnd, el('span', { text: 'Random seed' })), seed,
        el('div', { class: 'studio-count' }, el('span', { class: 'muted small', text: 'Images' }), count)),
      el('div', { class: 'studio-actions' }, goBtn, reset),
      el('div', { class: 'studio-job', id: 'studio-job', 'aria-live': 'polite' })].filter(Boolean)); // replaceChildren prints null as text
    renderJob();
  }

  async function useFile(f) {
    if (!/^image\//.test(f.type)) { ctx.toast('That is not an image'); return; }
    try {
      const r = await api.uploadFile(f);
      s.source = { file_id: r.id, url: r.url || `/api/files/${r.id}` };
      renderForm();
    } catch (e) { ctx.toast(e.message, 'error'); }
  }

  function renderJob() {
    const box = root && root.querySelector('#studio-job');
    if (!box) return;
    const j = s.job;
    const goBtn = root.querySelector('#studio-go');
    const busy = j && ['queued', 'running'].includes(j.status);
    if (goBtn) goBtn.disabled = !!busy;
    if (!busy) { box.replaceChildren(); return; }
    const secs = Math.round((j.elapsed_ms || 0) / 1000);
    const text = j.status === 'queued' ? `Waiting for the image model (number ${j.position} in line)` : `Making ${j.n > 1 ? `${j.n} images` : 'your image'}... ${secs} s`;
    const stop = el('button', { type: 'button', class: 'btn', text: 'Cancel' });
    stop.addEventListener('click', cancel);
    box.replaceChildren(el('div', { class: 'studio-progress' }, el('span', { class: 'studio-spinner', 'aria-hidden': 'true' }), el('span', { text }), stop));
  }

  function renderGallery() {
    if (!root) return;
    const box = root.querySelector('.studio-gallery');
    if (!s.gallery.length) {
      box.replaceChildren(el('h3', { text: 'Your images' }), el('p', { class: 'muted', text: s.loading ? 'Loading...' : 'Images you make show up here.' }));
      return;
    }
    const grid = el('div', { class: 'studio-grid' }, ...s.gallery.map((img) => {
      const b = el('button', { type: 'button', class: 'studio-tile', title: img.prompt },
        el('img', { src: img.url, alt: img.prompt.slice(0, 120), loading: 'lazy' }),
        img.mode === 'edit' ? el('span', { class: 'studio-tag', text: 'Edit' }) : null);
      b.addEventListener('click', () => viewer(img));
      return b;
    }));
    const sentinel = el('div', { class: 'studio-more' }, s.next ? el('span', { class: 'muted small', text: 'Loading more...' }) : null);
    box.replaceChildren(el('h3', { text: 'Your images' }), grid, sentinel);
    if (s.next && 'IntersectionObserver' in window) {
      const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); loadMore(); } });
      io.observe(sentinel);
    }
  }

  /* ---------- viewer ---------- */
  function viewer(img) {
    const dlg = el('dialog', { class: 'studio-viewer', 'aria-label': 'Image' });
    const close = () => { dlg.close(); dlg.remove(); };
    const meta = [
      ['Prompt', img.prompt], ['Negative', img.negative_prompt], ['Size', img.width && img.height ? `${img.width}x${img.height}` : null],
      ['Steps', img.steps], ['Guidance', img.cfg_scale], ['Seed', img.seed], ['Strength', img.mode === 'edit' ? img.strength : null],
      ['Made', new Date(img.created_at).toLocaleString()], ['Computer', img.engine],
    ].filter(([, v]) => v != null && v !== '');
    const btn = (text, fn, cls = 'btn') => { const b = el('button', { type: 'button', class: cls, text }); b.addEventListener('click', fn); return b; };
    const dl = el('a', { class: 'btn', href: img.url, download: `teknik-${img.id.slice(0, 8)}.png`, text: 'Download' });
    dlg.append(
      el('div', { class: 'studio-viewer-img' }, el('img', { src: img.url, alt: img.prompt.slice(0, 200) })),
      el('div', { class: 'studio-viewer-side' },
        el('dl', {}, ...meta.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: String(v) })])),
        el('div', { class: 'studio-viewer-actions' },
          dl,
          btn('Reuse settings', () => { reuse(img); close(); }),
          btn('Edit this', () => { s.mode = 'edit'; s.source = { file_id: img.file_id, url: img.url }; s.size = 'source'; s.sizeTouched = false; if (!s.prompt) s.prompt = img.prompt; close(); renderForm(); focusPrompt(); }),
          btn('Send to chat', async () => {
            try { const r = await api.post(`/api/images/${img.id}/to-chat`, {}); close(); leave(); ctx.openChat(r.conversation_id); } catch (e) { ctx.toast(e.message, 'error'); }
          }),
          btn('Delete', async () => {
            if (!confirm('Delete this image? This cannot be undone.')) return;
            try { await api.del(`/api/images/${img.id}`); s.gallery = s.gallery.filter((g) => g.id !== img.id); close(); renderGallery(); } catch (e) { ctx.toast(e.message, 'error'); }
          }, 'btn btn-danger'),
          btn('Close', close))));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
    dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); });
    document.body.append(dlg);
    dlg.showModal();
  }

  function reuse(img) {
    s.prompt = img.prompt; s.negative = img.negative_prompt || '';
    if (img.steps != null) s.steps = img.steps;
    if (img.cfg_scale != null) s.cfg = img.cfg_scale;
    if (img.seed != null) { s.randomSeed = false; s.seed = String(img.seed); }
    if (img.mode === 'edit' && img.source_file_id) { s.mode = 'edit'; s.source = { file_id: img.source_file_id, url: img.source_url }; s.strength = img.strength || 0.6; s.size = 'source'; s.sizeTouched = false; }
    else {
      s.mode = 'generate';
      const hit = SIZES.find((z) => z.w === img.width && z.h === img.height);
      s.size = hit ? hit.id : 'custom'; s.w = img.width || 1024; s.h = img.height || 1024; s.sizeTouched = true;
    }
    renderForm();
    ctx.scroll.scrollTop = 0;
    focusPrompt();
  }

  // Paste an image anywhere on the page while editing.
  document.addEventListener('paste', (e) => {
    if (!isOpen() || s.mode !== 'edit') return;
    const item = [...(e.clipboardData ? e.clipboardData.items : [])].find((i) => i.type.startsWith('image/'));
    if (item) { e.preventDefault(); useFile(item.getAsFile()); }
  });

  return { open, leave, setEnabled, renderNav, isOpen };
}
