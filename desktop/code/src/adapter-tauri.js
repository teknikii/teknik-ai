// Native adapter: every call goes to a Rust command in src-tauri/src/lib.rs. Same interface as adapter-mock.js.
import { makeGit } from './git.js';
export function createTauriAdapter() {
  const T = window.__TAURI__;
  const invoke = T.core.invoke;
  const listen = T.event.listen;
  const on = (event, cb) => { let un = null; listen(event, (e) => cb(e.payload)).then((u) => { un = u; }); return () => { if (un) un(); }; };
  return {
    kind: 'tauri',
    async pickFolder() {
      // plugin-dialog's raw IPC command, so no extra JS package is needed
      const r = await invoke('plugin:dialog|open', { options: { directory: true, multiple: false, title: 'Open folder' } });
      return Array.isArray(r) ? r[0] || null : r || null;
    },
    async defaultFolder() { return null; },
    // One window per folder: Rust opens (or focuses) the folder's own window, with the picker when `pick`.
    openFolderWindow: (folder, pick) => invoke('code_open_folder', { folder: folder || null, pick: !!pick }),
    // Remote folders (contract section 33): Rust opens (or focuses) the remote folder's own window.
    openRemote: (target, folder) => invoke('code_open_remote', { target, folder: folder || null }),
    recentRemotes: () => invoke('remote_recent'),
    checkUpdates: () => invoke('check_updates'),
    getAutoUpdates: () => invoke('get_auto_updates'),
    setAutoUpdates: (enabled) => invoke('set_auto_updates', { enabled }),
    // Teknik Core sign-in, kept by the app in its credentials file (src-tauri/src/code/credentials.rs), never in localStorage.
    credentials: {
      get: () => invoke('code_credentials_get'),
      set: (c) => invoke('code_credentials_set', { core: c.core, apiKey: c.api_key, keyId: c.key_id || null, name: c.name || null, user: c.user || null }),
      clear: () => invoke('code_credentials_clear'),
    },
    hostName: () => invoke('code_host_name'),
    listDir: (dir) => invoke('list_dir', { dir }),
    readFile: (path) => invoke('read_file', { path }),
    writeFile: (path, text) => invoke('write_file', { path, text }),
    createFile: (dir, name) => invoke('create_file', { dir, name }),
    createDir: (dir, name) => invoke('create_dir', { dir, name }),
    rename: (path, newName) => invoke('rename_path', { path, newName }),
    remove: (path) => invoke('remove_path', { path }),
    search: (root, query, { caseSensitive = false, max = 2000 } = {}) => invoke('search', { root, query, caseSensitive, max }),
    terminal: {
      spawn: (cwd, cols = 80, rows = 24) => invoke('pty_spawn', { cwd, cols, rows }),
      write: (id, data) => invoke('pty_write', { id, data }),
      resize: (id, cols, rows) => invoke('pty_resize', { id, cols, rows }),
      kill: (id) => invoke('pty_kill', { id }),
      onData: (cb) => on('pty-data', (p) => cb(p.id, p.data)),
      onExit: (cb) => on('pty-exit', (p) => cb(p.id)),
    },
    // The coding agent (src-tauri/src/code/agent.rs): OpenCode found, installed only after a yes, and `opencode serve`
    // started for the folder with the AI key in its environment only. agent/runner.js drives it.
    agent: {
      find: () => invoke('agent_opencode_find'),
      plan: (version) => invoke('agent_opencode_plan', { version: version || null }),
      install: (version) => invoke('agent_opencode_install', { version: version || null }),
      start: (folder, config, password, env) => invoke('agent_start', { folder, config, password, env }),
      stop: (id) => invoke('agent_stop', { id }),
      log: (id) => invoke('agent_log', { id }),
      onInstallProgress: (cb) => on('agent-install-progress', cb),
      onExit: (cb) => on('agent-exit', cb),
    },
    // git with an argument list (never a shell string), only whitelisted subcommands (see git_run in lib.rs)
    git: makeGit((cwd, args) => invoke('git_run', { cwd, args })),
    lsp: {
      available: true,
      start: (command, args, cwd) => invoke('lsp_start', { command, args, cwd }),
      send: (id, message) => invoke('lsp_send', { id, message }),
      stop: (id) => invoke('lsp_stop', { id }),
      onMessage: (cb) => on('lsp-message', (p) => cb(p.id, p.message)),
    },
    fileUri(path) {
      const p = String(path).replace(/\\/g, '/');
      return /^[A-Za-z]:\//.test(p) ? `file:///${encodeURI(p)}` : `file://${encodeURI(p)}`;
    },
  };
}
