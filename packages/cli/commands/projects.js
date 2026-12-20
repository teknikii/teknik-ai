'use strict';
// teknik projects: chats grouped with shared instructions and files (the app's project pages). List, create, show,
// rename, instructions, files (add from disk, download, remove), move chats in and out, delete.
// docs/contracts.md section 12.1 and section 3 (file uploads).
const fs = require('fs');
const path = require('path');
const k = require('../subcommands');
const { usage, CliError } = require('../errors');
const { CoreError } = require('../core');

const FEATURE = 'Projects';
const api = (ctx) => k.backend(ctx, FEATURE, { local: true });
const MAX_FILE = 25 * 1024 * 1024;
const MIME = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.yaml': 'text/yaml', '.yml': 'text/yaml', '.xml': 'application/xml', '.html': 'text/html', '.htm': 'text/html', '.pdf': 'application/pdf',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript', '.ts': 'text/plain', '.py': 'text/x-python', '.sh': 'text/x-shellscript',
  '.toml': 'text/plain', '.ini': 'text/plain', '.log': 'text/plain', '.rs': 'text/plain', '.go': 'text/plain', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};
const mimeOf = (f) => MIME[path.extname(f).toLowerCase()] || 'application/octet-stream';
const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const kindText = (f) => (f.kind === 'text' ? 'in every chat' : f.kind === 'image' ? 'image' : 'not readable as text');

async function all(c) { return (await c.get('/api/projects')).data || []; }
async function find(c, q) {
  const p = k.pick(await all(c), q, 'project');
  return c.get(`/api/projects/${p.id}`);
}

function page(p, ctx) {
  const { paint, render } = ctx;
  const out = [paint.bold(p.name), paint.dim(p.id), ''];
  out.push(paint.bold('Instructions'), p.instructions ? p.instructions : paint.dim('none (set with teknik projects instructions <project> <text>)'), '');
  out.push(paint.bold(`Files (${p.files.length})`));
  out.push(p.files.length ? render.table(p.files.map((f) => [String(f.id), f.name, size(f.size || 0), kindText(f)])) : paint.dim('none (add with teknik projects add-file <project> <path>)'));
  out.push('', paint.bold(`Chats (${p.conversations.length})`));
  out.push(p.conversations.length ? render.table(p.conversations.map((c) => [c.id, k.when(c.updated_at), c.title || 'New chat'])) : paint.dim('none yet'));
  return out.join('\n');
}

async function listAll(ctx) {
  const data = await all(api(ctx));
  k.view(ctx, (r) => (r.data.length
    ? ctx.render.table(r.data.map((p) => [p.id, p.name, String(p.chat_count || 0), String(p.file_count || 0), k.when(p.updated_at)]), ['ID', 'Name', 'Chats', 'Files', 'Updated'], ctx.paint)
    : 'No projects yet. Create one with `teknik projects create <name>`.'));
  return { data };
}

async function show(ctx, args) {
  const p = await find(api(ctx), k.need(args, 0, 'a project id or name'));
  k.view(ctx, (r) => page(r, ctx));
  return p;
}

async function create(ctx, args) {
  const name = (ctx.flags.name || args.join(' ')).trim();
  if (!name) throw usage('Give the project a name: teknik projects create <name> [--instructions text].');
  const b = { name };
  const instr = await instructionsText(ctx, []);
  if (instr) b.instructions = instr;
  const p = await api(ctx).post('/api/projects', b);
  k.view(ctx, (r) => `Created project "${r.name}" (${r.id}).`);
  return p;
}

async function instructionsText(ctx, words) {
  if (ctx.flags.instructions !== undefined) return ctx.flags.instructions;
  return k.textFrom(ctx, words, { file: ctx.flags.file });
}

async function rename(ctx, args) {
  const c = api(ctx);
  const p = await find(c, k.need(args, 0, 'a project id or name', 'teknik projects rename <project> <new name>'));
  const name = args.slice(1).join(' ').trim() || ctx.flags.name;
  if (!name) throw usage('Give the new name: teknik projects rename <project> <new name>.');
  const r = await c.patch(`/api/projects/${p.id}`, { name });
  k.view(ctx, (x) => `Renamed to "${x.name}".`);
  return r;
}

// Without new text: prints the instructions. With text, --instructions, --file or -: replaces them. --clear empties them.
async function instructions(ctx, args) {
  const c = api(ctx);
  const p = await find(c, k.need(args, 0, 'a project id or name', 'teknik projects instructions <project> [text | - | --file f | --clear]'));
  const text = ctx.flags.clear ? '' : await instructionsText(ctx, args.slice(1));
  if (!ctx.flags.clear && !text) {
    k.view(ctx, (r) => r.instructions || ctx.paint.dim('No instructions.'));
    return { id: p.id, name: p.name, instructions: p.instructions || '' };
  }
  const r = await c.patch(`/api/projects/${p.id}`, { instructions: text });
  k.view(ctx, () => (text ? `Saved the instructions for "${p.name}".` : `Cleared the instructions for "${p.name}".`));
  return { id: r.id, name: r.name, instructions: r.instructions };
}

async function remove(ctx, args) {
  const c = api(ctx);
  const p = await find(c, k.need(args, 0, 'a project id or name'));
  await k.confirm(ctx, `Delete the project "${p.name}"? Its chats are kept, they just leave the project.`);
  await c.del(`/api/projects/${p.id}`);
  k.view(ctx, () => `Deleted "${p.name}". Its ${p.conversations.length} chats are kept.`);
  return { deleted: true, id: p.id };
}

async function files(ctx, args) {
  const p = await find(api(ctx), k.need(args, 0, 'a project id or name'));
  k.view(ctx, (r) => (r.data.length ? ctx.render.table(r.data.map((f) => [String(f.id), f.name, size(f.size || 0), kindText(f)]), ['ID', 'Name', 'Size', 'Used as'], ctx.paint) : 'No files.'));
  return { data: p.files };
}

// Upload bytes to /api/files (raw body) with the profile's key, then attach to the project.
async function upload(c, file) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw usage(`${file} is not a file.`);
  if (st.size > MAX_FILE) throw usage(`${file} is over 25 MB.`);
  const name = path.basename(file);
  const bytes = fs.readFileSync(file);
  if (typeof c.upload === 'function') return c.upload(name, mimeOf(file), bytes);
  // Own AI: no file store; the project keeps the file itself (as the app's own-AI mode does), as a data address.
  if (c.local) return { id: require('crypto').randomUUID(), name, mime: mimeOf(file), size: bytes.length, url: `data:${mimeOf(file)};base64,${bytes.toString('base64')}` };
  const r = await c.fetch(`${c.base}/api/files?name=${encodeURIComponent(name)}`, { method: 'POST', headers: c.headers({ 'content-type': mimeOf(file) }), body: bytes });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* not json */ }
  if (!r.ok) throw new CoreError(`${name}: ${(j && j.error && j.error.message) || `the Core answered ${r.status}`}`, { status: r.status, type: j && j.error && j.error.type });
  return j;
}

async function addFile(ctx, args) {
  const c = api(ctx);
  const p = await find(c, k.need(args, 0, 'a project id or name', 'teknik projects add-file <project> <path> [path...]'));
  const paths = args.slice(1);
  if (!paths.length) throw usage('Which files? teknik projects add-file <project> <path> [path...]');
  for (const f of paths) if (!fs.existsSync(f)) throw usage(`There is no file ${f}.`);
  let list = p.files;
  const added = [];
  for (const f of paths) {
    const up = await upload(c, f);
    list = (await c.post(`/api/projects/${p.id}/files`, { file_id: up.id, file: up })).files;
    added.push(up);
    ctx.note(`Added ${path.basename(f)}`);
  }
  k.view(ctx, (r) => `${r.added.length} file${r.added.length === 1 ? '' : 's'} added to "${p.name}". It has ${r.files.length} now.`);
  return { added, files: list };
}

async function removeFile(ctx, args) {
  const c = api(ctx);
  const p = await find(c, k.need(args, 0, 'a project id or name', 'teknik projects remove-file <project> <file id or name>'));
  const f = k.pick(p.files, k.need(args, 1, 'a file id or name'), 'file in this project');
  const r = await c.del(`/api/projects/${p.id}/files/${encodeURIComponent(f.id)}`);
  k.view(ctx, () => `Removed ${f.name} from "${p.name}".`);
  return { removed: f.id, files: r.files };
}

// Saves a project file to disk (--output, default its own name in this folder; - for stdout).
async function download(ctx, args) {
  const c = api(ctx);
  const p = await find(c, k.need(args, 0, 'a project id or name', 'teknik projects download <project> <file> [-o path]'));
  const f = k.pick(p.files, k.need(args, 1, 'a file id or name'), 'file in this project');
  const out = ctx.flags.output || f.name;
  let bytes;
  if (typeof c.download === 'function') bytes = await c.download(f.id);
  else if (/^data:/.test(f.url || '')) bytes = Buffer.from(f.url.slice(f.url.indexOf(',') + 1), /;base64,/.test(f.url.slice(0, f.url.indexOf(',') + 1)) ? 'base64' : 'utf8');
  else {
    const r = await c.raw('GET', f.url || `/api/files/${f.id}`, { headers: { accept: '*/*' } });
    if (!r.ok) throw new CoreError(`Could not download ${f.name} (${r.status}).`, { status: r.status });
    bytes = Buffer.from(await r.arrayBuffer());
  }
  if (out === '-') { if (ctx.json) throw usage('--output - writes the file to stdout, which cannot be combined with --json.'); process.stdout.write(bytes); return undefined; }
  if (fs.existsSync(out) && !ctx.flags.yes) throw new CliError(`${out} exists. Pass --yes to replace it, or --output <path>.`, { type: 'exists' });
  fs.writeFileSync(out, bytes);
  k.view(ctx, (r) => `Saved ${r.name} to ${r.path} (${size(r.size)}).`);
  return { id: f.id, name: f.name, path: path.resolve(out), size: bytes.length };
}

async function chats(ctx, args) {
  const p = await find(api(ctx), k.need(args, 0, 'a project id or name'));
  k.view(ctx, (r) => (r.data.length ? ctx.render.table(r.data.map((x) => [x.id, k.when(x.updated_at), x.title || 'New chat']), ['ID', 'Updated', 'Title'], ctx.paint) : 'No chats in this project yet. Start one with `teknik chat --project <project>`.'));
  return { data: p.conversations };
}

// Moves a chat into a project, or out of any project with "none".
async function move(ctx, args) {
  const c = api(ctx);
  const conv = k.need(args, 0, 'a chat id', 'teknik projects move <chat id> <project | none>');
  const target = k.need(args, 1, 'a project id or name, or none', 'teknik projects move <chat id> <project | none>');
  const p = /^none$/i.test(target) ? null : k.pick(await all(c), target, 'project');
  const r = await c.patch(`/api/conversations/${encodeURIComponent(conv)}`, { project_id: p ? p.id : null });
  k.view(ctx, () => (p ? `Moved "${r.title || conv}" into "${p.name}".` : `Moved "${r.title || conv}" out of its project.`));
  return { id: r.id || conv, title: r.title || null, project_id: p ? p.id : null };
}

const SUBS = { list: listAll, show, create, rename, instructions, files, 'add-file': addFile, 'remove-file': removeFile, download, chats, move, delete: remove };

module.exports = {
  name: 'projects',
  summary: 'Projects: chats grouped with shared instructions and files',
  usage: 'teknik projects [list | show <p> | create <name> | rename <p> <name> | instructions <p> [text] | files <p> | add-file <p> <path>... | remove-file <p> <file> | download <p> <file> | chats <p> | move <chat> <p|none> | delete <p>]',
  help: `
Subcommands (a project is its id or its name):
  list                         every project with its chat and file counts
  show <p>                     instructions, files and chats
  create <name>                --instructions text or --file path
  rename <p> <name>
  instructions <p> [text]      print them, or replace them (text, -, --file); --clear empties them
  files <p>                    the project's files
  add-file <p> <path>...       upload files (25 MB each). Text and PDFs go into every chat; images can be attached
  remove-file <p> <file>
  download <p> <file>          save a file here (--output path, - for stdout)
  chats <p>                    chats in the project
  move <chat id> <p | none>    move a chat into a project, or out of one
  delete <p>                   chats are kept; asks first unless --yes

Start a chat in a project with \`teknik chat --project <p>\`.`,
  flags: {
    name: { type: 'string', short: 'n', value: 'text', desc: 'project name' },
    instructions: { type: 'string', short: 'i', value: 'text', desc: 'project instructions' },
    file: { type: 'string', short: 'f', value: 'path', desc: 'read instructions from a file (- for stdin)' },
    clear: { type: 'boolean', desc: 'instructions: empty them' },
    output: { type: 'string', short: 'o', value: 'path', desc: 'download: where to save' },
    ...k.YES,
  },
  features: ['projects.manage'],
  run: (ctx) => k.dispatch(ctx, 'projects', SUBS, { def: 'list', aliases: { ls: 'list', new: 'create', add: 'create', open: 'show', rm: 'delete', remove: 'delete', upload: 'add-file', 'rm-file': 'remove-file', get: 'download' } }),
  human: k.human,
  complete: (ctx, words) => (words.length ? [] : Object.keys(SUBS)),
};
