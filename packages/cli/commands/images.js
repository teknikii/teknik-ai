'use strict';
// teknik images: the Image Studio in the terminal (docs/contracts.md section 21). Make and edit pictures with the
// computer's image model (the prompt goes to it exactly as typed), follow the queue, browse the gallery, save,
// delete, and send a picture to a chat. Pictures are drawn in the terminal when it can (image-preview.js), and are
// always saved as files.
const fs = require('fs');
const os = require('os');
const path = require('path');
const A = require('../admin');
const preview = require('../image-preview');
const { usage, CliError } = require('../errors');

const ACTIONS = ['list', 'info', 'make', 'edit', 'job', 'cancel', 'show', 'save', 'delete', 'to-chat'];
const sleep = (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function num(ctx, name, { int = false } = {}) {
  const v = ctx.flags[name];
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || (int && !Number.isInteger(n))) throw usage(`--${name} needs a number`);
  return n;
}

function params(ctx, prompt) {
  const b = { prompt };
  if (ctx.flags.negative !== undefined) b.negative_prompt = ctx.flags.negative;
  if (ctx.flags.size !== undefined) {
    const m = String(ctx.flags.size).match(/^(\d+)x(\d+)$/i);
    if (!m) throw usage('--size is WIDTHxHEIGHT, for example 832x1216');
    b.width = Number(m[1]); b.height = Number(m[2]);
  }
  for (const [flag, key, int] of [['width', 'width', true], ['height', 'height', true], ['steps', 'steps', true], ['cfg', 'cfg_scale'], ['seed', 'seed', true], ['n', 'n', true], ['strength', 'strength']]) {
    const v = num(ctx, flag, { int }); if (v !== undefined) b[key] = v;
  }
  return b;
}

async function promptText(ctx, words) {
  let p = words.join(' ');
  if (p === '-') p = (await A.readStream(ctx.stdin)).toString('utf8');
  if (!p.trim()) throw usage('Type a prompt, for example: teknik images make "a lighthouse at dusk"');
  return p;
}

async function download(core, img) {
  return (await A.bytes(core, 'GET', img.url, { timeoutMs: 120000 })).bytes;
}

// Saves an image into dir (or exactly to file) and returns the path.
function saveTo(img, buf, { dir, file, force }) {
  const name = `teknik-image-${String(img.id).slice(0, 8)}${img.seed != null ? `-${img.seed}` : ''}.png`;
  return A.writeFile(file || path.join(dir || process.cwd(), name), buf, { force });
}

// Draws (when it can) and says where the file is.
function present(ctx, buf, file, img) {
  if (ctx.json || ctx.flags.preview === false) return null;
  const used = preview.show(buf, { stream: ctx.stdout, env: ctx.env, name: path.basename(file) });
  ctx.say(`${used ? '' : 'Saved '}${file}${img && img.seed != null ? `  (seed ${img.seed})` : ''}`);
  return used;
}

// Polls a job until it ends. Shows the queue position and time on stderr.
async function follow(ctx, core, job) {
  let last = '';
  for (;;) {
    if (['done', 'failed', 'cancelled'].includes(job.status)) return job;
    const line = job.status === 'queued' ? `Waiting in the queue${job.position ? ` (number ${job.position})` : ''}...` : `Making${job.elapsed_ms ? ` (${Math.round(job.elapsed_ms / 1000)} s)` : ''}...`;
    if (line !== last && !ctx.json) { ctx.note(line); last = line; }
    await sleep(Number(ctx.env.TEKNIK_POLL_MS) || 1500, ctx.signal);
    if (ctx.signal && ctx.signal.aborted) {
      await core.del(`/api/images/jobs/${encodeURIComponent(job.id)}`).catch(() => {});
      throw new CliError('Stopped. The job was cancelled.', { type: 'interrupted', exit: 130 });
    }
    job = await core.get(`/api/images/jobs/${encodeURIComponent(job.id)}`);
  }
}

async function finish(ctx, core, job) {
  if (ctx.flags.wait === false) return { job_id: job.id, ...job };
  job = await follow(ctx, core, job);
  if (job.warning) ctx.note(`Note: ${job.warning}`);
  if (job.status !== 'done') throw new CliError(job.status === 'cancelled' ? 'The job was cancelled.' : `The picture could not be made: ${job.error || 'unknown error'}`, { type: `job_${job.status}` });
  const saved = [];
  for (const img of job.images) {
    const buf = await download(core, img);
    const file = saveTo(img, buf, { dir: ctx.flags.out, force: ctx.flags.force });
    present(ctx, buf, file, img);
    saved.push({ ...img, file });
  }
  return { job_id: job.id, status: job.status, images: saved, warning: job.warning || null };
}

// An image to edit: a gallery image id, a file id, or a picture file on this computer (uploaded first).
async function sourceImage(ctx, core, ref) {
  if (!ref) throw usage('Say which picture to edit: a gallery id, or a file on this computer.');
  if (UUID.test(ref) && !fs.existsSync(ref)) {
    try { const img = await core.get(`/api/images/${ref}`); return img.file_id; } catch (e) { if (e.status !== 404) throw e; }
    return ref; // a file id
  }
  const f = A.readFile(ref);
  const type = A.mimeOf(f.abs);
  if (!/^image\//.test(type)) throw usage(`${f.abs} is not a picture this can send (png, jpg, webp or gif).`);
  const up = await A.bytes(core, 'POST', `/api/files?name=${encodeURIComponent(path.basename(f.abs))}`, { body: f.bytes, type, timeoutMs: 120000 });
  return JSON.parse(up.bytes.toString('utf8')).id;
}

const images = {
  name: 'images',
  summary: 'Image Studio: make and edit pictures, the queue and the gallery',
  usage: 'teknik images [list|info|make|edit|job|cancel|show|save|delete|to-chat] ...',
  help: `
  teknik images                         the gallery, newest first (--limit, --before)
  teknik images info                    the image model on your computer and its defaults
  teknik images make "<prompt>"         make pictures; waits, saves them (--out folder) and shows them
  teknik images edit <id|file> "<prompt>"  change a picture (gallery id, file id, or a picture on this computer)
  teknik images job <id>                a job's state; cancel <id> stops it
  teknik images show <id>               one picture with its settings (drawn when the terminal can)
  teknik images save <id> [file]        download a picture
  teknik images delete <id>             delete it (asks, or --yes)
  teknik images to-chat <id>            post it into a chat (--conversation id, or a new chat)

The prompt goes straight to the image model, word for word. A prompt of "-" is read from stdin.
Pictures are drawn with kitty, iTerm2 or sixel graphics when the terminal has them (TEKNIK_IMAGE_PREVIEW=none turns
this off); otherwise the file path is printed.`,
  flags: {
    negative: { type: 'string', value: 'text', desc: 'what to keep out of the picture' },
    size: { type: 'string', value: 'WxH', desc: 'picture size, e.g. 1024x1024 (multiples of 64, 256 to 2048)' },
    width: { type: 'string', value: 'px', desc: 'width' },
    height: { type: 'string', value: 'px', desc: 'height' },
    steps: { type: 'string', value: 'n', desc: 'steps (empty = the model default)' },
    cfg: { type: 'string', value: 'n', desc: 'guidance scale' },
    seed: { type: 'string', value: 'n', desc: 'seed (reuse one to repeat a picture)' },
    n: { type: 'string', value: '1-4', desc: 'how many pictures' },
    strength: { type: 'string', value: '0.05-0.95', desc: 'edit: how much to change (default 0.6)' },
    out: { type: 'string', short: 'o', value: 'folder', desc: 'where to save pictures (default: this folder)' },
    wait: { type: 'boolean', desc: 'wait for the job (--no-wait returns the job id at once)' },
    preview: { type: 'boolean', desc: 'draw pictures in the terminal when it can (--no-preview)' },
    force: { type: 'boolean', desc: 'replace files that already exist' },
    limit: { type: 'string', value: 'n', desc: 'list: how many' },
    before: { type: 'string', value: 'time', desc: 'list: older than this (from next_before)' },
    conversation: { type: 'string', value: 'id', desc: 'to-chat: the conversation (default: a new chat)' },
    ...A.YES_FLAG,
  },
  features: ['images.studio'],
  async run(ctx) {
    const { core } = A.coreFor(ctx, 'The Image Studio');
    const [act, rest] = A.action(ctx, ACTIONS, 'list');
    const id = rest[0];
    const needId = () => { if (!id) throw usage(`teknik images ${act} needs an id.`); return encodeURIComponent(id); };
    switch (act) {
      case 'list': {
        const q = new URLSearchParams();
        if (ctx.flags.limit) q.set('limit', ctx.flags.limit);
        if (ctx.flags.before) q.set('before', ctx.flags.before);
        return core.get(`/api/images${q.toString() ? `?${q}` : ''}`);
      }
      case 'info': return core.get('/api/images/info');
      case 'make': {
        const job = await core.post('/api/images/generate', params(ctx, await promptText(ctx, rest)));
        return finish(ctx, core, job);
      }
      case 'edit': {
        const fileId = await sourceImage(ctx, core, rest[0]);
        const job = await core.post('/api/images/edit', { ...params(ctx, await promptText(ctx, rest.slice(1))), image: fileId });
        return finish(ctx, core, job);
      }
      case 'job': return core.get(`/api/images/jobs/${needId()}`);
      case 'cancel': return core.del(`/api/images/jobs/${needId()}`);
      case 'show': {
        const img = await core.get(`/api/images/${needId()}`);
        if (ctx.json) return img;
        const buf = await download(core, img);
        const shown = ctx.flags.preview === false ? null : preview.show(buf, { stream: ctx.stdout, env: ctx.env });
        if (!shown) {
          const file = path.join(os.tmpdir(), 'teknik-images', `${img.id}.png`);
          img.file = A.writeFile(file, buf, { force: true });
        }
        return img;
      }
      case 'save': {
        const img = await core.get(`/api/images/${needId()}`);
        const buf = await download(core, img);
        const file = rest[1] ? A.writeFile(rest[1], buf, { force: ctx.flags.force }) : saveTo(img, buf, { dir: ctx.flags.out, force: ctx.flags.force });
        return { ...img, file };
      }
      case 'delete': {
        needId();
        await A.confirm(ctx, `Delete picture ${id}?`);
        return core.del(`/api/images/${encodeURIComponent(id)}`);
      }
      case 'to-chat': return core.post(`/api/images/${needId()}/to-chat`, ctx.flags.conversation ? { conversation_id: ctx.flags.conversation } : {});
      default: throw usage('unknown action');
    }
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    const act = ctx.args[0] || 'list';
    if (act === 'list') {
      if (!r.data.length) return 'No pictures yet. Make one with `teknik images make "<prompt>"`.';
      const rows = r.data.map((i) => [i.id.slice(0, 8), A.fmtDate(i.created_at), `${i.width}x${i.height}`, i.mode, render.short(i.prompt.replace(/\s+/g, ' '), 60)]);
      return render.table(rows, ['id', 'made', 'size', 'mode', 'prompt'], paint) + (r.next_before ? paint.dim(`\nMore: --before ${r.next_before}`) : '');
    }
    if (act === 'info') {
      if (!r.available) return `Images are not available: ${r.reason === 'engine_offline' ? 'no computer is online' : r.reason === 'no_image_model' ? 'no computer has an image model (re-run the Teknik Core installer and choose Images)' : 'the image model is not ready'}.`;
      return render.kv([['Computer', r.engine], ['Model', r.model || 'unknown'], ['Family', r.defaults && r.defaults.label ? r.defaults.label : r.family],
        ['Defaults', r.defaults ? `${r.defaults.steps} steps, guidance ${r.defaults.cfg_scale}` : null], ['Edit pictures', r.edit ? 'yes' : 'no (update the computer)'],
        ['Exact settings', r.exact_settings ? 'yes' : 'prompt and size only']], paint);
    }
    if (act === 'make' || act === 'edit') {
      if (!r.images) return `Job ${r.job_id} is ${r.status}. Follow it with \`teknik images job ${r.job_id}\`.`;
      return null; // files were printed as they were saved
    }
    if (act === 'job' || act === 'cancel') {
      return render.kv([['Job', r.id], ['Status', r.status], ['Queue', r.position || null], ['Time', r.elapsed_ms ? `${Math.round(r.elapsed_ms / 1000)} s` : null],
        ['Error', r.error], ['Note', r.warning], ['Pictures', (r.images || []).map((i) => i.id).join(', ') || null]], paint);
    }
    if (act === 'show' || act === 'save') {
      return render.kv([['Id', r.id], ['Prompt', r.prompt], ['Negative', r.negative_prompt], ['Size', `${r.width}x${r.height}`], ['Mode', r.mode],
        ['Steps', r.steps], ['Guidance', r.cfg_scale], ['Seed', r.seed], ['Strength', r.strength], ['Model', r.model], ['Computer', r.engine],
        ['Made', A.fmtDate(r.created_at)], ['File', r.file]], paint);
    }
    if (act === 'delete') return 'Deleted.';
    if (act === 'to-chat') return `Posted to conversation ${r.conversation_id}. Open it with \`teknik open ${r.conversation_id}\`.`;
    return JSON.stringify(r, null, 2);
  },
};

module.exports = images;
