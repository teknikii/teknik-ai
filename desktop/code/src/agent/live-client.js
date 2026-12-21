// The coding agent on a linked computer, for the Code view in a browser (WP-W1). The agent is `teknik code
// --headless` (OpenCode) running in the project folder on that computer, started through Teknik Core (contract
// section 36) and followed as a live session (section 35). This module gives the agent panel (panel.js) the same
// client it uses for a local `opencode serve` (client.js), so the conversation, tool cards, diffs and the one approval
// card are the same:
//   sessions      the live sessions Teknik Core started in this folder on that computer (GET /api/computers/:pc/sessions)
//   createSession asks first, then POST /api/computers/:pc/sessions {root, path, mode:'full', confirm:true}
//   state(id)     the session so far (GET /api/live/:id), as panel items
//   events        GET /api/live/:id/stream, turned into the OpenCode events model.js reads
//   prompt        POST /api/live/:id/input {type:'message'}; interrupt likewise
//   reply         POST /api/approvals/live:<id>:<request>/decide (the inbox item every live permission is)
// Everything goes to this origin with the signed-in session; the Core checks that the computer and the session are
// the person's own.
import { coreJson } from '../web-host.js';
import { emptyState, applyEvent } from './model.js';
import { dialog } from '../ui.js';

const enc = encodeURIComponent;
const parseJson = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

// OpenCode's edit input as a one-hunk patch, so the card shows what changed (live events carry no patch).
export function editPatch(input) {
  const i = input || {};
  const before = typeof i.oldString === 'string' ? i.oldString : typeof i.old_string === 'string' ? i.old_string : null;
  const after = typeof i.newString === 'string' ? i.newString : typeof i.new_string === 'string' ? i.new_string : null;
  const file = i.filePath || i.path || i.file || '';
  if (before === null || after === null || !file) return null;
  const a = before.split('\n'); const b = after.split('\n');
  const patch = [`@@ -1,${a.length} +1,${b.length} @@`, ...a.map((l) => `-${l}`), ...b.map((l) => `+${l}`)].join('\n');
  return { files: [{ file, status: 'modified', additions: b.length, deletions: a.length, patch }] };
}

// The agent names files by their path on that computer (the hello event says the folder); the Code view names them
// /<root>/<path>/... (adapter-web.js). mem.remote and mem.local hold the two folders.
export function toLocal(p, mem) {
  const s = String(p || '');
  if (!mem || !mem.remote || !mem.local) return s;
  if (s === mem.remote) return mem.local;
  return s.startsWith(`${mem.remote}/`) ? mem.local + s.slice(mem.remote.length) : s;
}
const PATH_KEYS = ['filePath', 'path', 'file'];
const localInput = (input, mem) => { const o = { ...input }; for (const k of PATH_KEYS) if (typeof o[k] === 'string') o[k] = toLocal(o[k], mem); return o; };

// One live event (section 35) as the OpenCode events model.js applies. `mem` keeps what a later event needs: the
// tool inputs (a finished tool's event has none) and whether the agent is busy (status is also the heartbeat).
export function liveToOpencode(ev, sid, mem) {
  const d = (data) => ({ sessionID: sid, ...data });
  const part = (p) => { const s = String(p || ''); const i = s.lastIndexOf(':'); return i > 0 ? { assistantMessageID: s.slice(0, i), ordinal: s.slice(i + 1) } : { assistantMessageID: s, ordinal: '0' }; };
  switch (ev && ev.type) {
    case 'hello': if (ev.folder) mem.remote = String(ev.folder).replace(/\/+$/, ''); return [];
    case 'user_message': return [{ type: 'session.inbox.enqueued', data: d({ inboxID: `u${ev.seq}`, item: { type: 'user', payload: { text: String(ev.text || '') } } }) }];
    case 'text': return [{ type: 'session.text.delta', data: d({ ...part(ev.part_id), delta: String(ev.delta || '') }) }];
    case 'text_end': return [{ type: 'session.text.ended', data: d(part(ev.part_id)) }];
    case 'reasoning': return [{ type: 'session.reasoning.delta', data: d({ ...part(ev.part_id), delta: String(ev.delta || '') }) }];
    case 'tool': {
      const id = String(ev.call_id || `t${ev.seq}`);
      if (ev.status === 'running') {
        const input = localInput(parseJson(ev.input_preview || '{}'), mem);
        mem.inputs.set(id, input);
        return [{ type: 'session.tool.called', data: d({ id, name: ev.name, input }) }];
      }
      const input = mem.inputs.get(id) || {};
      const out = String(ev.output_preview || '');
      if (ev.status === 'ok') {
        const meta = ev.name === 'edit' || ev.name === 'patch' ? editPatch(input) : null;
        return [{ type: 'session.tool.success', data: d({ id, name: ev.name, content: out, metadata: meta || {} }) }];
      }
      return [{ type: 'session.tool.failed', data: d({ id, name: ev.name, content: out, error: { message: out.split('\n')[0].slice(0, 200) || 'failed' } }) }];
    }
    case 'permission': return [{ type: 'permission.asked', data: d({ id: String(ev.request_id), action: String(ev.action || ''), resources: Array.isArray(ev.resources) ? ev.resources.map((r) => toLocal(r, mem)) : [], save: [] }) }];
    case 'permission_resolved': return [{ type: 'permission.replied', data: d({ requestID: String(ev.request_id), reply: ev.reply }) }];
    case 'status': {
      const busy = ev.state === 'busy';
      if (busy === mem.busy) return [];
      mem.busy = busy;
      return [{ type: busy ? 'session.execution.started' : 'session.execution.succeeded', data: d({}) }];
    }
    case 'end': case 'ended': {
      if (mem.ended) return [];
      mem.ended = true;
      const out = [];
      if (mem.busy) { mem.busy = false; out.push({ type: 'session.execution.interrupted', data: d({}) }); }
      out.push({ type: 'session.error', data: d({ message: 'This coding session has ended. Start a new conversation to keep going.' }) });
      return out;
    }
    default: return [];
  }
}

// Reads an SSE body into {id, event, data} blocks.
async function* sse(body) {
  const reader = body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const lines = block.split('\n');
      const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (data) yield data;
    }
  }
}

export function createLiveClient({ computer, root, path, folder, shownFolder, confirm = defaultConfirm }) {
  const base = `/api/computers/${enc(computer)}`;
  const mems = new Map(); // live id -> {inputs, busy, ended, seq, remote, local}
  const local = `/${root}${path ? `/${path}` : ''}`;
  const freshMem = () => ({ inputs: new Map(), busy: false, ended: false, seq: 0, remote: '', local });
  const memOf = (id) => { if (!mems.has(id)) mems.set(id, freshMem()); return mems.get(id); };
  let handler = null; let watching = null; let watchAbort = null; let reconnect = () => {};
  let asked = false;

  function watch(id) {
    if (watching === id) return;
    if (watchAbort) watchAbort.abort();
    watching = id; watchAbort = new AbortController();
    const signal = watchAbort.signal;
    (async () => {
      let first = true;
      while (!signal.aborted && watching === id) {
        const mem = memOf(id);
        try {
          const r = await fetch(`/api/live/${enc(id)}/stream?after=${mem.seq}`, { credentials: 'same-origin', headers: { accept: 'text/event-stream' }, signal });
          if (r.status === 404) { feed(id, { type: 'ended', seq: mem.seq + 1 }); return; }
          if (!r.ok || !r.body) throw new Error(`stream ${r.status}`);
          if (!first) reconnect();
          first = false;
          for await (const data of sse(r.body)) {
            let ev; try { ev = JSON.parse(data); } catch { continue; }
            feed(id, ev);
            if (ev.type === 'ended') return;
          }
        } catch (e) { if (signal.aborted) return; }
        await new Promise((res) => setTimeout(res, 1000));
      }
    })();
  }
  function feed(id, ev) {
    const mem = memOf(id);
    if (typeof ev.seq === 'number') { if (ev.seq <= mem.seq && ev.type !== 'ended') return; mem.seq = Math.max(mem.seq, ev.seq); }
    if (!handler) return;
    for (const o of liveToOpencode(ev, id, mem)) handler(o);
  }

  const client = {
    url: '', directory: folder, live: true,
    async events({ onEvent, onReconnect = () => {}, signal }) {
      handler = onEvent; reconnect = onReconnect;
      if (signal) signal.addEventListener('abort', () => { handler = null; if (watchAbort) watchAbort.abort(); watching = null; }, { once: true });
      return new Promise((res) => { if (signal) signal.addEventListener('abort', res, { once: true }); });
    },
    // The sessions Teknik Core started in this folder on that computer, newest first.
    async sessions() {
      const [mine, live] = await Promise.all([coreJson('GET', `${base}/sessions`), coreJson('GET', '/api/live').catch(() => ({ data: [] }))]);
      const byId = new Map(((live && live.data) || []).map((s) => [s.id, s]));
      return ((mine && mine.data) || []).filter((s) => s.root === root && (s.path || '') === (path || '')).map((s) => {
        const l = byId.get(s.live_id) || {};
        return { id: s.live_id, title: l.title && l.title !== 'OpenCode' ? l.title : `Session ${new Date(s.started_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`, busy: l.state === 'busy', started_at: s.started_at };
      }).sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
    },
    async createSession() {
      if (!asked) {
        const ok = await confirm({ computer, folder: shownFolder || (path ? `${root}/${path}` : root) });
        if (!ok) throw Object.assign(new Error('Not started'), { cancelled: true });
        asked = true;
      }
      const r = await coreJson('POST', `${base}/sessions`, { root, path, mode: 'full', confirm: true });
      memOf(r.live_id);
      watch(r.live_id);
      return { id: r.live_id };
    },
    // The session so far, as the panel shows it, and from here on followed live.
    async state(id) {
      const s = await coreJson('GET', `/api/live/${enc(id)}`);
      const mem = freshMem();
      if (s.folder) mem.remote = String(s.folder).replace(/\/+$/, '');
      mems.set(id, mem);
      const st = emptyState(id);
      for (const ev of s.events || []) { if (typeof ev.seq === 'number') mem.seq = Math.max(mem.seq, ev.seq); for (const o of liveToOpencode(ev, id, mem)) applyEvent(st, o); }
      st.busy = s.state === 'busy'; mem.busy = st.busy;
      if (s.state === 'ended' && !mem.ended) { for (const o of liveToOpencode({ type: 'ended' }, id, mem)) applyEvent(st, o); }
      watch(id);
      return st;
    },
    async messages() { return []; },
    async prompt(id, text) {
      try { await coreJson('POST', `/api/live/${enc(id)}/input`, { type: 'message', text }); }
      catch (e) { if (e.status === 404) throw new Error('This coding session has ended. Start a new conversation to keep going.'); throw e; }
      return null;
    },
    async interrupt(id) { await coreJson('POST', `/api/live/${enc(id)}/input`, { type: 'interrupt' }); },
    async switchAgent() { /* sessions on a computer always use the build agent */ },
    async permissions() { return []; },
    async reply(id, requestID, decision) {
      const word = decision === 'reject' ? 'refuse' : decision;
      try { await coreJson('POST', `/api/approvals/${enc(`live:${id}:${requestID}`)}/decide`, { decision: word }); }
      catch (e) { if (e.status === 404) return; throw e; }
    },
    async forms() { return []; },
    async formReply() { throw new Error('Questions with forms are answered in the terminal session'); },
    async formCancel() {},
    async shellOutput() { return null; },
    stop: () => { if (watchAbort) watchAbort.abort(); watching = null; },
  };
  return client;
}

function defaultConfirm({ computer, folder }) {
  return dialog({ title: `Start a coding session on ${computer}?`,
    message: `OpenCode runs in ${folder} on ${computer} with your AI and can change files in this folder. It asks before each command, here and in Waiting for you.`,
    okText: 'Start' });
}

// What the panel's runner needs (runner.js has the same shape): always ready, the work happens on the computer.
export function createLiveAgent(opts) {
  const client = createLiveClient(opts);
  return {
    live: true,
    // The session is mirrored into the chat history by the Teknik plugin on that computer.
    mirrors: true,
    modes: false,
    where: opts.computer,
    runner({ onChange = () => {} } = {}) {
      return {
        status: 'idle', error: null, log: '', plan: null, progress: null,
        async ensure() { if (this.status !== 'ready') { this.status = 'ready'; onChange(); } return client; },
        async install() { return this.ensure(); },
        async stop() { client.stop(); },
      };
    },
    client,
  };
}
