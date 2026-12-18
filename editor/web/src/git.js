// Git for the workbench. `makeGit(run)` turns a raw runner (run(cwd, args) -> {code, stdout, stderr}) into
// the small API the UI uses. The native adapter passes its `git_run` command (argument list, no shell);
// tests pass a runner that calls the real git binary. Paths are always given after "--".

export const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._\/-]{1,200}$/;

// `git status --porcelain=v1 -z --branch --untracked-files=all`
export function parseStatus(text) {
  const parts = String(text || '').split('\0');
  let branch = null; const files = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('## ')) {
      const h = p.slice(3);
      if (h.startsWith('No commits yet on ')) branch = h.slice('No commits yet on '.length);
      else if (h.startsWith('HEAD (no branch)')) branch = 'HEAD';
      else branch = h.split('...')[0].split(' ')[0];
      continue;
    }
    const x = p[0]; const y = p[1]; const path = p.slice(3);
    const f = { path, index: x, work: y, untracked: x === '?' && y === '?' };
    if (x === 'R' || x === 'C') { f.from = parts[i + 1]; i++; }
    f.staged = !f.untracked && x !== ' ' && x !== '?';
    f.unstaged = f.untracked || (y !== ' ' && y !== '?');
    files.push(f);
  }
  return { branch, files };
}

// One letter + class for the tree and the change list.
export function badge(f) {
  if (!f) return null;
  if (f.untracked) return { letter: 'U', cls: 'added', title: 'New file, not tracked yet' };
  const c = f.unstaged ? f.work : f.index;
  if (c === 'A') return { letter: 'A', cls: 'added', title: 'Added' };
  if (c === 'D') return { letter: 'D', cls: 'deleted', title: 'Deleted' };
  if (c === 'R') return { letter: 'R', cls: 'modified', title: 'Renamed' };
  if (c === 'U') return { letter: '!', cls: 'conflict', title: 'Conflict' };
  return { letter: 'M', cls: 'modified', title: 'Modified' };
}

const toRel = (p) => String(p).replace(/\\/g, '/');

export function makeGit(run) {
  const ok = async (cwd, args) => {
    const r = await run(cwd, args);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} failed`).trim().split('\n').slice(-3).join(' '));
    return r.stdout;
  };
  return {
    async isRepo(root) {
      try { const r = await run(root, ['rev-parse', '--is-inside-work-tree']); return r.code === 0 && r.stdout.trim() === 'true'; } catch { return false; }
    },
    async status(root) {
      return parseStatus(await ok(root, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all']));
    },
    // The committed text of a file, or null when it is new (not in HEAD) or there is no commit yet.
    async headText(root, rel) {
      const r = await run(root, ['show', `HEAD:${toRel(rel)}`]);
      return r.code === 0 ? r.stdout : null;
    },
    async stage(root, rels) { if (rels.length) await ok(root, ['add', '--', ...rels.map(toRel)]); },
    async unstage(root, rels) { if (rels.length) await ok(root, ['restore', '--staged', '--', ...rels.map(toRel)]); },
    async commit(root, message) {
      const msg = String(message || '').trim();
      if (!msg) throw new Error('Write a commit message first');
      await ok(root, ['commit', '-m', msg]);
      return (await ok(root, ['rev-parse', '--short', 'HEAD'])).trim();
    },
    async branches(root) {
      const list = (await ok(root, ['branch', '--format=%(refname:short)'])).split('\n').map((s) => s.trim()).filter(Boolean);
      let current = null;
      try { current = (await ok(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(); } catch { /* no commits yet */ }
      return { current, list };
    },
    async switchBranch(root, name) {
      if (!BRANCH_RE.test(name)) throw new Error(`"${name}" is not a valid branch name`);
      await ok(root, ['switch', name]);
    },
    async log(root, n = 20) {
      const out = await ok(root, ['log', `-n${Math.min(Math.max(1, n | 0), 200)}`, '--format=%h%x1f%an%x1f%ar%x1f%s']);
      return out.split('\n').filter(Boolean).map((l) => { const [hash, author, when, subject] = l.split('\x1f'); return { hash, author, when, subject }; });
    },
  };
}
