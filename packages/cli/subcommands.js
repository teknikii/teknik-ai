'use strict';
// Shared pieces for the feature commands that have subcommands (`teknik memory add ...`, `teknik crew tasks ...`):
// the Core client for the profile in use, subcommand dispatch, confirmations, stdin input, lookups by id or name, and
// short dates. Not a command itself (it lives outside commands/).
const fs = require('fs');
const path = require('path');
const { forProfile } = require('./core');
const { CliError, EXIT, usage, needsCore } = require('./errors');

// The backend for a feature. Core profiles get the Core client. Own-AI profiles get the own-AI backend
// (packages/cli/local clientFor, the same /api paths the app's local backend answers) when the feature works without
// a Core (opts.local); otherwise exit 4 naming the feature. The own-AI client opens on first use, so callers keep
// writing `api(ctx).get(...)`.
function backend(ctx, feature, { local = false } = {}) {
  const p = ctx.config.require(ctx.flags.profile);
  if (p.kind === 'local') {
    const mod = local ? loadLocal() : null;
    if (!mod || typeof mod.clientFor !== 'function') throw needsCore(feature);
    let opened = null;
    const open = () => (opened = opened || mod.clientFor(ctx));
    const call = (name) => async (...a) => (await open())[name](...a);
    return { local: true, base: 'local', get: call('get'), post: call('post'), patch: call('patch'), del: call('del'), request: call('request'), open };
  }
  return forProfile(p);
}

function loadLocal() {
  const dir = path.join(__dirname, 'local');
  if (!fs.existsSync(path.join(dir, 'index.js'))) return null;
  try { return require(dir); } catch { return null; }
}

// Subcommand dispatch. table: {name: handler(ctx, args)}; aliases: {alias: name}. args[0] picks the handler; with no
// argument the default runs. Unknown names are usage errors listing the choices.
async function dispatch(ctx, cmdName, table, { def, aliases = {} } = {}) {
  const [first, ...rest] = ctx.args;
  let name = first === undefined ? def : (aliases[first] || first);
  if (name === undefined || !table[name]) {
    const names = Object.keys(table).filter((n) => !table[n].hidden);
    throw usage(first === undefined ? `teknik ${cmdName} needs one of: ${names.join(', ')}.` : `teknik ${cmdName} has no "${first}". Use one of: ${names.join(', ')}.`);
  }
  if (first === undefined) return table[name](ctx, []);
  return table[name](ctx, rest);
}

// The argument at position i, or a usage error naming it.
function need(args, i, what, usageLine) {
  const v = args[i];
  if (v === undefined || v === '') throw usage(`Missing ${what}.${usageLine ? ` Usage: ${usageLine}` : ''}`);
  return v;
}

// Asks before something that cannot be undone. --yes skips the question; without a terminal --yes is required.
async function confirm(ctx, question) {
  if (ctx.flags.yes) return;
  if (ctx.json || !ctx.prompt.interactive) throw usage(`${question.replace(/\?$/, '')}: pass --yes to confirm.`);
  const ok = await ctx.prompt.confirm(question, { need: '--yes' });
  if (!ok) throw new CliError('Nothing changed.', { type: 'cancelled', exit: EXIT.failed });
}

async function readStdin(ctx) {
  const chunks = [];
  for await (const c of ctx.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString('utf8');
}

// Text from words on the command line, "-" (stdin) or a file flag. Returns '' when nothing was given.
async function textFrom(ctx, words, { file } = {}) {
  if (file) {
    if (file === '-') return (await readStdin(ctx)).replace(/\n$/, '');
    try { return fs.readFileSync(file, 'utf8').replace(/\n$/, ''); } catch (e) { throw usage(`Cannot read ${file}: ${e.code || e.message}`); }
  }
  if (words.length === 1 && words[0] === '-') return (await readStdin(ctx)).replace(/\n$/, '');
  return words.join(' ').trim();
}

// Finds one item by id, exact name (any case) or a unique name prefix. what: 'crew member', fields: name keys.
function pick(list, query, what, { fields = ['name'], id = 'id' } = {}) {
  const q = String(query);
  const byId = list.find((x) => String(x[id]) === q);
  if (byId) return byId;
  const low = q.toLowerCase();
  const exact = list.filter((x) => fields.some((f) => x[f] && String(x[f]).toLowerCase() === low));
  if (exact.length === 1) return exact[0];
  const pre = exact.length ? exact : list.filter((x) => fields.some((f) => x[f] && String(x[f]).toLowerCase().startsWith(low)));
  if (pre.length === 1) return pre[0];
  if (pre.length > 1) throw usage(`"${q}" matches more than one ${what}: ${pre.map((x) => `${x[fields[0]]} (${x[id]})`).join(', ')}. Use the id.`);
  throw new CliError(`There is no ${what} "${q}".`, { type: 'not_found', exit: EXIT.failed, status: 404 });
}

const list = (s) => (s === undefined || s === null ? [] : String(s).split(',').map((x) => x.trim()).filter(Boolean));

function onOff(v, what) {
  if (/^(on|true|yes|1|enable|enabled)$/i.test(String(v))) return true;
  if (/^(off|false|no|0|disable|disabled)$/i.test(String(v))) return false;
  throw usage(`${what} is on or off, not "${v}".`);
}

function int(v, what, { min = -Infinity, max = Infinity } = {}) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw usage(`${what} must be a whole number${Number.isFinite(min) ? ` from ${min}` : ''}${Number.isFinite(max) ? ` to ${max}` : ''}.`);
  return n;
}

function jsonArg(v, what) {
  try { return JSON.parse(v); } catch { throw usage(`${what} must be JSON.`); }
}

// "2026-12-20 08:00" in local time; '-' for nothing.
function when(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// A human view chosen by the subcommand: handlers call view(ctx, fn) and the command's human() runs it.
function view(ctx, fn) { ctx.view = fn; }
function human(result, ctx) { return ctx.view ? ctx.view(result, ctx) : (result && result.message) || null; }

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('Stopped.'), { name: 'AbortError' })); }, { once: true });
});

// Text of a message's content (string or OpenAI content parts).
function contentText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n');
  return '';
}

const YES = { yes: { type: 'boolean', short: 'y', desc: 'do not ask before deleting or removing' } };

module.exports = { backend, dispatch, need, confirm, readStdin, textFrom, pick, list, onOff, int, jsonArg, when, view, human, sleep, contentText, YES };
