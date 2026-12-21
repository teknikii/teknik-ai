// In-browser adapter with the SAME interface as adapter-tauri.js: an in-memory demo project, a fake terminal
// and no language servers. Used when the UI runs in a plain browser (tests, demos).
const DEMO = {
  'README.md': '# demo\n\nA small project to try Teknik Code.\n',
  'package.json': '{\n  "name": "demo",\n  "version": "1.0.0",\n  "type": "module",\n  "scripts": { "test": "node --test" }\n}\n',
  'src/server.js': "import http from 'node:http';\n\nconst port = Number(process.env.PORT || 3000);\n\nfunction handle(req, res) {\n  if (req.url === '/health') {\n    res.writeHead(200, { 'content-type': 'application/json' });\n    return res.end(JSON.stringify({ ok: true }));\n  }\n  res.writeHead(404);\n  res.end('not found');\n}\n\nhttp.createServer(handle).listen(port);\n",
  'src/util.js': "export function slugify(s) {\n  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');\n}\n",
  'src/styles.css': 'body {\n  margin: 0;\n  font-family: system-ui, sans-serif;\n}\n',
  'tools/report.py': 'def main():\n    print("report")\n\n\nif __name__ == "__main__":\n    main()\n',
};

export function createMockAdapter() {
  const ROOT = '/demo';
  const files = new Map(Object.entries(DEMO).map(([k, v]) => [`${ROOT}/${k}`, v]));
  const dirs = new Set([ROOT]);
  for (const p of files.keys()) { let d = p.slice(0, p.lastIndexOf('/')); while (d.length > ROOT.length) { dirs.add(d); d = d.slice(0, d.lastIndexOf('/')); } }
  const listeners = { data: new Set(), exit: new Set() };
  const terms = new Map(); let nextTerm = 1;
  const base = (p) => p.slice(p.lastIndexOf('/') + 1);
  const parent = (p) => p.slice(0, p.lastIndexOf('/'));
  const nf = (p) => Object.assign(new Error(`not found: ${p}`), { code: 'ENOENT' });

  function emit(id, text) { for (const cb of listeners.data) cb(id, text); }
  function runLine(id, line) {
    const t = terms.get(id); const [cmd, ...args] = line.trim().split(/\s+/);
    const out = (s) => emit(id, s.replace(/\n/g, '\r\n'));
    if (!cmd) { /* empty */ } else if (cmd === 'pwd') out(`${t.cwd}\n`);
    else if (cmd === 'ls') out([...files.keys(), ...dirs].filter((p) => parent(p) === t.cwd).map(base).sort().join('  ') + '\n');
    else if (cmd === 'echo') out(args.join(' ') + '\n');
    else if (cmd === 'cat') { const f = files.get(`${t.cwd}/${args[0]}`); out(f === undefined ? `cat: ${args[0]}: No such file\n` : f); }
    else if (cmd === 'npm' && args[0] === 'test') out('ok 1 health returns 200\nok 2 unknown path returns 404\n');
    else out(`${cmd}: command not found (demo terminal)\n`);
    emit(id, '\x1b[36m~/demo\x1b[0m $ ');
  }


  // A small in-memory git: HEAD is the demo project as committed, plus an index. Enough for the UI and tests. Its
  // history has a merged branch (feature/login), an open one (docs) and a tag, so the History graph shows lanes.
  const rel = (p) => p.slice(ROOT.length + 1);
  const H = (n) => n.repeat(40).slice(0, 40);
  const day = 86400; const now = Math.floor(Date.now() / 1000);
  const C = (hash, parents, subject, ago, files, author = 'You') => ({ hash, parents, subject, at: now - ago, author, files });
  const commits = [
    C(H('c6'), [H('a5')], 'Report script for the weekly numbers', 2 * 3600, [['tools/report.py', 6, 0]]),
    C(H('d2'), [H('b4')], 'Docs: how to run the server', 5 * 3600, [['README.md', 2, 0]], 'Sam'),
    C(H('a5'), [H('b4'), H('f2')], 'Merge feature/login', 9 * 3600, [['src/util.js', 3, 0]]),
    C(H('f2'), [H('f1')], 'Login: remember me', 1 * day, [['src/util.js', 2, 1]], 'Sam'),
    C(H('b4'), [H('3e')], 'Styles for the page', 1 * day + 3600, [['src/styles.css', 4, 0]]),
    C(H('f1'), [H('3e')], 'Login form', 2 * day, [['src/util.js', 1, 0]], 'Sam'),
    C(H('3e'), [H('2d')], 'Add slugify', 3 * day, [['src/util.js', 3, 0]]),
    C(H('2d'), [H('1c')], 'Health check on /health', 4 * day, [['src/server.js', 14, 0]]),
    C(H('1c'), [], 'Initial commit', 5 * day, [['README.md', 3, 0], ['package.json', 6, 0]]),
  ];
  const git = {
    head: new Map([...files].map(([p, v]) => [rel(p), v])),
    index: null, branch: 'main', branchList: ['main', 'feature/login', 'docs'], commits,
    heads: { main: H('c6'), 'feature/login': H('f2'), docs: H('d2') }, tags: { 'v1.0': H('a5') }, detached: null,
  };
  const ago = (at) => { const s = Math.max(0, now - at); return s < 3600 ? 'just now' : s < day ? `${Math.floor(s / 3600)} hours ago` : `${Math.floor(s / day)} days ago`; };
  const find = (h) => git.commits.find((c) => c.hash === h || (h.length >= 7 && c.hash.startsWith(h)));
  const headHash = () => git.detached || git.heads[git.branch] || null;
  function refsOf(hash) {
    const out = [];
    if (git.detached === hash) out.push({ name: 'HEAD', kind: 'head', head: true });
    for (const [b, h] of Object.entries(git.heads)) if (h === hash) out.push({ name: b, kind: 'branch', head: !git.detached && b === git.branch });
    for (const [t, h] of Object.entries(git.tags)) if (h === hash) out.push({ name: t, kind: 'tag' });
    return out.sort((a, b) => (b.head ? 1 : 0) - (a.head ? 1 : 0));
  }
  // Reachable from the given tips, children before parents (the list is kept newest first, which is topological).
  function reachable(tips) {
    const seen = new Set(); const todo = [...tips];
    while (todo.length) { const h = todo.pop(); if (!h || seen.has(h)) continue; seen.add(h); const c = find(h); if (c) todo.push(...c.parents); }
    return git.commits.filter((c) => seen.has(c.hash));
  }
  const idx = () => git.index || (git.index = new Map(git.head));
  function statusFiles() {
    const work = new Map([...files].map(([p, v]) => [rel(p), v]));
    const ix = idx(); const out = [];
    const paths = new Set([...git.head.keys(), ...ix.keys(), ...work.keys()]);
    for (const p of [...paths].sort()) {
      const h = git.head.get(p); const i = ix.get(p); const w = work.get(p);
      let x = ' '; let y = ' ';
      if (h === undefined && i === undefined) { if (w !== undefined) out.push({ path: p, index: '?', work: '?', untracked: true, staged: false, unstaged: true }); continue; }
      if (h === undefined && i !== undefined) x = 'A'; else if (h !== undefined && i === undefined) x = 'D'; else if (h !== i) x = 'M';
      if (i !== undefined && w === undefined) y = 'D'; else if (i !== undefined && w !== i) y = 'M';
      if (x === ' ' && y === ' ') continue;
      out.push({ path: p, index: x, work: y, untracked: false, staged: x !== ' ', unstaged: y !== ' ' });
    }
    return out;
  }
  const gitApi = {
    async isRepo() { return true; },
    async status() { return { branch: git.detached ? 'HEAD' : git.branch, files: statusFiles() }; },
    async headText(root, p) { return git.head.has(p) ? git.head.get(p) : null; },
    async stage(root, rels) { const ix = idx(); for (const r of rels) { const w = files.get(`${ROOT}/${r}`); if (w === undefined) ix.delete(r); else ix.set(r, w); } },
    async unstage(root, rels) { const ix = idx(); for (const r of rels) { if (git.head.has(r)) ix.set(r, git.head.get(r)); else ix.delete(r); } },
    async commit(root, message) {
      if (!String(message || '').trim()) throw new Error('Write a commit message first');
      const ix = idx(); if ([...ix].every(([k, v]) => git.head.get(k) === v) && ix.size === git.head.size) throw new Error('nothing to commit');
      const changed = [...new Set([...ix.keys(), ...git.head.keys()])].filter((k) => ix.get(k) !== git.head.get(k)).map((k) => [k, (ix.get(k) || '').split('\n').length, (git.head.get(k) || '').split('\n').length - 1]);
      git.head = new Map(ix);
      const hash = Array.from({ length: 40 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
      git.commits.unshift({ hash, parents: headHash() ? [headHash()] : [], subject: String(message).trim().split('\n')[0], at: Math.floor(Date.now() / 1000), author: 'You', files: changed });
      if (git.detached) git.detached = hash; else git.heads[git.branch] = hash;
      return hash.slice(0, 7);
    },
    async branches() { return { current: git.detached ? 'HEAD' : git.branch, list: [...git.branchList] }; },
    async switchBranch(root, name) { if (!git.branchList.includes(name)) throw new Error(`invalid reference: ${name}`); git.branch = name; git.detached = null; },
    async log(root, n = 20) { return reachable([headHash()]).slice(0, n).map((c) => ({ hash: c.hash.slice(0, 7), author: c.author, when: ago(c.at), subject: c.subject })); },
    async graph(root, { skip = 0, max = 400, all = true } = {}) {
      const list = reachable(all ? [headHash(), ...Object.values(git.heads), ...Object.values(git.tags)] : [headHash()]);
      return list.slice(skip, skip + max).map((c) => ({ hash: c.hash, parents: [...c.parents], refs: refsOf(c.hash), author: c.author, at: c.at, subject: c.subject }));
    },
    async filesMatch(root, query) {
      const q = String(query || '').toLowerCase();
      return new Set(q ? git.commits.filter((c) => c.files.some(([f]) => f.toLowerCase().includes(q))).map((c) => c.hash) : []);
    },
    async commitFiles(root, hash) {
      const c = find(hash); if (!c) throw new Error(`unknown revision ${hash}`);
      const list = c.files.map(([path, add, del]) => ({ path, add, del, binary: false }));
      return { files: list, add: list.reduce((n, f) => n + f.add, 0), del: list.reduce((n, f) => n + f.del, 0) };
    },
    async commitPatch(root, hash) {
      const c = find(hash); if (!c) throw new Error(`unknown revision ${hash}`);
      return c.files.map(([path, add, del]) => {
        const text = (git.head.get(path) || '').split('\n');
        return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,${del} +1,${add} @@`,
          ...Array.from({ length: del }, (_, i) => `-${text[i] || ''} (before)`), ...Array.from({ length: add }, (_, i) => `+${text[i] || ''}`)].join('\n');
      }).join('\n') + '\n';
    },
    async checkout(root, target) {
      if (git.branchList.includes(target)) { git.branch = target; git.detached = null; return; }
      const c = /^[0-9a-f]{7,40}$/.test(target) ? find(target) : null;
      if (!c) throw new Error(`invalid reference: ${target}`);
      git.detached = c.hash;
    },
    _state: git,
  };

  return {
    kind: 'mock',
    git: gitApi,
    async pickFolder() { return ROOT; },
    async defaultFolder() { return ROOT; },
    async listDir(dir) {
      if (!dirs.has(dir)) throw nf(dir);
      const out = [];
      for (const d of dirs) if (d !== dir && parent(d) === dir) out.push({ name: base(d), path: d, dir: true });
      for (const f of files.keys()) if (parent(f) === dir) out.push({ name: base(f), path: f, dir: false });
      return out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    },
    async readFile(path) { if (!files.has(path)) throw nf(path); return files.get(path); },
    async writeFile(path, text) { if (!dirs.has(parent(path))) throw nf(parent(path)); files.set(path, text); },
    async createFile(dir, name) { const p = `${dir}/${name}`; if (files.has(p) || dirs.has(p)) throw new Error(`${name} already exists`); files.set(p, ''); return p; },
    async createDir(dir, name) { const p = `${dir}/${name}`; if (files.has(p) || dirs.has(p)) throw new Error(`${name} already exists`); dirs.add(p); return p; },
    async rename(path, newName) {
      const to = `${parent(path)}/${newName}`;
      if (files.has(to) || dirs.has(to)) throw new Error(`${newName} already exists`);
      if (files.has(path)) { files.set(to, files.get(path)); files.delete(path); return to; }
      if (!dirs.has(path)) throw nf(path);
      for (const d of [...dirs]) if (d === path || d.startsWith(path + '/')) { dirs.delete(d); dirs.add(to + d.slice(path.length)); }
      for (const [f, v] of [...files]) if (f.startsWith(path + '/')) { files.delete(f); files.set(to + f.slice(path.length), v); }
      return to;
    },
    async remove(path) {
      if (files.delete(path)) return;
      if (!dirs.has(path)) throw nf(path);
      for (const d of [...dirs]) if (d === path || d.startsWith(path + '/')) dirs.delete(d);
      for (const f of [...files.keys()]) if (f.startsWith(path + '/')) files.delete(f);
    },
    async search(root, query, { caseSensitive = false, max = 2000 } = {}) {
      const results = []; if (!query) return results;
      const q = caseSensitive ? query : query.toLowerCase();
      for (const [p, text] of [...files].sort()) {
        if (!p.startsWith(root + '/')) continue;
        text.split('\n').forEach((line, i) => {
          const hay = caseSensitive ? line : line.toLowerCase();
          const col = hay.indexOf(q);
          if (col >= 0 && results.length < max) results.push({ path: p, line: i + 1, col: col + 1, text: line.slice(0, 300) });
        });
      }
      return results;
    },
    terminal: {
      async spawn(cwd) {
        const id = nextTerm++; terms.set(id, { cwd: cwd || ROOT, buf: '' });
        setTimeout(() => emit(id, 'Teknik Code demo terminal (try: ls, cat README.md, npm test)\r\n\x1b[36m~/demo\x1b[0m $ '), 10);
        return id;
      },
      async write(id, data) {
        const t = terms.get(id); if (!t) return;
        for (const ch of data) {
          if (ch === '\r') { emit(id, '\r\n'); const line = t.buf; t.buf = ''; runLine(id, line); }
          else if (ch === '\x7f') { if (t.buf) { t.buf = t.buf.slice(0, -1); emit(id, '\b \b'); } }
          else if (ch >= ' ') { t.buf += ch; emit(id, ch); }
        }
      },
      async resize() {},
      async kill(id) { terms.delete(id); for (const cb of listeners.exit) cb(id); },
      onData(cb) { listeners.data.add(cb); return () => listeners.data.delete(cb); },
      onExit(cb) { listeners.exit.add(cb); return () => listeners.exit.delete(cb); },
    },
    lsp: {
      available: false,
      async start() { return null; },
      async send() {},
      async stop() {},
      onMessage() { return () => {}; },
    },
    fileUri(path) { return `file://${path}`; },
    // The coding agent, only when a test points it at a fake OpenCode server (test/code-agent-panel.test.js):
    // localStorage teknik.code.agentMock = {"url":"http://127.0.0.1:<port>","installed":true|false}.
    agent: mockAgent(),
    // test hook
    _files: files,
  };
}

function mockAgent() {
  let cfg = null;
  try { cfg = JSON.parse(localStorage.getItem('teknik.code.agentMock') || 'null'); } catch { cfg = null; }
  if (!cfg || !cfg.url) return undefined;
  const on = { exit: new Set(), progress: new Set() };
  let installed = cfg.installed !== false;
  const post = (path, body) => fetch(`${cfg.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return {
    async find() { return installed ? { path: '/mock/opencode', version: '2.6.4' } : null; },
    async plan(version) { return { package: '@opencode/cli-linux-x64', version, size: 91226112, unpacked: 270481856 }; },
    async install() {
      for (const done of [0, 45613056, 91226112]) for (const cb of on.progress) cb({ done, total: 91226112 });
      installed = true;
      try { localStorage.setItem('teknik.code.agentMock', JSON.stringify({ ...cfg, installed: true })); } catch { /* storage off */ }
      return { path: '/mock/opencode', version: '2.6.4' };
    },
    // The fake server learns the password (so it can check basic auth) and what the app would start it with.
    async start(folder, config, password, env) { await post('/__test/start', { folder, config: JSON.parse(config), password, env }); return { id: 1, url: cfg.url, version: '2.6.4' }; },
    async stop() { await post('/__test/stop', {}); },
    async log() { return ''; },
    onInstallProgress(cb) { on.progress.add(cb); return () => on.progress.delete(cb); },
    onExit(cb) { on.exit.add(cb); return () => on.exit.delete(cb); },
  };
}
