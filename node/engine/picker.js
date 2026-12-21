'use strict';
// The model picker: choose a model per role (Main / Coder / Quick) from the recommended list, the models
// already installed, or ANY GGUF repo on Hugging Face (search, plus an "Uncensored" quick search).
// Every option shows its size and how it runs on this machine; nothing is decided silently.
const common = require('./common');
const { ask, B, pad } = require('./tty');

const hf = () => common.requireHf();
const fmtN = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const badges = (l) => [l && l.vision ? 'vision' : null, l && l.uncensored ? 'Uncensored' : null, l && l.adult ? '18+' : null, l && l.gated ? 'needs token' : null].filter(Boolean).map((x) => `[${x}]`).join(' ');

const { roleOptions: sharedRoleOptions, initialPicks: sharedInitialPicks } = common.requireHf('setup');
const roleOptions = (role, hw, st) => sharedRoleOptions(role, hw, st);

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
    if (o && (o.fits === 'tight' || o.fits === 'no')) { const y = await ask(`  ${o.name} is ${o.fits === 'no' ? 'too big for this computer' : 'a tight fit and may slow your computer'}. Use it anyway? (y/N): `); if (!/^y/i.test(y || '')) continue; }
    if (o) return o;
  }
}

// One line about the memory the AI can use, with the gap kept free for the OS (packages/hf-models/fit.js).
function budgetLine(hw) {
  const m = common.requireHf('fit').memoryOf(hw);
  const g = (b) => `${(b / 1e9).toFixed(1)} GB`;
  return m.kind === 'gpu' ? `Memory for models: ${g(m.usable)} of GPU memory (${g(m.reserve)} kept free). Models load one at a time.`
    : `Memory for models: ${g(m.usable)} of ${g(m.total)} (${g(m.reserve)} kept free for the system and your apps). Models load one at a time.`;
}

// The numbered version of the installer's first screen, for dumb terminals and typed-answer tests (TEKNIK_TTY_IN).
async function setupNumbered({ hw, st, defaults, voice = false, images = false, imageModel = 'zimage' }) {
  // The same preselection as everywhere (packages/hf-models/fit.js): one Main model that fits easily, shared by Coder
  // and Quick; nothing big is preselected.
  const pick = initialPicks({ hw, st, defaults });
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
    let total = 0; let k = 1; const counted = new Set();
    console.log(`  ${budgetLine(hw)}`);
    for (const r of ['main', 'coder', 'fast']) {
      const p = pick[r];
      if (p && p.kind !== 'none' && !counted.has(p.id || p.name)) { counted.add(p.id || p.name); total += p.size || 0; }
      console.log(`  ${pad(k++, 4)}${pad(common.roleLabel(r), 8)}${p && p.kind !== 'none' ? `${pad(p.name, 30)}${pad(p.shared ? 'shared with Main' : p.kind === 'installed' ? 'installed' : common.fmtGB(p.size), 17)}${p.fitLabel || ''}` : 'none'}`);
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


// ======================================================================= full-screen picker (packages/tui)
// Arrow keys everywhere: roles list -> Enter opens a role sheet (installed / recommended / Search Hugging Face /
// Uncensored / none) -> quant list with size and fit. Extras are checkboxes (installed ones start checked), the
// image model is a radio, the download total and free disk show live, and a review screen ends it.
const { IMAGE_MODELS, VOICE } = common.requireHf('extras');
const ROLES = ['main', 'coder', 'fast'];

const initialPicks = (o) => sharedInitialPicks(o);

// Hugging Face search results as list items.
const repoItems = (items) => items.map((it) => ({ label: it.id, hint: `${fmtN(it.downloads)} downloads  ${fmtN(it.likes)} likes  ${(it.updated || '').slice(0, 10)}`, badge: badges(it.labels), value: it }));

async function tuiPickQuant(T, term, repoItem, hw, role) {
  let d;
  try { d = await term.work(`Reading ${repoItem.id}`, () => hf().describeRepo(repoItem.id, hw, { token: common.readConfig().hfToken, model: { id: repoItem.id, tags: repoItem.tags, pipeline_tag: repoItem.pipeline } })); }
  catch (e) { term.toast(e.message, 'error'); return null; }
  const i = d.info;
  const help = [i ? `${i.arch}, ${i.blockCount} layers${i.expertCount > 1 ? `, ${i.expertCount} experts (MoE)` : ''}, trained for ${i.ctxTrain} tokens of context` : '', d.mmproj ? `Reads images (adds the ${common.fmtGB(d.mmproj.size)} image reader).` : ''].filter(Boolean).join('  ');
  for (;;) {
    const rec = d.quants.find((q) => q.recommended);
    const row = await T.select(term, {
      title: `${repoItem.id}  ${badges(repoItem.labels)}`, help, initial: rec, filter: false,
      items: d.quants.map((q) => ({ label: pad(q.quant, 10) + pad(common.fmtGB(q.size), 10) + pad(q.plan.label, 32) + (q.plan.ctx ? `ctx ${q.plan.ctx}` : ''), badge: q.recommended ? term.style.good('recommended') : q.plan.fits === 'no' ? term.style.bad('too big') : '', value: q })),
    });
    if (!row) return null;
    if (row.plan.fits === 'no' && !(await T.confirm(term, { title: 'Too big for this computer', message: `${row.quant} needs more memory than this computer has. Pick it anyway?`, default: false }))) continue;
    const choice = hf().choiceFrom(repoItem.id, row, d.mmproj, role, d.info);
    choice.labels = repoItem.labels; choice.name = `${repoItem.id.split('/')[1].replace(/-GGUF$/i, '')} (${row.quant})`;
    return { kind: 'hf', choice, name: choice.name, size: choice.size, fitLabel: row.plan.label };
  }
}

// One role: -> pick object, {kind:'none'}, or undefined (keep).
async function tuiPickForRole(T, term, role, hw, st, current, { startWith = null } = {}) {
  const token = () => common.readConfig().hfToken;
  let first = startWith;
  for (;;) {
    const opts = roleOptions(role, hw, st);
    const SRC = Object.fromEntries(common.requireCoreOps().ROLE_SOURCES.map((x) => [x.id, x.title]));
    const items = [];
    const row = (o) => ({ label: pad(o.name, 28) + pad(o.kind === 'installed' && !o.external ? 'installed' : o.found || o.external ? 'on disk, no download' : common.fmtGB(o.size), 22) + pad(o.vision ? 'reads images' : '', 14) + (o.fitLabel || ''), hint: o.note || '', value: { pick: o } });
    const found = opts.filter((o) => o.source === 'found'); const rec = opts.filter((o) => o.source !== 'found');
    if (found.length) items.push({ heading: true, label: SRC.found }, ...found.map(row));
    items.push({ heading: true, label: SRC.recommended }, ...rec.map(row));
    items.push({ heading: true, label: 'More' });
    items.push({ label: `${SRC.search} (any GGUF model, live)`, value: { act: 'search' } });
    items.push({ label: `${SRC.uncensored} (abliterated, uncensored, heretic variants)`, value: { act: 'uncensored' } });
    items.push({ label: SRC.none, value: { act: 'none' } });
    const v = first ? { act: first } : await T.select(term, { title: `${common.roleLabel(role)} model`, help: current ? `Now: ${current.name}. Enter picks, Esc keeps it as is.` : 'Enter picks, Esc keeps it as is.', items });
    first = null;
    if (!v) return undefined;
    if (v.pick && (v.pick.fits === 'tight' || v.pick.fits === 'no')
      && !(await T.confirm(term, { title: v.pick.fits === 'no' ? 'Too big for this computer' : 'Tight, may slow your computer', message: `${v.pick.name} needs ${v.pick.loaded ? common.fmtGB(v.pick.loaded) : 'more memory than is comfortable'}. It can freeze this computer. Use it anyway?`, default: false }))) continue;
    if (v.pick) return v.pick;
    if (v.act === 'none') return { kind: 'none' };
    let item;
    if (v.act === 'search') {
      item = await T.search(term, { title: 'Search Hugging Face', help: 'Any GGUF model, for example: qwen3 coder, llama 3.1 8b, gemma 3. Results are never filtered.', debounce: 350,
        source: async (q) => (q.trim().length < 2 ? [] : repoItems((await hf().search(q, { token: token() })).items)) });
    } else {
      let all = null;
      item = await T.search(term, { title: 'Uncensored models', help: 'Shown as found, never filtered. Type to narrow the list.', runEmpty: true, initialQuery: '', debounce: 120,
        source: async (q) => { if (!all) all = repoItems((await hf().searchUncensored({ token: token() })).items); const f = q.trim().toLowerCase(); return f ? all.filter((x) => x.label.toLowerCase().includes(f)) : all; } });
    }
    if (!item) continue;
    const p = await tuiPickQuant(T, term, item, hw, role);
    if (p) return p;
  }
}

async function setupTui({ hw, st, defaults, voice, images, imageModel, name, modelsDir, term: givenTerm }) {
  const T = common.requireTui();
  const term = givenTerm || T.Term.open().start();
  const S = term.style;
  const pick = initialPicks({ hw, st, defaults });
  const ex = { voice: !!voice, images: !!images };
  let img = IMAGE_MODELS[imageModel] ? imageModel : 'zimage';
  let compName = name || '';
  let folder = modelsDir || st.dir;
  const installed = common.installedExtras();
  let last = null;
  const total = () => [...new Map(ROLES.filter((r) => pick[r] && pick[r].kind !== 'none').map((r) => [pick[r].id || pick[r].name, pick[r].size || 0])).values()].reduce((a, b) => a + b, 0)
    + (ex.voice && !installed.voice ? VOICE.size : 0) + (ex.images && !(img === 'chroma' ? installed.chroma : installed.zimage) ? IMAGE_MODELS[img].size : 0);
  const over = () => hw.freeDisk !== null && hw.freeDisk !== undefined && total() > hw.freeDisk;
  const hwLine = `${hw.gpu || 'No GPU found (models run on the CPU, slowly)'}, ${hw.unified ? 'shared memory' : `${Math.round(hw.vramBytes / 1073741824)} GB GPU memory`}, ${Math.round(hw.ramBytes / 1073741824)} GB RAM, ${hw.freeDisk !== null && hw.freeDisk !== undefined ? `${Math.round(hw.freeDisk / 1e9)} GB free disk` : 'free disk unknown'}\n${budgetLine(hw)}`;
  try {
    for (;;) {
      const items = () => {
        const out = [{ heading: true, label: 'Models (one per role; Enter to change)' }];
        for (const r of ROLES) { const p = pick[r]; out.push({ label: pad(common.roleLabel(r), 8) + (p && p.kind !== 'none' ? pad(p.name, 32) + pad(p.shared ? 'shared with Main' : p.kind === 'installed' ? 'installed' : p.found ? 'on disk' : common.fmtGB(p.size), 17) + (p.fitLabel || '') : S.muted('none')), value: { role: r } }); }
        out.push({ heading: true, label: '' }, { heading: true, label: 'Extras (Space to check)' });
        out.push({ label: `${ex.voice ? S.accent('[x]') : '[ ]'} ${pad('Voice (Whisper + Kokoro)', 30)}${pad(installed.voice ? 'installed' : common.fmtGB(VOICE.size), 11)}talk and listen; runs on the CPU`, value: { toggle: 'voice' } });
        out.push({ label: `${ex.images ? S.accent('[x]') : '[ ]'} ${pad('Images', 30)}${pad(installed.images ? 'installed' : '', 11)}make pictures`, value: { toggle: 'images' } });
        for (const k of ['zimage', 'chroma']) {
          const m = IMAGE_MODELS[k]; const have = k === 'chroma' ? installed.chroma : installed.zimage;
          out.push({ label: `    ${img === k ? S.accent('(*)') : '( )'} ${pad(m.name, 26)}${pad(have ? 'installed' : common.fmtGB(m.size), 11)}${m.what}`, value: { radio: k } });
        }
        out.push({ heading: true, label: '' }, { label: `Models folder: ${folder}`, hint: 'new downloads go here; models in other known folders are used where they are', value: { folder: true } });
        out.push({ label: `Name for this computer: ${compName || S.muted('(Enter to set)')}`, value: { name: true } });
        out.push({ heading: true, label: '' }, { label: S.bold('Review and install'), value: { review: true } }, { label: 'Quit without installing', value: { quit: true } });
        return out;
      };
      const v = await T.select(term, {
        title: 'Set up Teknik Core', help: `Your computer: ${hwLine}`, filter: false, qQuits: false,
        items: items(), initialWhere: (x) => last && JSON.stringify(x) === last,
        keys: ['Up/Down move', 'Enter open', 'Space check', 'Esc quit'],
        below: () => [`Download: ${S.bold(common.fmtGB(total()))}${hw.freeDisk != null ? `   Free disk: ${common.fmtGB(hw.freeDisk)}` : ''}${over() ? `   ${S.bad('More than your free disk')}` : hw.freeDisk != null ? `   ${S.good('Fits')}` : ''}`],
        onKey: (k, cur, ctl) => {
          if (k.name !== 'space' || !cur) return false;
          const x = cur.value;
          if (x.toggle) ex[x.toggle] = !ex[x.toggle];
          else if (x.radio) { img = x.radio; ex.images = true; }
          else return false;
          ctl.setItems(items()); return true;
        },
      });
      if (v) last = JSON.stringify(v);
      if (v === null || (v && v.quit)) return null;
      if (v.role) { const p = await tuiPickForRole(T, term, v.role, hw, st, pick[v.role] && pick[v.role].kind !== 'none' ? pick[v.role] : null); if (p !== undefined) pick[v.role] = p; continue; }
      if (v.toggle) { ex[v.toggle] = !ex[v.toggle]; continue; }
      if (v.radio) { img = v.radio; ex.images = true; continue; }
      if (v.folder) {
        const n = await T.input(term, { title: 'Models folder', message: 'Where new models are downloaded, for example /mnt/Storage2TB/models.\nModels already on this computer are found and used where they are.', value: folder,
          validate: (x) => (!require('path').isAbsolute(x.trim().replace(/^~/, require('os').homedir())) ? 'Give a full path, starting with /' : null) });
        if (n !== null) folder = require('path').resolve(n.trim().replace(/^~/, require('os').homedir()));
        continue;
      }
      if (v.name) { const n = await T.input(term, { title: 'Name for this computer', message: 'Shown in Teknik next to its models.', value: compName }); if (n !== null) compName = n.trim(); continue; }
      if (v.review) {
        const lines = ROLES.map((r) => `${pad(common.roleLabel(r), 8)}${pick[r] && pick[r].kind !== 'none' ? `${pick[r].name} (${pick[r].kind === 'installed' ? 'installed' : pick[r].found ? 'on this computer, no download' : common.fmtGB(pick[r].size)})` : 'none'}`);
        lines.push(`Voice   ${ex.voice ? (installed.voice ? 'yes (installed)' : 'yes') : 'no'}`, `Images  ${ex.images ? IMAGE_MODELS[img].name + ((img === 'chroma' ? installed.chroma : installed.zimage) ? ' (installed)' : '') : 'no'}`);
        lines.push(`Folder  ${folder}`);
        if (compName) lines.push(`Name    ${compName}`);
        lines.push('', `Download: ${common.fmtGB(total())}${hw.freeDisk != null ? `, free disk ${common.fmtGB(hw.freeDisk)}` : ''}${over() ? '  MORE THAN YOUR FREE DISK' : ''}`);
        const go = await T.select(term, { title: 'Review', help: lines.join('\n'), filter: false, items: [{ label: 'Install', value: 'install' }, { label: 'Back', value: 'back' }] });
        if (go !== 'install') continue;
        if (over() && !(await T.confirm(term, { title: 'Not enough free disk', message: `This needs ${common.fmtGB(total())} and ${common.fmtGB(hw.freeDisk)} is free. Continue anyway?`, default: false }))) continue;
        return { roles: pick, voice: ex.voice, images: ex.images, imageModel: img, name: compName || undefined, modelsDir: folder !== st.dir ? folder : undefined };
      }
    }
  } finally { if (!givenTerm) term.stop(); }
}

// The installer's first screen: one model per role plus voice and images, then a review.
// -> {roles:{main,coder,fast}, voice, images, imageModel, name?} or null (quit)
async function setup(opts) {
  const installed = common.installedExtras();
  // No hard-coded defaults: initialPicks uses the fit rule (one Main model that fits easily, shared by Coder and Quick).
  const o = { ...opts };
  // Installed extras start checked (never silently dropped); an installed Chroma makes it the default image model.
  o.voice = !!o.voice || installed.voice;
  o.images = !!o.images || installed.images;
  if (!o.imageModelExplicit && installed.imageModel) o.imageModel = installed.imageModel;
  const T = common.requireTui();
  if (!process.env.TEKNIK_TTY_IN && T.canTui()) return setupTui(o);
  return setupNumbered(o);
}

// The setup steps this picker shows (from the shared list in packages/core-ops; the parity test checks it).
const SETUP_STEPS_SHOWN = ['roles', 'extras', 'folder', 'name', 'review'];

module.exports = { SETUP_STEPS_SHOWN, setup, setupTui, setupNumbered, pickForRole, pickRepo, pickQuant, roleOptions, tuiPickForRole, IMAGE_MODELS };
