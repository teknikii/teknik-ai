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


  // A small in-memory git: HEAD is the demo project as committed, plus an index. Enough for the UI and tests.
  const rel = (p) => p.slice(ROOT.length + 1);
  const git = {
    head: new Map([...files].map(([p, v]) => [rel(p), v])),
    index: null, branch: 'main', branchList: ['main', 'feature/login'], commits: [{ hash: 'a1b2c3d', author: 'You', when: '2 days ago', subject: 'Initial commit' }],
  };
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
    async status() { return { branch: git.branch, files: statusFiles() }; },
    async headText(root, p) { return git.head.has(p) ? git.head.get(p) : null; },
    async stage(root, rels) { const ix = idx(); for (const r of rels) { const w = files.get(`${ROOT}/${r}`); if (w === undefined) ix.delete(r); else ix.set(r, w); } },
    async unstage(root, rels) { const ix = idx(); for (const r of rels) { if (git.head.has(r)) ix.set(r, git.head.get(r)); else ix.delete(r); } },
    async commit(root, message) {
      if (!String(message || '').trim()) throw new Error('Write a commit message first');
      const ix = idx(); if ([...ix].every(([k, v]) => git.head.get(k) === v) && ix.size === git.head.size) throw new Error('nothing to commit');
      git.head = new Map(ix); const hash = Math.random().toString(16).slice(2, 9);
      git.commits.unshift({ hash, author: 'You', when: 'just now', subject: String(message).trim().split('\n')[0] });
      return hash;
    },
    async branches() { return { current: git.branch, list: [...git.branchList] }; },
    async switchBranch(root, name) { if (!git.branchList.includes(name)) throw new Error(`invalid reference: ${name}`); git.branch = name; },
    async log(root, n = 20) { return git.commits.slice(0, n); },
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
