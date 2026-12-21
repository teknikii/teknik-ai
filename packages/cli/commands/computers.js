'use strict';
// teknik computers: Settings > Computers (docs/contracts.md sections 19, 20, 22). Every computer joined to your Core:
// its models (find on Hugging Face, add, assign to a role, swap, tune, delete), updates, the model server, start with
// the computer, logs, the doctor, speed tests, bug reports, restarts, and a code to join a new computer.
// (Teknik Core on this computer itself is `teknik core ...`.)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const A = require('../admin');
const { usage, CliError } = require('../errors');
const { modelNames } = require('../lib/model-count');

const ACTIONS = ['list', 'default', 'show', 'models', 'search', 'repo', 'add-model', 'assign', 'swap', 'tune', 'remove-model', 'job', 'update', 'rollback',
  'components', 'model-server', 'autostart', 'logs', 'doctor', 'bench', 'bugreport', 'restart', 'pair', 'files', 'cat', 'edit', 'run', 'session'];
const ROLES = ['main', 'coder', 'quick', 'fast'];
const sleep = (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });
const enc = encodeURIComponent;

// `root:path` (contracts section 34): `f1:src/app.js`, `workspace:`, or a plain path in the workspace.
function rootPath(spec, flagRoot) {
  const s = spec === undefined ? '' : String(spec);
  const m = /^([\w-]{1,40}):(.*)$/.exec(s);
  if (m) return { root: m[1], path: m[2] };
  return { root: flagRoot || 'workspace', path: s };
}

// Opens $VISUAL / $EDITOR on a temp copy (mode 0600); returns the edited text, or null when it did not finish cleanly.
function editCopy(ctx, name, text) {
  const editor = ctx.env.VISUAL || ctx.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-pc-edit-'));
  const file = path.join(dir, path.basename(name) || 'file');
  fs.writeFileSync(file, text, { mode: 0o600 });
  try {
    // EDITOR may carry its own flags ("code --wait").
    const [bin, ...flags] = String(editor).trim().split(/\s+/);
    const r = spawnSync(bin, [...flags, file], { stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.error || r.status !== 0) throw usage(`The editor (${editor}) did not finish cleanly; nothing was saved.`);
    return fs.readFileSync(file, 'utf8');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Files, git and commands on a computer (section 34). Returns the result for human() and --json.
async function filesAction(ctx, core, act, name, rest) {
  const f = ctx.flags;
  const base = `/api/computers/${enc(name)}`;
  const qs = (o) => new URLSearchParams(o).toString();
  const notSupported = (e) => {
    if (e.type === 'not_supported') return new CliError(`${name} runs an older Teknik Core (or has computer tools off). Update it with \`teknik computers update ${name}\`.`, { type: 'not_supported' });
    return e;
  };
  try {
    if (act === 'files') {
      if (rest[1] === undefined && !f.root) return { kind: 'roots', computer: name, ...(await core.get(`${base}/roots`)) };
      const { root, path: p } = rootPath(rest[1], f.root);
      if (f.git) return { kind: 'git', computer: name, root, ...(await core.get(`${base}/git?${qs({ root, path: p })}`)) };
      return { kind: 'list', computer: name, root, ...(await core.get(`${base}/files?${qs({ root, path: p })}`)) };
    }
    if (act === 'cat' || act === 'edit') {
      if (!rest[1]) throw usage(`Say which file: teknik computers ${act} ${name} <root:path>  (teknik computers files ${name} lists the roots)`);
      const { root, path: p } = rootPath(rest[1], f.root);
      const file = await core.get(`${base}/file?${qs({ root, path: p })}`);
      if (file.text === null || file.text === undefined) throw new CliError(file.binary ? `${p} is not text, so it is not shown here.` : `${p} is larger than 2 MB, so it is not shown here.`, { type: 'not_text' });
      if (act === 'cat') return { kind: 'cat', computer: name, root, ...file };
      if (!ctx.prompt.interactive && !ctx.env.VISUAL && !ctx.env.EDITOR) throw usage('edit opens $EDITOR in a terminal; there is none here.');
      const next = editCopy(ctx, p, file.text);
      if (next === file.text) return { kind: 'edit', computer: name, root, path: file.path, saved: false };
      try {
        const r = await core.request('PUT', `${base}/file`, { root, path: p, text: next, base_sha256: file.sha256 });
        return { kind: 'edit', computer: name, root, saved: true, ...r };
      } catch (e) {
        if (e.type === 'changed') throw new CliError(`${p} changed on ${name} while you edited it, so your copy was not saved. Run edit again to start from the new version.`, { type: 'changed' });
        throw e;
      }
    }
    if (act === 'run') {
      const command = (ctx.rest || []).join(' ').trim() || rest.slice(1).join(' ').trim();
      if (!command) throw usage(`Say the command after --: teknik computers run ${name} [--root r] [--cwd path] -- <command>`);
      const root = f.root || 'workspace'; const cwd = f.cwd || '';
      await A.confirm(ctx, `Run \`${command}\` on ${name} in ${root}:${cwd || '.'}?`);
      const timeout = f.timeout !== undefined ? Number(f.timeout) : 120;
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600) throw usage('--timeout is 1 to 600 seconds');
      const r = await core.post(`${base}/run`, { root, cwd, command, timeout_s: timeout, confirm: true }, { timeoutMs: (timeout + 30) * 1000 });
      if (r.timed_out) ctx.exitCode = 124; else if (r.code) ctx.exitCode = Math.min(Number(r.code) || 1, 125);
      return { kind: 'run', computer: name, root, cwd, command, ...r };
    }
  } catch (e) { throw notSupported(e); }
  throw usage('unknown action');
}

// A coding session on a computer (section 36): start one in a folder, list them, or stop one. It runs OpenCode there
// with your Core's AI and shares it live, so `teknik live watch <id>` or the app's live page steers it.
async function sessionAction(ctx, core, name, rest) {
  const f = ctx.flags;
  const base = `/api/computers/${enc(name)}/sessions`;
  if (f.list) return { kind: 'sessions', computer: name, ...(await core.get(base)) };
  if (f.stop) return { kind: 'session_stop', computer: name, id: f.stop, ...(await core.request('DELETE', `${base}/${enc(f.stop)}`)) };
  if (!rest[1]) throw usage(`Say which folder: teknik computers session ${name} <root:path>  (teknik computers files ${name} lists the roots)`);
  const { root, path: p } = rootPath(rest[1], f.root);
  await A.confirm(ctx, `Start a coding session on ${name} in ${root}:${p || '.'}? OpenCode runs there with your Core's AI, shared with this Core.`);
  const body = { root, path: p, mode: 'full', confirm: true };
  if (f.prompt) body.prompt = String(f.prompt);
  try {
    const r = await core.post(base, body, { timeoutMs: 90000 });
    return { kind: 'session', computer: name, ...r, url: `${core.base}/live/${r.live_id}` };
  } catch (e) {
    if (e.type === 'sessions_off') throw new CliError(e.message, { type: 'sessions_off' });
    throw e;
  }
}

// Follows a job on a computer until it ends (downloads, component updates, speed tests).
async function followJob(ctx, core, name, id) {
  let last = '';
  for (;;) {
    const j = await core.get(`/api/engines/${enc(name)}/jobs/${enc(id)}`);
    if (j.status !== 'running') {
      if (j.status === 'error') throw new CliError(`The job failed on ${name}: ${j.error || 'no reason given'}`, { type: 'job_failed' });
      return j;
    }
    const p = j.progress || {};
    const msg = p.total ? `${Math.round((p.done / p.total) * 100)}% of ${A.fmtBytes(p.total)}${p.bps ? `, ${A.fmtBytes(p.bps)}/s` : ''}` : 'working...';
    if (msg !== last && !ctx.json) { ctx.note(msg); last = msg; }
    await sleep(Number(ctx.env.TEKNIK_POLL_MS) || 2000, ctx.signal);
    if (ctx.signal && ctx.signal.aborted) throw new CliError(`Stopped watching. The job keeps running on ${name}: \`teknik computers job ${name} ${id}\`.`, { type: 'interrupted', exit: 130 });
  }
}

function filesHuman(r, { paint, render }) {
  const where = (p) => `${r.root}:${p || ''}`;
  switch (r.kind) {
    case 'roots': return [`Folders you may open on ${r.computer}:`, ...(r.data || []).map((x) => `  ${x.id.padEnd(10)} ${x.label}${x.write ? '' : paint.dim('  read-only')}`),
      paint.dim(`Open one: teknik computers files ${r.computer} workspace:`)].join('\n');
    case 'list': {
      if (!r.entries.length) return paint.dim(`${where(r.path)} is empty.`);
      const rows = r.entries.map((e) => [e.dir ? paint.cyan(`${e.name}/`) : e.name, e.dir ? '' : A.fmtBytes(e.size), e.mtime_ms ? A.fmtDate(new Date(e.mtime_ms).toISOString()) : '']);
      return `${paint.dim(where(r.path))}\n${render.table(rows, ['name', 'size', 'changed'], paint)}${r.truncated ? paint.dim('\nOnly the first 2000 entries are shown.') : ''}`;
    }
    case 'git': {
      const head = `On ${r.branch || '(no branch)'}${r.upstream ? ` (${r.upstream}${r.ahead || r.behind ? `, ${r.ahead} ahead, ${r.behind} behind` : ''})` : ''}`;
      if (!r.files.length) return `${head}\nNothing changed.`;
      return [head, ...r.files.map((x) => `  ${(x.index + x.work).replace(/\./g, ' ')}  ${x.path}`)].join('\n');
    }
    case 'cat': return r.text.replace(/\n$/, '');
    case 'edit': return r.saved ? `Saved ${where(r.path)} on ${r.computer}.` : 'No changes, nothing was saved.';
    case 'session': return [`Started a coding session on ${r.computer} in ${r.folder}.`,
      `Watch and steer it: teknik live watch ${r.live_id}   (in the app: ${r.url})`,
      paint.dim(`Stop it: teknik computers session ${r.computer} --stop ${r.id}`)].join('\n');
    case 'sessions': return r.data && r.data.length
      ? r.data.map((x) => `  ${x.id}  ${x.folder}  live ${x.live_id}  since ${A.fmtDate(x.started_at)}`).join('\n')
      : `No coding sessions on ${r.computer}. Start one: teknik computers session ${r.computer} <root:path>`;
    case 'session_stop': return `Stopped session ${r.id} on ${r.computer}. Its key no longer works.`;
    case 'run': {
      const end = r.timed_out ? paint.yellow('Stopped: it ran past the time limit.') : paint.dim(`exit code ${r.code}`);
      return `${(r.output || '').replace(/\n$/, '')}${r.truncated ? paint.dim('\n[output cut at 100 KB]') : ''}\n${end}`;
    }
    default: return JSON.stringify(r, null, 2);
  }
}

const computers = {
  name: 'computers',
  summary: 'Computers joined to your Core: models, updates, logs, doctor, speed, restarts',
  usage: 'teknik computers [action] [computer] ...',
  help: `
  teknik computers                      the computers joined to your Core, which one Hands-on uses by default
  teknik computers default [pc]         show or set the default computer for Hands-on (--clear: none)
  teknik computers show <pc>            its status: version, models loaded, GPU, update state
  teknik computers models <pc>          its models and which role each has
  teknik computers search <pc> <words>  find models on Hugging Face (--uncensored lists uncensored ones)
  teknik computers repo <pc> <owner/name>   the files of one repo and which fit this computer
  teknik computers add-model <pc> <owner/name> --quant Q4_K_M [--role main]   download one (or --curated id)
  teknik computers assign <pc> <model> <main|coder|quick>   give a model a role (--clear-role role to unset)
  teknik computers swap <pc> <model> <model>
  teknik computers tune <pc> <model> [--name n] [--ctx n] [--ngl n] [--auto]
  teknik computers remove-model <pc> <model> [--force]
  teknik computers job <pc> <id>        follow a download or speed test
  teknik computers update <pc> [--check] [--force]; rollback <pc>
  teknik computers components <pc> [update|rollback] [name]   llama.cpp, llama-swap, whisper.cpp, stable-diffusion.cpp
  teknik computers model-server <pc> start|stop|restart
  teknik computers autostart <pc> [on|off]
  teknik computers logs <pc> [--unit engine|swap] [--lines n]
  teknik computers doctor <pc> [--fix <check id>]
  teknik computers bench <pc> [--run]   speed results; --run measures again
  teknik computers bugreport <pc> [-o file]
  teknik computers restart <pc>         restart its model server with the current settings
  teknik computers pair [--name n]      a code to join a new computer (run its installer and type the code)
  teknik computers files <pc> [root:path]   the folders you may open there, or one folder (--git: its git status)
  teknik computers cat <pc> <root:path>     print a file
  teknik computers edit <pc> <root:path>    edit a file in $EDITOR; saved only if nobody changed it meanwhile
  teknik computers run <pc> [--root r] [--cwd path] [--timeout s] -- <command>   run a command there (asks first)
  teknik computers session <pc> <root:path> [--prompt text]   start a coding session there (OpenCode with your AI,
                                        shared live: teknik live watch <id>); --list shows them, --stop <id> ends one
Roots: workspace, then f1, f2, ... (the computer chooses them: teknik core settings folders, on that computer).
Sessions are off until that computer turns them on: teknik core settings set sessions on (on that computer).

Anything that changes a computer asks first (or --yes). Only the Core's owner can manage computers.`,
  flags: {
    uncensored: { type: 'boolean', desc: 'search: list uncensored models' },
    next: { type: 'string', value: 'cursor', desc: 'search: the next page' },
    quant: { type: 'string', value: 'name', desc: 'add-model: which quantization (e.g. Q4_K_M)' },
    file: { type: 'string', value: 'name', desc: 'add-model: one exact file instead of --quant' },
    curated: { type: 'string', value: 'id', desc: 'add-model: a model from the curated list' },
    role: { type: 'string', value: 'role', desc: 'add-model: give it this role when done' },
    'clear-role': { type: 'string', value: 'role', desc: 'assign: take this role from whatever has it' },
    name: { type: 'string', value: 'text', desc: 'tune: a display name; pair: the new computer\'s name' },
    ctx: { type: 'string', value: 'n', desc: 'tune: context size' },
    ngl: { type: 'string', value: 'n', desc: 'tune: layers on the GPU' },
    'cpu-moe': { type: 'string', value: 'n', desc: 'tune: MoE layers on the CPU' },
    'kv-q8': { type: 'string', value: 'on|off', desc: 'tune: 8-bit KV cache' },
    args: { type: 'string', value: 'text', desc: 'tune: extra sampling or speed flags' },
    auto: { type: 'boolean', desc: 'tune: let Teknik choose again' },
    force: { type: 'boolean', desc: 'remove-model: even if it has a role or is loaded; update: even if up to date' },
    check: { type: 'boolean', desc: 'update: only check' },
    unit: { type: 'string', value: 'engine|swap', desc: 'logs: which log' },
    lines: { type: 'string', value: 'n', desc: 'logs: how many lines (default 200)' },
    fix: { type: 'string', value: 'id', desc: 'doctor: fix this check' },
    run: { type: 'boolean', desc: 'bench: measure now (takes a few minutes)' },
    out: { type: 'string', short: 'o', value: 'file', desc: 'bugreport: where to save it' },
    wait: { type: 'boolean', desc: 'wait for downloads and jobs (--no-wait returns the job id)' },
    clear: { type: 'boolean', desc: 'default: no default computer (Hands-on asks when several are online)' },
    root: { type: 'string', value: 'id', desc: 'files, cat, edit, run: which folder (workspace, f1, ...)' },
    cwd: { type: 'string', value: 'path', desc: 'run: the folder to run in, inside the root' },
    timeout: { type: 'string', value: 's', desc: 'run: stop it after this many seconds (default 120, at most 600)' },
    git: { type: 'boolean', desc: 'files: the git status of that folder' },
    prompt: { type: 'string', value: 'text', desc: 'session: the first message for the new session' },
    list: { type: 'boolean', desc: 'session: the coding sessions on that computer' },
    stop: { type: 'string', value: 'id', desc: 'session: end this coding session (its key stops working)' },
    ...A.YES_FLAG,
  },
  features: ['settings.computers', 'computers.default', 'computer.files', 'computer.run', 'computer.sessions'],
  async run(ctx) {
    const { core } = A.coreFor(ctx, 'Managing computers');
    const [act, rest] = A.action(ctx, ACTIONS, 'list');
    const f = ctx.flags;
    if (act === 'list') {
      // The Hands-on side (contracts section 31): the default and whether each one offers computer tools.
      // An older Core without /api/computers lists only the engines.
      const [eng, hands] = await Promise.all([core.get('/api/engines'), core.get('/api/computers').catch(() => null)]);
      if (!hands) return eng;
      const byName = new Map((hands.data || []).map((c) => [c.name, c]));
      const data = (eng.data || []).map((e) => ({ ...e, tools: byName.has(e.name) ? byName.get(e.name).tools : null }));
      return { ...eng, data, default: hands.default || null, default_online: !!(hands.default && byName.has(hands.default) && byName.get(hands.default).online) };
    }
    if (act === 'default') {
      if (f.clear && rest[0]) throw usage('Use a name or --clear, not both.');
      if (!f.clear && !rest[0]) { const l = await core.get('/api/computers'); return { default: l.default || null, data: l.data || [] }; }
      if (rest[0] && !/^[\w.@-]{1,80}$/.test(rest[0])) throw usage('That is not a computer name. `teknik computers` lists them.');
      const r = await core.request('PUT', '/api/computers/default', { name: f.clear ? null : rest[0] });
      return { default: r.default || null, set: true };
    }
    if (act === 'pair') {
      const r = await core.post('/api/nodes/pair-codes', f.name ? { name: f.name } : {});
      return { ...r, core: r.core || core.base };
    }
    // `teknik computers run -- <pc> <command>` (how the home screen asks) is the same as `run <pc> -- <command>`.
    if (act === 'run' && !rest[0] && ctx.rest && ctx.rest.length > 1) { const pc = ctx.rest[0]; ctx.rest = ctx.rest.slice(1); return filesAction(ctx, core, act, pc, [pc]); }
    const name = rest[0];
    if (!name) throw usage(`Say which computer: teknik computers ${act} <name>. \`teknik computers\` lists them.`);
    if (['files', 'cat', 'edit', 'run'].includes(act)) return filesAction(ctx, core, act, name, rest);
    if (act === 'session') return sessionAction(ctx, core, name, rest);
    const base = `/api/engines/${enc(name)}`;
    const changeOk = (q) => A.confirm(ctx, q);
    const job = async (r) => (f.wait === false || !r || !r.job ? r : { ...r, job: { id: r.job.id, ...(await followJob(ctx, core, name, r.job.id)) } });
    switch (act) {
      case 'show': return core.get(`${base}/status`, { timeoutMs: 40000 });
      case 'models': return core.get(`${base}/models`);
      case 'search': {
        const q = new URLSearchParams();
        if (f.uncensored) q.set('uncensored', '1'); else { const words = rest.slice(1).join(' '); if (!words) throw usage('What should be searched for?'); q.set('q', words); }
        if (f.next) q.set('next', f.next);
        return core.get(`${base}/search?${q}`, { timeoutMs: 100000 });
      }
      case 'repo': { if (!rest[1]) throw usage('Say which repo, e.g. Qwen/Qwen3-8B-GGUF'); return core.get(`${base}/repo?repo=${enc(rest[1])}`, { timeoutMs: 130000 }); }
      case 'add-model': {
        const b = { confirm: true };
        if (f.curated) b.curated = f.curated;
        else { if (!rest[1]) throw usage('Say which repo (owner/name), or --curated id.'); b.repo = rest[1]; if (f.file) b.file = f.file; else if (f.quant) b.quant = f.quant; else throw usage('Pass --quant (see `teknik computers repo`) or --file.'); }
        if (f.role) { if (!ROLES.includes(f.role)) throw usage('--role is main, coder or quick'); b.role = f.role; }
        await changeOk(`Download ${b.curated || b.repo}${b.quant ? ` ${b.quant}` : ''} to ${name}?`);
        return job(await core.post(`${base}/models`, b, { timeoutMs: 120000 }));
      }
      case 'assign': {
        if (f['clear-role']) { await changeOk(`Take the ${f['clear-role']} role away on ${name}?`); return core.post(`${base}/models/assign`, { id: null, role: f['clear-role'], confirm: true }); }
        const [, id, role] = rest;
        if (!id || !role || !ROLES.includes(role)) throw usage('Use: teknik computers assign <pc> <model id> <main|coder|quick>');
        await changeOk(`Make ${id} the ${role} model on ${name}?`);
        return core.post(`${base}/models/assign`, { id, role, confirm: true }, { timeoutMs: 120000 });
      }
      case 'swap': {
        const [, a, b] = rest; if (!a || !b) throw usage('Use: teknik computers swap <pc> <model> <model>');
        await changeOk(`Swap the roles of ${a} and ${b} on ${name}?`);
        return core.post(`${base}/models/swap`, { a, b, confirm: true }, { timeoutMs: 120000 });
      }
      case 'tune': {
        const id = rest[1]; if (!id) throw usage('Use: teknik computers tune <pc> <model> [--ctx n] [--ngl n] ...');
        const tuning = {};
        if (f.auto) tuning.auto = true;
        for (const [flag, key] of [['ctx', 'ctx'], ['ngl', 'ngl'], ['cpu-moe', 'nCpuMoe']]) if (f[flag] !== undefined) { const n = Number(f[flag]); if (!Number.isInteger(n) || n < 0) throw usage(`--${flag} is a whole number`); tuning[key] = n; }
        if (f['kv-q8'] !== undefined) tuning.kvQ8 = /^(on|yes|true|1)$/i.test(f['kv-q8']);
        if (f.args !== undefined) tuning.extraArgs = f.args;
        if (!Object.keys(tuning).length && f.name === undefined) throw usage('Nothing to change: pass --ctx, --ngl, --cpu-moe, --kv-q8, --args, --auto or --name.');
        await changeOk(`Change ${id} on ${name}? Its model server restarts.`);
        return core.patch(`${base}/models/${enc(id)}`, { ...(f.name !== undefined ? { name: f.name } : {}), tuning, confirm: true }, { timeoutMs: 120000 });
      }
      case 'remove-model': {
        const id = rest[1]; if (!id) throw usage('Use: teknik computers remove-model <pc> <model>');
        await changeOk(`Delete ${id} from ${name}? The file is removed from that computer.`);
        return core.request('DELETE', `${base}/models/${enc(id)}`, { confirm: true, force: !!f.force }, { timeoutMs: 130000 });
      }
      case 'job': { if (!rest[1]) throw usage('Say which job id.'); return followJob(ctx, core, name, rest[1]); }
      case 'update': {
        if (f.check) return core.get(`${base}/update`, { timeoutMs: 100000 });
        await changeOk(`Update Teknik Core on ${name}? It restarts and goes back by itself if the new version does not start.`);
        try { return await core.post(`${base}/update`, { confirm: true, ...(f.force ? { force: true } : {}) }, { timeoutMs: 300000 }); } catch (e) {
          if (e.type === 'too_old') throw new CliError(`${e.message}\nOn that computer, run its installer once: curl -fsSL ${core.base}/install/core.sh | bash`, { type: 'too_old' });
          throw e;
        }
      }
      case 'rollback': { await changeOk(`Go back to the previous Teknik Core on ${name}?`); return core.post(`${base}/update/rollback`, { confirm: true }, { timeoutMs: 300000 }); }
      case 'components': {
        const [, verb, comp] = rest;
        if (!verb) return core.get(`${base}/update?components=1`, { timeoutMs: 100000 });
        if (verb === 'update') { await changeOk(`Update ${comp || 'all components'} on ${name}?`); return job(await core.post(`${base}/components/update`, { confirm: true, ...(comp ? { name: comp } : {}) }, { timeoutMs: 120000 })); }
        if (verb === 'rollback') { if (!comp) throw usage('Say which component to roll back.'); await changeOk(`Put back the previous ${comp} on ${name}?`); return core.post(`${base}/components/rollback`, { confirm: true, name: comp }, { timeoutMs: 300000 }); }
        throw usage('Use: teknik computers components <pc> [update [name] | rollback <name>]');
      }
      case 'model-server': {
        const what = rest[1]; if (!['start', 'stop', 'restart'].includes(what)) throw usage('Use: teknik computers model-server <pc> start|stop|restart');
        await changeOk(`${what[0].toUpperCase()}${what.slice(1)} the model server on ${name}?`);
        return core.post(`${base}/model-server`, { action: what, confirm: true }, { timeoutMs: 120000 });
      }
      case 'autostart': {
        const v = rest[1];
        if (!v) return core.get(`${base}/autostart`);
        if (!['on', 'off'].includes(v)) throw usage('Use: teknik computers autostart <pc> [on|off]');
        return core.post(`${base}/autostart`, { on: v === 'on', confirm: true });
      }
      case 'logs': {
        const q = new URLSearchParams({ unit: f.unit || 'engine', lines: f.lines || '200' });
        return core.get(`${base}/logs?${q}`, { timeoutMs: 40000 });
      }
      case 'doctor': {
        if (f.fix) { await changeOk(`Let the doctor fix "${f.fix}" on ${name}?`); return core.post(`${base}/doctor/fix`, { id: f.fix, confirm: true }, { timeoutMs: 120000 }); }
        return core.get(`${base}/doctor`, { timeoutMs: 100000 });
      }
      case 'bench': {
        if (!f.run) return core.get(`${base}/bench`);
        await changeOk(`Measure the speed on ${name}? It loads each model in turn and takes a few minutes.`);
        const r = await job(await core.post(`${base}/bench`, { confirm: true }, { timeoutMs: 120000 }));
        return f.wait === false ? r : core.get(`${base}/bench`);
      }
      case 'bugreport': {
        const r = await A.bytes(core, 'POST', `${base}/bugreport`, { body: Buffer.from('{}'), type: 'application/json', timeoutMs: 130000 });
        const m = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '');
        const file = A.writeFile(f.out || (m ? path.basename(m[1]) : `teknik-bugreport-${name}.tar.gz`), r.bytes, { mode: 0o600 });
        return { file, bytes: r.bytes.length };
      }
      case 'restart': { await changeOk(`Restart the model server on ${name}?`); return core.post(`${base}/restart`, { confirm: true }, { timeoutMs: 130000 }); }
      default: throw usage('unknown action');
    }
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    const act = ctx.args[0] || 'list';
    if (act === 'list') {
      if (!r.data.length) return 'No computer is joined to this Core. Get a code with `teknik computers pair`.';
      const rows = r.data.map((c) => [c.name, c.offline ? paint.yellow('restarting') : 'online', c.version || '-', modelNames(c).join(', ') || '-',
        c.sandbox === 'none' ? paint.yellow('none') : (c.sandbox || '-'), c.update_available ? paint.cyan(`${c.latest_version} available`) : '']);
      const warn = r.data.filter((c) => c.sandbox === 'none').map((c) => paint.yellow(`Warning: ${c.name} has no sandbox. Hands-on commands run with your full user access.`));
      const hasHands = r.data.some((c) => c.tools !== undefined);
      if (hasHands) rows.forEach((row, i) => { const c = r.data[i]; row.push(c.tools === true ? (r.default === c.name ? 'yes, default' : 'yes') : c.tools === false ? 'tools off' : '-'); });
      const head = ['computer', 'state', 'version', 'models', 'sandbox', 'update', ...(hasHands ? ['hands-on'] : [])];
      const withTools = r.data.filter((c) => c.tools === true).length;
      const def = r.default === undefined ? [] : r.default
        ? [r.default_online ? paint.dim(`Hands-on uses ${r.default} unless a chat picks another (teknik computers default).`) : paint.yellow(`Your default computer ${r.default} is offline. Hands-on chats that use it cannot run commands until it is back.`)]
        : withTools > 1 ? [paint.dim('No default computer: Hands-on asks which one to use (teknik computers default <pc>).')] : [];
      return [render.table(rows, head, paint), ...def, ...warn].join('\n');
    }
    if (act === 'default') {
      if (r.set) return r.default ? `Hands-on uses ${r.default} by default.` : 'No default computer. With more than one online, Hands-on asks which one.';
      const lines = [`Default computer for Hands-on: ${r.default || 'none'}`];
      for (const c of r.data) lines.push(`  ${c.name === r.default ? '*' : ' '} ${c.name}  ${c.online ? (c.tools ? 'online' : 'online, computer tools off') : 'offline'}`);
      return lines.join('\n');
    }
    if (r && r.kind) return filesHuman(r, ctx);
    if (act === 'pair') return `Code: ${paint.bold(r.code)} (for 10 minutes)\nOn the new computer, run the Teknik Core installer from ${r.core}/install/core.sh and type this code when it asks.`;
    if (act === 'models' && r.models) {
      const rows = r.models.map((m) => [m.id, m.name || '', (m.roles || []).join(',') || '-', m.size ? A.fmtBytes(m.size) : '-', m.fitLabel || '', m.present === false ? paint.yellow('missing') : '']);
      return `${render.table(rows, ['model', 'name', 'roles', 'size', 'fit', ''], paint)}${r.freeDisk ? paint.dim(`\nFree disk: ${A.fmtBytes(r.freeDisk)}`) : ''}`;
    }
    if (act === 'search' && r.items) {
      const rows = r.items.map((i) => { const l = i.labels || {}; return [i.id, String(i.downloads || 0), [l.vision && 'vision', l.uncensored && 'Uncensored', l.adult && '18+', l.gated && 'gated'].filter(Boolean).join(' ')]; });
      return `${render.table(rows, ['repo', 'downloads', ''], paint)}${r.next ? paint.dim(`\nMore: --next ${r.next}`) : ''}`;
    }
    if (act === 'repo' && r.quants) {
      return render.table(r.quants.map((q) => [q.quant, A.fmtBytes(q.size), q.plan ? q.plan.label || (q.plan.fits ? 'fits' : 'too big') : '', q.recommended ? paint.green('recommended') : '']), ['quant', 'size', 'fit', ''], paint);
    }
    if (act === 'logs' && (r.lines || r.text || r.log)) return Array.isArray(r.lines) ? r.lines.join('\n') : String(r.text || r.log);
    if (act === 'doctor' && r.checks) {
      const mark = (s) => (s === 'ok' ? paint.green('ok') : s === 'warn' ? paint.yellow('warn') : paint.red('fail'));
      return r.checks.map((c) => `${mark(c.status)}  ${c.title}${c.detail ? paint.dim(`  ${c.detail}`) : ''}${c.status !== 'ok' && c.autofix ? paint.dim(`\n      fix: teknik computers doctor ${ctx.args[1]} --fix ${c.id}`) : c.status !== 'ok' && c.fix ? paint.dim(`\n      ${c.fix}`) : ''}`).join('\n');
    }
    if (act === 'bench' && r.results) {
      if (!r.results.length) return 'No speed results yet. Measure with --run.';
      return render.table(r.results.map((x) => [x.role, x.model, x.tokensPerSecond ? `${Number(x.tokensPerSecond).toFixed(1)} tok/s` : '-', x.promptTokensPerSecond ? `${Number(x.promptTokensPerSecond).toFixed(0)} tok/s` : '-', x.advice || '']), ['role', 'model', 'writes', 'reads', 'advice'], paint);
    }
    if (act === 'bugreport') return `Saved ${r.file} (${A.fmtBytes(r.bytes)}). It has no keys or passwords; check it before you share it.`;
    if (act === 'update' && r.phase) return r.phase === 'up_to_date' ? `Already up to date (${r.from || r.to}).` : `Updating from ${r.from} to ${r.to}; the computer restarts. Check with \`teknik computers\`.`;
    if (act === 'autostart' && r.on !== undefined) return `Starts with the computer: ${r.on ? 'on' : 'off'}.`;
    return JSON.stringify(r, null, 2);
  },
};

module.exports = computers;
