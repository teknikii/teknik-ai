// Git for the workbench. `makeGit(run)` turns a raw runner (run(cwd, args) -> {code, stdout, stderr}) into
// the small API the UI uses. The native adapter passes its `git_run` command (argument list, no shell);
// tests pass a runner that calls the real git binary. Paths are always given after "--".

export const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._\/-]{1,200}$/;
// A commit id as the History view passes it to "Check out" (git switch --detach <hash>).
export const HASH_RE = /^[0-9a-f]{7,40}$/;
// History: how many commits the graph reads at most, and how many per page.
export const GRAPH_MAX = 2000;
export const GRAPH_PAGE = 400;
// The colour slots the graph cycles through (styles.css --lane-0 to --lane-5, light and dark).
export const LANE_COLORS = 6;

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

/* ---------- History: the graph log ---------- */

// `git log --decorate=full --format=%D`: "HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1".
// Short names also parse (a ref without refs/ is a local branch), for adapters that cannot ask for full names.
export function parseRefs(text) {
  const out = [];
  for (let part of String(text || '').split(', ')) {
    part = part.trim(); if (!part) continue;
    let head = false;
    if (part === 'HEAD') { out.push({ name: 'HEAD', kind: 'head', head: true }); continue; }
    if (part.startsWith('HEAD -> ')) { head = true; part = part.slice(8); }
    if (part.startsWith('tag: ')) { out.push({ name: part.slice(5).replace(/^refs\/tags\//, ''), kind: 'tag' }); continue; }
    if (part.startsWith('refs/heads/')) out.push({ name: part.slice(11), kind: 'branch', head });
    else if (part.startsWith('refs/remotes/')) { const name = part.slice(13); if (!/\/HEAD$/.test(name)) out.push({ name, kind: 'remote' }); }
    else if (part.startsWith('refs/tags/')) out.push({ name: part.slice(10), kind: 'tag' });
    else if (part.startsWith('refs/')) continue; // stash, notes and the like
    else out.push({ name: part, kind: 'branch', head });
  }
  // HEAD's branch first, then branches, remotes, tags.
  const rank = (r) => (r.head ? 0 : r.kind === 'head' ? 0 : r.kind === 'branch' ? 1 : r.kind === 'remote' ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}

export const GRAPH_FORMAT = '%H%x1f%P%x1f%D%x1f%an%x1f%at%x1f%s%x1e';
// One record per commit (RS-terminated, US-separated): hash, parents, refs, author, unix time, subject.
export function parseGraphLog(text) {
  const out = [];
  for (let rec of String(text || '').split('\x1e')) {
    rec = rec.replace(/^[\r\n]+/, '');
    if (!rec) continue;
    const [hash, parents = '', refs = '', author = '', at = '', ...rest] = rec.split('\x1f');
    if (!/^[0-9a-f]{7,64}$/.test(hash)) continue;
    out.push({ hash, parents: parents.split(' ').filter(Boolean), refs: parseRefs(refs), author, at: Number(at) || 0, subject: rest.join('\x1f').replace(/[\r\n]+$/, '') });
  }
  return out;
}

// `git show --numstat --format=`: "12\t3\tpath" lines ("-" for binary files).
export function parseNumstat(text) {
  const files = []; let add = 0; let del = 0;
  for (const line of String(text || '').split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line.replace(/\r$/, ''));
    if (!m) continue;
    const a = m[1] === '-' ? 0 : Number(m[1]); const d = m[2] === '-' ? 0 : Number(m[2]);
    files.push({ path: m[3], add: a, del: d, binary: m[1] === '-' });
    add += a; del += d;
  }
  return { files, add, del };
}

// Lanes for the graph. Commits come newest first in topological order (children before parents). Each lane waits
// for one commit; a commit takes the leftmost lane waiting for it (others waiting for it join it there: a fork), its
// first parent goes on in the same lane (or joins a lane to the left already waiting for it) and every other parent
// gets its own lane unless one already waits for it (a merge). A lane keeps its colour
// from the commit that opened it to the end, so a branch reads as one colour; new lanes take the next colour.
// Each row: { hash, lane, color, width, segs: [[fromLane, fromY, toLane, toY, color]] } with y 0 top, 1 middle,
// 2 bottom of the row. `prev` (a result's state) continues a layout with the next page; nothing is changed in place.
export function layout(commits, prev) {
  const st = prev ? { lanes: prev.lanes.slice(), colors: prev.colors.slice(), next: prev.next } : { lanes: [], colors: [], next: 0 };
  const { lanes, colors } = st;
  const free = () => { const i = lanes.indexOf(null); return i < 0 ? lanes.length : i; };
  const open = (i, hash) => { lanes[i] = hash; colors[i] = st.next++ % LANE_COLORS; };
  const rows = [];
  for (const c of commits) {
    const before = lanes.map((h, i) => (h === null ? null : { h, color: colors[i] }));
    const segs = [];
    let lane = lanes.indexOf(c.hash);
    if (lane < 0) { lane = free(); open(lane, c.hash); }
    const color = colors[lane];
    // Top half: every lane that was open comes down; those waiting for this commit bend into it.
    before.forEach((b, i) => { if (b) segs.push(b.h === c.hash ? [i, 0, lane, 1, b.color] : [i, 0, i, 1, b.color]); });
    for (let i = 0; i < lanes.length; i++) if (i !== lane && lanes[i] === c.hash) lanes[i] = null; // joined here
    // Bottom half: the parents.
    const parents = c.parents || [];
    if (!parents.length) lanes[lane] = null;
    parents.forEach((p, k) => {
      const at = lanes.indexOf(p);
      if (k === 0) {
        // Already awaited in a lane to the left: join it now. To the right: stay, and that lane bends in later.
        if (at >= 0 && at < lane) { lanes[lane] = null; segs.push([lane, 1, at, 2, colors[at]]); } else { lanes[lane] = p; segs.push([lane, 1, lane, 2, color]); }
      } else if (at >= 0) segs.push([lane, 1, at, 2, colors[at]]);
      else { const j = free(); open(j, p); segs.push([lane, 1, j, 2, colors[j]]); }
    });
    // Lanes that pass by this row go on to the bottom.
    lanes.forEach((h, i) => { if (h !== null && before[i] && before[i].h === h && i !== lane) segs.push([i, 1, i, 2, colors[i]]); });
    while (lanes.length && lanes[lanes.length - 1] === null) { lanes.pop(); colors.pop(); }
    let width = lane + 1;
    for (const s of segs) width = Math.max(width, s[0] + 1, s[2] + 1);
    rows.push({ hash: c.hash, lane, color, width, segs });
  }
  return { rows, state: { lanes: lanes.slice(), colors: colors.slice(), next: st.next } };
}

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
    // The History graph: every branch (or only HEAD's history), newest first in topological order, a page at a time.
    async graph(root, { skip = 0, max = GRAPH_PAGE, all = true } = {}) {
      const n = Math.min(Math.max(1, max | 0), GRAPH_MAX); const from = Math.min(Math.max(0, skip | 0), GRAPH_MAX);
      const r = await run(root, ['log', ...(all ? ['--all'] : []), '--topo-order', '--decorate=full', `-n${n}`, ...(from ? [`--skip=${from}`] : []), `--format=${GRAPH_FORMAT}`]);
      if (r.code !== 0) {
        if (/does not have any commits|bad default revision|unknown revision/i.test(r.stderr || '')) return [];
        throw new Error((r.stderr || r.stdout || 'git log failed').trim().split('\n').slice(-3).join(' '));
      }
      return parseGraphLog(r.stdout);
    },
    // The commits (among every branch) that touched a file whose path contains `query`, for the History search.
    async filesMatch(root, query, { all = true } = {}) {
      const q = String(query || '').replace(/[*?[\]\\:!^]/g, '').trim().slice(0, 200);
      if (!q) return new Set();
      const out = await ok(root, ['log', ...(all ? ['--all'] : []), `-n${GRAPH_MAX}`, '--format=%H', '--', `:(icase)*${q}*`]);
      return new Set(out.split('\n').map((s) => s.trim()).filter(Boolean));
    },
    // The files a commit changed, with lines added and removed (a merge: against its first parent).
    async commitFiles(root, hash) {
      if (!HASH_RE.test(hash)) throw new Error('Not a commit id');
      let r = await run(root, ['show', '--numstat', '--no-renames', '--format=', '--diff-merges=first-parent', hash]);
      if (r.code !== 0) r = await run(root, ['show', '--numstat', '--no-renames', '--format=', hash]); // git before 2.31
      if (r.code !== 0) throw new Error((r.stderr || 'git show failed').trim().split('\n').slice(-2).join(' '));
      return parseNumstat(r.stdout);
    },
    // The commit's changes as a patch (cut at `limit` characters).
    async commitPatch(root, hash, limit = 400000) {
      if (!HASH_RE.test(hash)) throw new Error('Not a commit id');
      let r = await run(root, ['show', '--patch', '--no-color', '--format=', '--diff-merges=first-parent', hash]);
      if (r.code !== 0) r = await run(root, ['show', '--patch', '--no-color', '--format=', hash]);
      if (r.code !== 0) throw new Error((r.stderr || 'git show failed').trim().split('\n').slice(-2).join(' '));
      return r.stdout.length > limit ? `${r.stdout.slice(0, limit)}\n... (cut: the rest is too long to show here)\n` : r.stdout;
    },
    // Check out a branch (git switch <name>) or a commit (git switch --detach <hash>).
    async checkout(root, target) {
      const t = String(target || '');
      if (HASH_RE.test(t)) await ok(root, ['switch', '--detach', t]);
      else if (BRANCH_RE.test(t)) await ok(root, ['switch', t]);
      else throw new Error(`"${t}" is not a branch or a commit`);
    },
    async log(root, n = 20) {
      const out = await ok(root, ['log', `-n${Math.min(Math.max(1, n | 0), 200)}`, '--format=%h%x1f%an%x1f%ar%x1f%s']);
      return out.split('\n').filter(Boolean).map((l) => { const [hash, author, when, subject] = l.split('\x1f'); return { hash, author, when, subject }; });
    },
  };
}
