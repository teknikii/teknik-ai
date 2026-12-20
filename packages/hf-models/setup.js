'use strict';
// The first-run model choices, shared by the installer picker (`teknik-core models setup`) and the Teknik Core
// desktop wizard: per role, the models found on this computer first (installed, or the same files already in
// a known folder, so no download), then the recommended ones; and which one each role starts with.
const hf = require('./index');
const { curatedChoice } = require('./store');

const ROLES = ['main', 'coder', 'fast'];
const roleLabel = (r) => (r === 'fast' ? 'Quick' : r[0].toUpperCase() + r.slice(1));
const common = { roleLabel };
// Options for a role, with fit for this machine: models found on this computer first (installed, or the
// same files already in a known folder: no download), then the recommended ones.
function roleOptions(role, hw, st) {
  const cur = hf.curated; const H = hf;
  const installed = st.list().filter((e) => e.present);
  const out = installed.map((e) => ({ kind: 'installed', source: 'found', external: !!e.locations, id: e.id, name: e.name, size: e.size, vision: !!e.mmproj, fitLabel: (e.tuning && e.tuning.fitLabel) || '', note: e.guess && e.guess.role === role ? 'looks like a good fit' : '', guess: e.guess || null }));
  for (const c of cur.forRole(role).concat(cur.CATALOG.filter((x) => !x.roles.includes(role)))) {
    if (out.some((o) => o.id === c.id)) continue;
    const p = H.planFor(cur.descOf(c), hw, { ctx: c.ctx });
    let found = false; try { found = st.findExisting ? st.findExisting(curatedChoice(c)).all : false; } catch { /* no */ }
    out.push({ kind: 'curated', source: found ? 'found' : 'recommended', found, id: c.id, name: c.name, size: cur.totalBytes(c), vision: !!c.vision, fitLabel: p.label, fits: p.fits, note: c.roles.includes(role) ? '' : `(made for ${c.roles.map(common.roleLabel).join(', ')})` });
  }
  return out.sort((a, b) => (a.source === 'found' ? 0 : 1) - (b.source === 'found' ? 0 : 1));
}

// Preselected per role: the model the role has now; else a model found on this computer that looks right for
// the role (adopted by rescan, or a recommended one whose files are already here); else the default.
function initialPicks({ hw, st, defaults }) {
  const H = hf; const cur = H.curated; const pick = {};
  const installedRoles = st.roles();
  const taken = new Set();
  for (const r of ROLES) {
    const have = installedRoles[r] && st.list().find((e) => e.id === installedRoles[r] && e.present);
    if (have) { pick[r] = { kind: 'installed', id: have.id, name: have.name, size: 0, fitLabel: (have.tuning && have.tuning.fitLabel) || '' }; taken.add(have.id); }
  }
  // Found models go first to the role they are the default for (gpt-oss 20B -> Quick), then to a role they
  // suit (a guess from the GGUF header, or the recommended roles); only then a download is suggested.
  const found = {}; for (const r of ROLES) found[r] = roleOptions(r, hw, st).filter((o) => o.source === 'found');
  const take = (r, o) => { pick[r] = { ...o, size: 0 }; taken.add(o.id); };
  for (const r of ROLES) { if (pick[r]) continue; const o = found[r].find((x) => !taken.has(x.id) && x.id === defaults[r]); if (o) take(r, o); }
  for (const r of ROLES) {
    if (pick[r]) continue;
    const o = found[r].find((x) => !taken.has(x.id) && ((x.guess && x.guess.role === r) || (cur.byId(x.id) && cur.byId(x.id).roles.includes(r) && !Object.values(defaults).includes(x.id))));
    if (o) { take(r, o); continue; }
    if (defaults[r]) { const c = cur.byId(defaults[r]); const p = H.planFor(cur.descOf(c), hw, { ctx: c.ctx }); pick[r] = { kind: 'curated', id: c.id, name: c.name, size: cur.totalBytes(c), fitLabel: p.label }; }
  }
  return pick;
}

module.exports = { ROLES, roleOptions, initialPicks, roleLabel };
