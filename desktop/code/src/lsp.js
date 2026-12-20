// Language servers: one LSPClient per (server command, workspace), talking to a process the Rust side spawns.
import { LSPClient, languageServerExtensions } from '@codemirror/lsp-client';

export class LspManager {
  constructor({ adapter, root, settings, onStatus }) {
    this.adapter = adapter; this.root = root; this.settings = settings; this.onStatus = onStatus || (() => {});
    this.clients = new Map(); this.failed = new Set();
    // Subscribe even when not available yet: a remote window learns it from the helper's hello after connecting.
    this.unsub = adapter.lsp.onMessage ? adapter.lsp.onMessage((id, msg) => { for (const c of this.clients.values()) if (c.id === id) for (const h of c.handlers) h(msg); }) : () => {};
  }

  serverFor(lang) {
    const custom = (this.settings().servers || {})[lang.id];
    return custom && custom.command ? custom : lang.server || null;
  }

  async extensionFor(path, lang) {
    if (!this.adapter.lsp.available || !this.settings().lsp) return null;
    const server = this.serverFor(lang);
    if (!server) return null;
    const key = `${server.command} ${this.root()}`;
    if (this.failed.has(key)) return null;
    let entry = this.clients.get(key);
    if (!entry) {
      let id;
      try { id = await this.adapter.lsp.start(server.command, server.args || [], this.root()); } catch (e) {
        this.failed.add(key); this.onStatus({ lang: lang.name, state: 'missing', message: `${server.command} is not installed` }); return null;
      }
      const handlers = new Set();
      const transport = { send: (m) => this.adapter.lsp.send(id, m), subscribe: (h) => handlers.add(h), unsubscribe: (h) => handlers.delete(h) };
      const client = new LSPClient({ rootUri: this.adapter.fileUri(this.root()), extensions: languageServerExtensions() }).connect(transport);
      entry = { id, client, handlers, server };
      this.clients.set(key, entry);
      client.initializing.then(() => this.onStatus({ lang: lang.name, state: 'ready', message: `${server.command} ready` }))
        .catch((e) => this.onStatus({ lang: lang.name, state: 'error', message: String(e && e.message || e) }));
      this.onStatus({ lang: lang.name, state: 'starting', message: `Starting ${server.command}` });
    }
    return entry.client.plugin(this.adapter.fileUri(path), lang.id);
  }

  async stopAll() {
    for (const e of this.clients.values()) { try { e.client.disconnect(); } catch { /* ignore */ } await this.adapter.lsp.stop(e.id).catch(() => {}); }
    this.clients.clear(); this.failed.clear();
  }
}
