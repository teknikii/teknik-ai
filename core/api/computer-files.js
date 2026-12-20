'use strict';
// A linked computer's folders from the app (docs/contracts.md section 34, WP-R4). Each call becomes one `files` frame
// to that computer (node/engine/files.js), which only reaches the roots it allows itself.
//   GET  /api/computers/:name/roots                       {data:[{id, label, write}]}
//   GET  /api/computers/:name/files?root=&path=           the folder's entries
//   GET  /api/computers/:name/file?root=&path=            {path, text|null, binary, size, mtime_ms, sha256}
//   PUT  /api/computers/:name/file {root, path, text, base_sha256?, create?, confirm?}
//   POST /api/computers/:name/search {root, path, query, case_sensitive?, max?}
//   GET  /api/computers/:name/git?root=&path=             {branch, upstream, ahead, behind, files}
//   GET  /api/computers/:name/git/diff?root=&path=&file=&staged=0|1
//   POST /api/computers/:name/run {root, cwd, command, timeout_s?, confirm:true}
// Owner only (403 forbidden), scope computers (the path maps to it). Writes and runs are audit-logged without the file
// text or the output.
const nodes = require('../nodes');
const audit = require('../audit');
const { json, error, readJson } = require('../http');

const OWNER = () => process.env.TEKNIK_OWNER || 'owner';
const STATUS = { outside_root: 400, bad_args: 400, no_root: 404, not_found: 404, read_only: 403, changed: 409, exists: 409, too_large: 413, not_a_repo: 409, failed: 502, timeout: 504 };
const ROOT_ID = /^[\w-]{1,40}$/;

// The caller's connected computer by name, with files. Sends the error itself and returns null otherwise.
function target(req, res, name) {
  if (!req.user || req.user.userName !== OWNER()) { error(res, 403, 'only the owner can use computers', 'forbidden'); return null; }
  const mine = nodes.forUser(req.user.userId).filter((n) => n.name === name);
  if (!mine.length) { error(res, 404, `${name} is not connected`, 'not_found'); return null; }
  const node = mine.find((n) => n.capabilities && n.capabilities.files === true);
  if (!node) { error(res, 409, `${name} runs an older Teknik Core (or has computer tools off), so its folders cannot be opened from here`, 'not_supported'); return null; }
  return node;
}

function str(v, name, { optional = false, max = 4096 } = {}) {
  if (v === undefined || v === null || v === '') { if (optional) return ''; throw Object.assign(new Error(`${name} is required`), { status: 400 }); }
  if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw Object.assign(new Error(`${name} is not valid`), { status: 400 });
  return v;
}
function rootArg(v) {
  const r = str(v, 'root', { max: 40 });
  if (!ROOT_ID.test(r)) throw Object.assign(new Error('root is not valid'), { status: 400 });
  return r;
}

// Answers with a node's answer: the result (through shape), or its error code mapped to an HTTP status.
function reply(res, out, shape = (x) => x) {
  if (out.ok) return json(res, 200, shape(out.result));
  const code = out.code || 'failed';
  const status = STATUS[code] || 502;
  const body = { error: { message: out.error || 'the computer could not do that', type: code, code: status } };
  if (code === 'changed') body.sha256 = out.result && typeof out.result.sha256 === 'string' ? out.result.sha256 : null;
  return json(res, status, body);
}
async function call(res, node, op, args, timeoutS) { reply(res, await nodes.files(node, op, args, timeoutS)); }
const dataOf = (r) => ({ data: Array.isArray(r) ? r : [] });
const qs = (url, k) => url.searchParams.get(k);

async function roots(req, res, p) {
  const node = target(req, res, p.name); if (!node) return;
  reply(res, await nodes.files(node, 'roots', {}), dataOf);
}

async function list(req, res, p, url) {
  const node = target(req, res, p.name); if (!node) return;
  await call(res, node, 'list', { root: rootArg(qs(url, 'root')), path: str(qs(url, 'path'), 'path', { optional: true }) });
}

async function read(req, res, p, url) {
  const node = target(req, res, p.name); if (!node) return;
  await call(res, node, 'read', { root: rootArg(qs(url, 'root')), path: str(qs(url, 'path'), 'path') });
}

async function write(req, res, p) {
  const node = target(req, res, p.name); if (!node) return;
  const b = await readJson(req);
  const args = { root: rootArg(b.root), path: str(b.path, 'path'), text: typeof b.text === 'string' ? b.text : null };
  if (args.text === null) return error(res, 400, 'text must be a string', 'invalid_request');
  const base = typeof b.base_sha256 === 'string' && b.base_sha256 ? b.base_sha256 : null;
  if (base) args.base_sha256 = base;
  // Overwriting a file without saying which version you saw needs confirm:true. The computer knows whether the file
  // exists: without confirm the write is sent as create-only, and "exists" becomes confirm_required.
  const asked = b.create === true || (!base && b.confirm !== true);
  if (asked) args.create = true;
  const out = await nodes.files(node, 'write', args);
  if (!out.ok && out.code === 'exists' && b.create !== true) return error(res, 400, `${args.path} exists on ${node.name}: send confirm:true to overwrite it (or base_sha256 from when you opened it)`, 'confirm_required');
  if (!out.ok) return reply(res, out);
  audit.event(req, 'computer.files.write', node.name, { computer: node.name, root: args.root, path: args.path, size: out.result && out.result.size });
  json(res, 200, out.result);
}

async function search(req, res, p) {
  const node = target(req, res, p.name); if (!node) return;
  const b = await readJson(req);
  const args = { root: rootArg(b.root), path: str(b.path, 'path', { optional: true }), query: str(b.query, 'query', { max: 1000 }), case_sensitive: b.case_sensitive === true };
  if (b.max !== undefined) args.max = Math.min(Math.max(Number(b.max) || 1, 1), 10000);
  reply(res, await nodes.files(node, 'search', args, 60), dataOf);
}

async function gitStatus(req, res, p, url) {
  const node = target(req, res, p.name); if (!node) return;
  await call(res, node, 'git_status', { root: rootArg(qs(url, 'root')), path: str(qs(url, 'path'), 'path', { optional: true }) });
}

async function gitDiff(req, res, p, url) {
  const node = target(req, res, p.name); if (!node) return;
  await call(res, node, 'git_diff', { root: rootArg(qs(url, 'root')), path: str(qs(url, 'path'), 'path', { optional: true }), file: str(qs(url, 'file'), 'file'), staged: /^(1|true|yes)$/i.test(qs(url, 'staged') || '') });
}

async function run(req, res, p) {
  const node = target(req, res, p.name); if (!node) return;
  const b = await readJson(req);
  const args = { root: rootArg(b.root), cwd: str(b.cwd, 'cwd', { optional: true }), command: str(b.command, 'command', { max: 20000 }) };
  if (!args.command.trim()) return error(res, 400, 'command is required', 'invalid_request');
  args.timeout_s = Math.min(Math.max(Math.round(Number(b.timeout_s)) || 120, 1), 600);
  if (b.confirm !== true) return error(res, 400, `running a command on ${node.name} needs confirm:true`, 'confirm_required');
  const out = await nodes.files(node, 'run', args, args.timeout_s);
  audit.event(req, 'computer.run', node.name, { computer: node.name, root: args.root, cwd: args.cwd, command: args.command, exit: out.ok && out.result ? out.result.code : null, ...(out.ok ? {} : { failed: out.code || 'failed' }) });
  reply(res, out);
}

function register(router) {
  router.add('GET', '/api/computers/:name/roots', roots);
  router.add('GET', '/api/computers/:name/files', list);
  router.add('GET', '/api/computers/:name/file', read);
  router.add('PUT', '/api/computers/:name/file', write);
  router.add('POST', '/api/computers/:name/search', search);
  router.add('GET', '/api/computers/:name/git', gitStatus);
  router.add('GET', '/api/computers/:name/git/diff', gitDiff);
  router.add('POST', '/api/computers/:name/run', run);
}

module.exports = { register, STATUS };
