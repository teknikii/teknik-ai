// Backend for a Teknik Core: same-origin HTTP with the session cookie; every non-GET carries the CSRF header.
// A linked phone (contracts section 46) swaps the transport: the same requests go through the encrypted phone link
// (app/js/link-transport.js) instead of window.fetch, and everything above it works unchanged.
let transport = null; // null: window.fetch, same origin
/** Route every Core request through fn(path, init) (a Response, like fetch), or back to window.fetch with null. */
export function setTransport(fn) { transport = typeof fn === 'function' ? fn : null; }
/** fetch() for Core paths, through the phone link when this app is linked. Use it for raw requests (streams, files). */
export function coreFetch(path, init) { return transport ? transport(path, init) : fetch(path, init); }
export const linked = () => !!transport;
export class ApiError extends Error {
  constructor(message, status, type, extra) { super(message); this.status = status; this.type = type; if (extra) Object.assign(this, extra); }
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

async function parseError(res) {
  let msg = `Request failed (${res.status})`; let type = 'error';
  let extra = null;
  try {
    const j = await res.json();
    if (j && j.error) {
      msg = j.error.message || msg; type = j.error.type || type;
      // A model server that failed: the raw text and the computer (core/backend-errors.js).
      if (typeof j.error.detail === 'string') extra = { detail: j.error.detail, computer: j.error.computer || null, local: j.error.local === true };
    }
  } catch { /* not json */ }
  return new ApiError(msg, res.status, type, extra);
}

export async function request(method, path, body, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (method !== 'GET' && method !== 'HEAD') headers['x-teknik-app'] = '1';
  let payload = body;
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && typeof body !== 'string') {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await coreFetch(path, { method, headers, body: payload, credentials: 'same-origin', signal: opts.signal });
  if (res.status === 401 && !opts.allow401) { onUnauthorized(); throw await parseError(res); }
  if (!res.ok) throw await parseError(res);
  if (opts.raw) return res;
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json') ? res.json() : res.text();
}

export function uploadFile(file) {
  const name = encodeURIComponent(file.name || 'image');
  return request('POST', `/api/files?name=${name}`, file, { headers: { 'content-type': file.type || 'application/octet-stream' } });
}

// POST a message and stream SSE events back. onEvent(name, data) per event.
export async function streamMessage(convId, body, { signal, onEvent }) {
  const res = await coreFetch(`/api/conversations/${convId}/messages`, {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'content-type': 'application/json', 'x-teknik-app': '1', accept: 'text/event-stream' },
    body: JSON.stringify({ ...body, stream: true }),
  });
  if (res.status === 401) { onUnauthorized(); throw await parseError(res); }
  if (!res.ok) throw await parseError(res);
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('event-stream')) { onEvent('done', await res.json()); return; }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
      let event = 'message'; const data = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (!data.length) continue;
      let parsed; try { parsed = JSON.parse(data.join('\n')); } catch { parsed = data.join('\n'); }
      onEvent(event, parsed);
    }
  }
}

// Is a Teknik Core serving this page? /api/me answers JSON (200 or 401) only on a core.
export async function detect() {
  try {
    const res = await fetch('/api/me', { credentials: 'same-origin', headers: { accept: 'application/json' } });
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return { core: false };
    const j = await res.json().catch(() => null);
    if (res.status === 401) return { core: true, signedIn: false };
    return { core: res.ok && !!(j && j.user), signedIn: res.ok && !!(j && j.user), me: j };
  } catch { return { core: false }; }
}

export const backend = { kind: 'core', request, uploadFile, streamMessage };
