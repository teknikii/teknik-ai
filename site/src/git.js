'use strict';
// Read-only access to local bare mirrors through the git CLI.
// Safety rules: execFile only (never a shell), every ref is resolved to a full commit SHA first
// (refs are validated and passed after --end-of-options), and every later command uses
// "<sha>:<path>" object names, so user input can never be read as an option.
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
};
const MAX_BLOB = 1024 * 1024; // 1 MB shown inline
const MAX_DIFF = 2 * 1024 * 1024;

class GitError extends Error {
  constructor(message, status = 404) { super(message); this.status = status; }
}

function run(repoDir, args, { maxBuffer = 8 * 1024 * 1024, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['--git-dir', repoDir, '-c', 'core.quotePath=false', ...args],
      { env: GIT_ENV, maxBuffer, encoding, timeout: 15000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new GitError('output too large', 413));
          return reject(new GitError(String(stderr || err.message).trim().split('\n')[0] || 'git failed'));
        }
        resolve(stdout);
      });
  });
}

// ---------- validation ----------
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/;
function validRef(ref) {
  return typeof ref === 'string' && REF_RE.test(ref) && !ref.includes('..') && !ref.includes('//')
    && !ref.endsWith('/') && !ref.endsWith('.lock') && !ref.endsWith('.') && !/@\{/.test(ref);
}

// Returns a clean relative path ('' for root) or throws.
function cleanPath(p) {
  if (p == null || p === '') return '';
  if (typeof p !== 'string' || p.length > 1000) throw new GitError('bad path', 400);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\]/.test(p)) throw new GitError('bad path', 400);
  const parts = p.split('/').filter((s) => s !== '');
  for (const s of parts) if (s === '.' || s === '..') throw new GitError('bad path', 400);
  return parts.join('/');
}

const SHA_RE = /^[0-9a-f]{40}$/;
// Pathspecs are literal (":(literal)") so names with * ? [ or a leading ":" are never treated as magic.
const literal = (p) => `:(literal)${p}`;
const pathList = (p) => (Array.isArray(p) ? p : p ? [p] : []).map((x) => cleanPath(x)).filter(Boolean);

// ---------- repo handle ----------
class Repo {
  constructor(name, dir, meta = {}) { this.name = name; this.dir = dir; this.meta = meta; this.cache = new Map(); }

  _cache(key, fn) {
    if (this.cache.has(key)) return this.cache.get(key);
    const p = fn().catch((e) => { this.cache.delete(key); throw e; });
    this.cache.set(key, p);
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value);
    return p;
  }

  async defaultBranch() {
    try { return (await run(this.dir, ['symbolic-ref', '--short', 'HEAD'])).trim(); } catch { return 'main'; }
  }

  async refs() {
    const out = await run(this.dir, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%09%(objectname)', 'refs/heads', 'refs/tags']);
    const branches = []; const tags = [];
    for (const line of out.split('\n').filter(Boolean)) {
      const [full, sha] = line.split('\t');
      if (full.startsWith('refs/heads/')) branches.push({ name: full.slice(11), sha });
      else tags.push({ name: full.slice(10), sha });
    }
    return { branches, tags };
  }

  // ref (branch, tag or sha) -> full commit sha. Branch lookups are not cached (they move).
  async resolve(ref) {
    if (SHA_RE.test(ref)) {
      return this._cache(`c:${ref}`, async () => {
        const t = (await run(this.dir, ['cat-file', '-t', ref])).trim();
        if (t !== 'commit') throw new GitError('not a commit');
        return ref;
      });
    }
    if (!validRef(ref)) throw new GitError('bad ref', 400);
    const out = await run(this.dir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).catch(() => '');
    const sha = out.trim();
    if (!SHA_RE.test(sha)) throw new GitError(`no branch, tag or commit named ${ref}`);
    return sha;
  }

  async objectType(sha, p) {
    if (!p) return 'tree';
    return this._cache(`t:${sha}:${p}`, async () => {
      try { return (await run(this.dir, ['cat-file', '-t', `${sha}:${p}`])).trim(); } catch { throw new GitError('no such file or folder'); }
    });
  }

  async tree(sha, p) {
    return this._cache(`tree:${sha}:${p}`, async () => {
      const obj = p ? `${sha}:${p}` : `${sha}^{tree}`;
      const out = await run(this.dir, ['ls-tree', '-l', '-z', obj]);
      const entries = out.split('\0').filter(Boolean).map((line) => {
        const tab = line.indexOf('\t');
        const [mode, type, oid, size] = line.slice(0, tab).split(/\s+/);
        return { mode, type, oid, size: size === '-' ? null : Number(size), name: line.slice(tab + 1) };
      });
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'tree' ? -1 : 1));
      return entries;
    });
  }

  async blobInfo(sha, p) {
    return this._cache(`bi:${sha}:${p}`, async () => {
      const size = Number((await run(this.dir, ['cat-file', '-s', `${sha}:${p}`])).trim());
      return { size };
    });
  }

  // Returns {size, binary, tooBig, text}
  async blob(sha, p) {
    const { size } = await this.blobInfo(sha, p);
    if (size > MAX_BLOB) return { size, tooBig: true, binary: false, text: null };
    return this._cache(`b:${sha}:${p}`, async () => {
      const buf = await run(this.dir, ['cat-file', 'blob', `${sha}:${p}`], { encoding: 'buffer', maxBuffer: MAX_BLOB + 1024 });
      const binary = isBinary(buf);
      return { size, tooBig: false, binary, text: binary ? null : buf.toString('utf8'), buffer: buf };
    });
  }

  // Raw stream for the raw/download route.
  rawStream(sha, p) {
    return spawn('git', ['--git-dir', this.dir, 'cat-file', 'blob', `${sha}:${p}`], { env: GIT_ENV, windowsHide: true });
  }

  // `paths` (optional): only these repo paths go into the ZIP (git archive pathspecs, after the commit).
  archiveStream(sha, prefix, paths = []) {
    const args = ['--git-dir', this.dir, 'archive', '--format=zip', `--prefix=${prefix}/`, sha];
    if (paths.length) args.push('--', ...paths.map(literal));
    return spawn('git', args, { env: GIT_ENV, windowsHide: true });
  }

  // `p` may be one path or a list of paths (a project's roots); always passed after "--" as literal pathspecs.
  async lastCommit(sha, p) {
    const ps = pathList(p);
    return this._cache(`lc:${sha}:${ps.join('\0')}`, async () => {
      const args = ['log', '-1', `--format=${LOG_FMT}`, sha];
      if (ps.length) args.push('--', ...ps.map(literal));
      return parseLog(await run(this.dir, args))[0] || null;
    });
  }

  async commits(sha, { skip = 0, limit = 30, p = '' } = {}) {
    const ps = pathList(p);
    return this._cache(`log:${sha}:${skip}:${limit}:${ps.join('\0')}`, async () => {
      const args = ['log', `--format=${LOG_FMT}`, `--skip=${skip}`, `-n`, String(limit + 1), sha];
      if (ps.length) args.push('--', ...ps.map(literal));
      const list = parseLog(await run(this.dir, args));
      return { commits: list.slice(0, limit), more: list.length > limit };
    });
  }

  async countCommits(sha, paths = []) {
    const ps = pathList(paths);
    return this._cache(`cnt:${sha}:${ps.join('\0')}`, async () => {
      const args = ['rev-list', '--count', sha];
      if (ps.length) args.push('--', ...ps.map(literal));
      return Number((await run(this.dir, args)).trim());
    });
  }

  // Version tags (v1.2.3), newest first, each with the commit it points at (annotated tags are peeled).
  async versionTags() {
    // not cached: tags change when the mirror syncs, and for-each-ref is cheap
    const out = await run(this.dir, ['for-each-ref', 'refs/tags', '--sort=-creatordate', '--format=%(refname:short)%09%(objectname)%09%(*objectname)%09%(creatordate:unix)']);
    return out.split('\n').filter(Boolean).map((l) => { const [name, obj, peeled, at] = l.split('\t'); return { name, sha: peeled || obj, date: new Date(Number(at) * 1000) }; })
      .filter((t) => /^v\d+(\.\d+)*(-[\w.]+)?$/.test(t.name) && SHA_RE.test(t.sha));
  }

  // Commits reachable from `to` but not from `from` (both full SHAs), newest first, capped.
  async range(from, to, limit = 300) {
    if (!SHA_RE.test(to) || (from && !SHA_RE.test(from))) throw new GitError('bad range', 400);
    return this._cache(`range:${from}:${to}:${limit}`, async () => {
      const args = ['log', `--format=${LOG_FMT}`, '-n', String(limit + 1), '--end-of-options', from ? `${from}..${to}` : to];
      const list = parseLog(await run(this.dir, args));
      return { commits: list.slice(0, limit), more: list.length > limit };
    });
  }

  // Full commit with parsed diff.
  async commit(sha) {
    return this._cache(`show:${sha}`, async () => {
      const meta = parseLog(await run(this.dir, ['show', '-s', `--format=${LOG_FMT}`, sha]))[0];
      let patch;
      try {
        patch = await run(this.dir, ['show', '--format=', '--patch', '--no-color', '--find-renames', '--no-ext-diff', sha], { maxBuffer: MAX_DIFF });
      } catch (e) {
        if (e.status === 413) return { ...meta, files: [], tooBig: true };
        throw e;
      }
      return { ...meta, files: parseDiff(patch), tooBig: false };
    });
  }
}

const LOG_FMT = '%H%x1f%P%x1f%an%x1f%at%x1f%s%x1f%b%x1e';
function parseLog(out) {
  return out.split('\x1e').map((s) => s.replace(/^\n/, '')).filter(Boolean).map((rec) => {
    const [sha, parents, author, at, subject, body] = rec.split('\x1f');
    return { sha, short: sha.slice(0, 7), parents: parents ? parents.split(' ') : [], author, date: new Date(Number(at) * 1000), subject, body: (body || '').trim() };
  });
}

function parseDiff(patch) {
  const files = [];
  let cur = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      cur = { from: null, to: null, status: 'modified', binary: false, hunks: [], add: 0, del: 0 };
      const m = line.match(/^diff --git a\/(.*) b\/(.*)$/);
      if (m) { cur.from = m[1]; cur.to = m[2]; }
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('new file mode')) cur.status = 'added';
    else if (line.startsWith('deleted file mode')) cur.status = 'deleted';
    else if (line.startsWith('rename from ')) { cur.status = 'renamed'; cur.from = line.slice(12); }
    else if (line.startsWith('rename to ')) cur.to = line.slice(10);
    else if (line.startsWith('Binary files')) cur.binary = true;
    else if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('index ') || line.startsWith('similarity index') || line.startsWith('old mode') || line.startsWith('new mode')) continue;
    else if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
      cur.hunks.push({ header: line, oldStart: m ? Number(m[1]) : 0, newStart: m ? Number(m[2]) : 0, lines: [] });
    } else if (cur.hunks.length) {
      const h = cur.hunks[cur.hunks.length - 1];
      if (line.startsWith('+')) { h.lines.push({ t: 'add', s: line.slice(1) }); cur.add++; }
      else if (line.startsWith('-')) { h.lines.push({ t: 'del', s: line.slice(1) }); cur.del++; }
      else if (line.startsWith(' ')) h.lines.push({ t: 'ctx', s: line.slice(1) });
      else if (line.startsWith('\\')) h.lines.push({ t: 'meta', s: line });
    }
  }
  return files;
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

// ---------- registry ----------
function loadRepos(configFile, reposDir) {
  const list = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const repos = new Map();
  for (const r of list) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(r.name) || r.visible === false) continue;
    const dir = path.join(reposDir, `${r.name}.git`);
    if (!fs.existsSync(dir)) continue;
    repos.set(r.name, new Repo(r.name, dir, r));
  }
  return repos;
}

module.exports = { Repo, loadRepos, validRef, cleanPath, parseDiff, GitError, MAX_BLOB };
