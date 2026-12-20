'use strict';
// teknik live: shared terminal sessions (docs/contracts.md section 35). `teknik code --share` and
// `teknik chat --share` share a session with your own Core; this command lists them, mirrors one in this terminal
// (`watch`), sends it a message, interrupts it or stops sharing it. It is a viewer, like the app's Live page.
//
// Also exports createChatShare, the host side used by `teknik chat --share` and /share in the REPL (the same protocol
// as createLiveShare in packages/opencode-plugin/lib.js): chat events go to POST /api/live/:id/events, commands from
// the app come from GET /api/live/:id/host (SSE).
const os = require('os');
const { forProfile, CoreError } = require('../core');
const { CliError, EXIT, usage, needsCore } = require('../errors');
const { dispatch, need, view, human, when } = require('../subcommands');

const enc = encodeURIComponent;
const PREVIEW = 4000;
const preview = (v) => {
  const t = typeof v === 'string' ? v : v == null ? '' : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
  return t.length > PREVIEW ? t.slice(0, PREVIEW) : t;
};
const wait = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

/* ---------------- host: teknik chat --share ---------------- */

// core: the Core client of the chat (a Core profile). info: {conversationId, title, model, folder, version}.
// onCommand(cmd): a message, interrupt or permission_reply from the app. onStopped(reason): sharing ended from the
// other side (the app's "Stop sharing", the key was revoked). warn(text): a note for the terminal.
function createChatShare({ core, info = {}, onCommand = () => {}, onStopped = () => {}, warn = () => {}, flushMs = 150, heartbeatMs = 45000,
  retryMs = [1000, 3000, 10000, 30000] }) {
  let id = null; let mode = null; let lastCmd = 0; let hostAbort = null; let stopping = false; let restarting = null;
  let outbox = []; let flushTimer = null; let posting = Promise.resolve(); let beat = null; let state = 'idle';
  let turn = 0; let part = 0; let textOpen = false; const toolNames = new Map();

  const active = () => !!id;

  async function register() {
    const body = { kind: 'chat', mode, title: info.title || 'Terminal chat', conversation_id: info.conversationId,
      host: os.hostname().slice(0, 255), agent: { name: 'teknik chat', version: info.version || null } };
    if (info.folder) body.folder = String(info.folder).slice(0, 1024);
    const r = await core.post('/api/live', body);
    id = r.id; lastCmd = 0;
    queue({ type: 'hello', agent: 'teknik chat', version: info.version || '', folder: info.folder || '', host: body.host, model: info.model || '' });
    queue({ type: 'status', state });
    openHost();
    return r;
  }

  async function start(m = 'full') {
    if (active()) {
      if (m === mode) return { id, mode, already: true };
      await stop('mode_change');
    }
    mode = m === 'view' ? 'view' : 'full'; stopping = false;
    const r = await register();
    if (!beat) { beat = setInterval(() => { if (active()) queue({ type: 'status', state }); }, heartbeatMs); if (beat.unref) beat.unref(); }
    return { id: r.id, mode: r.mode || mode };
  }

  function queue(ev) {
    if (!active()) return;
    outbox.push(ev);
    if (outbox.length >= 50) flush();
    else if (!flushTimer) { flushTimer = setTimeout(flush, flushMs); if (flushTimer.unref) flushTimer.unref(); }
  }
  function flush() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!outbox.length || !id) return posting;
    const batch = outbox.splice(0, 200); const sid = id;
    posting = posting.then(async () => {
      try { await core.post(`/api/live/${enc(sid)}/events`, { events: batch }); } catch (e) {
        if (e.status === 404 && id === sid && !stopping) await reshare();
        else if (e.status !== 404) warn(`Sharing: could not send to the Core (${e.message})`);
      }
    });
    if (outbox.length) return flush();
    return posting;
  }
  // The Core forgot the session (it restarted): share again under a new id.
  function reshare() {
    if (restarting) return restarting;
    closeHost(); id = null;
    restarting = (async () => {
      try { await register(); warn('Sharing again (the Core restarted).'); } catch (e) { warn(`Could not share again (${e.message}).`); end(); onStopped('host_gone'); }
      finally { restarting = null; }
    })();
    return restarting;
  }

  function openHost() {
    const sid = id;
    const ac = new AbortController(); hostAbort = ac;
    (async () => {
      let attempt = 0;
      while (id === sid && !ac.signal.aborted) {
        let gone = false;
        try {
          for await (const m of core.sse('GET', `/api/live/${enc(sid)}/host${lastCmd ? `?after=${lastCmd}` : ''}`, undefined, { signal: ac.signal })) {
            attempt = 0;
            if (m.event === 'command') await onHostCommand(m.data);
            if (id !== sid) return;
          }
        } catch (e) {
          if (ac.signal.aborted) return;
          if (e instanceof CoreError && e.status === 404) gone = true;
          else if (e instanceof CoreError && (e.status === 401 || e.status === 403)) { warn('The Core refused this key; sharing stopped.'); end(); onStopped('revoked'); return; }
        }
        if (id !== sid || ac.signal.aborted) return;
        if (gone) { if (!stopping) await reshare(); return; }
        await wait(retryMs[Math.min(attempt++, retryMs.length - 1)]);
      }
    })();
  }
  function closeHost() { if (hostAbort) { hostAbort.abort(); hostAbort = null; } }

  async function onHostCommand(c) {
    if (!c || typeof c.seq !== 'number' || c.seq <= lastCmd) return; // each command once
    lastCmd = c.seq;
    if (c.type === 'stop') { end(); onStopped(c.reason || 'stopped'); return; }
    if (mode === 'view') return;
    if (c.type === 'message' || c.type === 'interrupt' || c.type === 'permission_reply') {
      try { await onCommand(c); } catch (e) { warn(`Sharing: ${c.type} failed (${e.message})`); }
    }
  }

  // Local end: no more events or commands.
  function end() {
    closeHost(); id = null; outbox = [];
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (beat) { clearInterval(beat); beat = null; }
  }

  // Stop sharing from this side (/unshare, leaving the chat). The chat itself goes on.
  async function stop(reason = 'unshared') {
    if (!active()) return;
    stopping = true;
    const sid = id;
    outbox.push({ type: 'end', reason });
    await flush();
    await posting;
    if (id === sid) end();
  }

  // ---- the chat turn, mapped to live events ----
  const partId = () => `t${turn}:${part}`;
  function closeText() { if (textOpen) { queue({ type: 'text_end', part_id: partId() }); textOpen = false; part += 1; } }
  function userMessage(text, from = 'terminal') { queue({ type: 'user_message', text: String(text || ''), from: from === 'app' ? 'app' : 'terminal' }); }
  // One SSE event of POST /api/conversations/:id/messages (event, data), as streamTurn sees it.
  function turnEvent(event, data = {}) {
    if (!active()) return;
    switch (event) {
      case 'start': turn += 1; part = 0; textOpen = false; state = 'busy'; queue({ type: 'status', state }); return;
      case 'delta': if (data.text) { textOpen = true; queue({ type: 'text', part_id: partId(), delta: String(data.text) }); } return;
      case 'reasoning': if (data.text) queue({ type: 'reasoning', part_id: partId(), delta: String(data.text) }); return;
      case 'tool_call':
        closeText();
        toolNames.set(data.call_id, data.name);
        queue({ type: 'tool', call_id: String(data.call_id || ''), name: String(data.name || 'tool'), input_preview: preview(data.arguments || {}), status: 'running' });
        return;
      case 'approval_required':
        queue({ type: 'status', state: 'busy', step: `waiting for your OK: ${data.name || 'tool'}${data.computer ? ` on ${data.computer}` : ''}` });
        return;
      case 'tool_result':
        queue({ type: 'tool', call_id: String(data.call_id || ''), name: String(toolNames.get(data.call_id) || data.name || 'tool'), input_preview: '', status: data.ok === false ? 'error' : 'ok', output_preview: preview(data.result) });
        toolNames.delete(data.call_id);
        return;
      case 'done': case 'error': turnEnded(); return;
      default:
    }
  }
  function turnEnded() {
    if (!active()) return;
    closeText();
    if (state !== 'idle') { state = 'idle'; queue({ type: 'status', state }); }
    flush();
  }

  return { start, stop, active, flush: () => flush(), id: () => id, mode: () => mode, userMessage, turnEvent, turnEnded,
    setInfo(next) { Object.assign(info, next); } };
}

/* ---------------- viewer: teknik live ---------------- */

function coreOf(ctx) {
  const p = ctx.config.require(ctx.flags.profile);
  if (p.kind !== 'core') throw needsCore('Live sessions');
  return forProfile(p);
}

const where = (s) => [s.folder, s.remote || s.host, s.computer ? `on ${s.computer}` : null].filter(Boolean).join('  ');

// A live session id, or a unique start of one (4 or more characters) among yours.
async function resolveId(core, ref) {
  const r = String(ref || '').trim();
  if (!/^[\w-]{4,64}$/.test(r)) throw usage(`"${ref}" is not a live session id. \`teknik live\` lists them.`);
  const list = (await core.get('/api/live')).data || [];
  if (list.some((s) => s.id === r)) return r;
  const hits = list.filter((s) => s.id.startsWith(r));
  if (hits.length === 1) return hits[0].id;
  if (hits.length > 1) throw usage(`"${ref}" matches ${hits.length} live sessions. Type more of the id.`);
  throw new CliError(`No live session starts with "${ref}". \`teknik live\` lists them.`, { type: 'not_found' });
}

async function list(ctx) {
  const core = coreOf(ctx);
  const data = (await core.get('/api/live')).data || [];
  const shown = ctx.flags.all ? data : data.filter((s) => s.state !== 'ended');
  view(ctx, (r, c) => {
    if (!r.data.length) return 'Nothing is shared right now. `teknik code --share` or `teknik chat --share` shares a session.';
    return c.render.table(r.data.map((s) => [s.id.slice(0, 8), s.kind, s.mode === 'view' ? 'view' : 'full', s.state + (s.waiting ? ` (${s.waiting} waiting)` : ''),
      s.title || '', where(s), when(s.started_at)]), ['ID', 'KIND', 'MODE', 'STATE', 'TITLE', 'WHERE', 'STARTED'], c.paint);
  });
  return { data: shown };
}

// Prints one live event (human mode). st: {open: whether text is mid-line, thinking}.
function showEvent(ctx, ev, st) {
  const { paint, render } = ctx;
  const out = (s) => ctx.stdout.write(s);
  const err = (s) => ctx.stderr.write(s);
  const endLine = () => { if (st.open) { out('\n'); st.open = false; } };
  switch (ev.type) {
    case 'hello': err(paint.dim(`${ev.agent || 'session'}${ev.version ? ` ${ev.version}` : ''}${ev.model ? `, model ${ev.model}` : ''}${ev.folder ? ` in ${ev.folder}` : ''}${ev.host ? ` on ${ev.host}` : ''}\n`)); return;
    case 'user_message': endLine(); out(`${paint.bold('> ')}${ev.text}${ev.from === 'app' ? paint.dim('  (from the app)') : ''}\n`); return;
    case 'text': if (ev.delta) { out(ev.delta); st.open = !/\n$/.test(ev.delta); } return;
    case 'text_end': endLine(); return;
    case 'reasoning': if (st.thinking && ev.delta) err(paint.dim(ev.delta)); return;
    case 'tool': {
      endLine();
      if (ev.status === 'running') {
        let args = ev.input_preview; try { args = JSON.parse(ev.input_preview); } catch { /* text */ }
        err(`${render.toolCard({ name: `${ev.name}${ev.subagent ? ` (${ev.subagent})` : ''}`, arguments: args || undefined }, null, paint)}\n`);
      } else {
        const body = render.short(ev.output_preview || '', 400).split('\n').map((l) => `    ${l}`).join('\n');
        err(`  ${ev.status === 'error' ? paint.red('failed') : paint.green('done')}${body.trim() ? `\n${body}` : ''}\n`);
      }
      return;
    }
    case 'permission': endLine(); err(paint.yellow(`Waiting for an OK: ${ev.action}${ev.resources && ev.resources.length ? ` ${ev.resources.join(', ')}` : ''}. \`teknik approvals\` answers it.\n`)); return;
    case 'permission_resolved': err(`  ${ev.reply === 'reject' ? paint.red('refused') : paint.green(ev.reply === 'always' ? 'allowed (always)' : 'allowed once')} ${paint.dim(ev.by === 'app' ? 'from the app' : 'in the terminal')}\n`); return;
    case 'status': if (ev.step) { endLine(); err(paint.dim(`(${ev.step})\n`)); } return;
    default:
  }
}

const REASONS = { stopped: 'Sharing was stopped.', unshared: 'Sharing was stopped in the terminal.', host_gone: 'The terminal went away.', revoked: 'The terminal\'s key was revoked.', exit: 'The terminal session ended.' };

async function watch(ctx, args) {
  const core = coreOf(ctx);
  const id = await resolveId(core, need(args, 0, 'the live session id', 'teknik live watch <id>'));
  const s = await core.get(`/api/live/${enc(id)}`);
  const st = { open: false, thinking: ctx.flags.thinking === undefined ? !!ctx.stderr.isTTY : ctx.flags.thinking };
  if (!ctx.json) ctx.note(ctx.paint.dim(`Watching "${s.title || id}"${where(s) ? ` (${where(s)})` : ''}${s.mode === 'view' ? ', view-only' : ''}. Ctrl+C stops watching; the session keeps running.`));
  let after = 0; let ended = null; let attempt = 0; let count = 0;
  const emit = (ev) => {
    count += 1;
    if (ctx.json) ctx.stdout.write(`${JSON.stringify(ev)}\n`);
    else showEvent(ctx, ev, st);
  };
  while (!ended && !(ctx.signal && ctx.signal.aborted)) {
    try {
      for await (const m of core.sse('GET', `/api/live/${enc(id)}/stream${after ? `?after=${after}` : ''}`, undefined, { signal: ctx.signal })) {
        const ev = m.data;
        if (!ev || typeof ev !== 'object') continue;
        if (typeof ev.seq === 'number') { if (ev.seq <= after) continue; after = ev.seq; }
        attempt = 0;
        if (ev.type === 'ended') { ended = ev.reason || 'stopped'; break; }
        emit(ev);
      }
    } catch (e) {
      if (ctx.signal && ctx.signal.aborted) break;
      if (e instanceof CoreError && e.status === 404) { ended = 'gone'; break; }
      if (e instanceof CoreError && (e.status === 401 || e.status === 403)) throw e;
      if (attempt >= 5) throw e;
    }
    if (ended || (ctx.signal && ctx.signal.aborted)) break;
    await wait([500, 1000, 3000, 5000, 10000][Math.min(attempt++, 4)]);
  }
  if (st.open) ctx.stdout.write('\n');
  if (ctx.signal && ctx.signal.aborted && !ended) { ctx.exitCode = EXIT.interrupted; if (!ctx.json) ctx.note('Stopped watching.'); return { id, ended: null, events: count }; }
  if (!ctx.json) ctx.note(ended === 'gone' ? 'That live session is gone.' : `${REASONS[ended] || 'Sharing ended.'} The session keeps running in its terminal.`);
  view(ctx, () => null);
  return { id, ended, events: count };
}

async function send(ctx, args) {
  const core = coreOf(ctx);
  const id = await resolveId(core, need(args, 0, 'the live session id', 'teknik live send <id> <text>'));
  const text = args.slice(1).join(' ').trim();
  if (!text) throw usage('What should it say? teknik live send <id> <text>');
  await liveInput(core, id, { type: 'message', text });
  view(ctx, () => 'Sent.');
  return { id, sent: true };
}

async function interrupt(ctx, args) {
  const core = coreOf(ctx);
  const id = await resolveId(core, need(args, 0, 'the live session id', 'teknik live interrupt <id>'));
  await liveInput(core, id, { type: 'interrupt' });
  view(ctx, () => 'Asked it to stop the answer in progress.');
  return { id, interrupted: true };
}

async function liveInput(core, id, body) {
  try { await core.post(`/api/live/${enc(id)}/input`, body); } catch (e) {
    if (e instanceof CoreError && e.status === 409) throw new CliError('This session is shared view-only: it takes no messages.', { type: 'view_only' });
    if (e instanceof CoreError && e.status === 404) throw new CliError('That live session has ended.', { type: 'not_found' });
    throw e;
  }
}

async function stopShare(ctx, args) {
  const core = coreOf(ctx);
  const id = await resolveId(core, need(args, 0, 'the live session id', 'teknik live stop <id>'));
  try { await core.del(`/api/live/${enc(id)}`); } catch (e) {
    if (e instanceof CoreError && e.status === 404) throw new CliError('That live session has already ended.', { type: 'not_found' });
    throw e;
  }
  view(ctx, () => 'Stopped sharing. The session keeps running in its terminal.');
  return { id, ended: true };
}

const live = {
  name: 'live',
  summary: 'Shared terminal sessions: list, watch one here, send a message, stop sharing',
  usage: 'teknik live [list | watch <id> | send <id> <text> | interrupt <id> | stop <id>]',
  help: `
  teknik live                     sessions shared with your Core (teknik code --share, teknik chat --share)
  teknik live watch <id>          mirror one in this terminal as it happens (Ctrl+C stops watching)
  teknik live send <id> <text>    send it a message, as if typed there (not for view-only sessions)
  teknik live interrupt <id>      stop the answer in progress
  teknik live stop <id>           stop sharing it; the session keeps running in its terminal

An id can be the start of one (4 or more characters). Approvals a shared session waits for are in
\`teknik approvals\`. With --json, watch prints each event as one JSON line.`,
  flags: {
    all: { type: 'boolean', desc: 'list: also sessions that ended in the last 10 minutes' },
    thinking: { type: 'boolean', desc: 'watch: show the model\'s thinking (default on a terminal)' },
  },
  features: ['live.watch'],
  complete(ctx, words) { return words.length ? [] : ['list', 'watch', 'send', 'interrupt', 'stop']; },
  async run(ctx) {
    return dispatch(ctx, 'live', { list, watch, send, interrupt, stop: stopShare }, { def: 'list', aliases: { ls: 'list', tail: 'watch', end: 'stop' } });
  },
  human,
};

module.exports = live;
Object.assign(module.exports, { createChatShare, showEvent, resolveId });
