'use strict';
// Tools the model can call. Some run in the core, some on the owner's computer (via its Teknik Engine).
const db = require('./db');
const nodes = require('./nodes');
const files = require('./files');
const upstream = require('./upstream');
const { safeFetch, htmlToText } = require('./safe-fetch');

const SEARXNG = process.env.TEKNIK_SEARXNG_URL || 'http://127.0.0.1:8888';
const CHAT_TOOLS = ['web_search', 'fetch_url', 'remember', 'recall', 'generate_image'];
const PC_TOOLS = ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'];
const NEEDS_APPROVAL = new Set(['pc_shell', 'pc_write_file']);

const DEFS = {
  web_search: { description: 'Search the web. Use for anything recent or that you are unsure about. Returns titles, URLs and snippets.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  fetch_url: { description: 'Read a public web page and return its text. Use after web_search to read a result in full.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  remember: { description: 'Save a lasting fact about the owner or their preferences, to remember in future chats. Only when they share something worth keeping or ask you to remember.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  recall: { description: 'Search saved long-term memories.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  generate_image: { description: 'Create an image from a text description. The image is shown to the owner automatically.',
    parameters: { type: 'object', properties: { prompt: { type: 'string' }, size: { type: 'string', description: 'e.g. 1024x1024' } }, required: ['prompt'] } },
  pc_shell: { description: "Run a bash command on the owner's computer (through their Teknik Engine), in the Teknik workspace folder. The owner approves each command unless they turned on auto-approve.",
    parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_s: { type: 'number' } }, required: ['command'] } },
  pc_read_file: { description: "Read a text file from the workspace on the owner's computer (path relative to the workspace).",
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  pc_write_file: { description: "Write a text file in the workspace on the owner's computer (creates folders). Overwrites existing files.",
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  pc_list_dir: { description: "List a folder in the workspace on the owner's computer.",
    parameters: { type: 'object', properties: { path: { type: 'string' } } } },
};

let searchOk = false;
async function checkSearch() {
  try { const r = await fetch(`${SEARXNG}/search?q=test&format=json`, { signal: AbortSignal.timeout(8000) }); searchOk = r.ok; } catch { searchOk = false; }
}
if (process.env.NODE_ENV !== 'test') { checkSearch(); setInterval(checkSearch, 5 * 60 * 1000).unref(); }

function availability() {
  return {
    web_search: searchOk, fetch_url: true, remember: true, recall: true,
    generate_image: upstream.available('image'),
    ...Object.fromEntries(PC_TOOLS.map((t) => [t, !!nodes.pickToolNode(t)])),
  };
}

function defaultTools(mode) { return (mode === 'cowork' || mode === 'hands-on') ? [...CHAT_TOOLS, ...PC_TOOLS] : [...CHAT_TOOLS]; }

// OpenAI `tools` array for the enabled + currently available tools.
function schemaFor(enabled) {
  const avail = availability();
  return enabled.filter((n) => DEFS[n] && avail[n]).map((n) => ({ type: 'function', function: { name: n, ...DEFS[n] } }));
}

const clip = (s, n) => (s.length > n ? s.slice(0, n) + `\n[truncated, ${s.length - n} more characters]` : s);

// Returns {ok, result:string, file?}
async function run(name, args, ctx) {
  try {
    switch (name) {
      case 'web_search': {
        const q = String(args.query || '').trim();
        if (!q) return { ok: false, result: 'query is empty' };
        const r = await fetch(`${SEARXNG}/search?q=${encodeURIComponent(q)}&format=json`, { signal: AbortSignal.timeout(20000) });
        const j = await r.json();
        const items = (j.results || []).slice(0, 8).map((x, i) => `${i + 1}. ${x.title}\n${x.url}\n${(x.content || '').trim()}`);
        return { ok: true, result: items.length ? items.join('\n\n') : 'No results.' };
      }
      case 'fetch_url': {
        const r = await safeFetch(String(args.url || ''));
        if (r.status >= 400) return { ok: false, result: `HTTP ${r.status} from ${r.url}` };
        const body = r.body.toString('utf8');
        if (/html/i.test(r.type) || /^\s*</.test(body)) {
          const { title, text } = htmlToText(body);
          return { ok: true, result: clip(`${title ? `Title: ${title}\n` : ''}URL: ${r.url}\n\n${text}`, 30000) };
        }
        if (/^(text\/|application\/(json|xml))/.test(r.type)) return { ok: true, result: clip(body, 30000) };
        return { ok: false, result: `cannot read content type ${r.type || 'unknown'}` };
      }
      case 'remember': {
        const text = String(args.text || '').trim().slice(0, 1000);
        if (!text) return { ok: false, result: 'nothing to remember' };
        await db.query('INSERT INTO memories (user_id, text) VALUES ($1, $2)', [ctx.userId, text]);
        return { ok: true, result: `Saved to memory: ${text}` };
      }
      case 'recall': {
        const q = String(args.query || '').trim();
        const r = await db.query(`SELECT text, created_at FROM memories WHERE user_id = $1 AND (tsv @@ websearch_to_tsquery('english', $2) OR text ILIKE '%' || $2 || '%') ORDER BY id DESC LIMIT 20`, [ctx.userId, q]);
        return { ok: true, result: r.rows.length ? r.rows.map((m) => `- ${m.text}`).join('\n') : 'No matching memories.' };
      }
      case 'generate_image': {
        const up = await upstream.send('/v1/images/generations', { model: 'image', prompt: String(args.prompt || ''), size: args.size || '1024x1024', n: 1, response_format: 'b64_json' }, ctx.signal, { userId: ctx.userId });
        let text = ''; for await (const c of up.body) text += Buffer.from(c).toString('utf8');
        if (up.status >= 400) return { ok: false, result: `image server error: ${text.slice(0, 500)}` };
        const j = JSON.parse(text);
        const b64 = j.data && j.data[0] && j.data[0].b64_json;
        if (!b64) return { ok: false, result: 'image server returned no image' };
        const f = await files.save(ctx.userId, 'image.png', 'image/png', Buffer.from(b64, 'base64'));
        return { ok: true, result: `Image created and shown to the owner (${f.url}).`, file: { id: f.id, url: f.url, mime: f.mime } };
      }
      default: {
        if (!PC_TOOLS.includes(name)) return { ok: false, result: `unknown tool ${name}` };
        const node = nodes.pickToolNode(name);
        if (!node) return { ok: false, result: 'Your Teknik Engine is offline (or has computer tools turned off), so these tools are unavailable.' };
        const r = await nodes.tool(node, name, args, args.timeout_s);
        return { ok: r.ok, result: r.ok ? r.result : `${r.error || 'failed'}${r.result ? `\n${r.result}` : ''}` };
      }
    }
  } catch (e) {
    return { ok: false, result: `${name} failed: ${e.message}` };
  }
}

module.exports = { DEFS, CHAT_TOOLS, PC_TOOLS, NEEDS_APPROVAL, availability, defaultTools, schemaFor, run, _setSearchOk: (v) => { searchOk = v; } };
