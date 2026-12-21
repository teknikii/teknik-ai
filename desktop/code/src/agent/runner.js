// Keeps one `opencode serve` running for the open project folder (desktop/src-tauri/src/code/agent.rs does the
// process work): finds OpenCode, installs it only when the user said yes, starts it with the config built from the
// app's AI setup, restarts it when that setup changes, and stops it when asked. The window closing stops it in Rust.
//
// status: 'idle' | 'no-ai' | 'missing' | 'installing' | 'starting' | 'ready' | 'error'
import { agentConfig, configKey } from './config.js';
import { createClient } from './client.js';

export const OPENCODE_VERSION = '2.6.4'; // the release `teknik code` pins (packages/cli/commands/code.js)

export function randomPassword() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export class AgentRunner {
  // agent: the adapter's agent commands. getRoot: the project folder. getSetup: aiSetup() of the current settings.
  constructor({ agent, getRoot, getSetup, onChange = () => {} }) {
    this.agent = agent; this.getRoot = getRoot; this.getSetup = getSetup; this.onChange = onChange;
    this.status = 'idle'; this.error = null; this.log = ''; this.plan = null; this.progress = null;
    this.server = null; this.client = null; this.found = null; this.key = ''; this.folder = null; this.starting = null;
    if (agent.onExit) agent.onExit((p) => this.exited(p));
    if (agent.onInstallProgress) agent.onInstallProgress((p) => { this.progress = p; this.onChange(); });
  }

  set(status, extra = {}) { Object.assign(this, { status, ...extra }); this.onChange(); }

  // A client for the current folder and setup, starting (or restarting) the server when needed. Never installs:
  // when OpenCode is missing it stops at 'missing' with the download size, for the panel to ask.
  async ensure() {
    if (this.starting) return this.starting;
    this.starting = this.ensureNow().finally(() => { this.starting = null; });
    return this.starting;
  }

  async ensureNow() {
    const folder = this.getRoot();
    const built = agentConfig(this.getSetup());
    if (!built) { await this.stop(); this.set('no-ai'); return null; }
    if (!folder) { this.set('idle'); return null; }
    const key = configKey(built);
    if (this.server && this.client && this.key === key && this.folder === folder) return this.client;
    if (this.server) await this.stop();
    if (!this.found) {
      this.found = await this.agent.find().catch(() => null);
      if (!this.found) {
        this.set('missing', { error: null });
        if (!this.plan) this.agent.plan(OPENCODE_VERSION).then((p) => { this.plan = p; this.onChange(); }).catch((e) => { this.plan = { error: e.message || String(e) }; this.onChange(); });
        return null;
      }
    }
    this.set('starting', { error: null, log: '' });
    const password = randomPassword();
    try {
      const s = await this.agent.start(folder, JSON.stringify(built.config), password, built.env);
      this.server = s; this.key = key; this.folder = folder;
      this.client = createClient({ url: s.url, password, directory: folder });
      this.set('ready');
      return this.client;
    } catch (e) {
      this.set('error', { error: e.message || String(e) });
      return null;
    }
  }

  // The user said yes: download and install OpenCode, then start.
  async install() {
    this.set('installing', { error: null, progress: { done: 0, total: this.plan && this.plan.size } });
    try {
      this.found = await this.agent.install(OPENCODE_VERSION);
    } catch (e) {
      this.set('missing', { error: e.message || String(e) });
      return null;
    }
    return this.ensure();
  }

  exited(p) {
    if (!this.server || p.id !== this.server.id) return;
    this.server = null; this.client = null; this.key = '';
    this.set('error', { error: 'The coding agent stopped.', log: p.log || '' });
  }

  async stop() {
    const s = this.server;
    this.server = null; this.client = null; this.key = '';
    if (s) { try { await this.agent.stop(s.id); } catch { /* already gone */ } }
  }
}
