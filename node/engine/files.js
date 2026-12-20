'use strict';
// A linked computer's folders from the app (docs/contracts.md section 34, WP-R4). Teknik Core sends
// {t:'files', id, op, args}; this module answers {t:'files_result', id, ok, result, error?, code?}.
//
// Roots: `workspace` (the node workspace, writable) always, then the folders this computer's owner listed in
// engine.json `folders:[{path, label?, write?}]` as f1, f2, ... in list order. Only this computer edits that list
// (`teknik-core settings folders add|rm|list`); nothing Core sends can add a root.
// Every path is relative to a root. It is resolved against the root's realpath, and anything whose realpath leaves
// the root (`..`, absolute paths, symlinks) is refused with code outside_root.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const LIST_CAP = 2000;
const READ_CAP = 2 * 1024 * 1024;
const WRITE_CAP = 2 * 1024 * 1024;
const HASH_CAP = 256 * 1024 * 1024; // sha256 of bigger files is not worked out (null)
const DIFF_CAP = 200 * 1024;
const RUN_OUTPUT_CAP = 100 * 1024;
const SEARCH_DEFAULT = 200;
const SEARCH_MAX = 10000;
const CODES = new Set(['outside_root', 'not_found', 'no_root', 'read_only', 'changed', 'exists', 'too_large', 'not_a_repo', 'bad_args', 'failed']);
const OPS = ['roots', 'list', 'read', 'write', 'search', 'git_status', 'git_diff', 'run'];

const fail = (code, message, extra) => Object.assign(new Error(message), { code, extra });
const inside = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const toSlash = (p) => (path.sep === '/' ? p : p.split(path.sep).join('/'));
const expandHome = (p) => (p && (p === '~' || p.startsWith('~/')) ? path.join(os.homedir(), p.slice(1)) : p);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---------- the folders list in engine.json ----------
// Normalized entries: {path (absolute), label|null, write: bool}. Bad entries are skipped.
function cleanFolders(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const f of list) {
    const p = typeof f === 'string' ? f : f && typeof f.path === 'string' ? f.path : null;
    if (!p || !p.trim()) continue;
    out.push({
      path: path.resolve(expandHome(p.trim())),
      label: f && typeof f.label === 'string' && f.label.trim() ? f.label.trim().slice(0, 60) : null,
      write: !(f && f.write === false),
    });
  }
  return out;
}

// The roots as the node announces them, with their real paths. A folder that is missing (or is not a folder) keeps
// its id but is left out, so the ids of the others do not shift.
function computeRoots(wsReal, folders) {
  const roots = [{ id: 'workspace', label: 'Workspace', write: true, real: wsReal }];
  cleanFolders(folders).forEach((f, i) => {
    let real;
    try { real = fs.realpathSync(f.path); if (!fs.statSync(real).isDirectory()) return; } catch { return; }
    roots.push({ id: `f${i + 1}`, label: f.label || path.basename(real) || real, write: f.write, real });
  });
  return roots;
}
const publicRoots = (roots) => roots.map((r) => ({ id: r.id, label: r.label, write: r.write }));

// ---------- containment ----------
function deepestExisting(p) {
  let cur = p;
  for (;;) {
    try { fs.lstatSync(cur); return cur; } catch { /* go up */ }
    const up = path.dirname(cur);
    if (up === cur) return cur;
    cur = up;
  }
}

// rel is relative to the root ('' or '.' = the root). Returns the absolute real path (or, for something that does not
// exist yet, the absolute path under a real parent inside the root).
function resolveRel(rootReal, rel, { mustExist = false } = {}) {
  if (rel === undefined || rel === null) rel = '';
  if (typeof rel !== 'string') throw fail('bad_args', 'path must be a string');
  if (rel.includes('\0')) throw fail('bad_args', 'path contains a NUL byte');
  if (rel.length > 4096) throw fail('bad_args', 'path is too long');
  if (path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[\\/]/.test(rel)) throw fail('outside_root', `paths are relative to the folder, not absolute: ${rel}`);
  const full = path.resolve(rootReal, rel || '.');
  if (!inside(full, rootReal)) throw fail('outside_root', `that is outside the folder: ${rel}`);
  let lst = null;
  try { lst = fs.lstatSync(full); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw fail('failed', e.message); }
  if (lst) {
    let real;
    try { real = fs.realpathSync(full); } catch { throw fail('outside_root', `a link that leads nowhere: ${rel}`); }
    if (!inside(real, rootReal)) throw fail('outside_root', `a link that leads outside the folder: ${rel}`);
    return real;
  }
  if (mustExist) throw fail('not_found', `no such file or folder: ${rel}`);
  const anc = deepestExisting(full);
  let ancReal;
  try { ancReal = fs.realpathSync(anc); } catch { throw fail('outside_root', `a link that leads nowhere: ${rel}`); }
  if (!inside(ancReal, rootReal)) throw fail('outside_root', `a link that leads outside the folder: ${rel}`);
  return path.join(ancReal, path.relative(anc, full));
}
const relOf = (rootReal, abs) => toSlash(path.relative(rootReal, abs));

// ---------- helpers ----------
function utf8OrNull(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return null; }
}
function fileSha(file, size) {
  if (size > HASH_CAP) return Promise.resolve(null);
  return new Promise((resolve) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', () => resolve(null));
  });
}

// git with no prompts and no locks, stdin closed. Resolves {code, stdout(Buffer), stderr}.
function git(args, cwd, { cap = 8 * 1024 * 1024, okCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args], {
        cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
      });
    } catch (e) { reject(fail('failed', `could not run git: ${e.message}`)); return; }
    const out = []; let size = 0; let truncated = false; let err = '';
    child.stdout.on('data', (d) => { if (size < cap) out.push(d.subarray(0, cap - size)); size += d.length; if (size > cap) truncated = true; });
    child.stderr.on('data', (d) => { err = (err + d.toString('utf8')).slice(-4000); });
    child.on('error', (e) => reject(fail('failed', e.code === 'ENOENT' ? 'git is not installed on this computer' : `could not run git: ${e.message}`)));
    child.on('close', (code) => {
      const r = { code, stdout: Buffer.concat(out), stderr: err, truncated };
      if (!okCodes.includes(code)) {
        if (/not a git repository/i.test(err)) reject(fail('not_a_repo', 'this folder is not in a git repository'));
        else reject(fail('failed', (err.trim().split('\n').pop() || `git exited with ${code}`).slice(0, 400)));
        return;
      }
      resolve(r);
    });
  });
}

// `git status --porcelain=v2 -b -z` -> {branch, upstream, ahead, behind, files:[{path (repo relative), index, work}]}
function parseStatusV2(buf) {
  const out = { branch: null, upstream: null, ahead: 0, behind: 0, files: [] };
  const parts = buf.toString('utf8').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (!line) continue;
    if (line.startsWith('# ')) {
      const [, key, ...rest] = line.split(' ');
      const val = rest.join(' ');
      if (key === 'branch.head') out.branch = val;
      else if (key === 'branch.upstream') out.upstream = val;
      else if (key === 'branch.ab') { const m = /^\+(\d+) -(\d+)$/.exec(val); if (m) { out.ahead = Number(m[1]); out.behind = Number(m[2]); } }
      continue;
    }
    const kind = line[0];
    if (kind === '1') { const f = line.split(' '); out.files.push({ path: f.slice(8).join(' '), index: f[1][0], work: f[1][1] }); }
    else if (kind === '2') { const f = line.split(' '); out.files.push({ path: f.slice(9).join(' '), index: f[1][0], work: f[1][1] }); i++; /* the original path follows */ }
    else if (kind === 'u') { const f = line.split(' '); out.files.push({ path: f.slice(10).join(' '), index: f[1][0], work: f[1][1] }); }
    else if (kind === '?') out.files.push({ path: line.slice(2), index: '?', work: '?' });
  }
  return out;
}

// ---------- the module ----------
// opts: {wsReal, getFolders(): folders list, sandbox(): {kind, bin}, running: Set of kill functions, enabled}
function createFiles(opts) {
  const wsReal = opts.wsReal;
  const getFolders = typeof opts.getFolders === 'function' ? opts.getFolders : () => [];
  const getSandbox = typeof opts.sandbox === 'function' ? opts.sandbox : () => ({ kind: 'none' });
  const running = opts.running || new Set();

  const roots = () => { let f = []; try { f = getFolders() || []; } catch { /* unreadable config: workspace only */ } return computeRoots(wsReal, f); };
  function rootOf(args) {
    const id = args && args.root;
    if (typeof id !== 'string' || !id) throw fail('bad_args', 'root is required');
    const r = roots().find((x) => x.id === id);
    if (!r) throw fail('no_root', `this computer has no folder "${id}"`);
    return r;
  }

  async function list(args) {
    const r = rootOf(args);
    const dir = resolveRel(r.real, args.path, { mustExist: true });
    if (!fs.statSync(dir).isDirectory()) throw fail('bad_args', 'that is a file, not a folder');
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { throw fail('failed', e.message); }
    const rows = ents.map((e) => {
      const fp = path.join(dir, e.name);
      let st = null; try { st = fs.statSync(fp); } catch { try { st = fs.lstatSync(fp); } catch { /* gone */ } }
      return { name: e.name, dir: !!(st && st.isDirectory()), size: st && !st.isDirectory() ? st.size : 0, mtime_ms: st ? Math.round(st.mtimeMs) : null };
    });
    rows.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
    return { path: relOf(r.real, dir), entries: rows.slice(0, LIST_CAP), truncated: rows.length > LIST_CAP };
  }

  async function read(args) {
    const r = rootOf(args);
    const file = resolveRel(r.real, args.path, { mustExist: true });
    const st = fs.statSync(file);
    if (st.isDirectory()) throw fail('bad_args', 'that is a folder, not a file');
    if (!st.isFile()) throw fail('bad_args', 'that is not a regular file');
    const base = { path: relOf(r.real, file), size: st.size, mtime_ms: Math.round(st.mtimeMs) };
    if (st.size > READ_CAP) return { ...base, text: null, binary: false, sha256: await fileSha(file, st.size) };
    const buf = fs.readFileSync(file);
    const sha = sha256(buf);
    if (buf.subarray(0, 8000).includes(0)) return { ...base, text: null, binary: true, sha256: sha };
    const text = utf8OrNull(buf);
    return { ...base, text, binary: text === null, sha256: sha };
  }

  async function write(args) {
    const r = rootOf(args);
    if (!r.write) throw fail('read_only', `${r.label} is read-only on this computer`);
    if (typeof args.text !== 'string') throw fail('bad_args', 'text must be a string');
    const bytes = Buffer.from(args.text, 'utf8');
    if (bytes.length > WRITE_CAP) throw fail('too_large', `the file is larger than ${WRITE_CAP / 1024 / 1024} MB`);
    if (!args.path || args.path === '.') throw fail('bad_args', 'say which file to write');
    const file = resolveRel(r.real, args.path);
    let st = null; try { st = fs.statSync(file); } catch { /* new file */ }
    if (st && st.isDirectory()) throw fail('bad_args', 'that is a folder, not a file');
    if (st && !st.isFile()) throw fail('bad_args', 'that is not a regular file');
    if (st && args.create) throw fail('exists', `${args.path} already exists`);
    if (args.base_sha256 !== undefined && args.base_sha256 !== null) {
      const now = st ? await fileSha(file, st.size) : null;
      if (now !== String(args.base_sha256)) throw fail('changed', st ? 'the file changed on the computer since you opened it' : 'the file was deleted on the computer since you opened it', { sha256: now });
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Nothing may have swapped a folder for a link while the parents were made.
    if (!inside(fs.realpathSync(path.dirname(file)), r.real)) throw fail('outside_root', 'that is outside the folder');
    fs.writeFileSync(file, bytes);
    const after = fs.statSync(file);
    return { path: relOf(r.real, file), size: after.size, mtime_ms: Math.round(after.mtimeMs), sha256: sha256(bytes) };
  }

  async function search(args) {
    const r = rootOf(args);
    const query = typeof args.query === 'string' ? args.query : '';
    if (query.length > 1000) throw fail('bad_args', 'the search text is too long');
    const where = resolveRel(r.real, args.path, { mustExist: true });
    const max = Math.min(Math.max(Number(args.max) || SEARCH_DEFAULT, 1), SEARCH_MAX);
    const hits = await require('./search').search(where, query, !!args.case_sensitive, max);
    return hits.map((h) => ({ ...h, path: relOf(r.real, path.resolve(h.path)) }));
  }

  // The scope folder inside the root and the repo around it: paths come back relative to the root, only below `dir`.
  async function repoOf(args) {
    const r = rootOf(args);
    const dir = resolveRel(r.real, args.path, { mustExist: true });
    if (!fs.statSync(dir).isDirectory()) throw fail('bad_args', 'that is a file, not a folder');
    const top = (await git(['rev-parse', '--show-toplevel'], dir)).stdout.toString('utf8').trim();
    let topReal = top; try { topReal = fs.realpathSync(top); } catch { /* as given */ }
    return { r, dir, topReal };
  }

  async function gitStatus(args) {
    const { r, dir, topReal } = await repoOf(args);
    const res = await git(['status', '--porcelain=v2', '-b', '-z', '--', '.'], dir);
    const st = parseStatusV2(res.stdout);
    st.files = st.files
      .map((f) => ({ ...f, path: relOf(r.real, path.join(topReal, f.path)) }))
      .filter((f) => f.path && !f.path.startsWith('..'));
    return st;
  }

  async function gitDiff(args) {
    const { r, dir } = await repoOf(args);
    if (typeof args.file !== 'string' || !args.file) throw fail('bad_args', 'say which file');
    const file = resolveRel(r.real, args.file);
    const cap = { cap: DIFF_CAP };
    let res = await git(['diff', '--no-color', '--no-ext-diff', ...(args.staged ? ['--cached'] : []), '--', file], dir, cap);
    if (!res.stdout.length && !args.staged && fs.existsSync(file)) {
      // An untracked file has no diff: show it as all new.
      const tracked = await git(['ls-files', '--error-unmatch', '--', file], dir, { okCodes: [0, 1] });
      if (tracked.code !== 0) res = await git(['diff', '--no-color', '--no-ext-diff', '--no-index', '--', os.devNull, file], dir, { ...cap, okCodes: [0, 1] });
    }
    return { text: res.stdout.toString('utf8'), truncated: !!res.truncated };
  }

  function run(args) {
    const r = rootOf(args);
    if (typeof args.command !== 'string' || !args.command.trim()) throw fail('bad_args', 'command is required');
    if (args.command.length > 20000) throw fail('bad_args', 'the command is too long');
    const sandbox = getSandbox() || { kind: 'none' };
    if (sandbox.kind === 'broken') throw fail('failed', 'the sandbox is not working on this computer, so commands are turned off');
    // A read-only folder stays read-only only inside the sandbox; without one a command could change it.
    if (!r.write && sandbox.kind !== 'bwrap') throw fail('read_only', `${r.label} is read-only and this computer has no sandbox, so commands do not run in it`);
    const cwd = resolveRel(r.real, args.cwd, { mustExist: true });
    if (!fs.statSync(cwd).isDirectory()) throw fail('bad_args', 'cwd must be a folder');
    const timeout = Math.min(Math.max(Math.round(Number(args.timeout_s)) || 120, 1), 600);
    let cmd; let argv;
    if (sandbox.kind === 'bwrap') {
      // Whole filesystem read-only, this folder read-write (or read-only), private /tmp, own PID namespace.
      cmd = sandbox.bin;
      argv = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
        r.write ? '--bind' : '--ro-bind', r.real, r.real, '--chdir', cwd,
        '--unshare-pid', '--die-with-parent', '--new-session', '--setenv', 'TEKNIK_SANDBOX', 'bwrap', 'bash', '-lc', args.command];
    } else { cmd = 'bash'; argv = ['-lc', args.command]; }
    return new Promise((resolve, reject) => {
      let child;
      try { child = spawn(cmd, argv, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TEKNIK_WORKSPACE: wsReal } }); }
      catch (e) { reject(fail('failed', e.message)); return; }
      const chunks = []; let kept = 0; let size = 0; let timedOut = false;
      const take = (d) => { size += d.length; if (kept < RUN_OUTPUT_CAP) { const part = d.subarray(0, RUN_OUTPUT_CAP - kept); chunks.push(part); kept += part.length; } };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } };
      const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeout * 1000);
      running.add(killGroup);
      child.on('error', (e) => { clearTimeout(timer); running.delete(killGroup); reject(fail('failed', e.message)); });
      child.on('close', (code) => {
        clearTimeout(timer); running.delete(killGroup);
        resolve({ code: timedOut ? null : code, output: Buffer.concat(chunks).toString('utf8'), truncated: size > RUN_OUTPUT_CAP, timed_out: timedOut });
      });
    });
  }

  async function handle(op, args) {
    args = args && typeof args === 'object' ? args : {};
    switch (op) {
      case 'roots': return publicRoots(roots());
      case 'list': return list(args);
      case 'read': return read(args);
      case 'write': return write(args);
      case 'search': return search(args);
      case 'git_status': return gitStatus(args);
      case 'git_diff': return gitDiff(args);
      case 'run': return run(args);
      default: throw fail('bad_args', `unknown files op: ${op}`);
    }
  }

  // One frame in, one frame out (send gets the files_result).
  async function onFrame(msg, send) {
    try {
      const result = await handle(String(msg.op || ''), msg.args);
      send({ t: 'files_result', id: msg.id, ok: true, result });
    } catch (e) {
      const code = CODES.has(e.code) ? e.code : e.code === 'ENOENT' ? 'not_found' : 'failed';
      send({ t: 'files_result', id: msg.id, ok: false, result: e.extra || null, error: e.message, code });
    }
  }

  return { roots: () => publicRoots(roots()), handle, onFrame };
}

// ---------- editing the list (this computer only) ----------
function foldersList(readConfig) { return cleanFolders((readConfig() || {}).folders); }
function foldersAdd(readConfig, writeConfig, p, { label, readOnly } = {}) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('say which folder: folders add <path>');
  const abs = path.resolve(expandHome(p.trim()));
  let st; try { st = fs.statSync(abs); } catch { throw new Error(`${abs} does not exist`); }
  if (!st.isDirectory()) throw new Error(`${abs} is not a folder`);
  if (abs === path.parse(abs).root) throw new Error('the whole disk cannot be shared; pick a folder');
  if (abs === os.homedir()) throw new Error('your whole home folder cannot be shared; pick a folder inside it');
  const cur = foldersList(readConfig);
  const entry = { path: abs, ...(label ? { label: String(label).trim().slice(0, 60) } : {}), write: !readOnly };
  const i = cur.findIndex((f) => f.path === abs);
  // Changing a folder keeps its place (and so its id); a new one goes last.
  const next = i >= 0 ? cur.map((f, j) => (j === i ? entry : f)) : [...cur, entry];
  writeConfig({ folders: next.map((f) => ({ path: f.path, ...(f.label ? { label: f.label } : {}), write: f.write })) });
  return { folders: foldersList(readConfig), added: abs, write: !readOnly };
}
function foldersRemove(readConfig, writeConfig, p) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('say which folder: folders rm <path>');
  const abs = path.resolve(expandHome(p.trim()));
  const cur = foldersList(readConfig);
  if (!cur.some((f) => f.path === abs)) throw new Error(`${abs} is not in the list (teknik-core settings folders list)`);
  writeConfig({ folders: cur.filter((f) => f.path !== abs).map((f) => ({ path: f.path, ...(f.label ? { label: f.label } : {}), write: f.write })) });
  return { folders: foldersList(readConfig), removed: abs };
}

module.exports = {
  createFiles, computeRoots, cleanFolders, resolveRel, parseStatusV2, foldersList, foldersAdd, foldersRemove,
  OPS, LIST_CAP, READ_CAP, WRITE_CAP, DIFF_CAP, RUN_OUTPUT_CAP,
};
