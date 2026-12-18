// Talks to Teknik Core. Cookie session; every non-GET carries the CSRF header.
export class ApiError extends Error {
  constructor(message, status, type) { super(message); this.status = status; this.type = type; }
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

async function parseError(res) {
  let msg = `Request failed (${res.status})`; let type = 'error';
  try { const j = await res.json(); if (j && j.error) { msg = j.error.message || msg; type = j.error.type || type; } } catch { /* not json */ }
  return new ApiError(msg, res.status, type);
}

export async function request(method, path, body, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (method !== 'GET' && method !== 'HEAD') headers['x-teknik-app'] = '1';
  let payload = body;
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && typeof body !== 'string') {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(path, { method, headers, body: payload, credentials: 'same-origin', signal: opts.signal });
  if (res.status === 401 && !opts.allow401) { onUnauthorized(); throw await parseError(res); }
  if (!res.ok) throw await parseError(res);
  if (opts.raw) return res;
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json') ? res.json() : res.text();
}

export const api = {
  get: (p, o) => request('GET', p, undefined, o),
  post: (p, b, o) => request('POST', p, b ?? {}, o),
  patch: (p, b, o) => request('PATCH', p, b ?? {}, o),
  del: (p, o) => request('DELETE', p, undefined, o),

  me: () => request('GET', '/api/me', undefined, { allow401: true }),
  login: (password) => request('POST', '/api/auth/login', { password }, { allow401: true }),
  logout: () => request('POST', '/api/auth/logout', {}),
  status: () => request('GET', '/api/status'),

  uploadFile(file) {
    const name = encodeURIComponent(file.name || 'image');
    return request('POST', `/api/files?name=${name}`, file, { headers: { 'content-type': file.type || 'application/octet-stream' } });
  },
};

// POST a message and stream SSE events back. onEvent(name, data) per event.
export async function streamMessage(convId, body, { signal, onEvent }) {
  const res = await fetch(`/api/conversations/${convId}/messages`, {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'content-type': 'application/json', 'x-teknik-app': '1', accept: 'text/event-stream' },
    body: JSON.stringify({ ...body, stream: true }),
  });
  if (res.status === 401) { onUnauthorized(); throw await parseError(res); }
  if (!res.ok) throw await parseError(res);
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('event-stream')) {
    const j = await res.json();
    onEvent('done', j);
    return;
  }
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
