// A small client for `opencode serve` (OpenCode 2.6.4's HTTP API), the engine `teknik code` runs. The server only
// listens on 127.0.0.1 and wants basic auth (user `opencode`, our random password). Every call names the project
// folder in x-opencode-directory. No DOM here: Node tests and the real-OpenCode check use it as it is.
//
// Routes used: GET /api/event (SSE), GET/POST /api/session, GET /api/session/:id/message, POST
// /api/session/:id/prompt, POST /api/session/:id/interrupt, POST /api/session/:id/agent, GET
// /api/session/:id/permission, POST /api/session/:id/permission/:rid/reply {decision}, GET /api/session/:id/form,
// POST /api/session/:id/form/:fid/reply {answer}, DELETE /api/session/:id/form/:fid, GET /api/shell/:id/output.

export class OpencodeError extends Error {
  constructor(message, { status = 0, tag = null } = {}) { super(message); this.status = status; this.tag = tag; }
}

const enc = (s) => encodeURIComponent(s);

export function createClient({ url, password, directory, fetchImpl = (...a) => fetch(...a) }) {
  const base = String(url).replace(/\/+$/, '');
  const auth = `Basic ${btoa(`opencode:${password}`)}`;
  const headers = (extra = {}) => ({ authorization: auth, 'x-opencode-directory': enc(directory), ...extra });

  async function call(method, path, body, { signal } = {}) {
    let r;
    try {
      r = await fetchImpl(`${base}${path}`, { method, signal, headers: headers(body !== undefined ? { 'content-type': 'application/json' } : {}), body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new OpencodeError(`The coding agent is not answering (${e.message || e}).`);
    }
    if (r.status === 204) return null;
    const text = await r.text();
    let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!r.ok) throw new OpencodeError((j && j.message) || `The coding agent answered ${r.status}.`, { status: r.status, tag: j && j._tag });
    return j;
  }

  // Follows GET /api/event and calls onEvent(event) for each one. Reconnects after a dropped stream (onReconnect is
  // told, since events in between are missed) until signal aborts. Returns a promise that ends with the signal.
  async function events({ onEvent, onReconnect = () => {}, onError = () => {}, signal, retryMs = 1000 }) {
    let first = true;
    while (!signal || !signal.aborted) {
      try {
        const r = await fetchImpl(`${base}/api/event`, { headers: headers({ accept: 'text/event-stream' }), signal });
        if (!r.ok || !r.body) throw new OpencodeError(`The coding agent's event stream answered ${r.status}.`, { status: r.status });
        if (!first) onReconnect();
        first = false;
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
            if (!data) continue;
            let ev; try { ev = JSON.parse(data); } catch { continue; }
            try { onEvent(ev); } catch (e) { onError(e); }
          }
        }
      } catch (e) {
        if (signal && signal.aborted) return;
        onError(e);
      }
      if (signal && signal.aborted) return;
      await new Promise((res) => setTimeout(res, retryMs));
    }
  }

  return {
    url: base, directory,
    events,
    sessions: async () => ((await call('GET', '/api/session')) || {}).data || [],
    createSession: async ({ agent } = {}) => (await call('POST', '/api/session', agent ? { agent } : {})).data,
    messages: async (id) => ((await call('GET', `/api/session/${enc(id)}/message`)) || {}).data || [],
    prompt: async (id, text) => (await call('POST', `/api/session/${enc(id)}/prompt`, { text })).data,
    interrupt: async (id) => call('POST', `/api/session/${enc(id)}/interrupt`),
    switchAgent: (id, agent) => call('POST', `/api/session/${enc(id)}/agent`, { agent }),
    permissions: async (id) => ((await call('GET', `/api/session/${enc(id)}/permission`)) || {}).data || [],
    // decision: 'once' | 'always' | 'reject' (OpenCode 2.6.4's permission.reply takes `decision`).
    reply: (id, requestID, decision) => call('POST', `/api/session/${enc(id)}/permission/${enc(requestID)}/reply`, { decision }),
    forms: async (id) => ((await call('GET', `/api/session/${enc(id)}/form`)) || {}).data || [],
    formReply: (id, formID, answer) => call('POST', `/api/session/${enc(id)}/form/${enc(formID)}/reply`, { answer }),
    formCancel: (id, formID) => call('DELETE', `/api/session/${enc(id)}/form/${enc(formID)}`),
    shellOutput: async (shellID, cursor = 0) => ((await call('GET', `/api/shell/${enc(shellID)}/output?cursor=${Number(cursor) || 0}`)) || {}).data || null,
  };
}
