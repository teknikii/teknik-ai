'use strict';
// A small client for the Teknik Core HTTP API, used by `teknik-core` (TUI and CLI) and by the desktop app
// for the Memory and Context pages. {url, key}: the Core's address and a Teknik API key.
function coreClient({ url, key, fetchImpl = fetch, timeoutMs = 15000 }) {
  const base = String(url || '').replace(/\/+$/, '').replace(/^ws(s?):/, 'http$1:');
  async function call(method, p, body) {
    if (!base) throw Object.assign(new Error('this computer is not linked to a Teknik Core'), { code: 'no_core' });
    if (!key) throw Object.assign(new Error('add a Teknik API key in Settings (in Teknik: Settings, API keys) so this computer can read your memories and chat settings'), { code: 'needs_key' });
    const r = await fetchImpl(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-teknik-app': '1' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error((j.error && (j.error.message || j.error)) || `Teknik Core answered HTTP ${r.status}`), { status: r.status, code: 'core_error' });
    return j;
  }
  return {
    call,
    memories: ({ q } = {}) => call('GET', `/api/memories${q ? `?q=${encodeURIComponent(q)}` : ''}`).then((j) => j.data),
    memoryOverview: () => call('GET', '/api/memories/overview'),
    addMemory: (text) => call('POST', '/api/memories', { text }),
    editMemory: (id, text) => call('PATCH', `/api/memories/${encodeURIComponent(id)}`, { text }),
    forgetMemory: (id) => call('DELETE', `/api/memories/${encodeURIComponent(id)}`),
    history: () => call('GET', '/api/settings').then((s) => s.history || { recent: 0, summarize: false }),
    setHistory: (h) => call('PATCH', '/api/settings', { history: h }).then((s) => s.history),
  };
}

module.exports = { coreClient };
