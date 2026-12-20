'use strict';
// Text rendering for the `teknik` command: colour (off for NO_COLOR, TERM=dumb, pipes or prefs.color "never"),
// tables, key/value lists, and messages with tool cards. Later command packages reuse these.

function colorOn({ env = process.env, stream = process.stdout, pref = 'auto', flag } = {}) {
  if (flag === false) return false;
  if (pref === 'never') return false;
  if ('NO_COLOR' in env && env.NO_COLOR !== undefined) return false;
  if (env.TERM === 'dumb') return false;
  if (pref === 'always') return true;
  return !!(stream && stream.isTTY);
}

const CODES = { bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39], cyan: [36, 39], gray: [90, 39] };

function painter(on) {
  const p = {};
  for (const [name, [a, b]] of Object.entries(CODES)) p[name] = on ? (s) => `\x1b[${a}m${s}\x1b[${b}m` : (s) => String(s);
  p.on = on;
  return p;
}

// Visible width, ignoring colour codes.
const strip = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
const width = (s) => [...strip(s)].length;
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));

// rows: array of arrays (strings). head: optional array of headers.
function table(rows, head, paint = painter(false)) {
  const all = head ? [head, ...rows] : rows;
  if (!all.length) return '';
  const cols = Math.max(...all.map((r) => r.length));
  const w = Array.from({ length: cols }, (_, i) => Math.max(...all.map((r) => width(r[i] === undefined ? '' : r[i]))));
  const line = (r) => r.map((c, i) => (i === r.length - 1 ? String(c === undefined ? '' : c) : pad(c === undefined ? '' : c, w[i]))).join('  ').replace(/\s+$/, '');
  const out = [];
  if (head) out.push(paint.bold(line(head)));
  for (const r of rows) out.push(line(r));
  return out.join('\n');
}

// pairs: [[label, value], ...]; null/undefined values are skipped.
function kv(pairs, paint = painter(false)) {
  const shown = pairs.filter(([, v]) => v !== undefined && v !== null && v !== '');
  const w = Math.max(0, ...shown.map(([k]) => width(k)));
  return shown.map(([k, v]) => `${paint.dim(pad(k, w))}  ${v}`).join('\n');
}

function short(v, n = 200) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s === undefined) return '';
  return s.length > n ? `${s.slice(0, n - 3)}...` : s;
}

// A tool call as a small card: "[tool] name [on computer]  args" and its result under it. call.computer is the
// computer a Hands-on call runs on (contracts section 31).
function toolCard(call, result, paint = painter(false)) {
  const args = call.arguments === undefined ? '' : short(call.arguments, 160);
  const on = call.computer ? ` ${paint.yellow(`[on ${call.computer}]`)}` : '';
  const head = `${paint.cyan('[tool]')} ${paint.bold(call.name || 'tool')}${on}${args ? `  ${paint.dim(args)}` : ''}`;
  if (!result) return head;
  const mark = result.ok === false ? paint.red('failed') : paint.green('done');
  const body = short(result.content === undefined ? '' : result.content, 400).split('\n').map((l) => `  ${l}`).join('\n');
  return `${head}\n  ${mark}${body.trim() ? `\n${body}` : ''}`;
}

// A conversation message (Core shape: {role, content, tool_calls, thinking}).
function message(m, paint = painter(false), results = {}) {
  const out = [];
  const who = { user: paint.bold('You'), assistant: paint.bold('Teknik'), system: paint.dim('System') }[m.role];
  if (m.role === 'tool') return '';
  if (who) out.push(who);
  if (m.thinking) out.push(paint.dim(String(m.thinking).trim().split('\n').map((l) => `| ${l}`).join('\n')));
  if (m.content) out.push(String(m.content).trim());
  for (const c of m.tool_calls || []) out.push(toolCard(c, results[c.id], paint));
  return out.join('\n');
}

module.exports = { colorOn, painter, table, kv, toolCard, message, short, width, pad, strip };
