'use strict';
// `teknik-core models ...`: list, swap, edit, replace, delete, rescan, search, add, setup, install.
// With no subcommand in a terminal it opens an interactive menu. Every command takes --json.
const fs = require('fs');
const common = require('./common');
const admin = require('./admin');
const picker = require('./picker');
const tty = require('./tty');

const HELP = `teknik-core models: manage the models this computer runs

  teknik-core models                       interactive menu (list, swap, edit, replace, delete, restart)
  teknik-core models list [--json]         installed models and their roles (Main, Coder, Quick)
  teknik-core models assign <id|none> <main|coder|quick>
  teknik-core models swap <role> <role>    swap the models of two roles
  teknik-core models edit <id> [--name N] [--ctx N] [--n-cpu-moe N] [--ngl N] [--vision on|off]
                             [--extra "--temp 0.7 --top-p 0.9"] [--auto]
  teknik-core models delete <id> [--force]   (also: models remove <id>) frees the disk; stops it if loaded
  teknik-core models rescan                adopt GGUF files already in the models folder
  teknik-core models search <words> [--uncensored]
  teknik-core models add (--curated <id> | --repo <owner/name> [--quant Q4_K_M | --file path]) [--role main|coder|quick]
  teknik-core models apply                 rewrite the llama-swap config and restart (rolls back if it fails)
  teknik-core models setup [--out f]       the installer's picker (asks; writes the choices as JSON)
                             [--defaults] [--voice] [--images] [--image-model zimage|chroma] [--name N]
  teknik-core models install --choices f   download and assign what setup chose

  Changes restart the model server unless --no-restart. Search results are never filtered.`;

function parse(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const v = argv[i + 1]; if (v === undefined || v.startsWith('--') && !['extra'].includes(k)) flags[k] = true; else { flags[k] = v; i++; } }
    else pos.push(a);
  }
  return { pos, flags };
}
const out = (flags, obj, text) => { if (flags.json) console.log(JSON.stringify(obj, null, 2)); else if (text) console.log(text); };

function listText(r) {
  const lines = [];
  const roles = r.roles;
  lines.push(`Roles: Main = ${roles.main || 'none'}, Coder = ${roles.coder || 'none'}, Quick = ${roles.fast || 'none'}`);
  if (!r.models.length) lines.push('No models installed. Add one with: teknik-core models add, or run teknik-core models');
  for (const m of r.models) {
    lines.push(`  ${tty.pad(m.id, 34)}${tty.pad(common.fmtGB(m.size), 10)}${tty.pad(m.roles.map(common.roleLabel).join(', ') || '-', 16)}${tty.pad(m.fitLabel || '', 30)}${m.present ? '' : 'missing files'}`);
  }
  if (r.freeDisk !== null && r.freeDisk !== undefined) lines.push(`Free disk: ${common.fmtGB(r.freeDisk)}`);
  return lines.join('\n');
}

async function waitJob(id, flags) {
  let last = 0;
  for (;;) {
    const j = await admin.run('jobs.get', { id });
    if (!flags.json && j.progress.total && Date.now() - last > 400) {
      last = Date.now();
      process.stdout.write(`\r  downloading ${common.fmtGB(j.progress.done)} of ${common.fmtGB(j.progress.total)}${j.progress.bps ? `, ${common.fmtGB(j.progress.bps)}/s` : ''}      `);
    }
    if (j.status !== 'running') { if (!flags.json) process.stdout.write('\n'); if (j.status === 'error') throw new Error(j.error); return j.result; }
    await new Promise((r) => setTimeout(r, 300));
  }
}

const apply = (flags) => (flags['no-restart'] ? false : undefined);

async function setupChoices(flags) {
  const st = common.store(); st.rescan();
  const hw = common.hardware();
  const H = common.requireHf();
  const flagPick = (v) => {
    if (!v || v === true) return null;
    if (v === 'none') return { kind: 'none' };
    if (H.curated.byId(v)) return { kind: 'curated', id: v };
    const m = String(v).match(/^([\w.-]+\/[\w.-]+)(?::(.+))?$/);
    if (!m) throw new Error(`use a curated id or owner/repo:file (got ${v})`);
    return { kind: 'hf-ref', repo: m[1], file: m[2] && m[2].endsWith('.gguf') ? m[2] : null, quant: m[2] && !m[2].endsWith('.gguf') ? m[2] : null };
  };
  // Scripted defaults follow the fit rule (packages/hf-models/fit.js): one Main model that fits easily with room kept
  // free for the system, shared by Coder and Quick. Nothing fits easily: no model, and a note (never a big one).
  const safe = common.requireHf('fit').safeDefaults(hw);
  const defaults = { main: safe.main, coder: safe.coder, fast: safe.fast };
  if (flags.models && flags.models !== true) { const want = String(flags.models).split(',').map((r) => (r.trim() === 'quick' ? 'fast' : r.trim())); for (const k of ['main', 'coder', 'fast']) if (!want.includes(k)) delete defaults[k]; }
  if (!safe.main) console.error('No recommended model fits this computer with room to spare. Pick one with teknik-core models setup, or use a provider.');
  const scripted = flags.defaults || flags.models || flags.main || flags.coder || flags.quick || flags.fast || !tty.canAsk();
  let result;
  const have = common.installedExtras();
  if (scripted) {
    // Extras already on this computer stay on (never silently dropped).
    result = { roles: {}, voice: !!flags.voice || have.voice, images: !!flags.images || have.images, imageModel: (flags['image-model'] !== true && flags['image-model']) || have.imageModel || 'zimage' };
    for (const r of ['main', 'coder', 'fast']) {
      const f = flagPick(flags[r === 'fast' ? (flags.quick ? 'quick' : 'fast') : r]);
      if (f) result.roles[r] = f; else if (defaults[r]) result.roles[r] = { kind: 'curated', id: defaults[r] };
    }
  } else {
    result = await picker.setup({ hw, st, voice: !!flags.voice, images: !!flags.images, imageModel: flags['image-model'] || 'zimage', imageModelExplicit: !!flags['image-model'] && flags['image-model'] !== true,
      name: typeof flags.name === 'string' ? flags.name : common.readConfig().name || require('os').hostname(), modelsDir: st.dir });
    tty.close();
    if (!result) return null;
  }
  // Normalize to plain choices the install step can run without asking again.
  const roles = {};
  for (const [r, p] of Object.entries(result.roles)) {
    if (!p || p.kind === 'none') { roles[r] = { kind: 'none' }; continue; }
    if (p.kind === 'installed') roles[r] = { kind: 'installed', id: p.id };
    else if (p.kind === 'curated') roles[r] = { kind: 'curated', id: p.id };
    else if (p.kind === 'hf') roles[r] = { kind: 'hf', choice: p.choice };
    else if (p.kind === 'hf-ref') roles[r] = { kind: 'hf', choice: await admin.resolveChoice({ repo: p.repo, file: p.file, quant: p.quant, role: r }) };
  }
  return { roles, voice: result.voice, images: result.images, imageModel: result.imageModel || 'zimage', ...(result.name ? { name: result.name } : {}), ...(result.modelsDir ? { modelsDir: result.modelsDir } : {}) };
}

async function install(choices, flags) {
  // A new models folder chosen in the picker: new downloads go there; models in the old one stay usable.
  if (choices.modelsDir) {
    const old = common.paths().models;
    require('fs').mkdirSync(choices.modelsDir, { recursive: true });
    const folders = new Set(common.readConfig().modelFolders || []); folders.add(old); folders.delete(choices.modelsDir);
    common.writeConfig({ modelsDir: choices.modelsDir, modelFolders: [...folders] });
  }
  const st = common.store(); st.rescan();
  const { curatedChoice } = common.requireHf('store');
  const H = common.requireHf();
  for (const [role, p] of Object.entries(choices.roles || {})) {
    if (p.kind === 'none') { st.assign(null, role); continue; }
    let id;
    // A model shared by two roles (Coder and Quick share Main by default) is downloaded once.
    const have = p.kind === 'curated' && (() => { try { const e = st.get(p.id); return st.present(e) ? e : null; } catch { return null; } })();
    if (p.kind === 'installed') id = p.id;
    else if (have) id = have.id;
    else {
      const choice = p.kind === 'curated' ? curatedChoice(H.curated.byId(p.id)) : p.choice;
      const e = st.add(choice, p.kind === 'curated' ? { id: p.id, name: H.curated.byId(p.id).name } : {});
      id = e.id;
      if (!flags.json) console.log(`${common.roleLabel(role)}: ${e.name}`);
      let last = 0;
      await st.download(id, { onProgress: (pr) => {
        if (flags.json || !pr.total || Date.now() - last < 400) return; last = Date.now();
        process.stdout.write(`\r  ${common.fmtGB(pr.done)} of ${common.fmtGB(pr.total)}${pr.bps ? `, ${common.fmtGB(pr.bps)}/s` : ''}${pr.file ? `  ${pr.file}` : ''}      `);
      } });
      if (!flags.json) process.stdout.write('\n');
    }
    st.assign(id, role);
  }
  return st.list();
}

async function interactive() {
  const st = () => common.store();
  for (;;) {
    const r = await admin.run('models.list');
    console.log(`\n${tty.B('Teknik Core models')}\n${listText(r)}`);
    console.log('\n  s  swap or change a role   e  edit a model   r  replace a role (pick or search a new model)');
    console.log('  d  delete a model          c  rescan the folder   x  restart the model server   q  quit');
    const a = await tty.ask('  Choice: ');
    if (a === null || /^q/i.test(a)) break;
    try {
      const t = a.trim().toLowerCase();
      if (t === 's') {
        const role = await askRole('Which role'); if (!role) continue;
        const ids = r.models.filter((m) => m.present);
        ids.forEach((m, i) => console.log(`  ${tty.pad(i + 1, 4)}${m.id}${m.roles.length ? ` (${m.roles.map(common.roleLabel).join(', ')})` : ''}`));
        const n = await tty.ask('  Model number (or none): ');
        const id = /^none$/i.test(n || '') ? null : ids[Number(n) - 1] && ids[Number(n) - 1].id;
        if (id === undefined) continue;
        await admin.run('models.assign', { id, role, confirm: true }); console.log('  Done. The model server restarted with the new role.');
      } else if (t === 'e') {
        const m = await askModel(r); if (!m) continue;
        console.log(`  Now: ctx ${m.tuning.ctx}, n-cpu-moe ${m.tuning.nCpuMoe}, ngl ${m.tuning.ngl}, vision ${m.tuning.vision !== false ? 'on' : 'off'}, extra ${(m.tuning.extraArgs || []).join(' ') || '-'}${m.tuning.auto ? ' (auto)' : ''}`);
        const ctx = await tty.ask('  Context (Enter keeps, a = auto for everything): ');
        if (/^a$/i.test(ctx || '')) { await admin.run('models.edit', { id: m.id, tuning: { auto: true }, confirm: true }); console.log('  Tuning recomputed for this computer.'); continue; }
        const ncm = await tty.ask('  n-cpu-moe (MoE layers kept in RAM; Enter keeps): ');
        const ngl = await tty.ask('  GPU layers (ngl; Enter keeps): ');
        const extra = await tty.ask('  Extra flags (for example --temp 0.7; Enter keeps, - clears): ');
        const tuning = {};
        if (ctx) tuning.ctx = Number(ctx); if (ncm) tuning.nCpuMoe = Number(ncm); if (ngl) tuning.ngl = Number(ngl);
        if (extra) tuning.extraArgs = extra.trim() === '-' ? [] : extra.trim().split(/\s+/);
        await admin.run('models.edit', { id: m.id, tuning, confirm: true }); console.log('  Saved.');
      } else if (t === 'r') {
        const role = await askRole('Replace which role'); if (!role) continue;
        const hw = common.hardware(); const s = st();
        const p = await picker.pickForRole(role, hw, s, null);
        if (!p || p.kind === 'none') { if (p) await admin.run('models.assign', { id: null, role, confirm: true }); continue; }
        if (p.kind === 'installed') { await admin.run('models.assign', { id: p.id, role, confirm: true }); console.log('  Done.'); continue; }
        const args = p.kind === 'curated' ? { curated: p.id } : null;
        let res;
        if (args) res = await admin.run('models.add', { ...args, role, confirm: true });
        else { const e = s.add(p.choice); res = { job: admin.startJob('models.add', async (pr) => { await s.download(e.id, { onProgress: pr }); s.assign(e.id, role); await common.applyConfig({ st: s }); return { id: e.id }; }) }; }
        await waitJob(res.job.id, {}); console.log('  Downloaded and switched. The old model stays installed until you delete it.');
      } else if (t === 'd') {
        const m = await askModel(r); if (!m) continue;
        const y = await tty.ask(`  Delete ${m.name} (${common.fmtGB(m.size)})${m.roles.length ? `, which is the ${m.roles.map(common.roleLabel).join(' and ')} model` : ''}? (y/N): `);
        if (!/^y/i.test(y || '')) continue;
        const res = await admin.run('models.delete', { id: m.id, force: m.roles.length > 0, confirm: true }); console.log(`  Deleted, ${common.fmtGB(res.freed)} freed.`);
      } else if (t === 'c') { const res = await admin.run('models.rescan'); console.log(res.adopted.length ? `  Added: ${res.adopted.join(', ')}` : '  Nothing new found.'); }
      else if (t === 'x') { await admin.run('engine.apply', { confirm: true }); console.log('  The model server restarted.'); }
    } catch (e) { console.log(`  ${e.message}`); }
  }
  tty.close();

  async function askRole(q) {
    const a = await tty.ask(`  ${q}? (main, coder, quick): `);
    const r = (a || '').trim().toLowerCase();
    return ['main', 'coder', 'quick', 'fast'].includes(r) ? (r === 'quick' ? 'fast' : r) : null;
  }
  async function askModel(r) {
    r.models.forEach((m, i) => console.log(`  ${tty.pad(i + 1, 4)}${m.id}`));
    const n = await tty.ask('  Model number: ');
    return r.models[Number(n) - 1] || null;
  }
}

async function main(argv) {
  const { pos, flags } = parse(argv);
  const sub = pos[0];
  const ap = apply(flags);
  try {
    switch (sub) {
      case undefined:
        if (flags.help || !tty.canAsk()) { console.log(HELP); return; }
        return interactive();
      case 'help': console.log(HELP); return;
      case 'list': { const r = await admin.run('models.list'); return out(flags, r, listText(r)); }
      case 'assign': { const r = await admin.run('models.assign', { id: pos[1] === 'none' ? null : pos[1], role: pos[2], apply: ap, confirm: true }); return out(flags, r, `Roles: Main = ${r.roles.main || 'none'}, Coder = ${r.roles.coder || 'none'}, Quick = ${r.roles.fast || 'none'}`); }
      case 'swap': { const r = await admin.run('models.swap', { a: pos[1], b: pos[2], apply: ap, confirm: true }); return out(flags, r, `Roles: Main = ${r.roles.main || 'none'}, Coder = ${r.roles.coder || 'none'}, Quick = ${r.roles.fast || 'none'}`); }
      case 'edit': {
        const tuning = {};
        if (flags.auto) tuning.auto = true;
        if (flags.ctx) tuning.ctx = Number(flags.ctx);
        if (flags['n-cpu-moe'] !== undefined) tuning.nCpuMoe = Number(flags['n-cpu-moe']);
        if (flags.ngl !== undefined) tuning.ngl = Number(flags.ngl);
        if (flags.vision) tuning.vision = /^(on|true|yes)$/i.test(flags.vision);
        if (flags.extra !== undefined) tuning.extraArgs = flags.extra === true ? [] : String(flags.extra).trim().split(/\s+/).filter(Boolean);
        const r = await admin.run('models.edit', { id: pos[1], name: typeof flags.name === 'string' ? flags.name : undefined, tuning, apply: ap, confirm: true });
        return out(flags, r, `Saved ${r.model.id}: ctx ${r.model.tuning.ctx}, n-cpu-moe ${r.model.tuning.nCpuMoe}, ngl ${r.model.tuning.ngl}`);
      }
      case 'remove':
      case 'delete': { const r = await admin.run('models.delete', { id: pos[1], force: !!flags.force, apply: ap, confirm: true }); return out(flags, r, `Deleted ${r.deleted}, ${common.fmtGB(r.freed)} freed${r.unassigned.length ? `; roles now empty: ${r.unassigned.map(common.roleLabel).join(', ')}` : ''}`); }
      case 'rescan': { const r = await admin.run('models.rescan'); return out(flags, r, r.adopted.length ? `Added: ${r.adopted.join(', ')}` : 'Nothing new found.'); }
      case 'search': {
        const r = await admin.run('models.search', { query: pos.slice(1).join(' '), uncensored: !!flags.uncensored });
        return out(flags, r, r.items.map((it) => `  ${tty.pad(it.id, 52)}${tty.pad(it.downloads, 10)}${[it.labels.vision && 'vision', it.labels.uncensored && 'Uncensored', it.labels.adult && '18+'].filter(Boolean).join(' ')}`).join('\n') || 'No GGUF models found.');
      }
      case 'add': {
        const r = await admin.run('models.add', { curated: flags.curated, repo: flags.repo, quant: flags.quant, file: flags.file, role: flags.role, apply: ap, confirm: true });
        const done = await waitJob(r.job.id, flags);
        return out(flags, done, `Downloaded ${done.model.id}${flags.role ? ` and made it the ${common.roleLabel(flags.role)} model` : ''}.`);
      }
      case 'apply': { const r = await common.applyConfig({ restart: !flags['no-restart'] }); return out(flags, r, r.restarted ? 'The model server restarted with the new config.' : 'Config written.'); }
      case 'setup': {
        const r = await setupChoices(flags);
        if (!r) { console.log('Nothing chosen.'); process.exitCode = 3; return; }
        if (flags.out && flags.out !== true) fs.writeFileSync(flags.out, JSON.stringify(r, null, 2)); else console.log(JSON.stringify(r, null, 2));
        return;
      }
      case 'install': {
        const choices = JSON.parse(fs.readFileSync(flags.choices, 'utf8'));
        const list = await install(choices, flags);
        if (!flags['no-restart']) await common.applyConfig();
        else await common.applyConfig({ restart: false });
        return out(flags, { models: list }, 'Models ready.');
      }
      default: console.log(HELP); process.exitCode = 1;
    }
  } catch (e) {
    if (flags.json) console.log(JSON.stringify({ error: e.message, code: e.code || null }));
    else console.error(`teknik-core models: ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = { main, HELP, setupChoices, install, listText };
