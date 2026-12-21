'use strict';
// teknik ask: one question, one streamed answer. Text can come from the arguments, from stdin (piped), or both
// (`git diff | teknik ask "review this"`). Files (-f) and web pages (--url) go along as context.
const fs = require('fs');
const { usage, EXIT, CliError } = require('../errors');
const chat = require('./chat');
const perms = require('../permissions');

const MAX_STDIN = 1024 * 1024;

// How to treat stdin: 'none' (a terminal), 'all' (a pipe or file from the shell: read to the end), or 'peek' (a socket,
// as programs and some CI runners hand out: read it only if something arrives soon, so an idle stdin never hangs).
function stdinKind(stdin) {
  if (!stdin || stdin.isTTY) return 'none';
  if (stdin !== process.stdin) return 'all'; // a stream handed in by the caller (tests, embedding)
  try { const st = fs.fstatSync(0); return st.isFIFO() || st.isFile() || st.isCharacterDevice() ? 'all' : 'peek'; } catch { return 'none'; }
}

function readStdin(stdin, { firstByteMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = []; let timer = null;
    const done = (fn) => { if (timer) clearTimeout(timer); stdin.removeListener('data', onData); stdin.removeListener('end', onEnd); stdin.removeListener('error', onErr); fn(); };
    const onData = (c) => {
      if (timer) { clearTimeout(timer); timer = null; }
      const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
      size += b.length;
      if (size > MAX_STDIN) { done(() => reject(usage('stdin is over 1 MB. Attach the file with -f instead (text files are cut at 200 KB).'))); return; }
      chunks.push(b);
    };
    const onEnd = () => done(() => resolve(Buffer.concat(chunks).toString('utf8')));
    const onErr = (e) => done(() => reject(e));
    stdin.on('data', onData); stdin.on('end', onEnd); stdin.on('error', onErr);
    if (firstByteMs) timer = setTimeout(() => done(() => { if (typeof stdin.pause === 'function') stdin.pause(); resolve(''); }), firstByteMs);
    if (typeof stdin.resume === 'function') stdin.resume();
  });
}

module.exports = {
  name: 'ask',
  summary: 'Ask one question and print the answer (stdin, files and web pages as context)',
  usage: 'teknik ask [question] [-f file]... [--url address] [--model id] [--hands-on] [--mode ask|edits|auto|plan|bypass] [--continue id]',
  help: `The answer is printed as it streams; tool cards and notes go to stderr, so \`teknik ask ... > answer.md\` keeps
only the answer. Piped stdin is added to the question (or is the question when there is none):
  git diff --staged | teknik ask "write a commit message"
  teknik ask -f screenshot.png "what is wrong here?"
  teknik ask --url https://example.com/changelog "what changed?"

Hands-on approvals are asked on a terminal; otherwise --approve decides (without it they are refused).
The question becomes a conversation you can find in \`teknik chats\` (unless --forget).`,
  flags: {
    file: { type: 'string', short: 'f', value: 'path', multiple: true, desc: 'attach an image or text file (repeatable)' },
    url: { type: 'string', short: 'u', value: 'address', multiple: true, desc: 'read a web page and add it as context (repeatable)' },
    model: { type: 'string', short: 'm', value: 'id', desc: 'model to answer with' },
    'hands-on': { type: 'boolean', desc: 'Hands-on mode: Teknik can work on your computer, with your OK' },
    continue: { type: 'string', short: 'c', value: 'id', desc: 'ask inside an existing conversation' },
    last: { type: 'boolean', desc: 'ask inside the most recent conversation' },
    project: { type: 'string', value: 'id', desc: 'put the new conversation in a project' },
    approve: { type: 'string', value: 'ask|once|always|refuse', desc: 'how to answer approvals' },
    mode: { type: 'string', value: 'ask|edits|auto|plan|bypass', desc: 'permission mode for this conversation (or its project)' },
    thinking: { type: 'boolean', desc: 'show the model\'s thinking on stderr' },
    forget: { type: 'boolean', desc: 'delete the new conversation after the answer' },
  },
  features: ['chat.attachments', 'chat.stream'],
  complete(ctx, words) { return words[words.length - 1] === '--approve' ? ['ask', 'once', 'always', 'refuse'] : []; },
  async run(ctx) {
    const { flags, paint } = ctx;
    const { core } = await chat.clientOf(ctx);
    if (flags.continue && flags.last) throw usage('Use --continue <id> or --last, not both.');
    if (flags.forget && (flags.continue || flags.last)) throw usage('--forget only goes with a new conversation.');
    const approve = chat.approvalWord(flags.approve);
    const perm = flags.mode === undefined ? null : await perms.parseMode(flags.mode);
    if (perm && core.local) throw require('../errors').needsCore('Permission modes');
    let text = ctx.args.join(' ').trim();
    const kind = stdinKind(ctx.stdin);
    if (kind !== 'none') {
      const piped = (await readStdin(ctx.stdin, { firstByteMs: kind === 'peek' && text ? 500 : 0 })).replace(/\s+$/, '');
      if (piped) text = text ? `${text}\n\n\`\`\`\n${piped}\n\`\`\`` : piped;
    }
    const parts = [];
    for (const f of flags.file || []) parts.push(await chat.filePart(core, f, { signal: ctx.signal }));
    for (const u of flags.url || []) parts.push(await chat.urlPart(core, u, { signal: ctx.signal }));
    if (!text && !parts.length) throw usage('What do you want to ask? Pass the question, or pipe text into `teknik ask`.');
    const content = chat.buildContent(text, parts);

    let convId; let created = false;
    if (flags.continue) convId = await chat.resolveConversation(core, flags.continue);
    else if (flags.last) convId = await chat.latestConversation(core);
    if (convId && flags['hands-on']) await core.patch(`/api/conversations/${convId}`, { mode: 'cowork' });
    if (!convId) {
      const body = { source: 'cli', mode: flags['hands-on'] ? 'cowork' : 'chat' };
      if (flags.model) body.model = flags.model;
      if (flags.project) body.project_id = flags.project;
      convId = (await core.post('/api/conversations', body)).id;
      created = true;
    }
    if (perm) {
      if (perm === 'bypass') ctx.note(paint.yellow(`Bypass: ${(await perms.loadPermissions()).BYPASS_WARNING}`));
      await core.request('PUT', `/api/conversations/${convId}/permission`, { mode: perm });
    }

    const canAsk = !!(ctx.prompt && ctx.prompt.interactive) && kind === 'none';
    const ask = canAsk ? (call) => ctx.prompt.choose(`Teknik wants to use ${call.name} ${ctx.render.short(call.arguments, 200)}. Allow it?`, [
      { label: 'Allow once', value: 'once' }, { label: 'Always allow', value: 'always' }, { label: 'Refuse', value: 'refuse' }]) : null;
    const thinking = flags.thinking === undefined ? false : flags.thinking;
    const r = await chat.streamTurn({ core, convId, content, model: flags.model, ctx, approve, ask, signal: ctx.signal, thinking });
    if (created && flags.forget) await core.del(`/api/conversations/${convId}`).catch((e) => ctx.note(`Could not delete the conversation: ${e.message}`));
    if (r.error === 'stopped') throw new CliError('Stopped.', { type: 'interrupted', exit: EXIT.interrupted });
    if (r.error) {
      if (ctx.json) { ctx.exitCode = EXIT.failed; return { ...r, forgotten: !!(created && flags.forget) }; }
      throw new CliError(`The answer stopped: ${r.error}`, { type: 'model_error' });
    }
    if (!ctx.json && !r.content.trim()) ctx.note(paint.dim('(no text in the answer)'));
    return ctx.json ? { ...r, forgotten: !!(created && flags.forget) } : undefined;
  },
};
module.exports.stdinKind = stdinKind;
