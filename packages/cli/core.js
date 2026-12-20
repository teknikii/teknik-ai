'use strict';
// Teknik Core client for the `teknik` command: JSON requests with a Bearer key, and a server-sent events reader.
// The address always comes from the user's profile (or the command line); there is no default Core.
const { CliError, EXIT } = require('./errors');
const pkg = require('./package.json');

const UA = `teknik-cli/${pkg.version} (node ${process.versions.node}; ${process.platform})`;

class CoreError extends CliError {
  constructor(message, { status, type, retryAfter } = {}) {
    const refused = status === 401 || status === 403;
    super(message, { type: type || (refused ? 'refused' : 'core_error'), exit: refused ? EXIT.refused : EXIT.failed, status });
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

class Core {
  // base: the Core address (no trailing slash). key: a tk_ API key or null for public routes.
  constructor(base, key = null, { timeoutMs = 30000, fetchImpl } = {}) {
    this.base = String(base || '').replace(/\/+$/, '');
    this.key = key;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl || globalThis.fetch;
    if (!this.fetch) throw new CliError('This Node has no fetch. Teknik needs Node 18 or newer.');
  }

  headers(extra = {}) {
    const h = { 'user-agent': UA, accept: 'application/json', ...extra };
    if (this.key) h.authorization = `Bearer ${this.key}`;
    return h;
  }

  async raw(method, path, { body, headers, signal, timeoutMs } = {}) {
    const ctrl = new AbortController();
    const ms = timeoutMs === undefined ? this.timeoutMs : timeoutMs;
    const timer = ms ? setTimeout(() => ctrl.abort(new Error('timeout')), ms) : null;
    if (signal) signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
    try {
      return await this.fetch(this.base + path, {
        method,
        headers: this.headers({ ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(headers || {}) }),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (signal && signal.aborted) throw e;
      const why = ctrl.signal.aborted ? `no answer in ${Math.round(ms / 1000)} s` : (e.cause && (e.cause.code || e.cause.message)) || e.message;
      throw new CoreError(`Could not reach the Teknik Core at ${this.base} (${why}).`, { type: 'unreachable' });
    } finally { if (timer) clearTimeout(timer); }
  }

  // JSON request. Errors in the Core's format {error:{message,type}} become CoreError with status and type.
  async request(method, path, body, opts = {}) {
    const r = await this.raw(method, path, { ...opts, body });
    const text = await r.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (!r.ok) {
      const e = (data && data.error) || {};
      let msg = typeof e === 'string' ? e : e.message;
      if (!msg) msg = r.status === 404 ? `${this.base} answered 404 for ${path}. Is this a Teknik Core address?` : `The Core answered ${r.status} ${r.statusText || ''}`.trim();
      if (r.status === 401) msg = `The Core did not accept this key (${msg}). Run \`teknik login\` to sign in again.`;
      throw new CoreError(msg, { status: r.status, type: typeof e === 'object' ? e.type : undefined, retryAfter: typeof e === 'object' ? e.retry_after : undefined });
    }
    if (data === null && text) throw new CoreError(`${this.base}${path} did not answer with JSON. Is this a Teknik Core address?`, { status: r.status, type: 'bad_response' });
    return data;
  }

  get(path, opts) { return this.request('GET', path, undefined, opts); }
  post(path, body = {}, opts) { return this.request('POST', path, body, opts); }
  patch(path, body = {}, opts) { return this.request('PATCH', path, body, opts); }
  del(path, opts) { return this.request('DELETE', path, undefined, opts); }

  // Server-sent events: yields {event, data} with data parsed as JSON when it is JSON.
  async *sse(method, path, body, opts = {}) {
    const r = await this.raw(method, path, { ...opts, body, timeoutMs: 0, headers: { accept: 'text/event-stream' } });
    if (!r.ok) {
      let msg = `The Core answered ${r.status}`; let type;
      try { const j = JSON.parse(await r.text()); if (j && j.error) { msg = j.error.message || msg; type = j.error.type; } } catch { /* not json */ }
      throw new CoreError(msg, { status: r.status, type });
    }
    yield* readSse(r.body);
  }
}

// Parses an SSE byte stream (a WHATWG ReadableStream or a Node stream) into {event, data} objects.
async function* readSse(stream) {
  const dec = new TextDecoder();
  let buf = '';
  let event = 'message'; let data = [];
  const flush = () => {
    if (!data.length) { event = 'message'; return null; }
    const text = data.join('\n');
    let parsed = text; try { parsed = JSON.parse(text); } catch { /* plain text */ }
    const out = { event, data: parsed };
    event = 'message'; data = [];
    return out;
  };
  for await (const chunk of stream) {
    buf += typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n/)) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + (buf[i] === '\r' ? 2 : 1));
      if (line === '') { const ev = flush(); if (ev) yield ev; continue; }
      if (line.startsWith(':')) continue;
      const c = line.indexOf(':');
      const field = c < 0 ? line : line.slice(0, c);
      const value = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
  }
  // An event not ended by a blank line before the stream closes is dropped, as the SSE standard says.
}

// The Core client for a resolved profile (config.require()). Own-AI profiles have no Core: callers check kind first.
function forProfile(profile, opts) { return new Core(profile.core, profile.api_key, opts); }

module.exports = { Core, CoreError, readSse, forProfile, UA };
