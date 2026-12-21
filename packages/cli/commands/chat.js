'use strict';
// teknik chat: an interactive chat in the terminal with streaming answers, model pick, Hands-on mode, attachments,
// quick prompts, and approvals answered inline. Also the shared conversation helpers that ask, chats, open and
// approvals use (exported as properties of this module; the router only reads the command).
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { forProfile, CoreError } = require('../core');
const { CliError, EXIT, usage, needsCore } = require('../errors');
const { openUrl } = require('../open');
const { createChatShare } = require('./live');
const perms = require('../permissions');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT_FILE = 200 * 1024;
const MAX_UPLOAD = 25 * 1024 * 1024;
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
const COMPUTER_NAME = /^[\w.@-]{1,80}$/; // contracts section 31
const ELSEWHERE = Symbol('answered elsewhere');
const APP = Symbol('a message from the app');
const DECISION_WORDS = { once: 'once', allow: 'once', yes: 'once', y: 'once', o: 'once', always: 'always', a: 'always', refuse: 'refuse', deny: 'refuse', no: 'refuse', n: 'refuse', r: 'refuse', d: 'refuse' };

/* ---------------- shared helpers ---------------- */

// The Core client for this run, for what only a Core has (approvals, opening a chat in the app). Own-AI profiles get
// exit 4 naming the feature.
function coreFor(ctx, feature) {
  const p = ctx.config.require(ctx.flags.profile);
  if (p.kind !== 'core') throw needsCore(feature);
  return { core: forProfile(p), profile: p };
}

// The client for chatting: the Core for a Core profile, the own-AI backend (packages/cli/local, the same /api paths)
// for an own-AI profile. core.local is true for the latter.
async function clientOf(ctx) {
  const p = ctx.config.require(ctx.flags.profile);
  if (p.kind !== 'local') return { core: forProfile(p), profile: p };
  return { core: await require('../local').clientFor(ctx), profile: p };
}

function partsText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (p && p.type === 'text' ? p.text : p && p.type === 'image_url' ? '[image]' : '')).filter(Boolean).join('\n');
  return c === null || c === undefined ? '' : String(c);
}

const modeName = (m) => (m === 'cowork' ? 'Hands-on' : 'Chat');
const PERM_LABEL = { ask: 'Ask', edits: 'Accept edits', auto: 'Auto', plan: 'Plan', bypass: 'Bypass' };
const SHIFT_TAB = '\x1b[Z';
const sourceName = (s) => ({ cli: 'Terminal', editor: 'Code' }[s] || '');

// A conversation id, or a unique start of one (at least 4 characters) among the newest 200.
async function resolveConversation(core, ref) {
  const r = String(ref || '').trim().toLowerCase();
  if (!r) throw usage('Which conversation? Pass its id (see `teknik chats`).');
  if (UUID.test(r)) return r;
  if (!/^[0-9a-f-]{4,36}$/.test(r)) throw usage(`"${ref}" is not a conversation id. \`teknik chats\` lists them.`);
  const list = (await core.get('/api/conversations?limit=200')).data || [];
  const hits = list.filter((c) => String(c.id).startsWith(r));
  if (hits.length === 1) return hits[0].id;
  if (hits.length > 1) throw usage(`"${ref}" matches ${hits.length} conversations. Type more of the id.`);
  throw new CliError(`No conversation starts with "${ref}". \`teknik chats\` lists them.`, { type: 'not_found' });
}

async function latestConversation(core) {
  const list = (await core.get('/api/conversations?limit=1')).data || [];
  if (!list.length) throw new CliError('There are no conversations yet.', { type: 'not_found' });
  return list[0].id;
}

// Attachments: images are uploaded to the Core (/api/files) and sent as image parts; text files go in as text.
async function filePart(core, file, { cwd = process.cwd(), signal } = {}) {
  const abs = path.resolve(cwd, file);
  let st;
  try { st = fs.statSync(abs); } catch { throw usage(`There is no file ${file}.`); }
  if (!st.isFile()) throw usage(`${file} is not a file.`);
  const ext = path.extname(abs).toLowerCase();
  const name = path.basename(abs);
  if (IMAGE_TYPES[ext]) {
    if (st.size > MAX_UPLOAD) throw usage(`${file} is over 25 MB.`);
    // Own AI: no file store; the picture goes to the provider inside the message, as the app does.
    if (core.local) return { type: 'image_url', image_url: { url: `data:${IMAGE_TYPES[ext]};base64,${fs.readFileSync(abs).toString('base64')}` } };
    const r = await core.fetch(`${core.base}/api/files?name=${encodeURIComponent(name)}`, {
      method: 'POST', headers: core.headers({ 'content-type': IMAGE_TYPES[ext] }), body: fs.readFileSync(abs), signal,
    });
    const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* not json */ }
    if (!r.ok) throw new CoreError(`Could not upload ${name}: ${(j && j.error && j.error.message) || r.status}`, { status: r.status, type: j && j.error && j.error.type });
    return { type: 'image_url', image_url: { url: j.url || `/api/files/${j.id}` } };
  }
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) throw usage(`${file} is not a text file or an image (png, jpg, gif, webp, bmp).`);
  let body = buf.toString('utf8');
  let note = '';
  if (buf.length > MAX_TEXT_FILE) { body = buf.subarray(0, MAX_TEXT_FILE).toString('utf8'); note = `\n[cut at ${MAX_TEXT_FILE / 1024} KB of ${Math.round(buf.length / 1024)} KB]`; }
  return { type: 'text', text: `File ${name}:\n\`\`\`${ext.slice(1)}\n${body.replace(/\n$/, '')}\n\`\`\`${note}` };
}

// A web page through the Core's fetch_url tool, as a text part.
async function urlPart(core, url, { signal } = {}) {
  if (!/^https?:\/\//i.test(url)) throw usage(`--url takes a web address starting with http:// or https://, not ${url}`);
  if (core.local) throw needsCore('Reading a web page');
  const r = await core.post('/api/tools/fetch_url/run', { args: { url } }, { signal, timeoutMs: 120000 });
  if (!r.ok) throw new CliError(`Could not read ${url}: ${String(r.result).slice(0, 300)}`, { type: 'fetch_failed' });
  return { type: 'text', text: `Web page ${url}:\n${r.result}` };
}

// Message content from text plus extra parts: a plain string when it is only text.
function buildContent(text, parts = []) {
  const t = String(text || '').trim();
  if (!parts.length) return t;
  if (parts.every((p) => p.type === 'text')) return [t, ...parts.map((p) => p.text)].filter(Boolean).join('\n\n');
  return [...(t ? [{ type: 'text', text: t }] : []), ...parts];
}

// Answers a waiting Hands-on call. Uses the approvals inbox; an older Core without it gets the per-chat route.
async function decideCall(core, convId, callId, decision) {
  try {
    return await core.post(`/api/approvals/${encodeURIComponent(`conv:${convId}:${callId}`)}/decide`, { decision });
  } catch (e) {
    if (!(e instanceof CoreError) || e.status !== 404 || !/^no route/.test(e.message)) throw e;
    if (decision === 'always') throw new CliError('This Core is too old for "always" from the terminal. Allow it once, or turn on auto-approve in Settings.', { type: 'always_not_available' });
    await core.post(`/api/conversations/${convId}/approvals`, { call_id: callId, approve: decision === 'once' });
    return { decision, status: decision === 'once' ? 'allowed' : 'refused' };
  }
}

function approvalWord(v) {
  if (v === undefined || v === null || v === '' || v === 'ask') return 'ask';
  const d = DECISION_WORDS[String(v).toLowerCase()];
  if (!d) throw usage('--approve is ask, once, always or refuse.');
  return d;
}

/**
 * Streams one turn. Text goes to `out` as it arrives (human mode), thinking and tool cards to `err`.
 * approve: 'ask' | 'once' | 'always' | 'refuse'; ask(call) -> decision is used for 'ask' (no ask -> refuse + note).
 * Returns {conversation_id, message_id, model, content, reasoning, tool_events, approvals, usage, partial, error}.
 */
async function streamTurn({ core, convId, content, model, ctx, approve = 'ask', ask, signal, thinking, quiet = false, onEvent }) {
  const paint = ctx.paint; const render = ctx.render;
  const out = (s) => { if (!quiet) ctx.write(s); };
  const err = (s) => { if (!quiet && !ctx.json) ctx.stderr.write(s); };
  const res = { conversation_id: convId, message_id: null, model: null, content: '', reasoning: '', tool_events: [], approvals: [], usage: null, partial: false, error: null };
  const calls = new Map();
  let atLineStart = true; let inThinking = false;
  const endText = () => { if (!atLineStart) { out('\n'); atLineStart = true; } };
  const endThinking = () => { if (inThinking) { err('\n'); inThinking = false; } };
  const body = { content, stream: true };
  if (model) body.model = model;
  try {
    for await (const { event, data } of core.sse('POST', `/api/conversations/${convId}/messages`, body, { signal })) {
      if (onEvent) { try { onEvent(event, data || {}); } catch { /* a shared copy never breaks the chat */ } }
      if (event === 'start') { res.model = data.model || null; continue; }
      if (event === 'reasoning') {
        res.reasoning += data.text || '';
        if (thinking) { if (!inThinking) { endText(); err(paint.dim('thinking: ')); inThinking = true; } err(paint.dim(data.text || '')); }
        continue;
      }
      if (event === 'delta') { endThinking(); res.content += data.text || ''; out(data.text || ''); if (data.text) atLineStart = /\n$/.test(data.text); continue; }
      if (event === 'tool_call') {
        endThinking(); endText();
        calls.set(data.call_id, data);
        err(`${render.toolCard({ name: data.name, arguments: data.arguments, computer: data.computer }, null, paint)}\n`);
        // Permission modes: say when the mode let a step run without asking (Ask mode asks, so nothing to say there).
        const pm = data.permission;
        if (pm && pm.decision === 'allow' && pm.mode && pm.mode !== 'ask' && !['read', 'app'].includes(pm.category)) err(`${paint.dim(`  allowed by ${PERM_LABEL[pm.mode] || pm.mode}${pm.reason ? `: ${pm.reason}` : ''}`)}\n`);
        continue;
      }
      if (event === 'approval_required') {
        let decision = approve;
        if (decision === 'ask') {
          if (ask) decision = await ask(data, signal);
          else { decision = 'refuse'; if (!ctx.json) ctx.note(paint.yellow(`Refused ${data.name}: there is no terminal to ask in. Pass --approve once (or always) to allow it.`)); }
        }
        if (decision === 'elsewhere') { // answered in the app (or the approvals inbox) while the terminal was asking
          res.approvals.push({ call_id: data.call_id, name: data.name, decision: null, status: 'elsewhere', computer: data.computer || null });
          err(`  ${paint.dim('answered in the app')}\n`);
          continue;
        }
        let d;
        try { d = await decideCall(core, convId, data.call_id, decision); } catch (e) {
          // Gone meanwhile: the turn was stopped, it timed out, or someone decided it elsewhere (the app, the inbox).
          if (!(e instanceof CoreError) || e.status !== 404) throw e;
          res.approvals.push({ call_id: data.call_id, name: data.name, decision, status: 'gone' });
          if (!(signal && signal.aborted)) err(`  ${paint.dim('already decided elsewhere or no longer waiting')}\n`);
          continue;
        }
        res.approvals.push({ call_id: data.call_id, name: data.name, decision, status: d.status || null, computer: data.computer || null });
        err(`  ${decision === 'refuse' ? paint.red('refused') : paint.green(decision === 'always' ? 'allowed (always)' : 'allowed once')}\n`);
        continue;
      }
      if (event === 'tool_result') {
        const call = calls.get(data.call_id) || { name: data.name };
        res.tool_events.push({ call_id: data.call_id, name: data.name, arguments: call.arguments, ok: data.ok, result: data.result, computer: data.computer || call.computer || null, ...(data.file ? { file: data.file } : {}), ...(call.permission ? { permission: call.permission } : {}) });
        const mark = data.ok === false ? paint.red('failed') : paint.green('done');
        const body2 = render.short(data.result || '', 400).split('\n').map((l) => `    ${l}`).join('\n');
        err(`  ${mark}${body2.trim() ? `\n${body2}` : ''}\n`);
        continue;
      }
      if (event === 'done') { if (data) { res.message_id = data.message_id || null; res.model = data.model || res.model; res.usage = data.usage || null; res.partial = !!data.partial; } continue; }
      if (event === 'error') { res.error = (data && data.message) || 'the model stopped with an error'; res.partial = true; if (data && data.message_id) res.message_id = data.message_id; }
    }
  } catch (e) {
    if (signal && signal.aborted) { res.partial = true; res.error = 'stopped'; } else throw e;
  }
  endThinking(); endText();
  return res;
}

// Shows a conversation's messages (Core shape) as text.
function renderConversation(conv, paint, render, { last } = {}) {
  const results = {};
  for (const m of conv.messages || []) if (m.role === 'tool') results[m.tool_call_id] = { ok: m.ok, content: partsText(m.content) };
  let msgs = (conv.messages || []).filter((m) => m.role !== 'tool' && !(m.role === 'assistant' && !partsText(m.content) && !(m.tool_calls || []).length));
  if (last) msgs = msgs.slice(-last);
  return msgs.map((m) => render.message({ role: m.role, content: partsText(m.content), thinking: m.reasoning, tool_calls: m.tool_calls }, paint, results)).join('\n\n');
}

/* ---------------- desktop app ---------------- */

const isElf = (f) => { try { const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(4); fs.readSync(fd, b, 0, 4, 0); fs.closeSync(fd); return b.toString('latin1') === '\x7fELF'; } catch { return false; } };

// The installed desktop app, or null. TEKNIK_DESKTOP_BIN wins. On Linux /usr/bin/teknik may be this command's own
// wrapper, so only a real program (ELF) counts there.
function findDesktop(env = process.env, platform = process.platform) {
  if (env.TEKNIK_DESKTOP_BIN) return fs.existsSync(env.TEKNIK_DESKTOP_BIN) ? env.TEKNIK_DESKTOP_BIN : null;
  const home = env.HOME || env.USERPROFILE || require('os').homedir();
  let list = [];
  if (platform === 'darwin') {
    for (const root of ['/Applications', path.join(home, 'Applications')]) list.push(path.join(root, 'Teknik.app', 'Contents', 'MacOS', 'Teknik'), path.join(root, 'Teknik.app', 'Contents', 'MacOS', 'teknik'));
    return list.find((f) => fs.existsSync(f)) || null;
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    list = [path.join(local, 'Teknik', 'teknik.exe'), path.join(local, 'Programs', 'Teknik', 'teknik.exe'), path.join(env.ProgramFiles || 'C:\\Program Files', 'Teknik', 'teknik.exe')];
    return list.find((f) => fs.existsSync(f)) || null;
  }
  list = ['/usr/bin/teknik', '/opt/Teknik/teknik', '/opt/teknik/teknik'].filter(isElf);
  for (const dir of [path.join(home, 'Applications'), path.join(home, '.local', 'bin')]) {
    try { for (const n of fs.readdirSync(dir)) if (/^teknik.*\.appimage$/i.test(n)) list.push(path.join(dir, n)); } catch { /* no folder */ }
  }
  return list.find((f) => fs.existsSync(f)) || null;
}

function launchDesktop(bin, args, { spawnFn = require('child_process').spawn } = {}) {
  try {
    const child = spawnFn(bin, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

// Opens a conversation in the desktop app or the browser. how: 'auto' | 'desktop' | 'browser' | 'print'.
function openConversation(ctx, profile, id, how = 'auto') {
  if (!profile || profile.kind === 'local') throw new CliError(`Own-AI chats live on this computer, not in the app. See it with \`teknik chats show ${String(id).slice(0, 8)}\`.`, { type: 'needs_core', exit: EXIT.needsCore });
  const url = `${profile.core}/c/${id}`;
  if (how === 'print') return { id, url, opened: null };
  if (how !== 'browser') {
    const bin = findDesktop(ctx.env);
    if (bin && launchDesktop(bin, ['--open', id])) return { id, url, opened: 'desktop', app: bin };
    if (how === 'desktop') throw new CliError('The Teknik desktop app is not installed here (or set TEKNIK_DESKTOP_BIN to it). Use --browser to open the chat in your browser.', { type: 'no_desktop' });
  }
  if (openUrl(url)) return { id, url, opened: 'browser' };
  throw new CliError(`Could not open a browser. The chat is at ${url}`, { type: 'no_browser' });
}

/* ---------------- the REPL ---------------- */

// Lines from stdin: a readline with editing and history on a terminal, plain lines from a pipe.
class Lines {
  constructor(input, output, { tty, onInterrupt, onShiftTab }) {
    this.rl = readline.createInterface({ input, output: tty ? output : undefined, terminal: !!tty, historySize: 200 });
    this.output = output; this.tty = tty;
    this.queue = []; this.waiting = null; this.closed = false;
    this.rl.on('line', (l) => { if (this.waiting) { const w = this.waiting; this.waiting = null; w(l); } else this.queue.push(l); });
    this.rl.on('close', () => { this.closed = true; if (this.waiting) { const w = this.waiting; this.waiting = null; w(null); } });
    if (tty) this.rl.on('SIGINT', () => onInterrupt && onInterrupt());
    // Shift+Tab at the prompt switches the permission mode (as in the app). readline would type the key's escape
    // code into the line, so the key is taken before it gets there.
    if (tty && onShiftTab && typeof this.rl._ttyWrite === 'function') {
      const write = this.rl._ttyWrite.bind(this.rl);
      this.rl._ttyWrite = (s, key) => {
        if (key && key.name === 'tab' && key.shift) { if (this.main !== false || this.waiting) onShiftTab(); return; }
        write(s, key);
      };
    }
  }

  // Hands the main prompt something from elsewhere (a message from the app) instead of a typed line. false when the
  // main prompt is not the one waiting (an approval question, a /model pick, or a turn is running).
  offer(item) {
    if (!this.waiting || !this.main) return false;
    const w = this.waiting; this.waiting = null; w(item);
    return true;
  }

  // Next line, or null at the end of input. prompt goes to stderr only when there is someone to read it.
  next(prompt = '', show = true) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.resolve(null);
    if (show && prompt) { if (this.tty) { this.rl.setPrompt(prompt); this.rl.prompt(); } else this.output.write(prompt); }
    return new Promise((resolve) => { this.waiting = resolve; });
  }

  close() { this.rl.close(); }
}

const HELP = `Type a message and press Enter. End a line with \\ to keep typing on the next line.
  /model [id]       show or change the model (no id: pick from a list)
  /models           list the models
  /mode [chat|hands-on]  show or switch Chat / Hands-on mode
  /computer [name]  show or pick the computer Hands-on uses in this chat (/computer default: your default)
  /attach <file>    attach an image or text file to the next message (/detach clears)
  /prompts          list quick prompts from plugins; /prompt <name> [more text] sends one
  /title <text>     rename this conversation
  /new              start a new conversation
  /history [n]      show the last n messages (default 10)
  /approvals        what is waiting for your OK
  /permissions [mode]  show or switch the permission mode: ask, edits, auto, plan or bypass (Shift+Tab cycles)
  /approve [mode]   in Plan mode: approve the plan and build (in auto, or edits or ask)
  /open [browser]   open this conversation in the desktop app or the browser
  /share [view]     share this chat with your Core: the app can watch, send messages and stop it (view: watch only)
  /unshare          stop sharing (the chat goes on here)
  /thinking on|off  show or hide the model's thinking
  /id               print the conversation id
  /exit             leave (Ctrl+D also works)`;

async function modelList(core) {
  const st = await core.get('/api/status');
  return { models: (st.models || []).filter((m) => m.available !== false && !m.deprecated), def: st.default_model || null };
}

const chat = {
  name: 'chat',
  summary: 'Chat with Teknik in the terminal (streaming, models, Hands-on, attachments, approvals)',
  usage: 'teknik chat [--model id] [--hands-on] [--computer name] [--mode ask|edits|auto|plan|bypass] [--continue id | --last] [--project id] [--share[=view]] [-f file]...',
  help: `Answers stream as they come. Tool calls show as cards; Hands-on actions ask for your OK right in the chat
(o = allow once, a = always allow, r = refuse). Type /help inside for the commands.

Without a terminal, each line on stdin is one message and --approve decides approvals (otherwise they are
refused). With --json the replies come back as one JSON value at the end.

--share shares the chat with your Core while it runs: the app (and \`teknik live\`) shows it live, and its messages
are answered here as if typed. --share=view lets the app watch only. /unshare or leaving stops sharing.`,
  flags: {
    model: { type: 'string', short: 'm', value: 'id', desc: 'model for this chat (see /models)' },
    'hands-on': { type: 'boolean', desc: 'Hands-on mode: Teknik can work on your computer, with your OK' },
    computer: { type: 'string', value: 'name', desc: 'Hands-on on this computer (implies --hands-on; see teknik computers)' },
    continue: { type: 'string', short: 'c', value: 'id', desc: 'continue a conversation (id or the start of one)' },
    last: { type: 'boolean', desc: 'continue the most recent conversation' },
    project: { type: 'string', value: 'id', desc: 'start the chat in a project' },
    title: { type: 'string', value: 'text', desc: 'title for a new conversation' },
    file: { type: 'string', short: 'f', value: 'path', multiple: true, desc: 'attach to the first message (repeatable)' },
    approve: { type: 'string', value: 'ask|once|always|refuse', desc: 'how to answer approvals (default: ask, or refuse without a terminal)' },
    mode: { type: 'string', value: 'ask|edits|auto|plan|bypass', desc: 'permission mode for this chat (or its project); Shift+Tab or /permissions switches it' },
    'permission-mode': { type: 'string', value: 'mode', desc: 'the same as --mode' },
    thinking: { type: 'boolean', desc: 'show the model\'s thinking (default on a terminal)' },
    history: { type: 'string', value: 'n', desc: 'messages to show when continuing (default 6, 0 for none)' },
    share: { type: 'string', value: 'view', bare: 'full', desc: 'share this chat with your Core: the app can watch and send messages (=view: watch only)' },
  },
  features: ['chat.stream', 'chat.hands-on', 'chat.hands-on-computer', 'chat.tool-computer', 'chat.render', 'chat.attachments', 'prompts.quick', 'approvals.thread', 'live.chat-share'],
  complete(ctx, words) {
    const last = words[words.length - 1];
    if (last === '--approve') return ['ask', 'once', 'always', 'refuse'];
    return last === '--mode' || last === '--permission-mode' ? ['ask', 'edits', 'auto', 'plan', 'bypass'] : [];
  },
  async run(ctx) {
    const { flags, paint, render } = ctx;
    if (flags.mode !== undefined && flags['permission-mode'] !== undefined && flags.mode !== flags['permission-mode']) throw usage('Use --mode or --permission-mode, not both.');
    const modeFlag = flags.mode !== undefined ? flags.mode : flags['permission-mode'];
    let wantPerm = modeFlag === undefined ? null : await perms.parseMode(modeFlag);
    if (wantPerm && ctx.config.require(flags.profile).kind === 'local') throw needsCore('Permission modes');
    if (flags.computer !== undefined && !COMPUTER_NAME.test(flags.computer)) throw usage('--computer is a computer name, as `teknik computers` lists it.');
    if (flags.computer !== undefined && ctx.config.require(flags.profile).kind === 'local') throw needsCore('Hands-on');
    if (flags.share !== undefined && !['full', 'view'].includes(flags.share)) throw usage('--share is --share or --share=view.');
    if (flags.share !== undefined && ctx.config.require(flags.profile).kind === 'local') throw needsCore('Sharing a chat');
    const { core, profile } = await clientOf(ctx);
    if (flags.continue && flags.last) throw usage('Use --continue <id> or --last, not both.');
    let approve = approvalWord(flags.approve);
    const interactive = ctx.interactive !== undefined ? !!ctx.interactive : !!(ctx.stdin.isTTY && ctx.stderr.isTTY);
    const tty = !!(ctx.stdin.isTTY && ctx.stderr.isTTY);
    let thinking = flags.thinking === undefined ? !!ctx.stderr.isTTY : flags.thinking;
    const showN = flags.history === undefined ? 6 : Number(flags.history);
    if (!Number.isInteger(showN) || showN < 0) throw usage('--history is a number of messages.');
    const note = (s) => { if (!ctx.json) ctx.note(s); };

    let conv = null; // {id, model, mode, title, computer}
    let model = flags.model || null;
    let mode = flags['hands-on'] || flags.computer ? 'cowork' : null;
    let computer = flags.computer || null; // for a chat not created yet (contracts section 31: meta.computer)
    let attachments = [...(flags.file || [])];
    const replies = [];
    let pendingPerm = null; // a mode chosen before the chat exists (--mode, Shift+Tab or /permissions)
    let bypassOk = false; let defaultPerm = 'auto';

    const loadConv = async (id) => {
      const c = await core.get(`/api/conversations/${id}`);
      conv = { id: c.id, model: c.model, mode: c.mode, title: c.title, computer: (c.meta && c.meta.computer) || null };
      if (mode && mode !== c.mode) { await core.patch(`/api/conversations/${id}`, { mode }); conv.mode = mode; }
      if (flags.computer && flags.computer !== conv.computer) { await core.patch(`/api/conversations/${id}`, { meta: { computer: flags.computer } }); conv.computer = flags.computer; }
      if (flags.model) await core.patch(`/api/conversations/${id}`, { model: flags.model });
      conv.permission = c.permission || null;
      if (wantPerm) { conv.permission = await core.request('PUT', `/api/conversations/${id}/permission`, { mode: wantPerm }); wantPerm = null; }
      if (showN && !ctx.json) { const text = renderConversation(c, paint, render, { last: showN }); if (text) ctx.write(`${text}\n\n`); }
      return c;
    };
    if (flags.continue) await loadConv(await resolveConversation(core, flags.continue));
    else if (flags.last) await loadConv(await latestConversation(core));
    if (profile.kind !== 'local') {
      try {
        const st = await core.get('/api/settings');
        const p = st.permissions || {};
        bypassOk = !!p.bypass_ok; if (p.default_mode) defaultPerm = p.default_mode;
      } catch { /* an older Core: no permission modes */ }
    }
    if (wantPerm) { pendingPerm = wantPerm; wantPerm = null; }
    // The mode that applies now: the chat's (or its project's), a pending choice, or the default for new chats.
    const permNow = () => (pendingPerm || (conv && conv.permission && conv.permission.mode) || defaultPerm);
    const bypassWarning = async () => (await perms.loadPermissions()).BYPASS_WARNING;
    const setPerm = async (m, { quiet = false } = {}) => {
      if (m === 'bypass' && permNow() !== 'bypass') ctx.stderr.write(`${paint.yellow(`Bypass: ${await bypassWarning()}`)}\n`);
      if (conv) { conv.permission = await core.request('PUT', `/api/conversations/${conv.id}/permission`, { mode: m }); pendingPerm = null; } else pendingPerm = m;
      if (!quiet) { const d = await perms.describe(m); ctx.stderr.write(`Permissions: ${d.label}. ${d.description}.${conv && conv.permission && conv.permission.source === 'project' ? ' (for this project)' : ''}\n`); }
    };
    // Shift+Tab: the next mode. Bypass joins the cycle only after its warning was accepted in Settings or by
    // choosing it once (/permissions bypass or --mode bypass).
    const cyclePerm = async () => {
      const P = await perms.loadPermissions();
      return P.nextMode(permNow(), { bypass: bypassOk });
    };
    if (pendingPerm === 'bypass') ctx.stderr.write(`${paint.yellow(`Bypass: ${await bypassWarning()}`)}\n`);

    const ensureConv = async () => {
      if (conv) return conv;
      const body = { source: 'cli', mode: mode || 'chat' };
      if (model) body.model = model;
      if (flags.project) body.project_id = flags.project;
      if (flags.title) body.title = flags.title;
      if (computer) body.meta = { computer };
      const c = await core.post('/api/conversations', body);
      conv = { id: c.id, model: c.model, mode: c.mode, title: c.title, computer: (c.meta && c.meta.computer) || null, permission: c.permission || null };
      // The mode lives on the project for a chat in one, else on the chat: the Core puts it in the right place.
      if (pendingPerm && (!conv.permission || conv.permission.mode !== pendingPerm)) conv.permission = await core.request('PUT', `/api/conversations/${c.id}/permission`, { mode: pendingPerm });
      pendingPerm = null;
      return conv;
    };

    // Ctrl+C on a terminal: stop the answer in progress; with nothing running, a second press leaves.
    let turnCtrl = null; let lastIdleInterrupt = 0;
    let permBusy = Promise.resolve();
    const lines = new Lines(ctx.stdin, ctx.stderr, {
      tty,
      onShiftTab: () => {
        if (profile.kind === 'local') return;
        permBusy = permBusy.then(async () => {
          const m = await cyclePerm();
          ctx.stderr.write('\n');
          await setPerm(m);
          lines.rl.prompt(true);
        }).catch((e) => ctx.stderr.write(`${paint.red(e.message)}\n`));
      },
      onInterrupt: () => {
        if (turnCtrl) { turnCtrl.abort(); return; }
        if (Date.now() - lastIdleInterrupt < 2000) { lines.close(); return; }
        lastIdleInterrupt = Date.now();
        ctx.stderr.write('\n(Ctrl+C again or /exit to leave)\n');
        lines.rl.prompt();
      },
    });
    if (ctx.signal) ctx.signal.addEventListener('abort', () => { if (turnCtrl) turnCtrl.abort(); lines.close(); }, { once: true });

    const ask = interactive ? async (call, signal) => {
      ctx.stderr.write(paint.yellow(`Teknik wants to use ${call.name}${call.computer ? ` on ${call.computer}` : ''}. `));
      // Ctrl+C while the question is open stops the turn and refuses.
      const stopped = new Promise((resolve) => { if (signal) signal.addEventListener('abort', () => { lines.waiting = null; resolve(null); }, { once: true }); });
      // While shared, the app can answer first: then this question goes away.
      const elsewhere = share && share.active() && conv ? decidedElsewhere(conv.id, call.call_id) : null;
      try {
        for (;;) {
          const a = await Promise.race([lines.next('Allow? (o)nce, (a)lways, (r)efuse: '), stopped, ...(elsewhere ? [elsewhere.promise] : [])]);
          if (a === ELSEWHERE) { lines.waiting = null; ctx.stderr.write('\n'); return 'elsewhere'; }
          if (a === null) return 'refuse';
          const d = DECISION_WORDS[a.trim().toLowerCase()];
          if (d) return d;
          ctx.stderr.write('Type o, a or r.\n');
        }
      } finally { if (elsewhere) elsewhere.cancel(); }
    } : null;

    // Resolves ELSEWHERE once the approval is no longer waiting in the inbox (answered in the app).
    const pollMs = Math.max(50, Number(ctx.env.TEKNIK_POLL_MS) || 1000);
    function decidedElsewhere(convId, callId) {
      let done = false;
      const promise = (async () => {
        const itemId = `conv:${convId}:${callId}`;
        while (!done) {
          await new Promise((r) => setTimeout(r, pollMs));
          if (done) return undefined;
          try {
            const l = (await core.get('/api/approvals')).data || [];
            if (!l.some((a) => a.id === itemId)) return ELSEWHERE;
          } catch { /* try again */ }
        }
        return undefined;
      })();
      return { promise: promise.then((v) => (v === ELSEWHERE ? v : new Promise(() => {}))), cancel() { done = true; } };
    }

    /* sharing (docs/contracts.md section 35): the app sees this chat live; its messages are answered here */
    let share = null; let sharedId = null;
    const appQueue = [];
    const shareNote = (s) => ctx.stderr.write(`${paint.dim(s)}\n`);
    const startShare = async (m) => {
      if (profile.kind === 'local') throw needsCore('Sharing a chat');
      const c = await ensureConv();
      if (share && share.active()) {
        if (share.mode() === m) { ctx.stderr.write(`Already shared${m === 'view' ? ' (view only)' : ''}. /unshare stops.\n`); return; }
        await share.stop('mode_change');
      }
      share = createChatShare({
        core,
        info: { conversationId: c.id, title: c.title || flags.title || 'Terminal chat', model: model || c.model || '', version: ctx.version },
        warn: shareNote,
        onStopped: (reason) => {
          lines.main = false;
          ctx.stderr.write(`\n${reason === 'revoked' ? 'The Core refused this key; sharing stopped.' : 'Sharing was stopped from the Teknik app.'} This chat keeps running here.\n`);
        },
        onCommand: (cmd) => {
          if (cmd.type === 'message') {
            appQueue.push(cmd.text);
            lines.offer(APP);
          } else if (cmd.type === 'interrupt') {
            if (turnCtrl) { turnCtrl.abort(); ctx.stderr.write(`\n${paint.dim('(stopped from the app)')}\n`); }
          }
          // permission_reply: Hands-on approvals stay conversation items (approvals inbox), not live ones.
        },
      });
      const r = await share.start(m);
      sharedId = r.id;
      ctx.stderr.write(m === 'view'
        ? `Shared with ${core.base} (your account). The app can watch. /unshare stops.\n`
        : `Shared with ${core.base} (your account). The app can send messages and approve. /unshare stops.\n`);
    };

    const send = async (text, from = 'terminal') => {
      const parts = [];
      for (const f of attachments) parts.push(await filePart(core, f));
      const content = buildContent(text, parts);
      if (!content || (Array.isArray(content) && !content.length)) return;
      attachments = [];
      const c = await ensureConv();
      turnCtrl = new AbortController();
      const onAbort = () => turnCtrl && turnCtrl.abort();
      if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
      if (!ctx.json && tty) ctx.stdout.write(paint.bold('Teknik') + '\n');
      let r;
      const shared = share && share.active() ? share : null;
      if (shared) shared.userMessage(text, from);
      try { r = await streamTurn({ core, convId: c.id, content, model, ctx, approve, ask, signal: turnCtrl.signal, thinking, onEvent: shared ? shared.turnEvent : undefined }); } finally {
        if (shared) shared.turnEnded();
        turnCtrl = null;
        if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
      }
      replies.push(r);
      if (!r.error && permNow() === 'plan' && interactive) note(paint.dim('Plan mode: /approve builds it (in Auto; /approve edits or /approve ask for another mode).'));
      if (r.error === 'stopped') note(paint.dim('(stopped)'));
      else if (r.error) note(paint.red(`Error: ${r.error}`));
    };

    const command = async (line) => {
      const [cmd, ...restWords] = line.slice(1).split(/\s+/);
      const arg = line.slice(1 + cmd.length).trim();
      switch (cmd) {
        case 'help': case '?': ctx.stderr.write(`${HELP}\n`); return;
        case 'exit': case 'quit': case 'q': return 'exit';
        case 'id': ctx.stderr.write(`${conv ? conv.id : '(no conversation yet: send a message first)'}\n`); return;
        case 'new': {
          const wasShared = share && share.active() ? share.mode() : null;
          if (wasShared) await share.stop('new_chat');
          conv = null; attachments = [];
          if (wasShared) { await startShare(wasShared); ctx.stderr.write('New conversation, shared like the last one.\n'); return; }
          ctx.stderr.write('New conversation. It starts with your next message.\n');
          return;
        }
        case 'share': {
          if (arg && !/^(view|full)$/i.test(arg)) { ctx.stderr.write('/share or /share view.\n'); return; }
          await startShare(/^view$/i.test(arg) ? 'view' : 'full');
          return;
        }
        case 'unshare': {
          if (!share || !share.active()) { ctx.stderr.write('This chat is not shared.\n'); return; }
          await share.stop('unshared');
          ctx.stderr.write('Stopped sharing. The chat goes on here.\n');
          return;
        }
        case 'thinking': thinking = !/^off|no|false$/i.test(arg); ctx.stderr.write(`Thinking ${thinking ? 'shown' : 'hidden'}.\n`); return;
        case 'models': {
          const { models, def } = await modelList(core);
          ctx.stderr.write(`${render.table(models.map((m) => [m.id === (model || (conv && conv.model) || def) ? '*' : ' ', m.id, m.label || '', m.description || '']), null, paint)}\n`);
          return;
        }
        case 'model': {
          if (!arg) {
            const { models, def } = await modelList(core);
            const cur = model || (conv && conv.model) || def;
            if (!interactive || !models.length) { ctx.stderr.write(`Model: ${cur || 'default'}\n`); return; }
            ctx.stderr.write(`Model now: ${cur || 'default'}\n`);
            models.forEach((m, i) => ctx.stderr.write(`  ${i + 1}. ${m.id}${m.label && m.label !== m.id ? `  (${m.label})` : ''}\n`));
            const a = (await lines.next(`Choose 1-${models.length} (Enter keeps it): `)) || '';
            const n = Number(a.trim());
            if (!a.trim()) return;
            const pick = Number.isInteger(n) && n >= 1 && n <= models.length ? models[n - 1].id : models.find((m) => m.id === a.trim()) ? a.trim() : null;
            if (!pick) { ctx.stderr.write('No such model.\n'); return; }
            model = pick;
          } else model = arg;
          if (conv) await core.patch(`/api/conversations/${conv.id}`, { model });
          ctx.stderr.write(`Model: ${model}\n`);
          return;
        }
        case 'mode': {
          if (!arg) { ctx.stderr.write(`Mode: ${modeName(conv ? conv.mode : mode || 'chat')}\n`); return; }
          const m = /^hands[-_ ]?on|cowork$/i.test(arg) ? 'cowork' : /^chat$/i.test(arg) ? 'chat' : null;
          if (!m) { ctx.stderr.write('Mode is chat or hands-on.\n'); return; }
          mode = m;
          if (conv) { await core.patch(`/api/conversations/${conv.id}`, { mode: m }); conv.mode = m; }
          ctx.stderr.write(`Mode: ${modeName(m)}\n`);
          return;
        }
        case 'computer': {
          if (profile.kind === 'local') throw needsCore('Hands-on');
          const cur = conv ? conv.computer : computer;
          if (!arg) {
            const l = await core.get('/api/computers');
            const def = l.default || null;
            ctx.stderr.write(`Computer: ${cur || (def ? `${def} (your default)` : 'not chosen')}\n`);
            for (const pc of l.data || []) ctx.stderr.write(`  ${pc.name === (cur || def) ? '*' : ' '} ${pc.name}  ${pc.online ? (pc.tools ? 'online' : 'online, computer tools off') : 'offline'}\n`);
            if (!(l.data || []).length) ctx.stderr.write('  No computer is joined to this Core. `teknik computers pair` gives a code to join one.\n');
            return;
          }
          const next = /^(default|none)$/i.test(arg) ? null : arg;
          if (next !== null && !COMPUTER_NAME.test(next)) { ctx.stderr.write('That is not a computer name. /computer lists them.\n'); return; }
          if (conv) { await core.patch(`/api/conversations/${conv.id}`, { meta: { computer: next } }); conv.computer = next; } else computer = next;
          ctx.stderr.write(next ? `Hands-on uses ${next} in this chat.\n` : 'Hands-on uses your default computer in this chat.\n');
          if (next && (conv ? conv.mode : mode) !== 'cowork') ctx.stderr.write('Switch to Hands-on with /mode hands-on to let Teknik use it.\n');
          return;
        }
        case 'attach': {
          if (!arg) { ctx.stderr.write(attachments.length ? `Attached: ${attachments.join(', ')}\n` : 'Nothing attached.\n'); return; }
          const abs = path.resolve(arg);
          if (!fs.existsSync(abs)) { ctx.stderr.write(`There is no file ${arg}.\n`); return; }
          attachments.push(abs);
          ctx.stderr.write(`Attached ${path.basename(abs)} to your next message.\n`);
          return;
        }
        case 'detach': attachments = []; ctx.stderr.write('Attachments cleared.\n'); return;
        case 'prompts': {
          const ps = (await core.get('/api/plugins/prompts')).data || [];
          ctx.stderr.write(ps.length ? `${render.table(ps.map((p) => [`/prompt ${p.name}`, p.title || '', p.plugin_name || '']), null, paint)}\n` : 'No quick prompts. Plugins can add them (Settings > Tools).\n');
          return;
        }
        case 'prompt': {
          const name = restWords[0];
          if (!name) { ctx.stderr.write('Which one? /prompts lists them.\n'); return; }
          const ps = (await core.get('/api/plugins/prompts')).data || [];
          const p = ps.find((x) => x.name === name);
          if (!p) { ctx.stderr.write(`No quick prompt "${name}". /prompts lists them.\n`); return; }
          const extra = arg.slice(name.length).trim();
          await send(extra ? `${p.prompt}\n\n${extra}` : p.prompt);
          return;
        }
        case 'title': {
          if (!conv) { ctx.stderr.write('Send a message first.\n'); return; }
          if (!arg) { ctx.stderr.write(`${conv.title || 'New chat'}\n`); return; }
          await core.patch(`/api/conversations/${conv.id}`, { title: arg }); conv.title = arg;
          ctx.stderr.write(`Renamed to ${arg}\n`);
          return;
        }
        case 'history': {
          if (!conv) { ctx.stderr.write('Nothing yet.\n'); return; }
          const n = Number(arg) || 10;
          (ctx.json ? ctx.stderr : ctx.stdout).write(`${renderConversation(await core.get(`/api/conversations/${conv.id}`), paint, render, { last: n })}\n`);
          return;
        }
        case 'permissions': case 'perm': case 'permission': {
          if (profile.kind === 'local') throw needsCore('Permission modes');
          if (!arg) {
            const cur = permNow();
            const P = await perms.loadPermissions();
            ctx.stderr.write(`Permissions: ${PERM_LABEL[cur]}${conv && conv.permission && conv.permission.source === 'project' ? ' (for this project)' : conv ? '' : ' (for this new chat)'}\n`);
            for (const m of P.MODES) ctx.stderr.write(`  ${m === cur ? '*' : ' '} ${m.padEnd(7)} ${P.MODE_INFO[m].label}: ${P.MODE_INFO[m].description}\n`);
            ctx.stderr.write(paint.dim('Shift+Tab switches mode. /permissions <mode> picks one.\n'));
            return;
          }
          const m = await perms.parseMode(arg, '/permissions');
          if (m === 'bypass') bypassOk = true;
          await setPerm(m);
          return;
        }
        case 'approve': {
          if (profile.kind === 'local') throw needsCore('Permission modes');
          if (!conv || permNow() !== 'plan') { ctx.stderr.write('/approve is for a plan: switch to Plan with /permissions plan, ask for a plan, then /approve.\n'); return; }
          const m = arg ? await perms.parseMode(arg, '/approve') : 'auto';
          if (m === 'plan') { ctx.stderr.write('Pick the mode to build in: auto, edits, ask or bypass.\n'); return; }
          if (m === 'bypass') ctx.stderr.write(`${paint.yellow(`Bypass: ${await bypassWarning()}`)}\n`);
          conv.permission = await core.post(`/api/conversations/${conv.id}/plan`, { mode: m });
          ctx.stderr.write(`Plan approved. Permissions: ${PERM_LABEL[conv.permission.mode]}.\n`);
          await send('Go ahead with the plan.');
          return;
        }
        case 'approvals': {
          const l = (await core.get('/api/approvals')).data || [];
          ctx.stderr.write(l.length ? `${l.map((a) => `${a.id}  ${a.tool}  ${render.short(a.arguments, 80)}`).join('\n')}\n` : 'Nothing is waiting for your OK.\n');
          return;
        }
        case 'open': {
          if (!conv) { ctx.stderr.write('Send a message first.\n'); return; }
          const r = openConversation(ctx, profile, conv.id, /browser/i.test(arg) ? 'browser' : 'auto');
          ctx.stderr.write(`Opened in the ${r.opened === 'desktop' ? 'desktop app' : 'browser'}: ${r.url}\n`);
          return;
        }
        default: ctx.stderr.write(`Unknown command /${cmd}. /help lists them.\n`);
      }
    };

    if (!ctx.json && interactive) {
      const head = [`Teknik chat${conv ? ` (continuing "${conv.title || 'New chat'}")` : ''}`];
      if (model || (conv && conv.model)) head.push(`model ${model || conv.model}`);
      if ((conv ? conv.mode : mode) === 'cowork') { const pc = conv ? conv.computer : computer; head.push(pc ? `Hands-on on ${pc}` : 'Hands-on'); }
      if (profile.kind !== 'local') head.push(`permissions ${PERM_LABEL[permNow()] || permNow()}${tty ? ' (Shift+Tab switches)' : ''}`);
      ctx.stderr.write(`${paint.dim(`${head.join(', ')}. /help for commands, /exit or Ctrl+D to leave.`)}\n`);
    }
    if (flags.share !== undefined) await startShare(flags.share);
    try {
      for (;;) {
        let line;
        if (appQueue.length) line = APP;
        else {
          lines.main = !!(share && share.active());
          line = await lines.next(paint.bold('> '), interactive);
          lines.main = false;
        }
        if (line === APP) {
          const text = appQueue.shift();
          if (text === undefined) continue;
          ctx.stderr.write(`${tty ? '\n' : ''}${paint.bold('> ')}${text}  ${paint.dim('(from the app)')}\n`);
          try { await send(text, 'app'); } catch (e) {
            if (!(e instanceof CliError) || e.exit === EXIT.refused) throw e;
            ctx.stderr.write(`${paint.red(e.message)}\n`);
          }
          continue;
        }
        if (line === null) break;
        while (/\\$/.test(line)) {
          const more = await lines.next('. ', interactive);
          if (more === null) break;
          line = `${line.slice(0, -1)}\n${more}`;
        }
        if (line.trim() === SHIFT_TAB) {
          if (profile.kind !== 'local') { try { await setPerm(await cyclePerm()); } catch (e) { if (e instanceof CliError) ctx.stderr.write(`${paint.red(e.message)}\n`); else throw e; } }
          continue;
        }
        if (!line.trim()) continue;
        if (line.startsWith('/') && !line.startsWith('//')) {
          try { if ((await command(line.trim())) === 'exit') break; } catch (e) {
            if (e instanceof CliError) ctx.stderr.write(`${paint.red(e.message)}\n`); else throw e;
          }
          continue;
        }
        try { await send(line.startsWith('//') ? line.slice(1) : line); } catch (e) {
          if (!interactive || !(e instanceof CliError) || e.exit === EXIT.refused) throw e;
          ctx.stderr.write(`${paint.red(e.message)}\n`);
        }
      }
    } finally {
      if (share && share.active()) await share.stop('exit').catch(() => {});
      lines.close();
    }
    if (ctx.signal && ctx.signal.aborted) ctx.exitCode = EXIT.interrupted;
    const failed = replies.find((r) => r.error && r.error !== 'stopped');
    if (failed && !interactive) ctx.exitCode = EXIT.failed;
    if (ctx.json) return { conversation_id: conv ? conv.id : null, replies, ...(conv && conv.permission ? { permission: conv.permission } : pendingPerm ? { permission: { mode: pendingPerm, source: 'pending' } } : {}), ...(sharedId ? { live_id: sharedId } : {}) };
    return undefined;
  },
};

module.exports = chat;
Object.assign(module.exports, {
  coreFor, clientOf, partsText, modeName, sourceName, resolveConversation, latestConversation, filePart, urlPart, buildContent,
  decideCall, approvalWord, streamTurn, renderConversation, findDesktop, launchDesktop, openConversation, DECISION_WORDS, UUID,
});
