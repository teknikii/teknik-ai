'use strict';
// teknik memory: the app's Settings > Memory in the terminal. List and search, add, edit, forget, everything Teknik
// remembers (memories, project instructions, crew notes), plus export and import. docs/contracts.md section 6.
const fs = require('fs');
const k = require('../subcommands');
const { usage } = require('../errors');

const FEATURE = 'Memory';
const api = (ctx) => k.backend(ctx, FEATURE, { local: true });

function rows(data, ctx) {
  if (!data.length) return 'Nothing saved yet. Add one with `teknik memory add <text>`, or tell Teknik "remember that..." in any chat.';
  return ctx.render.table(data.map((m) => [String(m.id), k.when(m.created_at).slice(0, 10), m.text]), ['ID', 'Saved', 'Memory'], ctx.paint);
}

async function listMemories(ctx, args) {
  const q = args.join(' ').trim() || ctx.flags.search || '';
  const r = await api(ctx).get(`/api/memories${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  let data = r.data || [];
  if (ctx.flags.limit !== undefined) data = data.slice(0, k.int(ctx.flags.limit, '--limit', { min: 1 }));
  k.view(ctx, (res) => rows(res.data, ctx));
  return { data };
}

async function add(ctx, args) {
  const text = await k.textFrom(ctx, args, { file: ctx.flags.file });
  if (!text) throw usage('Say what to remember: teknik memory add <text> (or - to read it from stdin).');
  const lines = ctx.flags.lines ? text.split('\n').map((l) => l.trim()).filter(Boolean) : [text];
  const c = api(ctx);
  const saved = [];
  for (const t of lines) saved.push(await c.post('/api/memories', { text: t }));
  k.view(ctx, (res) => (res.data.length === 1 ? `Saved memory ${res.data[0].id}.` : `Saved ${res.data.length} memories.`));
  return { data: saved };
}

async function edit(ctx, args) {
  const id = k.need(args, 0, 'the memory id', 'teknik memory edit <id> <new text>');
  const text = await k.textFrom(ctx, args.slice(1), { file: ctx.flags.file });
  if (!text) throw usage('Give the new text: teknik memory edit <id> <new text>.');
  const m = await api(ctx).patch(`/api/memories/${encodeURIComponent(id)}`, { text });
  k.view(ctx, () => `Memory ${m.id} changed.`);
  return m;
}

async function forget(ctx, args) {
  if (!args.length && !ctx.flags.all) throw usage('Which memory? teknik memory forget <id> [id...] (ids from `teknik memory list`).');
  const c = api(ctx);
  let ids = args;
  if (ctx.flags.all) {
    ids = ((await c.get('/api/memories')).data || []).map((m) => String(m.id));
    if (ids.length) await k.confirm(ctx, `Forget all ${ids.length} memories?`);
  }
  for (const id of ids) await c.del(`/api/memories/${encodeURIComponent(id)}`);
  k.view(ctx, (res) => (res.deleted.length ? `Forgot ${res.deleted.length === 1 ? `memory ${res.deleted[0]}` : `${res.deleted.length} memories`}.` : 'Nothing to forget.'));
  return { deleted: ids };
}

// Everything Teknik remembers: memories, project instructions and crew notes (GET /api/memories/overview).
async function overview(ctx) {
  const c = api(ctx);
  let r;
  try { r = await c.get('/api/memories/overview'); }
  catch (e) {
    if (e.status !== 404 && !(c.local && e.type === 'needs_core')) throw e;
    r = { memories: (await c.get('/api/memories')).data || [], projects: [], crew: [] };
  }
  k.view(ctx, (o) => {
    const out = [ctx.paint.bold('Memories'), rows(o.memories || [], ctx)];
    const projects = (o.projects || []).filter((p) => p.instructions);
    if (projects.length) out.push('', ctx.paint.bold('Project instructions'), ...projects.map((p) => `${p.name}: ${ctx.render.short(p.instructions.replace(/\s+/g, ' '), 160)}`));
    const crew = (o.crew || []).filter((m) => (m.notes || []).length);
    if (crew.length) out.push('', ctx.paint.bold('Crew notes'), ...crew.flatMap((m) => [`${m.name}:`, ...m.notes.map((n, i) => `  ${i + 1}. ${n}`)]));
    return out.join('\n');
  });
  return r;
}

async function exportAll(ctx) {
  const data = (await api(ctx).get('/api/memories')).data || [];
  const fmt = ctx.flags.format || 'json';
  if (!['json', 'md', 'txt'].includes(fmt)) throw usage('--format is json, md or txt.');
  const text = fmt === 'json' ? JSON.stringify({ memories: data }, null, 2)
    : fmt === 'md' ? `# Memories\n\n${data.map((m) => `- ${m.text.replace(/\n/g, ' ')}`).join('\n')}`
      : data.map((m) => m.text.replace(/\n/g, ' ')).join('\n');
  if (ctx.flags.output) {
    fs.writeFileSync(ctx.flags.output, `${text}\n`);
    k.view(ctx, () => `Wrote ${data.length} memories to ${ctx.flags.output}.`);
    return { written: ctx.flags.output, count: data.length };
  }
  if (ctx.json) return { data };
  k.view(ctx, () => text);
  return { data };
}

// Imports a JSON export ({memories:[{text}]} or [text]) or a text file with one memory per line. Skips ones already saved.
async function importFile(ctx, args) {
  const file = k.need(args, 0, 'a file (or - for stdin)', 'teknik memory import <file>');
  const raw = file === '-' ? await k.readStdin(ctx) : (() => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { throw usage(`Cannot read ${file}: ${e.code || e.message}`); } })();
  let texts;
  const t = raw.trim();
  if (t.startsWith('{') || t.startsWith('[')) {
    const j = k.jsonArg(t, 'The file');
    const arr = Array.isArray(j) ? j : j.memories || j.data || [];
    texts = arr.map((x) => (typeof x === 'string' ? x : x && x.text)).filter((x) => typeof x === 'string' && x.trim());
  } else {
    texts = t.split('\n').map((l) => l.replace(/^\s*[-*]\s+/, '').trim()).filter((l) => l && !l.startsWith('#'));
  }
  const c = api(ctx);
  const have = new Set(((await c.get('/api/memories')).data || []).map((m) => m.text.trim()));
  let added = 0; let skipped = 0;
  for (const x of texts) {
    if (have.has(x.trim())) { skipped++; continue; }
    await c.post('/api/memories', { text: x.trim() }); have.add(x.trim()); added++;
  }
  k.view(ctx, (r) => `Imported ${r.added} memories${r.skipped ? `, skipped ${r.skipped} already saved` : ''}.`);
  return { added, skipped };
}

const SUBS = { list: listMemories, add, edit, forget, overview, export: exportAll, import: importFile };

module.exports = {
  name: 'memory',
  summary: 'What Teknik remembers about you: list, search, add, edit, forget',
  usage: 'teknik memory [list [search] | add <text> | edit <id> <text> | forget <id>... | overview | export | import <file>]',
  help: `
Subcommands:
  list [search]          memories, newest first (search filters them)
  add <text>             save a memory (- reads stdin; --lines saves one per line)
  edit <id> <text>       change one
  forget <id> [id...]    delete (--all forgets everything, asks first)
  overview               everything Teknik remembers: memories, project instructions, crew notes
  export                 --format json|md|txt, --output <file>
  import <file>          a JSON export or one memory per line; skips ones already saved

Memories are added to every conversation. With your own AI (no Core) they live on this computer.`,
  flags: {
    search: { type: 'string', short: 's', value: 'text', desc: 'only memories matching this' },
    limit: { type: 'string', value: 'n', desc: 'show at most n' },
    file: { type: 'string', short: 'f', value: 'path', desc: 'read the text from a file (- for stdin)' },
    lines: { type: 'boolean', desc: 'add: one memory per line' },
    all: { type: 'boolean', desc: 'forget: every memory' },
    format: { type: 'string', value: 'json|md|txt', desc: 'export format' },
    output: { type: 'string', short: 'o', value: 'file', desc: 'export: write to this file' },
    ...k.YES,
  },
  features: ['settings.memory'],
  run: (ctx) => k.dispatch(ctx, 'memory', SUBS, { def: 'list', aliases: { ls: 'list', search: 'list', new: 'add', remember: 'add', rm: 'forget', delete: 'forget', del: 'forget', change: 'edit', all: 'overview' } }),
  human: k.human,
  complete: (ctx, words) => (words.length ? [] : Object.keys(SUBS)),
};
