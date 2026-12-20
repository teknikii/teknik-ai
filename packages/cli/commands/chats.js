'use strict';
// teknik chats: list, search, show, start, rename, move, delete and export conversations (the app's chat list).
const fs = require('fs');
const path = require('path');
const { usage } = require('../errors');
const { writeAtomic } = require('../config');
const chat = require('./chat');

const SUBS = ['list', 'search', 'show', 'new', 'rename', 'move', 'delete', 'export'];

function when(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!t) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return new Date(t).toISOString().slice(0, 10);
}

function kindLabel(c) {
  return [chat.sourceName(c.source), c.mode === 'cowork' ? 'Hands-on' : ''].filter(Boolean).join(', ');
}

// Markdown export: title, facts, then each message; tool calls and results as quotes under the answer.
function toMarkdown(conv, now = new Date()) {
  const lines = [`# ${conv.title || 'New chat'}`, ''];
  lines.push(`- Conversation: ${conv.id}`);
  if (conv.model) lines.push(`- Model: ${conv.model}`);
  lines.push(`- Mode: ${chat.modeName(conv.mode)}`);
  if (conv.source) lines.push(`- From: ${chat.sourceName(conv.source) || conv.source}`);
  if (conv.created_at) lines.push(`- Started: ${new Date(conv.created_at).toISOString()}`);
  lines.push(`- Exported: ${now.toISOString()}`, '');
  const results = {};
  for (const m of conv.messages || []) if (m.role === 'tool') results[m.tool_call_id] = m;
  for (const m of conv.messages || []) {
    if (m.role === 'tool') continue;
    const text = chat.partsText(m.content).trim();
    const calls = m.tool_calls || [];
    if (m.role === 'assistant' && !text && !calls.length) continue;
    lines.push(`## ${m.role === 'user' ? 'You' : m.role === 'assistant' ? 'Teknik' : m.role}`, '');
    if (m.reasoning) lines.push(...String(m.reasoning).trim().split('\n').map((l) => `> _${l || ' '}_`), '');
    if (text) lines.push(text, '');
    for (const c of calls) {
      lines.push(`> Tool \`${c.name}\` \`${JSON.stringify(c.arguments || {})}\``);
      const r = results[c.id];
      if (r) lines.push('>', `> ${r.ok === false ? 'Failed' : 'Result'}:`, ...chat.partsText(r.content).trim().split('\n').map((l) => `> ${l}`));
      lines.push('');
    }
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

module.exports = {
  name: 'chats',
  summary: 'List, search, show, rename, move, delete and export conversations',
  usage: 'teknik chats [list|search <words>|show <id>|new [title]|rename <id> <title>|move <id> <project|none>|delete <id>|export <id>]',
  help: `An id can be the start of one (as \`teknik chats\` shows it). Continue a conversation with
\`teknik chat --continue <id>\`, or open it in the desktop app or browser with \`teknik open <id>\`.
  teknik chats search invoice
  teknik chats export 3f2a --format md --out chat.md`,
  flags: {
    limit: { type: 'string', short: 'n', value: 'n', desc: 'how many to list (default 20, at most 200)' },
    project: { type: 'string', value: 'id|none', desc: 'only one project\'s chats (none: chats outside projects); with new, start in it' },
    before: { type: 'string', value: 'time', desc: 'only chats last changed before this time (ISO)' },
    format: { type: 'string', value: 'md|json', desc: 'export format (default md)' },
    out: { type: 'string', short: 'o', value: 'file', desc: 'export to this file instead of stdout' },
    'hands-on': { type: 'boolean', desc: 'with new: start in Hands-on mode' },
    model: { type: 'string', value: 'id', desc: 'with new: the model' },
    yes: { type: 'boolean', short: 'y', desc: 'delete without asking' },
  },
  features: ['chats.manage'],
  complete(ctx, words) {
    if (!words.length) return SUBS;
    if (words[0] === 'export' && words[words.length - 1] === '--format') return ['md', 'json'];
    return [];
  },
  async run(ctx) {
    const { flags } = ctx;
    const { core } = await chat.clientOf(ctx);
    let [sub, ...words] = ctx.args;
    if (!sub) sub = 'list';
    if (!SUBS.includes(sub)) {
      if (chat.UUID.test(sub) || /^[0-9a-f]{4,}$/i.test(sub)) { words = [sub, ...words]; sub = 'show'; } else throw usage(`Unknown "${sub}". Use one of: ${SUBS.join(', ')}.`);
    }
    if (sub === 'list' || sub === 'search') {
      const q = sub === 'search' ? words.join(' ').trim() : '';
      if (sub === 'search' && !q) throw usage('Search for what? `teknik chats search <words>`');
      const limit = flags.limit === undefined ? 20 : Number(flags.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw usage('--limit is 1 to 200.');
      const qs = new URLSearchParams({ limit: String(limit) });
      if (q) qs.set('q', q);
      if (flags.project) qs.set('project_id', flags.project);
      if (flags.before) { if (!Date.parse(flags.before)) throw usage('--before is a time like 2026-12-01 or 2026-12-01T10:00:00Z.'); qs.set('before', new Date(flags.before).toISOString()); }
      let data = (await core.get(`/api/conversations?${qs}`)).data || [];
      // The own-AI store answers with every match, newest first: page it here the way a Core does.
      if (core.local) data = data.filter((c) => !flags.before || String(c.updated_at) < new Date(flags.before).toISOString()).slice(0, limit);
      return { data, ...(q ? { query: q } : {}) };
    }
    if (sub === 'new') {
      const body = { source: 'cli', mode: flags['hands-on'] ? 'cowork' : 'chat' };
      const title = words.join(' ').trim();
      if (title) body.title = title.slice(0, 200);
      if (flags.model) body.model = flags.model;
      if (flags.project && flags.project !== 'none') body.project_id = flags.project;
      const c = await core.post('/api/conversations', body);
      return { action: 'created', conversation: c };
    }
    if (!words[0]) throw usage(`Which conversation? \`teknik chats ${sub} <id>\``);
    const id = await chat.resolveConversation(core, words[0]);
    if (sub === 'show') return core.get(`/api/conversations/${id}`);
    if (sub === 'rename') {
      const title = words.slice(1).join(' ').trim();
      if (!title) throw usage('New title? `teknik chats rename <id> <title>`');
      const c = await core.patch(`/api/conversations/${id}`, { title: title.slice(0, 200) });
      return { action: 'renamed', conversation: c };
    }
    if (sub === 'move') {
      const to = words[1] || flags.project;
      if (!to) throw usage('Move where? `teknik chats move <id> <project id|none>`');
      const c = await core.patch(`/api/conversations/${id}`, { project_id: to === 'none' ? null : to });
      return { action: 'moved', conversation: c };
    }
    if (sub === 'delete') {
      if (!flags.yes) {
        const c = await core.get(`/api/conversations/${id}`);
        const ok = await ctx.prompt.confirm(`Delete "${c.title || 'New chat'}" and its ${(c.messages || []).length} messages?`, { need: '--yes' });
        if (!ok) return { action: 'kept', id };
      }
      await core.del(`/api/conversations/${id}`);
      return { action: 'deleted', id };
    }
    // export
    const format = flags.format || (flags.out && /\.json$/i.test(flags.out) ? 'json' : 'md');
    if (!['md', 'json', 'markdown'].includes(format)) throw usage('--format is md or json.');
    const conv = await core.get(`/api/conversations/${id}`);
    const content = format === 'json' ? `${JSON.stringify(conv, null, 2)}\n` : toMarkdown(conv);
    if (flags.out) {
      const file = path.resolve(flags.out);
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) throw usage(`${flags.out} is a folder. Give a file name.`);
      writeAtomic(file, content, 0o644);
      return { action: 'exported', id, format: format === 'json' ? 'json' : 'md', path: file, bytes: Buffer.byteLength(content) };
    }
    return { action: 'exported', id, format: format === 'json' ? 'json' : 'md', content };
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    if (Array.isArray(r.data)) {
      if (!r.data.length) return r.query ? `No conversations match "${r.query}".` : 'No conversations yet. Start one with `teknik chat`.';
      const rows = r.data.map((c) => [paint.cyan(String(c.id).slice(0, 8)), when(c.updated_at), kindLabel(c), c.title || 'New chat']);
      return render.table(rows, ['ID', 'Changed', 'Kind', 'Title'], paint);
    }
    if (r.messages) {
      const head = render.kv([['Title', paint.bold(r.title || 'New chat')], ['ID', r.id], ['Model', r.model], ['Mode', chat.modeName(r.mode)], ['From', chat.sourceName(r.source)], ['Changed', when(r.updated_at)]], paint);
      const body = chat.renderConversation(r, paint, render);
      return `${head}\n\n${body || paint.dim('(no messages yet)')}`;
    }
    if (r.action === 'exported') return r.path ? `Exported to ${r.path}` : r.content.replace(/\n$/, '');
    if (r.action === 'deleted') return `Deleted ${r.id}.`;
    if (r.action === 'kept') return 'Kept it.';
    if (r.action === 'created') return `Started ${r.conversation.id}. Continue it with \`teknik chat --continue ${String(r.conversation.id).slice(0, 8)}\`.`;
    if (r.action === 'renamed') return `Renamed to "${r.conversation.title}".`;
    if (r.action === 'moved') return r.conversation.project_id ? `Moved to project ${r.conversation.project_id}.` : 'Moved out of its project.';
    return undefined;
  },
};
module.exports.toMarkdown = toMarkdown;
