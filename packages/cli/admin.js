'use strict';
// Shared helpers for the account and admin commands (images, voice, web, providers, keys, settings, security,
// activity, backup, computers): the Core for the profile in use, confirmations, raw byte requests, file output,
// secrets from a prompt or stdin, and a short-lived browser-style session for the pages that need one.
const fs = require('fs');
const path = require('path');
const { Core, CoreError, forProfile } = require('./core');
const { CliError, EXIT, usage, needsCore } = require('./errors');

// The Core for the profile in use. Own-AI profiles get exit 4 naming the feature.
function coreFor(ctx, feature, opts) {
  const p = ctx.config.require(ctx.flags.profile);
  if (p.kind !== 'core') throw needsCore(feature);
  return { core: forProfile(p, opts), profile: p };
}

// The first argument is the action; returns [action, ...rest]. Unknown actions are a usage error.
function action(ctx, actions, def) {
  const [a, ...rest] = ctx.args;
  if (a === undefined) return [def, rest];
  if (!actions.includes(a)) throw usage(`Unknown action "${a}". Use one of: ${actions.join(', ')}.`);
  return [a, rest];
}

// Something that changes or deletes data: --yes, or a question on a terminal.
async function confirm(ctx, question) {
  if (ctx.flags.yes) return true;
  if (!ctx.prompt.interactive) throw usage(`${question.replace(/\?\s*$/, '')}: pass --yes to confirm (there is no terminal to ask in).`);
  const ok = await ctx.prompt.confirm(question);
  if (!ok) throw new CliError('Nothing was changed.', { type: 'cancelled', exit: EXIT.failed });
  return true;
}

async function readStream(stream) {
  const parts = [];
  for await (const c of stream) parts.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(parts);
}

// A secret from stdin (when the flag is set) or a hidden prompt. Never from the command line.
async function secret(ctx, { stdinFlag, question, need }) {
  if (stdinFlag && ctx.flags[stdinFlag]) {
    const s = (await readStream(ctx.stdin)).toString('utf8').replace(/\r?\n$/, '');
    if (!s) throw usage(`--${stdinFlag} was given but stdin was empty.`);
    return s;
  }
  return ctx.prompt.secret(question, { need: need || (stdinFlag ? `--${stdinFlag}` : undefined) });
}

// Several secrets from stdin, one per line (e.g. a password then a passphrase).
async function stdinLines(ctx, n) {
  const lines = (await readStream(ctx.stdin)).toString('utf8').split(/\r?\n/);
  if (lines.length < n || lines.slice(0, n).some((l) => !l)) throw usage(`stdin needs ${n} lines here.`);
  return lines.slice(0, n);
}

// Raw bytes to or from the Core. body: a Buffer (sent as is with `type`) or undefined. Returns {status, headers,
// bytes}. Errors in the Core's format become CoreError, like Core.request.
async function bytes(core, method, p, { body, type, headers, timeoutMs, signal } = {}) {
  const ctrl = new AbortController();
  const ms = timeoutMs === undefined ? core.timeoutMs : timeoutMs;
  const timer = ms ? setTimeout(() => ctrl.abort(new Error('timeout')), ms) : null;
  if (signal) signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  let r;
  try {
    const h = core.headers({ accept: '*/*', ...(body !== undefined ? { 'content-type': type || 'application/octet-stream' } : {}), ...(headers || {}) });
    r = await core.fetch(core.base + p, { method, headers: h, body, signal: ctrl.signal });
    const buf = Buffer.from(await r.arrayBuffer());
    if (!r.ok) {
      let msg = ''; let etype;
      try { const j = JSON.parse(buf.toString('utf8')); const e = j.error || {}; msg = typeof e === 'string' ? e : e.message; etype = e.type; } catch { /* not json */ }
      if (!msg) msg = `The Core answered ${r.status} ${r.statusText || ''}`.trim();
      if (r.status === 401) msg = `The Core did not accept this key (${msg}). Run \`teknik login\` to sign in again.`;
      throw new CoreError(msg, { status: r.status, type: etype });
    }
    return { status: r.status, headers: r.headers, bytes: buf };
  } catch (e) {
    if (e instanceof CoreError) throw e;
    if (signal && signal.aborted) throw e;
    const why = ctrl.signal.aborted ? `no answer in ${Math.round(ms / 1000)} s` : (e.cause && (e.cause.code || e.cause.message)) || e.message;
    throw new CoreError(`Could not reach the Teknik Core at ${core.base} (${why}).`, { type: 'unreachable' });
  } finally { if (timer) clearTimeout(timer); }
}

// Writes bytes to a file atomically and returns its absolute path. Refuses to overwrite unless force.
function writeFile(file, buf, { force = false, mode } = {}) {
  const abs = path.resolve(file);
  if (!force && fs.existsSync(abs)) throw usage(`${abs} already exists. Pass --force to replace it, or choose another name.`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf, mode ? { mode } : undefined);
  fs.renameSync(tmp, abs);
  return abs;
}

function readFile(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw usage(`There is no file ${abs}.`);
  return { abs, bytes: fs.readFileSync(abs) };
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.webm': 'audio/webm', '.m4a': 'audio/mp4', '.flac': 'audio/flac' };
const mimeOf = (file) => MIME[path.extname(String(file)).toLowerCase()] || 'application/octet-stream';
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/ogg': '.ogg' };
const extOf = (type) => EXT[String(type || '').split(';')[0].trim()] || '';

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1073741824) return `${(n / 1073741824).toFixed(1)} GB`;
  if (n >= 1048576) return `${(n / 1048576).toFixed(n >= 10485760 ? 0 : 1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}
function fmtDate(s) {
  if (!s) return 'never';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return String(s);
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

// ---------- a short session for the pages that need one ----------
// Security settings and device-link approvals refuse API keys on purpose (a key must not change how you sign in or
// mint other keys). The terminal signs in with the password (and the two-step code when it is on), does the one
// thing, and signs that session out again.
class SessionCore extends Core {
  constructor(base, cookie, opts) { super(base, null, opts); this.cookie = cookie; }
  headers(extra = {}) { return { ...super.headers(extra), cookie: `tk_session=${this.cookie}`, 'x-teknik-app': '1' }; }
}

function cookieFrom(headers) {
  const all = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie') || ''];
  for (const c of all) { const m = String(c).match(/(?:^|[;,]\s*)tk_session=([^;,\s]+)/); if (m && m[1]) return m[1]; }
  return null;
}

// Signs in with the password (from --password-stdin or a hidden prompt) and the two-step code (from --code,
// --recovery-code or a prompt). Returns a SessionCore; call .close() when done (it signs the session out).
async function signIn(ctx, profile, { why = 'This needs your Teknik password' } = {}) {
  const pub = new Core(profile.core, null);
  if (!ctx.flags['password-stdin'] && ctx.prompt.interactive) ctx.note(`${why} (the API key cannot do this). It signs in for this command only.`);
  const password = await secret(ctx, { stdinFlag: 'password-stdin', question: 'Teknik password:' });
  const post = async (p, body) => {
    const r = await pub.raw('POST', p, { body });
    const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* not json */ }
    if (!r.ok) {
      const e = (j && j.error) || {};
      throw new CliError(r.status === 401 ? `Sign-in failed: ${e.message || 'wrong password'}.` : (e.message || `The Core answered ${r.status}`), { type: e.type || 'unauthorized', exit: r.status === 401 || r.status === 403 ? EXIT.refused : EXIT.failed, status: r.status });
    }
    return { json: j || {}, headers: r.headers };
  };
  let r = await post('/api/auth/login', { password });
  if (r.json.needs_2fa) {
    let code = ctx.flags.code; let recovery = ctx.flags['recovery-code'];
    if (!code && !recovery) {
      const a = await ctx.prompt.ask('Two-step code (or a recovery code):', { required: true, need: '--code or --recovery-code' });
      if (/^\d{6,8}$/.test(a.replace(/\s/g, ''))) code = a.replace(/\s/g, ''); else recovery = a;
    }
    r = await post('/api/auth/2fa', { ticket: r.json.ticket, ...(code ? { code: String(code) } : { recovery_code: String(recovery) }) });
  }
  const cookie = cookieFrom(r.headers);
  if (!cookie) throw new CliError('The Core signed in but sent no session.', { type: 'bad_response' });
  const s = new SessionCore(profile.core, cookie);
  s.userName = (r.json.user && r.json.user.name) || null;
  s.password = password; // kept in memory for this command only: some security changes ask for it again
  s.close = async () => { try { await s.post('/api/auth/logout', {}); } catch { /* the session expires anyway */ } };
  return s;
}

// Flags signIn reads; commands that sign in add these.
const SIGN_IN_FLAGS = {
  'password-stdin': { type: 'boolean', desc: 'read your Teknik password from stdin (for scripts)' },
  code: { type: 'string', value: 'code', desc: 'two-step sign-in code, when two-step sign-in is on' },
  'recovery-code': { type: 'string', value: 'code', desc: 'a recovery code instead of the two-step code' },
};
const YES_FLAG = { yes: { type: 'boolean', short: 'y', desc: 'do it without asking' } };

// Runs fn(session) and always signs the session out afterwards.
async function withSession(ctx, profile, fn, opts) {
  const s = await signIn(ctx, profile, opts);
  try { return await fn(s); } finally { await s.close(); }
}

module.exports = { coreFor, action, confirm, secret, stdinLines, readStream, bytes, writeFile, readFile, mimeOf, extOf, fmtBytes, fmtDate,
  SessionCore, signIn, withSession, cookieFrom, SIGN_IN_FLAGS, YES_FLAG };
