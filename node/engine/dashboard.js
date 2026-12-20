'use strict';
// `teknik-core` (no arguments, in a terminal) and `teknik-core ui`: the full-screen Teknik Core dashboard.
// Same sections as the desktop app (Home, Models, Memory, Context, Connections, Logs, Health, Settings) and the
// same actions: every action here is an entry of the shared list (packages/core-ops ACTIONS) and runs its
// shared op through the admin registry, never TUI-only logic. BINDINGS below is what the parity test reads.
const common = require('./common');
const admin = require('./admin');

const ROLE = { main: 'Main', coder: 'Coder', fast: 'Quick' };
const gb = (b) => common.fmtGB(b || 0);

// section -> [{action (shared id), key, label}]: the keys each section offers. Every action id must exist in
// packages/core-ops ACTIONS; the parity test compares this list with the desktop app's.
const BINDINGS = {
  Home: [{ action: 'status', key: 'auto', label: 'status' }, { action: 'server.start', key: 's', label: 'start' }, { action: 'server.stop', key: 'x', label: 'stop' }, { action: 'server.restart', key: 'r', label: 'restart' }],
  Models: [{ action: 'models.list', key: 'auto', label: 'list' }, { action: 'models.role', key: 'enter', label: 'give a role' }, { action: 'models.add', key: 'a', label: 'add' },
    { action: 'models.search', key: '/', label: 'search Hugging Face' }, { action: 'models.delete', key: 'd', label: 'delete' }, { action: 'models.rescan', key: 'c', label: 'find on this computer' },
    { action: 'models.folders', key: 'f', label: 'folders' }, { action: 'extras.set', key: 'v', label: 'voice and images' }, { action: 'models.link', key: 'l', label: 'paste a link' }],
  Memory: [{ action: 'memory.list', key: 'auto', label: 'list' }, { action: 'memory.add', key: 'a', label: 'add' }, { action: 'memory.edit', key: 'e', label: 'edit' }, { action: 'memory.forget', key: 'd', label: 'forget' }],
  Context: [{ action: 'context.get', key: 'auto', label: 'list' }, { action: 'context.set', key: 'enter', label: 'change' }, { action: 'history.get', key: 'auto', label: 'history policy' }, { action: 'history.set', key: 'h', label: 'change history policy' }],
  Connections: [{ action: 'connection.status', key: 'auto', label: 'status' }, { action: 'remote.status', key: 'auto', label: 'away from home' }],
  Logs: [{ action: 'logs.get', key: 'auto', label: 'logs' }],
  Health: [{ action: 'health.check', key: 'auto', label: 'checks' }],
  Settings: [{ action: 'settings.get', key: 'auto', label: 'settings' }, { action: 'settings.set', key: 'enter', label: 'change' }],
};

function opFor(actionId) {
  const a = common.requireCoreOps().byId(actionId);
  if (!a) throw new Error(`unknown action ${actionId}`);
  return a.remote;
}
// Runs a shared action. Destructive ops get confirm:true here because the TUI asks first.
const act = (actionId, args = {}) => admin.run(opFor(actionId), { ...args, confirm: true });

async function start({ term: givenTerm, initial } = {}) {
  const T = common.requireTui();
  const term = givenTerm || T.Term.open().start();
  const S = term.style;
  const ops = common.requireCoreOps();
  const data = {}; const errors = {}; const lists = {};
  const list = (id) => lists[id] || (lists[id] = new T.ListModel([]));
  let memQ = ''; let memView = 'mine'; let quit;
  const done = new Promise((r) => { quit = r; });

  const load = async (section) => {
    errors[section] = null;
    try {
      if (section === 'Home') data.Home = await act('status');
      if (section === 'Models') {
        // Models already on this computer (any known folder) show up without a manual rescan.
        if (!data.Models) await act('models.rescan').catch(() => null);
        data.Models = await act('models.list'); list('Models').setItems(data.Models.models.map((m) => ({ label: m.id, value: m }))); }
      if (section === 'Memory') {
        data.Memory = memView === 'overview' ? await act('memory.list', { view: 'overview' }) : await act('memory.list', { q: memQ });
        list('Memory').setItems((data.Memory.memories || []).map((m) => ({ label: m.text, value: m })));
      }
      if (section === 'Context') {
        data.Context = await act('context.get');
        list('Context').setItems(data.Context.models.map((m) => ({ label: m.id, value: m })));
        try { data.History = await act('history.get'); errors.History = null; } catch (e) { errors.History = e.message; }
      }
      if (section === 'Connections') { data.Connections = await act('connection.status'); data.Remote = await act('remote.status').catch((e) => ({ error: e.message })); }
      if (section === 'Logs') data.Logs = await admin.run('logs.get', { lines: 400 });
      if (section === 'Health') data.Health = await act('health.check');
      if (section === 'Settings') { data.Settings = await act('settings.get'); list('Settings').setItems(SETTINGS_FIELDS.map((f) => ({ label: f.label, value: f }))); }
    } catch (e) { errors[section] = e.message; }
    term.render();
  };
  const SETTINGS_FIELDS = [
    { key: 'name', label: 'Name for this computer' },
    { key: 'hfToken', label: 'Hugging Face token', secret: true },
    { key: 'coreApiKey', label: 'Teknik API key (Memory and chat history)', secret: true },
    { key: 'publicUrl', label: 'Your address from outside (VPN, tunnel or proxy)' },
  ];

  // ---------- drawing ----------
  const rowsOf = (section, W, H, focused, fmt) => {
    const m = list(section);
    if (!m.items.length) return [];
    return m.window(Math.max(3, H), (it, sel) => `${sel && focused ? S.accent('>') : ' '} ${fmt(it.value, sel && focused)}`);
  };
  const draw = (section, W, H, focused) => {
    const out = [S.title(section), ''];
    if (errors[section]) out.push(S.bad(errors[section]), '');
    const d = data[section];
    if (!d && !errors[section]) return [...out, S.muted('Loading...')];
    if (section === 'Home' && d) {
      const sv = d.services || {}; const hw = d.hardware || {}; const g = hw.gpu || {};
      out.push(`Model server   ${sv.modelServerHealthy ? S.good('running') : S.warn(sv.modelServer || 'stopped')}`);
      out.push(`Teknik Core    ${d.engine.version}${d.engine.lastUpdate && d.engine.lastUpdate.at ? `, updated ${String(d.engine.lastUpdate.at).slice(0, 10)}` : ''}`);
      out.push(`GPU            ${g.name || 'none'}${g.vramTotal ? `, ${gb(g.vramUsed)} of ${gb(g.vramTotal)} used` : ''}${g.tempC ? `, ${g.tempC} C` : ''}`);
      out.push(`Memory         ${gb(hw.ramTotal - hw.ramFree)} of ${gb(hw.ramTotal)} used`);
      out.push(`Your Core      ${d.core && d.core.url ? `${d.core.url} (${d.core.connected ? 'connected' : 'not connected'})` : 'not linked'}`);
      out.push(`Starts with the computer: ${d.autostart ? 'yes' : 'no'}`);
    }
    if (section === 'Models' && d) {
      out.push(`Main ${S.bold(d.roles.main || 'none')}   Coder ${S.bold(d.roles.coder || 'none')}   Quick ${S.bold(d.roles.fast || 'none')}${d.freeDisk != null ? `   ${gb(d.freeDisk)} free` : ''}`, '');
      out.push(...T.table([], [{ key: 'a', title: '  Model', width: 36 }, { key: 'b', title: 'Size', width: 9 }, { key: 'c', title: 'Roles', width: 14 }, { key: 'd', title: 'Fit' }], W, S).slice(0, 1));
      out.push(...rowsOf('Models', W, H - out.length - 1, focused, (m) => `${T.padTo(m.name, 34)} ${T.padTo(gb(m.size), 9)} ${T.padTo(m.roles.map((r) => ROLE[r]).join(', ') || '-', 14)} ${m.present ? (m.measured ? `uses ${gb(m.measured.bytes)} (measured)` : m.fitLabel || '') : S.bad('files missing')}`));
      if (!list('Models').items.length) out.push(S.muted('No models yet. Press a to add one.'));
    }
    if (section === 'Memory' && d) {
      if (memView === 'overview') {
        out.push(S.bold('Your memories'), ...(d.memories || []).slice(0, 8).map((m) => `  ${m.text}`));
        out.push('', S.bold('Project instructions'), ...((d.projects || []).length ? d.projects.map((p) => `  ${p.name}: ${String(p.instructions).split('\n')[0]}`) : [S.muted('  none')]));
        out.push('', S.bold('Crew notes'), ...((d.crew || []).length ? d.crew.flatMap((c) => c.notes.map((n) => `  ${c.name}: ${n}`)) : [S.muted('  none')]));
      } else {
        if (memQ) out.push(`${S.accent('Search:')} ${memQ}`, '');
        out.push(...rowsOf('Memory', W, H - out.length - 1, focused, (m) => m.text));
        if (!list('Memory').items.length) out.push(S.muted(memQ ? 'Nothing matches.' : 'Nothing remembered yet. Press a to add something.'));
      }
    }
    if (section === 'Context' && d) {
      const h = data.History;
      out.push(S.bold('Chat history'), errors.History ? S.warn(`  ${errors.History}`) : h ? (h.recent ? `  The newest ${h.recent} messages word for word; older ones ${h.summarize ? 'summarized by the Quick model' : 'left out'}; approvals kept.` : '  Every message is sent word for word (press h to send fewer).') : S.muted('  Loading...'), '');
      out.push(S.bold('Models'));
      out.push(...rowsOf('Context', W, H - out.length - 1, focused, (m) => `${T.padTo(m.name, 26)} ctx ${T.padTo(String(m.ctx), 7)} KV ${T.padTo(m.kvCache, 5)} FA ${T.padTo(m.flashAttn, 5)} ${m.estimate.fits === 'over' ? S.bad(m.estimate.label) : m.estimate.label}`));
    }
    if (section === 'Connections' && d) {
      out.push(`Your Core   ${d.core || 'not joined (runs on its own; to join: teknik-core pair <code> --core <address>)'}`, `Status      ${d.connected ? S.good('connected') : d.connected === false ? S.warn(`not connected${d.lastError ? `: ${d.lastError}` : ''}`) : 'unknown'}`, `Name        ${d.name || '-'}`, `API key     ${d.apiKey ? 'saved' : 'none (Settings: needed for Memory and chat history)'}`);
      const r = data.Remote;
      if (r) {
        const ts = r.tailscale || {};
        out.push('', S.bold('Away from home'), r.error ? S.warn(`  ${r.error}`) : `  Tailscale   ${ts.running ? S.good(`connected as ${ts.dnsName || ts.ip}`) : ts.installed ? S.warn('installed, not connected') : 'not found on this computer'}`);
        if (r.url) out.push(`  Address     ${r.url}`);
        for (const x of r.steps || []) out.push(...T.wrap(`- ${x}`, Math.max(20, W - 4)).map((l) => `  ${l}`));
        if (!r.url && r.options) { out.push('  Ways to reach it:'); for (const o of r.options) out.push(...T.wrap(`- ${o.title}: ${o.detail}`, Math.max(20, W - 4)).map((l) => `  ${l}`)); }
      }
    }
    if (section === 'Logs' && d) { const lines = d.lines.slice(-(H - out.length)); out.push(...lines.map((l) => S.muted(l))); if (!lines.length) out.push(S.muted('No log lines yet.')); }
    if (section === 'Health' && d) {
      for (const c of d.checks || []) out.push(`${c.status === 'ok' ? S.good('OK   ') : c.status === 'warn' ? S.warn('CHECK') : S.bad('FIX  ')} ${T.padTo(c.title, 22)} ${c.detail || ''}`);
      out.push('', d.ok === false || (d.checks || []).some((c) => c.status !== 'ok') ? S.warn('Something needs a look. `teknik-core doctor --fix` applies the safe fixes.') : S.good('Everything looks good.'));
    }
    if (section === 'Settings' && d) {
      out.push(...rowsOf('Settings', W, H - out.length - 6, focused, (f) => `${T.padTo(f.label, 42)} ${d[f.key] || S.muted('not set')}`));
      out.push('', `Models folder  ${d.modelsDir}`, `Also looks in  ${(d.modelFolders || []).join(', ') || '-'}`, `Your Core      ${d.core || '-'}`);
    }
    return out;
  };
  const hints = (section) => {
    const keyName = (k) => ({ enter: 'Enter', '/': '/' }[k] || k);
    const b = (BINDINGS[section] || []).filter((x) => x.key !== 'auto').map((x) => `${keyName(x.key)} ${x.label}`);
    const extra = { Memory: ['/ search', 'v overview'], Logs: ['r refresh'], Health: ['r check again'], Connections: ['r refresh'] }[section] || [];
    return [...b, ...extra, 'Up/Down move'];
  };

  // ---------- actions ----------
  const run = async (label, fn, ok) => {
    try { await term.work(label, fn); if (ok) term.toast(ok, 'good'); } catch (e) { term.toast(e.message, 'error', 6000); }
  };
  const handle = async (section, k) => {
    const cur = list(section).current(); const v = cur && cur.value;
    if (section === 'Home') {
      if (k.name === 's') return run('Starting the model server', () => act('server.start'), 'Model server started').then(() => load('Home'));
      if (k.name === 'x') { if (await T.confirm(term, { title: 'Stop the model server?', message: 'Frees the GPU memory. Chats wait until it starts again.' })) await run('Stopping', () => act('server.stop'), 'Stopped'); return load('Home'); }
      if (k.name === 'r') return run('Restarting the model server', () => act('server.restart'), 'Restarted').then(() => load('Home'));
    }
    if (section === 'Models') {
      if (k.name === 'enter' && v) {
        const role = await T.select(term, { title: `Give ${v.name} a role`, overlay: true, width: 50, filter: false, items: ['main', 'coder', 'fast'].map((r) => ({ label: `${ROLE[r]}${v.roles.includes(r) ? ' (now)' : ''}`, value: r })) });
        if (role) await run(`Making ${v.name} the ${ROLE[role]} model`, () => act('models.role', { id: v.id, role }), `${v.name} is now the ${ROLE[role]} model. The model server restarted.`);
        return load('Models');
      }
      if (k.name === 'd' && v) {
        if (await T.confirm(term, { title: `Delete ${v.name}?`, message: `${gb(v.size)}${v.roles.length ? `. It is the ${v.roles.map((r) => ROLE[r]).join(' and ')} model.` : ''}`, default: false })) {
          await run('Deleting', () => act('models.delete', { id: v.id, force: v.roles.length > 0 }), 'Deleted');
        }
        return load('Models');
      }
      if (k.name === 'a' || k.ch === '/') {
        const role = await T.select(term, { title: 'Add a model for which role?', overlay: true, width: 50, filter: false, items: [...['main', 'coder', 'fast'].map((r) => ({ label: ROLE[r], value: r })), { label: 'No role, just download it', value: 'none' }] });
        if (!role) return;
        const p = await require('./picker').tuiPickForRole(T, term, role === 'none' ? 'main' : role, common.hardware(), common.store(), null, { startWith: k.ch === '/' ? 'search' : null });
        if (!p || p.kind === 'none') return;
        if (p.kind === 'installed') { if (role !== 'none') await run('Switching', () => act('models.role', { id: p.id, role }), 'Done'); return load('Models'); }
        const args = p.kind === 'curated' ? { curated: p.id } : { repo: p.choice.repo, quant: p.choice.quant };
        const r = await act('models.add', { ...args, role: role === 'none' ? undefined : role }).catch((e) => { term.toast(e.message, 'error'); return null; });
        if (r) await watchJob(r.job.id, p.name);
        return load('Models');
      }
      if (k.name === 'c') { await run('Looking for models on this computer', async () => { const r = await act('models.rescan'); term.toast(r.adopted.length ? `Found: ${r.adopted.join(', ')}` : 'Nothing new found.', 'good'); }); return load('Models'); }
      if (k.name === 'f') return folders();
      if (k.name === 'v') return extrasScreen();
      if (k.name === 'l') return linkScreen();
    }
    if (section === 'Memory') {
      if (k.name === 'a') { const t = await T.input(term, { title: 'Remember', message: 'Something Teknik should remember about you.' }); if (t && t.trim()) await run('Saving', () => act('memory.add', { text: t }), 'Remembered'); return load('Memory'); }
      if (k.name === 'e' && v) { const t = await T.input(term, { title: 'Edit memory', value: v.text }); if (t && t.trim() && t !== v.text) await run('Saving', () => act('memory.edit', { id: v.id, text: t }), 'Saved'); return load('Memory'); }
      if ((k.name === 'd' || k.name === 'delete') && v) { if (await T.confirm(term, { title: 'Forget this?', message: v.text, default: false })) await run('Forgetting', () => act('memory.forget', { id: v.id }), 'Forgotten'); return load('Memory'); }
      if (k.ch === '/') { const q = await T.input(term, { title: 'Search memories', value: memQ }); if (q !== null) { memQ = q.trim(); memView = 'mine'; } return load('Memory'); }
      if (k.name === 'v') { memView = memView === 'overview' ? 'mine' : 'overview'; return load('Memory'); }
    }
    if (section === 'Context') {
      if (k.name === 'enter' && v) return contextEdit(v);
      if (k.name === 'h') {
        const h = data.History || { recent: 0, summarize: false };
        const n = await T.input(term, { title: 'Chat history', message: 'How many of the newest messages are sent word for word? 0 sends all of them.', value: String(h.recent || 0), validate: (x) => (/^\d+$/.test(x.trim()) && (Number(x) === 0 || Number(x) >= 4) ? null : 'A number: 0 (all) or 4 and up') });
        if (n === null) return;
        let summarize = false;
        if (Number(n) > 0) summarize = await T.confirm(term, { title: 'Older messages', message: 'Summarize them with the Quick model (kept short, made once and reused)?\nNo leaves them out. Tool approvals are always sent word for word.', default: !!h.summarize, yes: 'Summarize', no: 'Leave out' });
        await run('Saving', () => act('history.set', { recent: Number(n), summarize }), 'Saved');
        return load('Context');
      }
    }
    if (section === 'Settings' && k.name === 'enter' && v) {
      const t = await T.input(term, { title: v.label, mask: !!v.secret, value: v.secret ? '' : (data.Settings[v.key] || ''), message: v.secret ? 'Leave empty and press Enter to remove it.' : '' });
      if (t !== null) await run('Saving', () => act('settings.set', { [v.key]: t }), 'Saved');
      return load('Settings');
    }
    if (['Logs', 'Health', 'Connections', 'Home'].includes(section) && k.name === 'r') return load(section);
    return undefined;
  };

  async function watchJob(id, name) {
    const pr = T.progress(term, { title: `Downloading ${name}`, keys: ['It keeps going if you leave; the download resumes where it stopped'] });
    try {
      for (;;) {
        const j = await admin.run('jobs.get', { id });
        pr.set(id, { label: name, done: j.progress.done, total: j.progress.total, bps: j.progress.bps, status: j.status === 'done' ? 'done' : j.status === 'error' ? 'error' : undefined, error: j.error });
        if (j.status !== 'running') { if (j.status === 'error') term.toast(j.error, 'error', 6000); else term.toast(`${name} is ready`, 'good'); break; }
        await new Promise((r) => setTimeout(r, 300));
      }
    } finally { pr.close(); }
  }

  async function folders() {
    for (;;) {
      let r; try { r = await term.work('Reading folders', () => act('models.folders')); } catch (e) { term.toast(e.message, 'error'); return; }
      const items = r.folders.map((f) => ({ label: `${T.padTo(f.path, 48)} ${f.primary ? S.good('new models go here') : f.added ? 'added' : 'found'}${f.free != null ? `  ${gb(f.free)} free` : ''}`, value: { f } }));
      items.push({ label: 'Add a folder (models in it are used where they are)', value: { add: true } }, { label: 'Use another folder for new models', value: { primary: true } });
      const v = await T.select(term, { title: 'Models folders', help: 'Teknik looks in all of these for models already on this computer, so nothing is downloaded twice.', filter: false, items });
      if (!v) return load('Models');
      if (v.add || v.primary) {
        const p = await T.input(term, { title: v.add ? 'Add a folder' : 'Models folder', message: 'Full path, for example /mnt/Storage2TB/models', validate: (x) => (x.trim().startsWith('/') || x.trim().startsWith('~') ? null : 'Give a full path') });
        if (p) await run('Saving', () => act('models.folders', { action: v.add ? 'add' : 'primary', path: p.trim() }), v.add ? 'Folder added' : 'New models go there now');
      } else if (v.f && v.f.added && !v.f.primary && await T.confirm(term, { title: 'Stop looking in this folder?', message: `${v.f.path}\nThe files stay where they are.`, default: false })) {
        await run('Saving', () => act('models.folders', { action: 'remove', path: v.f.path }), 'Removed');
      }
    }
  }

  async function extrasScreen() {
    let cur; try { cur = await term.work('Checking', () => admin.run('extras.get')); } catch (e) { term.toast(e.message, 'error'); return; }
    const inst = cur.installed; const av = cur.available || { voice: { ok: true }, images: { ok: true } };
    const notes = [av.voice.reason, av.images.ok ? null : `Images: ${av.images.reason}`].filter(Boolean);
    const picked = await T.multiselect(term, { title: 'Voice and Images', help: ['Installed ones are checked. Files already on this computer are used, not downloaded again.', ...notes].join('\n'), items: [
      { label: `Voice (Whisper + Kokoro)  ${inst.voice ? 'installed' : av.voice.ok ? gb(cur.sizes.voice) : 'not available here'}`, value: 'voice', checked: inst.voice && av.voice.ok, disabled: !av.voice.ok },
      { label: `Images  ${inst.images ? 'installed' : av.images.ok ? '' : 'not available here'}`, value: 'images', checked: inst.images && av.images.ok, disabled: !av.images.ok },
    ] });
    if (!picked) return;
    let imageModel = inst.imageModel || 'zimage';
    if (picked.includes('images')) {
      const m = await T.select(term, { title: 'Image model', filter: false, initial: imageModel, items: [
        { label: `Z-Image Turbo  ${inst.zimage ? 'installed' : gb(cur.sizes.zimage)}  fast, about 8 GB of GPU memory`, value: 'zimage' },
        { label: `Chroma1-HD  ${inst.chroma ? 'installed' : gb(cur.sizes.chroma)}  uncensored, better people, slower, about 10 GB`, value: 'chroma' }] });
      if (!m) return; imageModel = m;
    }
    const r = await act('extras.set', { voice: picked.includes('voice'), images: picked.includes('images'), imageModel }).catch((e) => { term.toast(e.message, 'error'); return null; });
    if (r) await watchJob(r.job.id, 'Voice and Images');
  }

  // Any Hugging Face link: check it (quants with fit from the GGUF header), pick a quant and a role, download.
  async function linkScreen() {
    const ref = await T.input(term, { title: 'Download from a link', message: 'Paste a Hugging Face link, owner/repo, or owner/repo:Q4_K_M', validate: (x) => (x.trim() ? null : 'Paste a link') });
    if (!ref) return;
    let d; try { d = await term.work('Reading the model', () => act('models.link', { ref: ref.trim() })); } catch (e) { term.toast(e.message, 'error', 6000); return; }
    const quant = await T.select(term, { title: d.ref.repo, filter: false, initial: d.pick.quant, help: d.info ? `${d.info.arch}, ${d.info.blockCount} layers` : '', items: d.quants.map((q) => ({ label: `${T.padTo(q.quant, 10)} ${T.padTo(gb(q.size), 9)} ${q.plan.label}${q.recommended ? '  (recommended)' : ''}`, value: q.quant })) });
    if (!quant) return;
    const role = await T.select(term, { title: 'Use it as', overlay: true, width: 50, filter: false, items: [...['main', 'coder', 'fast'].map((r) => ({ label: ROLE[r], value: r })), { label: 'No role, just download it', value: 'none' }] });
    if (!role) return;
    const r = await act('models.link', { ref: ref.trim(), quant, role: role === 'none' ? undefined : role, download: true }).catch((e) => { term.toast(e.message, 'error', 6000); return null; });
    if (r) await watchJob(r.job.id, `${d.ref.repo} ${quant}`);
    return load('Models');
  }

  async function contextEdit(m) {
    const c = await T.input(term, { title: `Context for ${m.name}`, message: `Tokens it can read at once${m.ctxTrain ? ` (trained for ${m.ctxTrain})` : ''}.`, value: String(m.ctx), validate: (x) => (/^\d+$/.test(x.trim()) && Number(x) >= 512 ? null : 'A number, 512 or more') });
    if (c === null) return;
    const kv = await T.select(term, { title: 'KV cache', filter: false, initial: m.kvCache, help: 'How the context is stored on the GPU.', items: [
      { label: 'f16   most exact, most memory', value: 'f16' }, { label: 'q8_0  half the memory, nearly the same', value: 'q8_0' }, { label: 'q4_0  smallest, a bit less exact', value: 'q4_0' }] });
    if (!kv) return;
    const fa = await T.select(term, { title: 'Flash attention', filter: false, initial: m.flashAttn, items: [{ label: 'auto (llama.cpp decides)', value: 'auto' }, { label: 'on', value: 'on' }, { label: 'off', value: 'off' }] });
    if (!fa) return;
    const preview = (await act('context.get', { preview: { id: m.id, ctx: Number(c), kvCache: kv } })).models.find((x) => x.id === m.id);
    const e = preview.estimate;
    const ok = await T.confirm(term, { title: 'Save and restart?', message: `${m.name}: ctx ${c}, KV ${kv}, flash attention ${fa}\n${e.label}\nThe model server restarts; if it does not come back, the old values return.${kv !== 'f16' && fa === 'off' ? '\nA q8_0 or q4_0 cache needs flash attention.' : ''}`, default: e.fits !== 'over' });
    if (!ok) return;
    await run('Restarting with the new context', () => act('context.set', { id: m.id, ctx: Number(c), kvCache: kv, flashAttn: fa }), 'Saved. The model server restarted.');
    return load('Context');
  }

  // ---------- frame ----------
  const sections = ops.SECTIONS.map((title) => ({ id: title, title }));
  const frame = T.appFrame(term, {
    sections, initial,
    status: () => { const h = data.Home; return h ? S.muted(`${h.host || ''}  ${h.services && h.services.modelServerHealthy ? 'model server running' : 'model server stopped'}`) : ''; },
    draw: (id, W, H, focused) => { if (!(id in data) && !errors[id] && !draw[`loading_${id}`]) { draw[`loading_${id}`] = true; load(id).finally(() => { draw[`loading_${id}`] = false; }); } return draw(id, W, H, focused); },
    hints,
    onEnter: (id) => load(id),
    keys: (id, k) => {
      if (k.name === 'up' || k.name === 'down' || k.name === 'pageup' || k.name === 'pagedown' || k.name === 'home' || k.name === 'end') {
        const m = list(id); if (k.name === 'up') m.move(-1); else if (k.name === 'down') m.move(1); else if (k.name === 'home') m.jump('home'); else if (k.name === 'end') m.jump('end'); else m.page(k.name === 'pageup' ? -1 : 1, term.rows - 10);
        return true;
      }
      if (k.name === 'escape' || k.name === 'left') return false;
      const p = handle(id, k);
      return p !== undefined ? (p.catch((e) => term.toast(e.message, 'error')), true) : true;
    },
    onQuit: () => quit(),
  });
  try { await done; } finally { term.pop(frame); if (!givenTerm) term.stop(); }
}

module.exports = { start, BINDINGS };
