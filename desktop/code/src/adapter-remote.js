// Remote folder adapter (contract section 33): the same interface as adapter-tauri.js, for a Code window opened as
// code/index.html?remote=<target>&folder=<path>. Files, search, git and language servers go to `teknik remote
// --stdio` on the remote through the window's own ssh (Rust: src-tauri/src/remote). The terminal is a local PTY
// running `ssh -t`. The AI, its key and its prompts never pass through here: the AI panel calls the provider from
// this window, and only uses listDir/readFile/search like every other panel. Credentials, the host name, updates and
// the folder picker's window handling stay local. ssh's own questions (password, key passphrase, an unknown host
// key) are not part of this interface: Rust sends them to this window as remote-askpass events and remote-dialog.js
// (watchAskpass) shows them; the connect error carries reason and key_help for "Set up an SSH key".
import { makeGit } from './git.js';

// Folder paths the remote may be given: absolute, or ~ / ~/... (expanded with hello.home before use).
export function expandHome(p, home) {
  const s = String(p || '');
  if (!home) return s;
  if (s === '~') return home;
  if (s.startsWith('~/')) return `${home.replace(/\/+$/, '')}/${s.slice(2)}`;
  return s;
}

// `T` is window.__TAURI__ (tests pass a fake). `browse({ listDir, start, host })` returns a folder path or null
// (remote-dialog.js in the app).
export function createRemoteAdapter({ T, target, browse }) {
  const invoke = T.core.invoke;
  const listen = T.event.listen;
  const on = (event, cb) => { let un = null; let off = false; listen(event, (e) => cb(e.payload)).then((u) => { if (off) u(); else un = u; }); return () => { off = true; if (un) un(); }; };
  const call = (method, params) => invoke('remote_call', { method, params });
  const state = { hello: null, host: '' };
  const closedHandlers = new Set();
  on('remote-closed', (p) => { for (const h of closedHandlers) h(p || {}); });

  const adapter = {
    kind: 'remote',
    remote: target,
    get hello() { return state.hello; },
    get host() { return state.host; },
    // Start (or restart) the helper. Resolves with hello; rejects with {kind, message, host, log, can_install,
    // install_command} from Rust.
    async connect() {
      const r = await invoke('remote_connect', { target });
      state.hello = r.hello; state.host = r.host || target;
      adapter.lsp.available = !!(r.hello && r.hello.features && r.hello.features.lsp);
      return r.hello;
    },
    disconnect: () => invoke('remote_disconnect'),
    // "Install teknik on <host>": only after the user said yes in the window (never on its own).
    install: () => invoke('remote_install', { target }),
    onClosed(cb) { closedHandlers.add(cb); return () => closedHandlers.delete(cb); },
    // The remote folder browser, starting at the open folder (or the remote home).
    async pickFolder(start) {
      if (!browse) return null;
      return browse({ listDir: (d) => adapter.listDir(d), start: start || (state.hello && state.hello.home) || '/', host: state.host || target });
    },
    async defaultFolder() { return null; },
    // Another folder on the same remote opens in its own window, like local folders.
    async openFolderWindow(folder, pick) {
      let f = folder || null;
      if (pick) { f = await adapter.pickFolder(folder); if (!f) return; }
      if (!f) return;
      await invoke('code_open_remote', { target, folder: f });
    },
    openRemote: (t, folder) => invoke('code_open_remote', { target: t, folder: folder || null }),
    recentRemotes: () => invoke('remote_recent'),
    checkUpdates: () => invoke('check_updates'),
    getAutoUpdates: () => invoke('get_auto_updates'),
    setAutoUpdates: (enabled) => invoke('set_auto_updates', { enabled }),
    // Teknik Core sign-in and this computer's name: local, as in every Code window.
    credentials: {
      get: () => invoke('code_credentials_get'),
      set: (c) => invoke('code_credentials_set', { core: c.core, apiKey: c.api_key, keyId: c.key_id || null, name: c.name || null, user: c.user || null }),
      clear: () => invoke('code_credentials_clear'),
    },
    hostName: () => invoke('code_host_name'),
    listDir: (dir) => call('fs.listDir', { dir }),
    readFile: (path) => call('fs.readFile', { path }),
    writeFile: (path, text) => call('fs.writeFile', { path, text }),
    createFile: (dir, name) => call('fs.createFile', { dir, name }),
    createDir: (dir, name) => call('fs.createDir', { dir, name }),
    rename: (path, newName) => call('fs.rename', { path, newName }),
    remove: (path) => call('fs.remove', { path }),
    search: (root, query, { caseSensitive = false, max = 2000 } = {}) => call('search', { root, query, caseSensitive, max }),
    terminal: {
      spawn: (cwd, cols = 80, rows = 24) => invoke('remote_pty_spawn', { cwd, cols, rows }),
      write: (id, data) => invoke('pty_write', { id, data }),
      resize: (id, cols, rows) => invoke('pty_resize', { id, cols, rows }),
      kill: (id) => invoke('pty_kill', { id }),
      onData: (cb) => on('pty-data', (p) => cb(p.id, p.data)),
      onExit: (cb) => on('pty-exit', (p) => cb(p.id)),
    },
    git: makeGit((cwd, args) => call('git.run', { cwd, args })),
    lsp: {
      // Set from hello.features.lsp on connect.
      available: false,
      start: (command, args, cwd) => call('lsp.start', { command, args, cwd }),
      send: (id, message) => call('lsp.send', { id, message }),
      stop: (id) => call('lsp.stop', { id }),
      onMessage: (cb) => on('remote-lsp-message', (p) => cb(p.id, p.message)),
    },
    // The coding agent does not run on a remote folder yet (agent/index.js shows the simple assistant there). Running
    // OpenCode on the remote through the `teknik code --ssh` tunnel, with the AI key kept here, is the next step.
    agent: (() => {
      const no = async () => { throw new Error('The coding agent works on folders on this computer for now. Remote folders use the simple assistant.'); };
      return { find: async () => null, plan: no, install: no, start: no, stop: async () => {}, log: async () => '', onInstallProgress: () => () => {}, onExit: () => () => {} };
    })(),
    // The language server runs on the remote, so it sees the remote path.
    fileUri: (path) => `file://${encodeURI(String(path))}`,
  };
  return adapter;
}
