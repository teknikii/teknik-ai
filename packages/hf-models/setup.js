'use strict';
// The first-run model choices, shared by the installer picker (`teknik-core models setup`) and the Teknik Core
// desktop wizard: per role, the models found on this computer first (installed, or the same files already in
// a known folder, so no download), then the recommended ones; and which one each role starts with.
// Fit comes from fit.js (one rule everywhere): "Fits easily", "Tight, may slow your computer" or "Too big for this
// computer". Only a model that fits easily is ever preselected; Coder and Quick share the Main model by default.
const hf = require('./index');
const fitter = require('./fit');
const { curatedChoice } = require('./store');

const ROLES = ['main', 'coder', 'fast'];
const roleLabel = (r) => (r === 'fast' ? 'Quick' : r[0].toUpperCase() + r.slice(1));
const common = { roleLabel };

// Fit of a store entry (installed or found) and of a curated model, judged against `budget` (default: the whole
// memory budget of this computer).
function entryFit(st, e, hw, budget) { try { return fitter.fitFor(st.descOf(e), hw, { budget }); } catch { return null; } }
const curatedFit = (c, hw, budget) => fitter.fitFor(hf.curated.descOf(c), hw, { budget });

// Options for a role, with fit for this machine: models found on this computer first (installed, or the
// same files already in a known folder: no download), then the recommended ones.
// opts.picks: the other picks (voice and spoken replies stay loaded, so chat models must fit beside them).
function roleOptions(role, hw, st, opts = {}) {
  const cur = hf.curated;
  const budget = opts.picks ? fitter.budgetFor(role, opts.picks, hw) : undefined;
  const installed = st.list().filter((e) => e.present);
  const out = installed.map((e) => {
    const f = entryFit(st, e, hw, budget);
    return { kind: 'installed', source: 'found', external: !!e.locations, id: e.id, name: e.name, size: e.size, vision: !!e.mmproj,
      fits: f ? f.fit : '', fitLabel: f ? f.label : (e.tuning && e.tuning.fitLabel) || '', loaded: f ? f.loaded : null,
      runs: (e.tuning && e.tuning.fitLabel) || '', note: e.guess && e.guess.role === role ? 'looks like a good fit' : '', guess: e.guess || null };
  });
  for (const c of cur.forRole(role).concat(cur.CATALOG.filter((x) => !x.roles.includes(role)))) {
    if (out.some((o) => o.id === c.id)) continue;
    const f = curatedFit(c, hw, budget);
    const p = hf.planFor(cur.descOf(c), hw, { ctx: c.ctx });
    let found = false; try { found = st.findExisting ? st.findExisting(curatedChoice(c)).all : false; } catch { /* no */ }
    out.push({ kind: 'curated', source: found ? 'found' : 'recommended', found, id: c.id, name: c.name, size: cur.totalBytes(c), vision: !!c.vision,
      fits: f.fit, fitLabel: f.label, loaded: f.loaded, runs: p.label, note: c.roles.includes(role) ? '' : `(made for ${c.roles.map(common.roleLabel).join(', ')})` });
  }
  return out.sort((a, b) => (a.source === 'found' ? 0 : 1) - (b.source === 'found' ? 0 : 1));
}

// Preselected per role: the model the role has now; else a model found on this computer that looks right for
// the role and fits easily; else the safe default (fit.safeDefaults: one Main model that fits easily, shared by
// Coder and Quick). An explicit default that does not fit easily is replaced by the safe one: nothing big is ever
// preselected. defaults: {main?, coder?, fast?} curated ids, or omitted for the safe ones.
function initialPicks({ hw, st, defaults }) {
  const H = hf; const cur = H.curated; const pick = {};
  const safe = fitter.safeDefaults(hw);
  const easyId = (id) => { const c = id && cur.byId(id); return !!c && curatedFit(c, hw).fit === 'easy'; };
  const want = {};
  for (const r of ROLES) {
    const d = defaults && defaults[r];
    want[r] = d && easyId(d) ? d : safe[r];
  }
  const installedRoles = st.roles();
  const taken = new Set();
  for (const r of ROLES) {
    const have = installedRoles[r] && st.list().find((e) => e.id === installedRoles[r] && e.present);
    if (have) { const f = entryFit(st, have, hw); pick[r] = { kind: 'installed', id: have.id, name: have.name, size: 0, fits: f ? f.fit : '', fitLabel: f ? f.label : (have.tuning && have.tuning.fitLabel) || '' }; taken.add(have.id); }
  }
  // Found models go first to the role they are the default for, then to a role they suit (a guess from the GGUF
  // header, or the recommended roles); only models that fit easily. Only then a download is suggested.
  const found = {}; for (const r of ROLES) found[r] = roleOptions(r, hw, st).filter((o) => o.source === 'found' && o.fits === 'easy');
  const take = (r, o) => { pick[r] = { ...o, size: 0 }; taken.add(o.id); };
  for (const r of ROLES) { if (pick[r]) continue; const o = found[r].find((x) => !taken.has(x.id) && x.id === want[r]); if (o) take(r, o); }
  for (const r of ROLES) {
    if (pick[r]) continue;
    const o = found[r].find((x) => !taken.has(x.id) && ((x.guess && x.guess.role === r) || (cur.byId(x.id) && cur.byId(x.id).roles.includes(r) && !Object.values(want).includes(x.id))));
    if (o) { take(r, o); continue; }
    const id = want[r];
    if (!id) continue;
    // Shared with Main: the same model, no second download.
    if (r !== 'main' && pick.main && pick.main.id === id) { pick[r] = { ...pick.main, size: 0, shared: 'main' }; continue; }
    const c = cur.byId(id); const f = curatedFit(c, hw);
    pick[r] = { kind: 'curated', id: c.id, name: c.name, size: cur.totalBytes(c), fits: f.fit, fitLabel: f.label, loaded: f.loaded };
  }
  return pick;
}

module.exports = { ROLES, roleOptions, initialPicks, roleLabel };
