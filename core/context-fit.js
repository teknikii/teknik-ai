'use strict';
// Fit a chat request into the model's context (its real size: the ctx the computer runs the model with, reported in
// its hello, or the size the model server names when it refuses). Without this a long Hands-on chat ("Chat history:
// 0 = all", a big system prompt, long tool results) hit "request (35191 tokens) exceeds the available context size
// (16384 tokens)" from the model server.
//
// What goes first, in order:
//   1. long tool results from earlier turns are shortened,
//   2. the oldest turns are left out (a turn is a user message and everything after it up to the next one, so a tool
//      call and its result are never split); with the summary option on, the agent puts a summary of them in the
//      system prompt instead,
//   3. long tool results in the latest turn are shortened.
// The system prompt and the latest user turn (with any tool call waiting for approval in it) always stay. If that
// still does not fit, fitMessages says so and the agent shows a plain message with what to do.

// A deliberately high estimate (about 3 characters a token, plus a little per message): trimming a bit too much is
// fine, a refused request is not. Pictures count as a fixed amount.
const CHARS_PER_TOKEN = 3;
const PER_MESSAGE = 6;
const IMAGE_TOKENS = 1100;
const OLD_TOOL_CHARS = 800;
const NEW_TOOL_CHARS = [3000, 800];

function textTokens(s) { return Math.ceil(String(s || '').length / CHARS_PER_TOKEN); }
function contentTokens(c) {
  if (typeof c === 'string') return textTokens(c);
  if (!Array.isArray(c)) return 0;
  let n = 0;
  for (const p of c) n += p && p.type === 'image_url' ? IMAGE_TOKENS : textTokens(p && p.text);
  return n;
}
function messageTokens(m) {
  let n = PER_MESSAGE + contentTokens(m.content);
  if (m.tool_calls) n += textTokens(JSON.stringify(m.tool_calls));
  return n;
}
function estimateTokens(messages, tools) {
  let n = tools && tools.length ? textTokens(JSON.stringify(tools)) : 0;
  for (const m of messages) n += messageTokens(m);
  return n;
}

/** How many tokens to keep free for the answer. */
function reserveFor(ctx, maxTokens) {
  const want = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : Math.round(ctx * 0.2);
  return Math.max(256, Math.min(want, 4096, Math.floor(ctx / 2)));
}

function shorten(m, limit) {
  const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n') : '';
  if (text.length <= limit) return m;
  const head = Math.floor(limit * 0.7); const tail = limit - head;
  return { ...m, content: `${text.slice(0, head)}\n[... ${text.length - limit} characters left out to fit the model's context ...]\n${text.slice(-tail)}` };
}

/**
 * messages: OpenAI messages, messages[0] the system prompt. opts: {ctx, tools, maxTokens, summary}.
 * summary: text to add to the system prompt for the turns left out (the agent makes it when the option is on).
 * -> {messages, fits, tokens, limit, dropped: [left-out messages], shortened: count}
 * Never changes the messages it was given.
 */
function fitMessages(messages, { ctx, tools = null, maxTokens = null, summary = null } = {}) {
  const limit = Number.isInteger(ctx) && ctx > 0 ? ctx - reserveFor(ctx, maxTokens) : Infinity;
  const sys = messages[0] && messages[0].role === 'system' ? messages[0] : null;
  let rest = sys ? messages.slice(1) : messages.slice();
  const lastUser = (() => { for (let i = rest.length - 1; i >= 0; i--) if (rest[i].role === 'user' && !rest[i]._see) return i; return 0; })();
  let older = rest.slice(0, lastUser); let latest = rest.slice(lastUser);
  let shortened = 0; const dropped = [];
  const system = () => (sys ? [summary && dropped.length ? { ...sys, content: `${sys.content}\n\nSummary of the earlier part of this chat (older messages are not shown):\n${summary}` }
    : dropped.length ? { ...sys, content: `${sys.content}\n\nThe oldest messages of this chat were left out to fit the model's context.` } : sys] : []);
  const all = () => [...system(), ...older, ...latest];
  const size = () => estimateTokens(all(), tools);
  if (size() <= limit) return { messages: all(), fits: true, tokens: size(), limit, dropped, shortened };

  // 1. Long tool results from earlier turns.
  older = older.map((m) => { if (m.role !== 'tool') return m; const s = shorten(m, OLD_TOOL_CHARS); if (s !== m) shortened++; return s; });
  // 2. The oldest turns, whole.
  while (size() > limit && older.length) {
    let end = 1; while (end < older.length && older[end].role !== 'user') end++;
    dropped.push(...older.slice(0, end)); older = older.slice(end);
  }
  // 3. Long tool results in the latest turn.
  for (const limitChars of NEW_TOOL_CHARS) {
    if (size() <= limit) break;
    latest = latest.map((m) => { if (m.role !== 'tool') return m; const s = shorten(m, limitChars); if (s !== m) shortened++; return s; });
  }
  const tokens = size();
  return { messages: all(), fits: tokens <= limit, tokens, limit, dropped, shortened };
}

// The model server's own words when a request is too big, e.g. llama.cpp: "request (35191 tokens) exceeds the
// available context size (16384 tokens), try increasing it". -> {needed, ctx} or null.
function parseOverflow(message) {
  const s = String(message || '');
  const m = s.match(/\((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i)
    || s.match(/requested (\d+) tokens.*?context (?:length|window|size)(?: is| of)? (\d+)/i);
  if (m) return { needed: Number(m[1]), ctx: Number(m[2]) };
  const c = s.match(/(?:context size|n_ctx|context length|maximum context length) (?:is |of |\()?(\d{3,7})/i);
  return c && /exceed|too long|too many tokens|context/i.test(s) ? { needed: null, ctx: Number(c[1]) } : null;
}

/** The plain message shown when even the newest turn does not fit. */
function tooLongMessage({ tokens, limit, ctx, model }) {
  const name = model ? `the model ${model}` : 'the model';
  return `This chat is too long for ${name}: it needs about ${tokens} tokens and ${name} holds ${ctx || limit}. Start a new chat, or pick a model with a longer context in the model menu.`;
}

module.exports = { fitMessages, estimateTokens, reserveFor, parseOverflow, tooLongMessage, CHARS_PER_TOKEN };
