'use strict';
// A small Model Context Protocol client (JSON-RPC 2.0). Two transports:
//   HttpTransport:  Streamable HTTP (POST JSON-RPC, reply as JSON or as an SSE stream, Mcp-Session-Id).
//   NodeStdioTransport: a stdio server started on its user's own computer by Teknik Core there (never on the cloud server).
// Both expose send(msg) and deliver every incoming JSON-RPC message to onMessage.
const crypto = require('crypto');
const nodes = require('../nodes');

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'teknik-core', version: require('../../package.json').version };
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

class McpError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

class HttpTransport {
  constructor({ url, headers = {}, timeoutMs = 60000 }) {
    this.url = url; this.headers = headers; this.timeoutMs = timeoutMs;
    this.sessionId = null; this.onMessage = () => {}; this.onClose = () => {}; this.closed = false;
    this.inflight = new Set();
  }

  async start() {}

  async send(msg) {
    if (this.closed) throw new McpError('connection closed');
    const ac = new AbortController();
    this.inflight.add(ac);
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST', signal: ac.signal,
        headers: {
          'content-type': 'application/json', accept: 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL_VERSION, ...this.headers,
          ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
        },
        body: JSON.stringify(msg),
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      if (res.status === 202 || res.status === 204) return; // notification accepted
      const ct = res.headers.get('content-type') || '';
      if (!res.ok) {
        const text = (await res.text()).slice(0, 300);
        throw new McpError(`HTTP ${res.status} from the MCP server${text ? `: ${text}` : ''}`);
      }
      if (ct.includes('text/event-stream')) {
        let buf = ''; let size = 0;
        for await (const chunk of res.body) {
          size += chunk.length;
          if (size > MAX_MESSAGE_BYTES) throw new McpError('MCP reply too large');
          buf += Buffer.from(chunk).toString('utf8');
          let i;
          while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
            const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
            if (data) { try { this.onMessage(JSON.parse(data)); } catch { /* skip junk */ } }
          }
        }
        return;
      }
      const text = await res.text();
      if (text.length > MAX_MESSAGE_BYTES) throw new McpError('MCP reply too large');
      if (!text.trim()) return;
      const body = JSON.parse(text);
      for (const m of Array.isArray(body) ? body : [body]) this.onMessage(m);
    } catch (e) {
      if (e.name === 'AbortError') throw new McpError('the MCP server did not answer in time');
      throw e instanceof McpError ? e : new McpError(e.cause ? `${e.message}: ${e.cause.code || e.cause.message}` : e.message);
    } finally { clearTimeout(timer); this.inflight.delete(ac); }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const ac of this.inflight) ac.abort();
    if (this.sessionId) {
      try { await fetch(this.url, { method: 'DELETE', headers: { ...this.headers, 'mcp-session-id': this.sessionId }, signal: AbortSignal.timeout(3000) }); } catch { /* best effort */ }
    }
    this.onClose();
  }
}

class NodeStdioTransport {
  constructor({ command, args = [], env = {}, userId = null }) {
    // userId: the server's user; it starts only on that user's own computer.
    this.spec = { command, args, env }; this.userId = userId; this.onMessage = () => {}; this.onClose = () => {};
    this.closed = false; this.handle = null; this.node = null;
  }

  async start() {
    const node = nodes.pickMcpNode(this.userId);
    if (!node) throw new McpError('This MCP server runs on your computer through Teknik Core, and that computer is offline.');
    this.node = node;
    const sid = crypto.randomUUID();
    this.handle = nodes.mcpStart(node, sid, this.spec, (frame) => {
      if (frame.t === 'mcp_msg') {
        if (typeof frame.data !== 'string' || frame.data.length > MAX_MESSAGE_BYTES) return;
        let m; try { m = JSON.parse(frame.data); } catch { return; }
        this.onMessage(m);
      } else if (frame.t === 'mcp_exit') {
        this.closed = true;
        this.exitReason = frame.error || (frame.stderr ? `exited: ${String(frame.stderr).slice(-300)}` : `exited with code ${frame.code}`);
        this.onClose(this.exitReason);
      }
    });
  }

  async send(msg) {
    if (this.closed || !this.handle) throw new McpError(this.exitReason || 'the MCP server is not running');
    this.handle.send(JSON.stringify(msg));
  }

  async close() {
    if (this.handle) this.handle.stop();
    if (!this.closed) { this.closed = true; this.onClose('closed'); }
  }
}

class McpClient {
  constructor(transport, { requestTimeoutMs = 60000 } = {}) {
    this.transport = transport; this.requestTimeoutMs = requestTimeoutMs;
    this.nextId = 1; this.pending = new Map(); this.serverInfo = null; this.closed = false;
    transport.onMessage = (m) => this.handle(m);
    transport.onClose = (why) => this.failAll(new McpError(`MCP server ${why || 'closed'}`));
  }

  handle(m) {
    if (!m || m.jsonrpc !== '2.0') return;
    if (m.id !== undefined && m.id !== null && (m.result !== undefined || m.error !== undefined)) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id); clearTimeout(p.timer);
      if (m.error) p.reject(new McpError(m.error.message || 'MCP error', m.error.code));
      else p.resolve(m.result);
      return;
    }
    if (m.method && m.id !== undefined && m.id !== null) {
      // A request from the server. We support ping; everything else (sampling, roots, elicitation) is declined.
      const reply = m.method === 'ping'
        ? { jsonrpc: '2.0', id: m.id, result: {} }
        : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Teknik does not support ${m.method}` } };
      this.transport.send(reply).catch(() => {});
    }
    // Notifications (logging, progress, list_changed) are ignored; tools are re-listed on refresh.
  }

  failAll(err) {
    this.closed = true;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }

  request(method, params, timeoutMs = this.requestTimeoutMs) {
    if (this.closed) return Promise.reject(new McpError('MCP connection is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.transport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'timeout' } }).catch(() => {});
        reject(new McpError(`the MCP server did not answer ${method} in time`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.transport.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }).catch((e) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id); clearTimeout(timer); reject(e);
      });
    });
  }

  notify(method, params) { return this.transport.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }); }

  async connect() {
    await this.transport.start();
    const r = await this.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, 30000);
    this.serverInfo = r && r.serverInfo;
    this.capabilities = (r && r.capabilities) || {};
    await this.notify('notifications/initialized');
    return r;
  }

  async listTools() {
    const out = []; let cursor;
    for (let page = 0; page < 20; page++) {
      const r = await this.request('tools/list', cursor ? { cursor } : {});
      for (const t of (r && r.tools) || []) out.push(t);
      cursor = r && r.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  callTool(name, args, timeoutMs) { return this.request('tools/call', { name, arguments: args || {} }, timeoutMs); }

  async close() { this.failAll(new McpError('closed')); await this.transport.close(); }
}

module.exports = { McpClient, HttpTransport, NodeStdioTransport, McpError, PROTOCOL_VERSION };
