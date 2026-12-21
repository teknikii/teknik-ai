// The Code view's adapters for a browser (WP-W1), with the same interface as adapter-tauri.js:
//
// createComputerAdapter: a project folder on one of the person's linked computers, through Teknik Core's computer
//   files API (contract section 34: list, read, write, search, git status, run) and its sessions (section 36: the
//   coding agent is `teknik code --headless` on that computer, followed as a live session, section 35). Paths in the
//   Code view are "/<root id>/<path in that root>"; the Core and the computer check every one against the computer's
//   own folder roots. A new folder, a rename and a delete are commands in that folder (`run`, audited like any run).
//
// createBrowserAdapter: a folder on this computer picked in the browser (File System Access API, Chromium). Files,
//   the tree and search work in the page. A browser cannot run programs, so there is no terminal, no git and no
//   coding agent here; the AI panel is the simple assistant, which proposes changes to review.
//
// Neither has language servers (they would need a process on a computer).
import { makeGit } from './git.js';
import { coreJson, SESSION_KEY } from './web-host.js';
import { createLiveAgent } from './agent/live-client.js';

const enc = encodeURIComponent;
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)).toString();
const notFound = (p) => Object.assign(new Error(`not found: ${p}`), { code: 'ENOENT' });
// One argument for `bash -lc`: single quotes, with any single quote closed, escaped and reopened.
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const validName = (n) => typeof n === 'string' && n.length > 0 && n.length <= 255 && !/[\\/\0]/.test(n) && n !== '.' && n !== '..';
const lineEnd = (s) => String(s).replace(/\r?\n/g, '\r\n');

// What every browser adapter shares: the Teknik Core sign-in is this origin's session (web-host.js), never a key.
function webCommon() {
  const creds = { core: location.origin, api_key: SESSION_KEY, key_id: null, name: 'This browser', user: null };
  return {
    web: true,
    credentials: { get: async () => ({ ...creds }), set: async () => {}, clear: async () => {} },
    hostName: async () => 'this browser',
  };
}

const SKIP = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.next', '.venv', '__pycache__']);

/* ---------- a linked computer ---------- */

// computer: its name; root: a root id it announced (workspace, f1, ...); path: the project folder in that root.
// info: the computer as GET /api/computers lists it ({sessions, roots}).
export function createComputerAdapter({ computer, root, path = '', info = {} }) {
  const base = `/api/computers/${enc(computer)}`;
  const top = `/${root}`;
  const folder = path ? `${top}/${path.replace(/^\/+|\/+$/g, '')}` : top;
  // How people see the folder: the root's label ("Workspace/site"), as on the computer's files page.
  const r = ((info && info.roots) || []).find((x) => x.id === root);
  const shownFolder = `${r && r.label ? r.label : root}${path ? `/${path.replace(/^\/+|\/+$/g, '')}` : ''}`;
  // "/<root>/a/b" -> "a/b" (the API's path in the root), refusing anything outside this root.
  const rel = (p) => {
    const s = String(p || '');
    if (s === top) return '';
    if (!s.startsWith(`${top}/`)) throw Object.assign(new Error(`${s} is not in this project`), { code: 'outside_root' });
    const r = s.slice(top.length + 1);
    if (r.split('/').some((x) => x === '..')) throw Object.assign(new Error(`${s} is not in this project`), { code: 'outside_root' });
    return r;
  };
  const abs = (r) => (r ? `${top}/${r}` : top);
  const parentRel = (r) => (r.includes('/') ? r.slice(0, r.lastIndexOf('/')) : '');
  const sha = new Map(); // path -> sha256 as last read or written, so a save never overwrites someone else's change

  const friendly = (e, p) => {
    if (e.type === 'changed') return Object.assign(new Error(`${p.split('/').pop()} changed on ${computer} since it was opened. Open it again to see the new version.`), { code: 'changed', sha256: e.body && e.body.sha256 });
    if (e.type === 'read_only') return Object.assign(new Error(`This folder on ${computer} is read-only.`), { code: 'read_only' });
    if (e.type === 'not_found' && e.status === 404 && /not connected|computer/i.test(e.message)) return Object.assign(new Error(`${computer} is not connected right now.`), { code: 'offline' });
    if (e.type === 'not_found' || e.type === 'no_root') return Object.assign(notFound(p), { message: e.message });
    return e;
  };

  // A command in a folder of this project (confirm: the person asked for it in the page).
  async function run(cwdRel, command, timeout = 120) {
    return coreJson('POST', `${base}/run`, { root, cwd: cwdRel, command, timeout_s: timeout, confirm: true });
  }
  const runOk = async (cwdRel, command) => {
    const r = await run(cwdRel, command);
    if (r.code !== 0) throw new Error(String(r.output || `failed with code ${r.code}`).trim().split('\n').slice(-3).join(' '));
    return r;
  };

  // git through the computer: status from the files API's git_status, everything else as a git command there.
  const gitRun = async (cwd, args) => {
    const r = await run(rel(cwd), ['git', ...args].map((a, i) => (i ? shq(a) : a)).join(' '), 60);
    return { code: r.code, stdout: String(r.output || ''), stderr: String(r.output || '') };
  };
  const generic = makeGit(gitRun);
  const git = {
    ...generic,
    async isRepo(r) {
      try { await coreJson('GET', `${base}/git?${qs({ root, path: rel(r) })}`); return true; } catch (e) { if (e.type === 'not_a_repo') return false; throw friendly(e, r); }
    },
    async status(r) {
      const p = rel(r);
      const s = await coreJson('GET', `${base}/git?${qs({ root, path: p })}`);
      const files = (s.files || []).map((f) => {
        const fp = p && String(f.path).startsWith(`${p}/`) ? String(f.path).slice(p.length + 1) : String(f.path);
        const untracked = f.index === '?' && f.work === '?';
        return { path: fp, index: f.index, work: f.work, untracked, staged: !untracked && f.index !== ' ' && f.index !== '.' && f.index !== '?', unstaged: untracked || (f.work !== ' ' && f.work !== '.' && f.work !== '?') };
      });
      return { branch: s.branch || null, files };
    },
    async headText(r, file) {
      const out = await gitRun(r, ['show', `HEAD:./${String(file).replace(/\\/g, '/')}`]);
      return out.code === 0 ? out.stdout : null;
    },
  };

  // The terminal: each line runs on the computer as one command in the current folder (`run`), its output printed.
  // `cd` changes the folder (inside this root only). Interactive programs need the desktop app or `teknik code`.
  const terms = new Map(); let nextTerm = 1;
  const listeners = { data: new Set(), exit: new Set() };
  const emit = (id, s) => { for (const cb of listeners.data) cb(id, s); };
  const rootLabel = r && r.label ? r.label : root;
  const prompt = (t) => `\x1b[36m${computer}:${t.cwd ? `${rootLabel}/${t.cwd}` : rootLabel}\x1b[0m $ `;
  // One line at a time: what is typed while a line runs waits (type-ahead, as in a shell) and goes in afterwards.
  async function runLine(id, line) {
    const t = terms.get(id); if (!t) return;
    t.busy = true;
    try { await runOne(id, t, line); } finally {
      t.busy = false;
      if (t.ahead) { const more = t.ahead; t.ahead = ''; adapter.terminal.write(id, more); }
    }
  }
  async function runOne(id, t, line) {
    const cmd = line.trim();
    if (!cmd) { emit(id, prompt(t)); return; }
    const cd = /^cd(?:\s+(.*))?$/.exec(cmd);
    if (cd) {
      const want = (cd[1] || '').trim().replace(/^['"]|['"]$/g, '');
      // No folder: back to the project. "/x" starts at the top of this root; anything else from where it is now.
      let parts;
      if (!want || want === '~') parts = rel(folder).split('/').filter(Boolean);
      else {
        parts = want.startsWith('/') ? [] : t.cwd.split('/').filter(Boolean);
        for (const seg of want.split('/')) { if (!seg || seg === '.') continue; if (seg === '..') parts.pop(); else parts.push(seg); }
      }
      const next = parts.join('/');
      try { await coreJson('GET', `${base}/files?${qs({ root, path: next })}`); t.cwd = next; }
      catch (e) { emit(id, lineEnd(`cd: ${want}: ${e.message}\n`)); }
      emit(id, prompt(t)); return;
    }
    try {
      const r = await run(t.cwd, cmd, 600);
      if (r.output) emit(id, lineEnd(r.output.endsWith('\n') ? r.output : `${r.output}\n`));
      if (r.truncated) emit(id, '\x1b[33m(output cut to the last 100 KB)\x1b[0m\r\n');
      if (r.timed_out) emit(id, '\x1b[33m(stopped after 10 minutes)\x1b[0m\r\n');
      if (r.code !== 0) emit(id, `\x1b[31mexit ${r.code}\x1b[0m\r\n`);
    } catch (e) { emit(id, lineEnd(`\x1b[31m${e.message}\x1b[0m\n`)); }
    emit(id, prompt(t));
  }

  const adapter = {
    ...webCommon(),
    kind: 'computer',
    computer, root, path, folder,
    where: computer,
    async pickFolder() { return null; },
    async defaultFolder() { return folder; },
    async listDir(dir) {
      let r;
      try { r = await coreJson('GET', `${base}/files?${qs({ root, path: rel(dir) })}`); } catch (e) { throw friendly(e, dir); }
      return (r.entries || []).map((e) => ({ name: e.name, path: `${dir.replace(/\/+$/, '')}/${e.name}`, dir: !!e.dir }));
    },
    async readFile(p) {
      let r;
      try { r = await coreJson('GET', `${base}/file?${qs({ root, path: rel(p) })}`); } catch (e) { throw friendly(e, p); }
      if (r.text === null || r.text === undefined) throw new Error(r.binary ? `${p.split('/').pop()} is not a text file, so it cannot be opened here.` : `${p.split('/').pop()} is over 2 MB, too big to open here.`);
      sha.set(p, r.sha256);
      return r.text;
    },
    async writeFile(p, text) {
      const known = sha.get(p);
      let r;
      try { r = await coreJson('PUT', `${base}/file`, known ? { root, path: rel(p), text, base_sha256: known } : { root, path: rel(p), text, confirm: true }); } catch (e) { throw friendly(e, p); }
      sha.set(p, r.sha256);
    },
    async createFile(dir, name) {
      if (!validName(name)) throw new Error('Use a name without slashes');
      const p = `${dir.replace(/\/+$/, '')}/${name}`;
      let r;
      try { r = await coreJson('PUT', `${base}/file`, { root, path: rel(p), text: '', create: true }); } catch (e) { if (e.type === 'exists' || e.type === 'confirm_required') throw new Error(`${name} already exists`); throw friendly(e, p); }
      sha.set(p, r.sha256);
      return p;
    },
    async createDir(dir, name) {
      if (!validName(name)) throw new Error('Use a name without slashes');
      await runOk(rel(dir), `mkdir -- ${shq(name)}`);
      return `${dir.replace(/\/+$/, '')}/${name}`;
    },
    async rename(p, newName) {
      if (!validName(newName)) throw new Error('Use a name without slashes');
      const r = rel(p); const from = r.split('/').pop();
      await runOk(parentRel(r), `if [ -e ${shq(newName)} ]; then echo ${shq(`${newName} already exists`)}; exit 1; fi; mv -- ${shq(from)} ${shq(newName)}`);
      sha.delete(p);
      return abs(parentRel(r) ? `${parentRel(r)}/${newName}` : newName);
    },
    async remove(p) {
      const r = rel(p);
      if (!r) throw new Error('The project folder itself cannot be deleted here');
      await runOk(parentRel(r), `rm -rf -- ${shq(r.split('/').pop())}`);
      sha.delete(p);
    },
    async search(dir, query, { caseSensitive = false, max = 2000 } = {}) {
      if (!query) return [];
      let r;
      try { r = await coreJson('POST', `${base}/search`, { root, path: rel(dir), query, case_sensitive: !!caseSensitive, max }); } catch (e) { throw friendly(e, dir); }
      return (r.data || []).map((h) => ({ path: abs(String(h.path).replace(/^\/+/, '')), line: h.line, col: h.col, text: h.text }));
    },
    terminal: {
      async spawn(cwd) {
        const id = nextTerm++;
        let c = ''; try { c = rel(cwd || folder); } catch { c = rel(folder); }
        const t = { cwd: c, buf: '', busy: false, ahead: '' };
        terms.set(id, t);
        setTimeout(() => emit(id, lineEnd(`Commands run on ${computer}, one line at a time, in this project's folder. Programs that ask questions need the desktop app or teknik code.\n`) + prompt(t)), 10);
        return id;
      },
      async write(id, data) {
        const t = terms.get(id); if (!t) return;
        for (const ch of data) {
          if (t.busy) { if (ch === '\x03') { t.ahead = ''; emit(id, '^C (the command keeps running on the computer until it ends)\r\n'); } else t.ahead += ch; continue; }
          if (ch === '\r') { emit(id, '\r\n'); const line = t.buf; t.buf = ''; runLine(id, line); }
          else if (ch === '\x7f') { if (t.buf) { t.buf = t.buf.slice(0, -1); emit(id, '\b \b'); } }
          else if (ch === '\x03') { t.buf = ''; emit(id, `^C\r\n${prompt(t)}`); }
          else if (ch >= ' ') { t.buf += ch; emit(id, ch); }
        }
      },
      async resize() {},
      async kill(id) { terms.delete(id); for (const cb of listeners.exit) cb(id); },
      onData(cb) { listeners.data.add(cb); return () => listeners.data.delete(cb); },
      onExit(cb) { listeners.exit.add(cb); return () => listeners.exit.delete(cb); },
    },
    git,
    lsp: { available: false, async start() { return null; }, async send() {}, async stop() {}, onMessage() { return () => {}; } },
    fileUri: (p) => `file://${encodeURI(String(p))}`,
    // The coding agent: a session on that computer (only when it has sessions turned on).
    shownFolder,
    agent: info.sessions ? createLiveAgent({ computer, root, path, folder, shownFolder }) : undefined,
    // Why there is no agent, for the panel.
    agentMissing: info.sessions ? null : `Coding sessions are off on ${computer}. Turn them on there with: teknik-core settings set sessions on`,
    _run: run,
  };
  return adapter;
}

/* ---------- a folder in this browser ---------- */

// handle: a FileSystemDirectoryHandle with read and write permission.
export function createBrowserAdapter({ handle }) {
  const top = `/${handle.name}`;
  const segs = (p) => {
    const s = String(p || '');
    if (s === top) return [];
    if (!s.startsWith(`${top}/`)) throw Object.assign(new Error(`${s} is not in this folder`), { code: 'outside_root' });
    const parts = s.slice(top.length + 1).split('/').filter(Boolean);
    if (parts.some((x) => x === '..' || x === '.')) throw Object.assign(new Error(`${s} is not in this folder`), { code: 'outside_root' });
    return parts;
  };
  async function dirAt(p) {
    let d = handle;
    for (const s of segs(p)) { try { d = await d.getDirectoryHandle(s); } catch { throw notFound(p); } }
    return d;
  }
  async function fileAt(p) {
    const parts = segs(p); const name = parts.pop();
    if (!name) throw notFound(p);
    const d = await dirAt(parts.length ? `${top}/${parts.join('/')}` : top);
    try { return { dir: d, file: await d.getFileHandle(name), name }; } catch { throw notFound(p); }
  }
  async function exists(d, name) {
    try { await d.getFileHandle(name); return true; } catch { /* not a file */ }
    try { await d.getDirectoryHandle(name); return true; } catch { return false; }
  }
  async function copyInto(src, destDir, name) {
    if (src.kind === 'file') {
      const f = await src.getFile(); const out = await destDir.getFileHandle(name, { create: true });
      const w = await out.createWritable(); await w.write(f); await w.close();
      return;
    }
    const d = await destDir.getDirectoryHandle(name, { create: true });
    for await (const [n, h] of src.entries()) await copyInto(h, d, n);
  }
  const listDir = async (dir) => {
    const d = await dirAt(dir);
    const out = [];
    for await (const [name, h] of d.entries()) out.push({ name, path: `${dir.replace(/\/+$/, '')}/${name}`, dir: h.kind === 'directory' });
    return out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  };
  const listeners = { data: new Set(), exit: new Set() };
  const MAX_READ = 5 * 1024 * 1024;

  return {
    ...webCommon(),
    kind: 'browser',
    folder: top,
    where: 'this browser',
    handle,
    async pickFolder() { return null; },
    async defaultFolder() { return top; },
    listDir,
    async readFile(p) {
      const { file } = await fileAt(p);
      const f = await file.getFile();
      if (f.size > MAX_READ) throw new Error(`${f.name} is over 5 MB, too big to open here.`);
      const buf = new Uint8Array(await f.arrayBuffer());
      if (buf.subarray(0, 8000).includes(0)) throw new Error(`${f.name} is not a text file, so it cannot be opened here.`);
      return new TextDecoder().decode(buf);
    },
    async writeFile(p, text) {
      const { file } = await fileAt(p);
      const w = await file.createWritable(); await w.write(text); await w.close();
    },
    async createFile(dir, name) {
      if (!validName(name)) throw new Error('Use a name without slashes');
      const d = await dirAt(dir);
      if (await exists(d, name)) throw new Error(`${name} already exists`);
      await d.getFileHandle(name, { create: true });
      return `${dir.replace(/\/+$/, '')}/${name}`;
    },
    async createDir(dir, name) {
      if (!validName(name)) throw new Error('Use a name without slashes');
      const d = await dirAt(dir);
      if (await exists(d, name)) throw new Error(`${name} already exists`);
      await d.getDirectoryHandle(name, { create: true });
      return `${dir.replace(/\/+$/, '')}/${name}`;
    },
    async rename(p, newName) {
      if (!validName(newName)) throw new Error('Use a name without slashes');
      const parts = segs(p); const name = parts.pop();
      if (!name) throw new Error('The project folder itself cannot be renamed here');
      const parentPath = parts.length ? `${top}/${parts.join('/')}` : top;
      const d = await dirAt(parentPath);
      if (await exists(d, newName)) throw new Error(`${newName} already exists`);
      let h; try { h = await d.getFileHandle(name); } catch { h = await d.getDirectoryHandle(name).catch(() => { throw notFound(p); }); }
      if (typeof h.move === 'function') { try { await h.move(newName); return `${parentPath}/${newName}`; } catch { /* not for this kind here: copy */ } }
      await copyInto(h, d, newName);
      await d.removeEntry(name, { recursive: true });
      return `${parentPath}/${newName}`;
    },
    async remove(p) {
      const parts = segs(p); const name = parts.pop();
      if (!name) throw new Error('The project folder itself cannot be deleted here');
      const d = await dirAt(parts.length ? `${top}/${parts.join('/')}` : top);
      await d.removeEntry(name, { recursive: true });
    },
    // Search in the page: text files under 1 MB, skipping the usual build and dependency folders.
    async search(dir, query, { caseSensitive = false, max = 2000 } = {}) {
      const results = []; if (!query) return results;
      const q = caseSensitive ? query : query.toLowerCase();
      const queue = [dir];
      while (queue.length && results.length < max) {
        const cur = queue.shift();
        let items = []; try { items = await listDir(cur); } catch { continue; }
        for (const it of items) {
          if (it.dir) { if (!SKIP.has(it.name)) queue.push(it.path); continue; }
          let text;
          try { const { file } = await fileAt(it.path); const f = await file.getFile(); if (f.size > 1024 * 1024) continue; text = await f.text(); } catch { continue; }
          if (text.slice(0, 8000).includes('\0')) continue;
          const lines = text.split('\n');
          for (let i = 0; i < lines.length && results.length < max; i++) {
            const hay = caseSensitive ? lines[i] : lines[i].toLowerCase();
            const col = hay.indexOf(q);
            if (col >= 0) results.push({ path: it.path, line: i + 1, col: col + 1, text: lines[i].slice(0, 300) });
          }
        }
      }
      return results;
    },
    // A browser cannot start programs: the terminal says so, and where to get one.
    terminal: {
      async spawn() {
        const id = 1;
        setTimeout(() => { for (const cb of listeners.data) cb(id, lineEnd('A browser cannot run commands on this computer.\nFor a terminal, open this folder from a linked computer (Open a project, On a linked computer), or use the Teknik desktop app.\n')); }, 10);
        return id;
      },
      async write() {}, async resize() {}, async kill(id) { for (const cb of listeners.exit) cb(id); },
      onData(cb) { listeners.data.add(cb); return () => listeners.data.delete(cb); },
      onExit(cb) { listeners.exit.add(cb); return () => listeners.exit.delete(cb); },
    },
    // No git in a browser (it would need the git program); the Git tab says so.
    git: {
      async isRepo() { return false; }, async status() { return { branch: null, files: [] }; }, async headText() { return null; },
      async stage() { throw new Error('Git needs a computer'); }, async unstage() { throw new Error('Git needs a computer'); }, async commit() { throw new Error('Git needs a computer'); },
      async branches() { return { current: null, list: [] }; }, async switchBranch() { throw new Error('Git needs a computer'); }, async log() { return []; },
      unavailable: 'Git needs the git program, which a browser cannot run. Open this folder from a linked computer, or in the Teknik desktop app.',
    },
    lsp: { available: false, async start() { return null; }, async send() {}, async stop() {}, onMessage() { return () => {}; } },
    fileUri: (p) => `file://${encodeURI(String(p))}`,
    agent: undefined,
    agentMissing: 'The coding agent runs programs, which a browser cannot. Here the assistant proposes changes for you to review. For the agent, open the folder from a linked computer.',
  };
}

/* ---------- no project yet ---------- */

// The page before a project is chosen (or when the one asked for cannot be opened): the welcome screen does the rest.
export function createIdleAdapter() {
  const none = async () => { throw new Error('Open a project first'); };
  const quiet = { onData() { return () => {}; }, onExit() { return () => {}; } };
  return {
    ...webCommon(),
    kind: 'web-idle', where: '',
    async pickFolder() { return null; }, async defaultFolder() { return null; },
    listDir: none, readFile: none, writeFile: none, createFile: none, createDir: none, rename: none, remove: none, async search() { return []; },
    terminal: { spawn: none, async write() {}, async resize() {}, async kill() {}, ...quiet },
    git: { async isRepo() { return false; }, async status() { return { branch: null, files: [] }; }, async headText() { return null; }, async branches() { return { current: null, list: [] }; }, async log() { return []; }, stage: none, unstage: none, commit: none, switchBranch: none },
    lsp: { available: false, async start() { return null; }, async send() {}, async stop() {}, onMessage() { return () => {}; } },
    fileUri: (p) => `file://${encodeURI(String(p))}`,
    agent: undefined,
  };
}
