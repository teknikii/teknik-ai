'use strict';
// Image Studio: make and edit images directly with the Engine's image model. No chat model is involved,
// so the prompt reaches the image model exactly as typed (never rewritten or filtered).
//
// Jobs run one at a time (an Engine has one GPU, and image models take minutes); everything else
// waits in a queue. Results are saved as files plus an `images` row with the settings used.
const crypto = require('crypto');
const fs = require('fs');
const db = require('./db');
const files = require('./files');
const nodes = require('./nodes');
const upstream = require('./upstream');
const { imageSize, fitSize } = require('./tools');

const FAMILY_DEFAULTS = {
  chroma: { steps: 26, cfg_scale: 4, label: 'Chroma' },
  z_image: { steps: 9, cfg_scale: 1, label: 'Z-Image Turbo' },
  flux_schnell: { steps: 4, cfg_scale: 1, label: 'FLUX.1 schnell' },
  flux: { steps: 28, cfg_scale: 3.5, label: 'FLUX' },
  qwen_image: { steps: 30, cfg_scale: 4, label: 'Qwen Image' },
  sd3: { steps: 28, cfg_scale: 5, label: 'Stable Diffusion 3' },
  sdxl: { steps: 30, cfg_scale: 6, label: 'SDXL' },
  unknown: { steps: 20, cfg_scale: 5, label: null },
};

const JOB_KEEP_MS = 60 * 60 * 1000;
const jobs = new Map();   // id -> job
const queue = [];         // jobs waiting, in order
let running = null;

const err = (status, message, type) => Object.assign(new Error(message), { status, type });

// The computers this user may use for models (contracts section 31: their own, plus the owner's while shared) and
// the one among them with an image model. Never another user's computer.
async function imageEngine(userId) {
  const usable = await upstream.usableNodes(userId);
  return { usable, node: nodes.pickNode('image', usable) };
}

// What the Engine's image model is, for the page's defaults. Never throws.
async function info(userId) {
  const { usable, node: n } = await imageEngine(userId);
  const out = { available: false, engine: null, model: null, family: 'unknown', defaults: FAMILY_DEFAULTS.unknown, edit: false, exact_settings: false };
  if (!n) return { ...out, reason: usable.length ? 'no_image_model' : 'engine_offline' };
  out.available = upstream.available('image', userId);
  out.engine = n.name;
  const ops = (n.capabilities && n.capabilities.admin_ops) || [];
  if (ops.includes('image.info')) {
    // n is one of this user's usable computers, so ask that computer itself (byName would scope to own computers only).
    const r = await nodes.admin(n, 'image.info', {}, 10).catch(() => null);
    if (r && r.ok && r.result) {
      out.model = r.result.file || null;
      out.family = FAMILY_DEFAULTS[r.result.family] ? r.result.family : 'unknown';
    }
  }
  out.defaults = FAMILY_DEFAULTS[out.family];
  // Engines new enough to report image.info also allow txt2img/img2img (both arrived in 0.4.2).
  out.exact_settings = ops.includes('image.info');
  out.edit = ops.includes('image.info');
  return out;
}

// ---------- validation ----------
function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}
function snap64(v) { return Math.min(2048, Math.max(256, Math.round(v / 64) * 64)); }

function parseParams(b, mode) {
  const prompt = typeof b.prompt === 'string' ? b.prompt : '';
  if (!prompt.trim()) throw err(400, 'Type a prompt first.', 'invalid_request');
  if (prompt.length > 8000) throw err(400, 'That prompt is too long (8000 characters max).', 'invalid_request');
  const negative = typeof b.negative_prompt === 'string' ? b.negative_prompt.slice(0, 4000) : '';
  const p = {
    mode, prompt, negative_prompt: negative,
    steps: b.steps == null || b.steps === '' ? null : clampInt(b.steps, 1, 150, null),
    cfg_scale: b.cfg_scale == null || b.cfg_scale === '' ? null : Math.min(30, Math.max(0, Number(b.cfg_scale) || 0)),
    n: clampInt(b.n, 1, 4, 1),
    seed: null,
  };
  const seed = b.seed == null || b.seed === '' ? -1 : Number(b.seed);
  if (Number.isFinite(seed) && seed >= 0) p.seed = Math.min(2 ** 31 - 1, Math.floor(seed));
  if (mode === 'generate') {
    p.width = snap64(clampInt(b.width, 256, 2048, 1024));
    p.height = snap64(clampInt(b.height, 256, 2048, 1024));
  } else {
    const s = Number(b.strength);
    p.strength = Number.isFinite(s) ? Math.min(0.95, Math.max(0.05, s)) : 0.6;
    p.width = b.width ? snap64(clampInt(b.width, 256, 2048, 1024)) : null;
    p.height = b.height ? snap64(clampInt(b.height, 256, 2048, 1024)) : null;
  }
  return p;
}

// ---------- jobs ----------
function view(job) {
  const pos = job.status === 'queued' ? queue.indexOf(job) + 1 : 0;
  return {
    id: job.id, status: job.status, mode: job.params.mode, position: pos, n: job.params.n,
    queued_at: job.queued_at, started_at: job.started_at || null, finished_at: job.finished_at || null,
    elapsed_ms: job.started_at ? (job.finished_at ? Date.parse(job.finished_at) : Date.now()) - Date.parse(job.started_at) : 0,
    images: job.images.map(imageView), error: job.error || null, warning: job.warning || null,
  };
}

async function create(user, mode, body) {
  const params = parseParams(body || {}, mode);
  let source = null;
  if (mode === 'edit') {
    const id = String(body.image || body.file_id || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    const f = id ? await files.meta(user.userId, id[0]) : null;
    if (!f || !/^image\//.test(f.mime) || !fs.existsSync(files.filePath(f.id))) throw err(400, 'Pick an image to edit first.', 'invalid_request');
    source = f;
  }
  const u = await files.usage(user.userId);
  if (u.used >= u.quota) throw err(413, 'Your storage is full. Delete some images or files, or ask the owner to raise your quota.', 'quota_exceeded');
  const eng = await imageEngine(user.userId);
  if (!eng.node) {
    throw err(503, eng.usable.length ? 'Your computer has no image model. Re-run the Teknik Core installer and choose Images.' : 'Your computer is offline. Start it (and Teknik Core on it) and try again.',
      eng.usable.length ? 'model_not_available' : 'backend_offline');
  }
  const job = { id: crypto.randomUUID(), userId: user.userId, params, source, status: 'queued', queued_at: new Date().toISOString(), images: [], ac: new AbortController() };
  jobs.set(job.id, job);
  queue.push(job);
  setImmediate(pump);
  return view(job);
}

function get(userId, id) {
  const j = jobs.get(String(id));
  return j && j.userId === userId ? view(j) : null;
}

function cancel(userId, id) {
  const j = jobs.get(String(id));
  if (!j || j.userId !== userId) return null;
  if (j.status === 'queued') {
    const i = queue.indexOf(j); if (i >= 0) queue.splice(i, 1);
    j.status = 'cancelled'; j.finished_at = new Date().toISOString();
  } else if (j.status === 'running') {
    j.cancelRequested = true; j.ac.abort();
  }
  return view(j);
}

async function pump() {
  if (running || !queue.length) return;
  const job = queue.shift();
  running = job;
  job.status = 'running'; job.started_at = new Date().toISOString();
  try {
    await runJob(job);
    job.status = 'done';
  } catch (e) {
    if (job.cancelRequested) job.status = 'cancelled';
    else { job.status = 'failed'; job.error = friendly(e); }
  } finally {
    job.finished_at = new Date().toISOString();
    running = null;
    setImmediate(pump);
  }
}

function friendly(e) {
  const msg = String((e && e.message) || e || 'unknown error');
  if (/path not allowed/i.test(msg)) return 'Teknik Core on your computer is too old for this. Update it from Settings > Computers, or re-run its installer.';
  if (e && e.type === 'backend_offline') return 'Your computer is offline. Start it (and Teknik Core on it) and try again.';
  if (e && e.type === 'model_not_available') return 'Your computer has no image model. Re-run the Teknik Core installer and choose Images.';
  if (e && e.type === 'quota_exceeded') return msg;
  if (/did not answer in time|timed out/i.test(msg)) return 'The image model took too long to answer. Try fewer steps or a smaller size.';
  return `The image model failed: ${msg.slice(0, 400)}`;
}

async function readAll(body) { let t = ''; for await (const c of body) t += Buffer.from(c).toString('utf8'); return t; }

async function post(path, body, job) {
  const up = await upstream.send(path, body, job.ac.signal, { userId: job.userId });
  const text = await readAll(up.body);
  if (up.status >= 400) throw Object.assign(new Error(text.slice(0, 500) || `HTTP ${up.status}`), { status: up.status });
  let j; try { j = JSON.parse(text); } catch { throw new Error('the image model sent back something that is not an image'); }
  const list = (j.images || (j.data || []).map((d) => d.b64_json)).filter(Boolean);
  if (!list.length) throw new Error('the image model returned no image');
  return { list: list.map((b64) => Buffer.from(String(b64).replace(/^data:[^,]+,/, ''), 'base64')), via: up.via };
}

async function runJob(job) {
  const p = job.params;
  const seed = p.seed != null ? p.seed : crypto.randomInt(0, 2 ** 31 - 1);
  const common = { model: 'image', prompt: p.prompt, negative_prompt: p.negative_prompt || '', seed, batch_size: p.n, n_iter: 1 };
  if (p.steps != null) common.steps = p.steps;
  if (p.cfg_scale != null) common.cfg_scale = p.cfg_scale;
  let res; let exact = true;
  if (p.mode === 'edit') {
    const buf = fs.readFileSync(files.filePath(job.source.id));
    let { width, height } = p;
    if (!width || !height) { const d = imageSize(buf) || { width: 1024, height: 1024 }; ({ width, height } = fitSize(d.width, d.height)); }
    p.width = width; p.height = height;
    res = await post('/sdapi/v1/img2img', { ...common, width, height, init_images: [buf.toString('base64')], denoising_strength: p.strength }, job);
  } else {
    try {
      res = await post('/sdapi/v1/txt2img', { ...common, width: p.width, height: p.height }, job);
    } catch (e) {
      if (!/path not allowed/i.test(String(e.message)) || job.cancelRequested) throw e;
      // Older Engine (before 0.4.2): only the OpenAI-style endpoint is allowed. Prompt and size still work.
      exact = false;
      job.warning = 'Teknik Core on your computer is older, so only the prompt and size were used (not the negative prompt, steps, guidance or seed). Update it from Settings > Computers.';
      res = await post('/v1/images/generations', { model: 'image', prompt: p.prompt, size: `${p.width}x${p.height}`, n: p.n, response_format: 'b64_json' }, job);
    }
  }
  for (let i = 0; i < res.list.length; i++) {
    const buf = res.list[i];
    const f = await files.save(job.userId, `${p.mode === 'edit' ? 'edited' : 'image'}-${Date.now()}-${i + 1}.png`, 'image/png', buf);
    const dims = imageSize(buf);
    const r = await db.query(
      `INSERT INTO images (user_id, file_id, job_id, mode, prompt, negative_prompt, width, height, steps, cfg_scale, seed, strength, source_file_id, model, engine)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [job.userId, f.id, job.id, p.mode, p.prompt, p.negative_prompt || null, dims ? dims.width : p.width, dims ? dims.height : p.height,
        exact ? p.steps : null, exact ? p.cfg_scale : null, exact ? seed + i : null, p.mode === 'edit' ? p.strength : null,
        job.source ? job.source.id : null, 'image', res.via || null]);
    job.images.push(r.rows[0]);
  }
}

// Drop finished jobs after an hour (their images stay in the gallery).
setInterval(() => {
  const cutoff = Date.now() - JOB_KEEP_MS;
  for (const [id, j] of jobs) if (j.finished_at && Date.parse(j.finished_at) < cutoff) jobs.delete(id);
}, 10 * 60 * 1000).unref();

// ---------- gallery ----------
function imageView(r) {
  return {
    id: r.id, url: `/api/files/${r.file_id}`, file_id: r.file_id, mode: r.mode, prompt: r.prompt, negative_prompt: r.negative_prompt,
    width: r.width, height: r.height, steps: r.steps, cfg_scale: r.cfg_scale == null ? null : Number(r.cfg_scale),
    seed: r.seed == null ? null : Number(r.seed), strength: r.strength == null ? null : Number(r.strength),
    source_file_id: r.source_file_id, source_url: r.source_file_id ? `/api/files/${r.source_file_id}` : null,
    model: r.model, engine: r.engine, created_at: r.created_at,
  };
}

async function list(userId, { before, limit } = {}) {
  const n = Math.min(Math.max(Number(limit) || 40, 1), 100);
  const r = await db.query(
    `SELECT * FROM images WHERE user_id = $1 AND ($2::timestamptz IS NULL OR created_at < $2) ORDER BY created_at DESC, id DESC LIMIT $3`,
    [userId, before || null, n + 1]);
  const rows = r.rows.slice(0, n);
  return { data: rows.map(imageView), next_before: r.rows.length > n ? rows[rows.length - 1].created_at : null };
}

async function getImage(userId, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
  const r = await db.query('SELECT * FROM images WHERE id = $1 AND user_id = $2', [id, userId]);
  return r.rows[0] ? imageView(r.rows[0]) : null;
}

async function remove(userId, id) {
  const img = await getImage(userId, id);
  if (!img) return null;
  await db.query('DELETE FROM files WHERE id = $1 AND user_id = $2', [img.file_id, userId]); // cascades to images
  try { fs.unlinkSync(files.filePath(img.file_id)); } catch { /* already gone */ }
  return img;
}

// Put an image into a chat as the owner's message, so they can talk about it.
async function toChat(userId, id, conversationId) {
  const img = await getImage(userId, id);
  if (!img) return null;
  let convId = null;
  if (conversationId) {
    const c = await db.query('SELECT id FROM conversations WHERE id = $1 AND user_id = $2', [String(conversationId), userId]).catch(() => ({ rows: [] }));
    if (!c.rows[0]) throw err(404, 'conversation not found', 'not_found');
    convId = c.rows[0].id;
  } else {
    const t = img.prompt.replace(/\s+/g, ' ').trim();
    const c = await db.query(`INSERT INTO conversations (user_id, title, source) VALUES ($1, $2, 'images') RETURNING id`, [userId, `Image: ${t.length > 50 ? `${t.slice(0, 47).trimEnd()}...` : t}`]);
    convId = c.rows[0].id;
  }
  const content = [{ type: 'text', text: `From the Image Studio. Prompt: ${img.prompt}` }, { type: 'image_url', image_url: { url: img.url } }];
  await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)`, [convId, JSON.stringify(content)]);
  await db.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [convId]);
  return { conversation_id: convId };
}

module.exports = { info, create, get, cancel, list, getImage, remove, toChat, FAMILY_DEFAULTS, _jobs: jobs, _queue: queue };
