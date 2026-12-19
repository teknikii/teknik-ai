'use strict';
// The model picker: choose a model per role (Main / Coder / Quick) from the recommended list, the models
// already installed, or ANY GGUF repo on Hugging Face (search, plus an "Uncensored" quick search).
// Every option shows its size and how it runs on this machine; nothing is decided silently.
const common = require('./common');
const { ask, B, pad } = require('./tty');

const hf = () => common.requireHf();
const fmtN = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const badges = (l) => [l && l.vision ? 'vision' : null, l && l.uncensored ? 'Uncensored' : null, l && l.adult ? '18+' : null, l && l.gated ? 'needs token' : null].filter(Boolean).map((x) => `[${x}]`).join(' ');

// Curated + installed options for a role, with fit for this machine.
function roleOptions(role, hw, st) {
  const H = hf(); const cur = H.curated;
  const installed = st.list().filter((e) => e.present);
  const out = installed.map((e) => ({ kind: 'installed', id: e.id, name: e.name, size: e.size, vision: !!e.mmproj, fitLabel: e.tuning && e.tuning.fitLabel || '', note: 'installed' }));
  for (const c of cur.forRole(role).concat(cur.CATALOG.filter((x) => !x.roles.includes(role)))) {
    if (out.some((o) => o.id === c.id)) continue;
    const p = H.planFor(cur.descOf(c), hw, { ctx: c.ctx });
    out.push({ kind: 'curated', id: c.id, name: c.name, size: cur.totalBytes(c), vision: !!c.vision, fitLabel: p.label, fits: p.fits, note: c.roles.includes(role) ? '' : `(made for ${c.roles.map(common.roleLabel).join(', ')})` });
  }
  return out;
}

async function pickRepo(results, title) {
  let page = results;
  for (;;) {
    console.log(`\n${B(title)}`);
    if (!page.items.length) console.log('  No GGUF models found.');
    page.items.forEach((it, i) => console.log(`  ${pad(i + 1, 4)}${pad(it.id, 52)}${pad(`${fmtN(it.downloads)} downloads`, 18)}${pad(`${fmtN(it.likes)} likes`, 12)}${pad((it.updated || '').slice(0, 10), 12)}${badges(it.labels)}`));
    const a = await ask(`  Number to open${page.next ? ', m for more' : ''}, b to go back: `);
    if (a === null || /^b$/i.test(a.trim())) return null;
    if (/^m$/i.test(a.trim()) && page.next) { const more = await hf().search('', { next: page.next, token: common.readConfig().hfToken }); page = { items: page.items.concat(more.items), next: more.next }; continue; }
    const n = Number(a.trim()); if (n >= 1 && n <= page.items.length) return page.items[n - 1];
  }
}

async function pickQuant(repoItem, hw, role) {
  let d;
  try { d = await hf().describeRepo(repoItem.id, hw, { token: common.readConfig().hfToken, model: { id: repoItem.id, tags: repoItem.tags, pipeline_tag: repoItem.pipeline } }); }
  catch (e) { console.log(`  ${e.message}`); return null; }
  const i = d.info;
  console.log(`\n${B(repoItem.id)} ${badges(repoItem.labels)}`);
  if (i) console.log(`  ${i.arch}, ${i.blockCount} layers${i.expertCount > 1 ? `, ${i.expertCount} experts (MoE)` : ''}, trained for ${i.ctxTrain} tokens of context`);
  if (d.mmproj) console.log(`  Reads images (adds the ${common.fmtGB(d.mmproj.size)} image reader).`);
  d.quants.forEach((q, k) => console.log(`  ${pad(k + 1, 4)}${pad(q.quant, 10)}${pad(common.fmtGB(q.size), 10)}${pad(q.plan.label, 32)}${q.plan.ctx ? pad(`ctx ${q.plan.ctx}`, 11) : ''}${q.recommended ? 'recommended' : ''}`));
  for (;;) {
    const a = await ask('  Enter for the recommended one, a number to pick, b to go back: ');
    if (a === null || /^b$/i.test(a.trim())) return null;
    const row = a.trim() === '' ? d.quants.find((q) => q.recommended) : d.quants[Number(a.trim()) - 1];
    if (!row) continue;
    if (row.plan.fits === 'no') { const y = await ask('  That one is too big for this computer. Pick it anyway? (y/N): '); if (!/^y/i.test(y || '')) continue; }
    const choice = hf().choiceFrom(repoItem.id, row, d.mmproj, role, d.info);
    choice.labels = repoItem.labels; choice.name = `${repoItem.id.split('/')[1].replace(/-GGUF$/i, '')} (${row.quant})`;
    return { kind: 'hf', choice, name: choice.name, size: choice.size, fitLabel: row.plan.label };
  }
}

// One role's menu. -> {kind:'installed'|'curated'|'hf'|'none', ...} or undefined (keep)
async function pickForRole(role, hw, st, current) {
  for (;;) {
    const opts = roleOptions(role, hw, st);
    console.log(`\n${B(`${common.roleLabel(role)} model`)}${current ? ` (now: ${current.name})` : ''}`);
    opts.forEach((o, k) => console.log(`  ${pad(k + 1, 4)}${pad(o.name, 26)}${pad(common.fmtGB(o.size), 10)}${pad(o.vision ? 'reads images' : '', 14)}${pad(o.fitLabel, 31)}${o.note}`));
    console.log('  s   Search Hugging Face (any GGUF model)');
    console.log('  u   Uncensored models (abliterated, uncensored, heretic variants)');
    console.log('  n   None for this role');
    const a = await ask('  Choice (Enter keeps it as is): ');
    if (a === null || a.trim() === '') return undefined;
    const t = a.trim().toLowerCase();
    if (t === 'n') return { kind: 'none' };
    if (t === 's' || t === 'u') {
      let res;
      try {
        if (t === 'u') { console.log('  Searching uncensored variants...'); res = await hf().searchUncensored({ token: common.readConfig().hfToken }); }
        else { const qy = await ask('  Search for (for example: qwen3 coder, llama 3.1 8b, gemma 3): '); if (!qy) continue; res = await hf().search(qy, { token: common.readConfig().hfToken }); }
      } catch (e) { console.log(`  Search failed: ${e.message}`); continue; }
      const item = await pickRepo(res, t === 'u' ? 'Uncensored models (shown as found, never filtered)' : 'Search results');
      if (!item) continue;
      const pick = await pickQuant(item, hw, role);
      if (pick) return pick;
      continue;
    }
    const o = opts[Number(t) - 1];
    if (o) return o;
  }
}

// The installer's first screen: one model per role plus voice/images. -> {roles:{main,coder,fast}, voice, images}
async function setup({ hw, st, defaults = { main: 'qwen3-vl-30b', fast: 'gpt-oss-20b' }, voice = false, images = false, imageModel = 'zimage' }) {
  const H = hf(); const cur = H.curated;
  const pick = {};
  const installedRoles = st.roles();
  for (const r of ['main', 'coder', 'fast']) {
    const have = installedRoles[r] && st.list().find((e) => e.id === installedRoles[r] && e.present);
    if (have) pick[r] = { kind: 'installed', id: have.id, name: have.name, size: 0, fitLabel: have.tuning.fitLabel || '' };
    else if (defaults[r]) { const c = cur.byId(defaults[r]); const p = H.planFor(cur.descOf(c), hw, { ctx: c.ctx }); pick[r] = { kind: 'curated', id: c.id, name: c.name, size: cur.totalBytes(c), fitLabel: p.label }; }
  }
  const extras = { voice: { on: voice, size: 0.9e9, label: 'Voice  (Whisper + Kokoro)', what: 'talk and listen; runs on the CPU' }, images: { on: images, size: 6.7e9, label: 'Images (Z-Image Turbo)', what: 'make pictures; about 8 GB of GPU memory' } };
  // Image model: Z-Image Turbo (fast) or Chroma1-HD (uncensored, better at people; slower).
  const IMAGE_MODELS = {
    zimage: { label: 'Images (Z-Image Turbo)', size: 6.7e9, what: 'fast pictures; about 8 GB of GPU memory' },
    chroma: { label: 'Images (Chroma1-HD)', size: 9.3e9, what: 'uncensored, better people; slower; about 10 GB' },
  };
  let imgModel = IMAGE_MODELS[imageModel] ? imageModel : 'zimage';
  const applyImg = () => Object.assign(extras.images, IMAGE_MODELS[imgModel]);
  applyImg();
  for (;;) {
    console.log(`\n${B('Your computer:')} ${hw.gpu || 'no GPU found (models run on the CPU, slowly)'}, ${Math.round(hw.vramBytes / 1073741824)} GB GPU memory, ${Math.round(hw.ramBytes / 1073741824)} GB RAM, ${hw.freeDisk !== null ? `${Math.round(hw.freeDisk / 1e9)} GB free disk` : 'free disk unknown'}`);
    console.log(`\n  ${B('Models')} (one per role; pick from the list, search Hugging Face, or none)`);
    let total = 0; let k = 1;
    for (const r of ['main', 'coder', 'fast']) {
      const p = pick[r];
      if (p && p.kind !== 'none') total += p.size || 0;
      console.log(`  ${pad(k++, 4)}${pad(common.roleLabel(r), 8)}${p && p.kind !== 'none' ? `${pad(p.name, 30)}${pad(p.kind === 'installed' ? 'installed' : common.fmtGB(p.size), 11)}${p.fitLabel || ''}` : 'none'}`);
    }
    console.log(`\n  ${B('Extras')}`);
    for (const key of ['voice', 'images']) {
      const x = extras[key]; if (x.on) total += x.size;
      console.log(`  ${pad(k++, 4)}[${x.on ? 'x' : ' '}] ${pad(x.label, 28)}${pad(common.fmtGB(x.size), 10)}${x.what}`);
    }
    console.log(`  ${pad(k++, 4)}    Switch image model (now ${imgModel === 'chroma' ? 'Chroma1-HD' : 'Z-Image Turbo'})`);
    const over = hw.freeDisk !== null && total > hw.freeDisk;
    console.log(`\n  Download: ${B(common.fmtGB(total))}${over ? '  (more than your free disk)' : ''}`);
    const a = await ask('  Type a number to change it, Enter to continue, q to quit: ');
    if (a === null) break;
    const t = a.trim().toLowerCase();
    if (t === 'q') return null;
    if (t === '') { if (over) { const y = await ask('  That is more than your free disk. Continue anyway? (y/N): '); if (!/^y/i.test(y || '')) continue; } break; }
    const n = Number(t);
    if (n >= 1 && n <= 3) { const role = ['main', 'coder', 'fast'][n - 1]; const p = await pickForRole(role, hw, st, pick[role] && pick[role].kind !== 'none' ? pick[role] : null); if (p !== undefined) pick[role] = p; }
    else if (n === 4) extras.voice.on = !extras.voice.on;
    else if (n === 5) extras.images.on = !extras.images.on;
    else if (n === 6) { imgModel = imgModel === 'chroma' ? 'zimage' : 'chroma'; applyImg(); extras.images.on = true; }
  }
  return { roles: pick, voice: extras.voice.on, images: extras.images.on, imageModel: imgModel };
}

module.exports = { setup, pickForRole, pickRepo, pickQuant, roleOptions };
