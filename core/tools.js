'use strict';
// Tools the model can call. Some run in the core, some on the owner's computer (via its Teknik Engine).
const db = require('./db');
const nodes = require('./nodes');
const files = require('./files');
const upstream = require('./upstream');
const { safeFetch, htmlToText } = require('./safe-fetch');
const browser = require('./browser');

const SEARXNG = process.env.TEKNIK_SEARXNG_URL || 'http://127.0.0.1:8888';
const CHAT_TOOLS = ['web_search', 'fetch_url', 'remember', 'recall', 'generate_image', 'edit_image'];
const PC_TOOLS = ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'];
const NEEDS_APPROVAL = new Set(['pc_shell', 'pc_write_file']);
// Phase 18 (docs/plans/browser-control.md): browser_* run in the AI's own browser on the Hands-on computer or in the
// owner's browser through the extension (conversations.meta.browser); computer_* only on the Hands-on computer, and
// only when computer use was turned on at that computer. Which of them ask first is decided per call (approvalFor).
const { BROWSER_TOOLS, COMPUTER_TOOLS } = browser;
const HANDS_TOOLS = [...BROWSER_TOOLS, ...COMPUTER_TOOLS];

const DEFS = {
  web_search: { description: 'Search the web. Use for anything recent or that you are unsure about. Returns titles, URLs and snippets.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  fetch_url: { description: 'Read a public web page and return its text. Use after web_search to read a result in full.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  remember: { description: 'Save a lasting fact about the owner or their preferences, to remember in future chats. Only when they share something worth keeping or ask you to remember.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  recall: { description: 'Search saved long-term memories.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  edit_image: { description: 'Change an existing image: one the owner sent or one you made earlier in this chat (the latest one unless you pass its /api/files/... url). The image model redraws it from your prompt, so describe the WHOLE desired result (subject, changes, style, setting), not only the change. strength 0.3 keeps it close to the original, 0.6 is a clear change (default), 0.85 reimagines it. The result is shown to the owner automatically.',
    parameters: { type: 'object', properties: { prompt: { type: 'string', description: 'Full description of the edited image' }, image: { type: 'string', description: 'Optional /api/files/<id> url of the image to edit; default: the latest image in this chat' }, strength: { type: 'number', description: '0.1 to 0.95, default 0.6' } }, required: ['prompt'] } },
  generate_image: { description: 'Create an image from a text description. The image is shown to the owner automatically.',
    parameters: { type: 'object', properties: { prompt: { type: 'string' }, size: { type: 'string', description: 'e.g. 1024x1024' } }, required: ['prompt'] } },
  pc_shell: { description: "Run a bash command on the owner's computer (through Teknik Core on it), in the Teknik workspace folder. The owner approves each command unless they turned on auto-approve.",
    parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_s: { type: 'number' } }, required: ['command'] } },
  pc_read_file: { description: "Read a text file from the workspace on the owner's computer (path relative to the workspace).",
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  pc_write_file: { description: "Write a text file in the workspace on the owner's computer (creates folders). Overwrites existing files.",
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  pc_list_dir: { description: "List a folder in the workspace on the owner's computer.",
    parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  ...browser.DEFS,
};

let searchOk = false;
async function checkSearch() {
  try { const r = await fetch(`${SEARXNG}/search?q=test&format=json`, { signal: AbortSignal.timeout(8000) }); searchOk = r.ok; } catch { searchOk = false; }
}
if (process.env.NODE_ENV !== 'test') { checkSearch(); setInterval(checkSearch, 5 * 60 * 1000).unref(); }

// Which tools work right now. The pc_* tools depend on the computer (contracts section 31): {node} is the one this
// turn uses (null: none); {userId} without node means any of that user's computers; neither means no pc_* tools.
// {userId} also scopes the image tools to the computers whose models that user may use; none means no image tools.
function availability({ node, userId, conv } = {}) {
  const pc = (t) => (node !== undefined ? !!(node && node.capabilities.tools.includes(t)) : userId !== undefined && userId !== null ? !!nodes.pickToolNode(t, { userId }) : false);
  // browser_*: the chat's browser (meta.browser): this computer's own browser, or the owner's browser when connected.
  const yours = browser.whereOf(conv) === 'your-browser';
  const ep = yours ? browser.endpoint() : null;
  const epUp = !!(ep && userId !== undefined && userId !== null && safeAvailable(ep, userId, conv && conv.meta && conv.meta.browser_endpoint));
  return {
    web_search: searchOk, fetch_url: true, remember: true, recall: true,
    // Image tools: only a computer this user may use for models (contracts section 31).
    generate_image: upstream.available('image', userId),
    edit_image: upstream.available('image', userId),
    ...Object.fromEntries(PC_TOOLS.map((t) => [t, pc(t)])),
    ...Object.fromEntries(BROWSER_TOOLS.map((t) => [t, yours ? epUp : pc(t)])),
    ...Object.fromEntries(COMPUTER_TOOLS.map((t) => [t, pc(t)])),
  };
}
function safeAvailable(ep, userId, which) { try { return !!ep.available(userId, which || undefined); } catch { return false; } }

// A chat from the extension's side panel that is tied to its own browser (meta.browser your-browser plus
// meta.browser_endpoint) also gets the browser_* tools in chat mode: "go to google" opens Google in that browser.
function sidePanelBrowser(conv) { const m = conv && conv.meta; return !!(m && m.browser === 'your-browser' && m.browser_endpoint); }
function defaultTools(mode, conv) {
  if (mode === 'cowork' || mode === 'hands-on') return [...CHAT_TOOLS, ...PC_TOOLS, ...HANDS_TOOLS];
  return sidePanelBrowser(conv) ? [...CHAT_TOOLS, ...BROWSER_TOOLS] : [...CHAT_TOOLS];
}

// OpenAI `tools` array for the enabled + currently available tools.
function schemaFor(enabled, opts = {}) {
  const avail = availability(opts);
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
      case 'edit_image': {
        const src = await findImage(ctx, args.image);
        if (!src) return { ok: false, result: 'There is no image in this chat to edit. Ask the owner to send one, or create one first.' };
        const dims = imageSize(src.buf) || { width: 1024, height: 1024 };
        const { width, height } = fitSize(dims.width, dims.height);
        const strength = Math.min(0.95, Math.max(0.1, Number(args.strength) || 0.6));
        const up = await upstream.send('/sdapi/v1/img2img', {
          model: 'image', prompt: String(args.prompt || ''), init_images: [src.buf.toString('base64')],
          denoising_strength: strength, width, height, n_iter: 1, batch_size: 1,
        }, ctx.signal, { userId: ctx.userId });
        let text = ''; for await (const c of up.body) text += Buffer.from(c).toString('utf8');
        if (up.status >= 400) {
          if (/path not allowed/.test(text)) return { ok: false, result: 'Teknik Core on the computer is too old for image editing. Update it from Settings > Computers, or re-run its installer.' };
          return { ok: false, result: `image server error: ${text.slice(0, 500)}` };
        }
        const j = JSON.parse(text);
        const b64 = (j.images && j.images[0]) || (j.data && j.data[0] && j.data[0].b64_json);
        if (!b64) return { ok: false, result: 'image server returned no image' };
        const f = await files.save(ctx.userId, 'edited.png', 'image/png', Buffer.from(String(b64).replace(/^data:[^,]+,/, ''), 'base64'));
        return { ok: true, result: `Edited image created from ${src.url} (strength ${strength}) and shown to the owner (${f.url}).`, file: { id: f.id, url: f.url, mime: f.mime } };
      }
      default: {
        if (HANDS_TOOLS.includes(name)) return await runHands(name, args, ctx);
        if (!PC_TOOLS.includes(name)) return { ok: false, result: `unknown tool ${name}` };
        // The computer this turn uses (ctx.target from agent.runTurn), else the same choice made here. Never another one.
        const target = ctx.target || nodes.resolveTarget({ userId: ctx.userId, conv: await convFor(ctx), settings: await require('./settings').get(ctx.userId) });
        const failed = targetProblem(target, name);
        if (failed) return { ok: false, result: failed };
        const r = await nodes.tool(target.node, name, args, args.timeout_s);
        return { ok: r.ok, result: r.ok ? r.result : `${r.error || 'failed'}${r.result ? `\n${r.result}` : ''}` };
      }
    }
  } catch (e) {
    return { ok: false, result: `${name} failed: ${e.message}` };
  }
}

// ---------- browser_* and computer_* (Phase 18) ----------
// Whether a call asks the owner first, and why: {needs, reason?, sensitive?, site?, decisions?, install?}.
// pc_* keep their fixed rule (NEEDS_APPROVAL unless auto-approved); browser_* and computer_* are decided per call by
// core/browser.js from the page the chat last saw (a new site, a control that submits, a password or card field).
function approvalFor(name, args, { settings: s, computer, convId, conv, target } = {}) {
  if (!HANDS_TOOLS.includes(name)) return { needs: NEEDS_APPROVAL.has(name) && !require('./settings').autoApproved(s, name, computer) };
  // The owner's own browser: core/browser-endpoint.js asks the owner itself (same rules), so asking here too would ask twice.
  if (BROWSER_TOOLS.includes(name) && browser.whereOf(conv) === 'your-browser') return { needs: false, endpoint: true };
  const onComputer = !BROWSER_TOOLS.includes(name) || browser.whereOf(conv) === 'computer';
  return browser.classify(name, args, { convId, settings: s, target: onComputer ? browserTarget(target) : null });
}
// The Hands-on computer as the browser rules see it: its name, and the download size when its browser is missing.
function browserTarget(target) {
  if (!target || !target.node) return null;
  const b = target.node.capabilities && target.node.capabilities.browser;
  const needsInstall = b && b.ready === false && b.download ? `${Math.round((Number(b.download.size) || 0) / 1e6) || 'about 120'} MB` : null;
  return { name: target.name, needsInstall };
}

/**
 * The seam between the B0 contract and its two targets. Routes one browser_* call to the chat's browser:
 * - the AI's own browser on the Hands-on computer: the engine answers a tool frame with the raw result as JSON
 *   (see core/browser.js), which runHands turns into what the model sees; approvals were asked in core/agent.js.
 * - the owner's own browser, when the chat is set to your-browser and core/browser-endpoint.js is installed
 *   (wp/extension-v3): endpoint.execute(name, args, {userId, convId, conv, signal, emit}) resolves the finished
 *   result {ok, result, file?} and never throws. It asks the owner itself, wraps page text as untrusted, honours
 *   the signal (Stop in the chat) and writes its own audit entries. The result is marked {endpoint: true}.
 * computer_* always go to the Hands-on computer. Never rejects: {ok:false, error} on any failure.
 */
async function routeBrowser(name, args, ctx) {
  const where = BROWSER_TOOLS.includes(name) ? browser.whereOf(ctx.conv) : 'computer';
  if (where === 'your-browser') {
    const ep = browser.endpoint();
    if (!ep) return { ok: false, endpoint: true, result: 'Using your own browser needs the Teknik extension endpoint, which this Teknik Core does not have yet. Switch this chat to the browser on your computer.' };
    const which = ctx.conv && ctx.conv.meta && ctx.conv.meta.browser_endpoint ? ctx.conv.meta.browser_endpoint : undefined;
    if (!safeAvailable(ep, ctx.userId, which)) return { ok: false, endpoint: true, result: 'Your browser is not connected. Open the Teknik extension and turn on "Let Teknik use this browser", or switch this chat to the browser on your computer.' };
    try {
      const r = await ep.execute(name, args, { userId: ctx.userId, convId: ctx.convId, conv: ctx.conv, signal: ctx.signal, emit: ctx.emit, permission: ctx.permission, ...(which ? { browser: which } : {}) });
      if (!r || typeof r.result !== 'string') return { ok: false, endpoint: true, result: `${name} returned nothing` };
      return { ok: !!r.ok, endpoint: true, result: r.result, ...(r.file ? { file: r.file } : {}) };
    } catch (e) { return { ok: false, endpoint: true, result: String(e.message || e) }; }
  }
  const target = ctx.target;
  const failed = targetProblem(target, name);
  if (failed) return { ok: false, error: failed };
  const install = !!(ctx.approval && ctx.approval.install && ctx.approved);
  const r = await nodes.tool(target.node, name, install ? { ...args, _install: true } : args, install ? 600 : 120, ctx.signal);
  if (!r.ok) return { ok: false, error: r.error || 'failed', code: r.code || null };
  try { return JSON.parse(r.result); } catch { return { ok: false, error: `${target.name} sent a result Teknik could not read` }; }
}

async function runHands(name, args, ctx) {
  const conv = ctx.conv || await convFor(ctx);
  const target = ctx.target || nodes.resolveTarget({ userId: ctx.userId, conv, settings: await require('./settings').get(ctx.userId) });
  const c = { ...ctx, conv, target };
  if (ctx.signal && ctx.signal.aborted) return { ok: false, result: 'Stopped by the owner.' };
  const raw = await routeBrowser(name, args && typeof args === 'object' ? args : {}, c);
  if (raw && raw.endpoint) {
    // The owner's browser: already shown, asked and logged by the endpoint. A screenshot that was asked for goes to the model.
    const out = { ok: raw.ok, result: raw.result };
    if (raw.file) { out.file = raw.file; if (name === 'browser_screenshot') out.see = true; }
    return out;
  }
  if (BROWSER_TOOLS.includes(name)) browser.remember(ctx.convId, raw);
  const shown = browser.present(name, raw);
  const out = { ok: shown.ok, result: shown.result };
  const save = async (img, label) => {
    if (!img || typeof img.data !== 'string') return null;
    const mime = img.mime === 'image/png' ? 'image/png' : 'image/jpeg';
    try { const f = await files.save(ctx.userId, `${label}.${mime === 'image/png' ? 'png' : 'jpg'}`, mime, Buffer.from(img.data, 'base64')); return { id: f.id, url: f.url, mime: f.mime }; } catch { return null; }
  };
  // The screenshot the tool was asked for goes to the model too (core/agent.js); a preview after an action is for
  // the owner to watch, so the model only gets the snapshot text.
  if (shown.image) { out.file = await save(shown.image, name.startsWith('computer') ? 'screen' : 'page'); if (out.file) out.see = true; }
  else if (shown.preview) { const f = await save(shown.preview, 'preview'); if (f) { out.file = f; out.preview = true; } }
  const a = args && typeof args === 'object' ? args : {};
  require('./audit').record(null, BROWSER_TOOLS.includes(name) ? 'browser.action' : 'computer.action', {
    userId: ctx.userId, target: ctx.convId ? `conversation:${ctx.convId}` : null,
    details: { tool: name, where: BROWSER_TOOLS.includes(name) ? browser.whereOf(conv) : 'computer', computer: target && target.name ? target.name : null,
      host: browser.hostOf(raw && raw.url) || browser.hostOf(a.url), ref: typeof a.ref === 'string' ? a.ref.slice(0, 20) : undefined,
      chars: typeof a.text === 'string' ? a.text.length : undefined, x: a.x, y: a.y, ok: shown.ok, approved: ctx.approval && ctx.approval.needs ? !!ctx.approved : undefined },
  });
  return out;
}

// Why a pc_* tool cannot run on this target, or null when it can.
function targetProblem(target, name) {
  if (!target || target.reason === 'none' || (!target.node && !target.name)) {
    if (target && target.reason === 'ambiguous') return 'pick a computer for Hands-on first: more than one of your computers is online.';
    return 'Your computer is offline (or has computer tools turned off), so these tools are unavailable.';
  }
  if (!target.node) return `your computer ${target.name} is offline, so ${name} did not run. Hands-on never uses another computer instead.`;
  if (!target.node.capabilities.tools.includes(name)) {
    if (COMPUTER_TOOLS.includes(name)) return `Computer use is off on ${target.name}. Only someone at that computer can turn it on: in the Teknik app there, This computer, Desktop control (or teknik-core settings set computer-use on).`;
    if (BROWSER_TOOLS.includes(name)) return `The browser is turned off on ${target.name} (teknik-core settings set browser on), or its Teknik Core is too old for it.`;
    return `${name} is turned off on your computer ${target.name}.`;
  }
  return null;
}
// The conversation (for meta.computer) when a caller passed only its id.
async function convFor(ctx) {
  if (ctx.conv) return ctx.conv;
  if (!ctx.convId) return null;
  const r = await db.query('SELECT meta FROM conversations WHERE id = $1', [ctx.convId]).catch(() => ({ rows: [] }));
  return r.rows[0] || null;
}

// ---------- image helpers for edit_image ----------
// The latest image in the conversation (uploads and generated ones), or a given /api/files/<id> url.
async function findImage(ctx, wanted) {
  let id = null;
  const m = typeof wanted === 'string' && wanted.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (m) id = m[1];
  else if (ctx.convId) {
    const r = await db.query(`SELECT content FROM messages WHERE conversation_id = $1 AND content::text LIKE '%/api/files/%' ORDER BY id DESC LIMIT 20`, [ctx.convId]);
    for (const row of r.rows) {
      const found = [...JSON.stringify(row.content).matchAll(/\/api\/files\/([0-9a-f-]{36})/gi)].map((x) => x[1]);
      for (const fid of found.reverse()) {
        const f = await files.meta(ctx.userId, fid);
        if (f && /^image\//.test(f.mime)) { id = fid; break; }
      }
      if (id) break;
    }
  }
  if (!id) return null;
  const f = await files.meta(ctx.userId, id);
  if (!f || !/^image\//.test(f.mime)) return null;
  const fs = require('fs');
  return { buf: fs.readFileSync(files.filePath(f.id)), url: `/api/files/${f.id}`, mime: f.mime };
}

// Width/height from PNG, JPEG, GIF or WebP bytes (no image library needed).
function imageSize(b) {
  try {
    if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    if (b.length > 10 && b.slice(0, 3).toString('latin1') === 'GIF') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    if (b.length > 30 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') {
      const kind = b.slice(12, 16).toString('latin1');
      if (kind === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
      if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
      if (kind === 'VP8L') { const v = b.readUInt32LE(21); return { width: 1 + (v & 0x3fff), height: 1 + ((v >> 14) & 0x3fff) }; }
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const marker = b[i + 1];
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
        i += 2 + b.readUInt16BE(i + 2);
      }
    }
  } catch { /* unknown format */ }
  return null;
}

// Keep the aspect ratio, about one megapixel, sides a multiple of 64 (what diffusion models expect).
function fitSize(w, h) {
  if (!w || !h) return { width: 1024, height: 1024 };
  const scale = Math.sqrt((1024 * 1024) / (w * h));
  const snap = (v) => Math.max(256, Math.min(2048, Math.round((v * scale) / 64) * 64));
  return { width: snap(w), height: snap(h) };
}

module.exports = { sidePanelBrowser, DEFS, CHAT_TOOLS, PC_TOOLS, BROWSER_TOOLS, COMPUTER_TOOLS, HANDS_TOOLS, NEEDS_APPROVAL, availability, targetProblem, defaultTools, schemaFor, run, approvalFor, routeBrowser, imageSize, fitSize, _setSearchOk: (v) => { searchOk = v; } };
