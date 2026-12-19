'use strict';
// packages/hf-models against recorded Hugging Face answers (test/fixtures/hf): no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const hf = require('../packages/hf-models');
const FX = path.join(__dirname, 'fixtures', 'hf');
const fx = (f) => fs.readFileSync(path.join(FX, f), 'utf8');
const HEADER = zlib.gunzipSync(fs.readFileSync(path.join(FX, 'qwen3-0.6b-header.gguf.gz')));
const GiB = 1024 ** 3;
const HW16 = { vramBytes: 16 * GiB, ramBytes: 64 * GiB };

// A fake fetch that answers like huggingface.co from the fixtures and records every call.
function fakeHub() {
  const calls = [];
  const res = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => JSON.parse(body), arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) });
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url); calls.push({ url, host: u.host, headers: opts.headers || {} });
    if (u.pathname === '/api/models') {
      const s = u.searchParams.get('search') || '';
      if (/qwen3 0\.6b/.test(s)) return res(200, fx('search-qwen3.json'), { link: '<https://huggingface.co/api/models?search=qwen3+0.6b&cursor=abc>; rel="next"' });
      if (s === 'adult') return res(200, fx('search-adult.json'));
      // uncensored quick search: echo a fake repo per query so merging can be checked
      return res(200, JSON.stringify([{ id: `fake/${s.replace(/\s+/g, '-')}-GGUF`, downloads: s.length * 10, likes: 1, tags: ['gguf'] }, { id: 'shared/Model-abliterated-GGUF', downloads: 5, likes: 1, tags: ['gguf'] }]));
    }
    const tree = u.pathname.match(/^\/api\/models\/(.+)\/tree\/main$/);
    if (tree) {
      const f = path.join(FX, `tree-${tree[1].replace('/', '_')}.json`);
      if (tree[1] === 'gated/Model-GGUF') return res(401, '{}');
      return fs.existsSync(f) ? res(200, fs.readFileSync(f, 'utf8')) : res(404, '[]');
    }
    if (/\/resolve\/main\//.test(u.pathname) && u.host === 'huggingface.co') return res(302, Buffer.alloc(0), { location: 'https://cdn.example.org/blob/xyz' });
    if (u.host === 'cdn.example.org') {
      const m = String(opts.headers.range || '').match(/bytes=(\d+)-(\d+)?/);
      const a = m ? Number(m[1]) : 0; const b = m && m[2] ? Number(m[2]) + 1 : HEADER.length;
      return res(206, HEADER.subarray(a, Math.min(b, HEADER.length)));
    }
    return res(404, '{}');
  };
  return { fetchImpl, calls };
}

test.beforeEach(() => hf.clearCache());

test('search: GGUF filter, sorted by downloads, next page from the Link header, labels', async () => {
  const hub = fakeHub();
  const r = await hf.search('qwen3 0.6b', { fetchImpl: hub.fetchImpl, limit: 5 });
  const q = new URL(hub.calls[0].url).searchParams;
  assert.equal(q.get('filter'), 'gguf'); assert.equal(q.get('sort'), 'downloads');
  assert.equal(r.items.length, 5);
  assert.ok(r.items.some((i) => i.id === 'unsloth/Qwen3-0.6B-GGUF'));
  assert.match(r.next, /cursor=abc/);
  assert.equal(r.items[0].labels.uncensored, false);
});

test('18+ repos are shown with a badge, never filtered out', async () => {
  const hub = fakeHub();
  const r = await hf.search('adult', { fetchImpl: hub.fetchImpl });
  const raw = JSON.parse(fx('search-adult.json'));
  assert.equal(r.items.length, raw.length, 'nothing hidden');
  assert.ok(r.items.every((i) => i.labels.adult), 'all tagged not-for-all-audiences');
  assert.ok(r.items.some((i) => i.labels.uncensored), 'uncensored/nsfw names get the Uncensored badge too');
});

test('Uncensored quick search runs the expected queries and merges by downloads', async () => {
  const hub = fakeHub();
  const r = await hf.searchUncensored({ fetchImpl: hub.fetchImpl });
  const asked = hub.calls.map((c) => new URL(c.url).searchParams.get('search'));
  for (const q of ['abliterated', 'uncensored', 'heretic', 'qwen3 abliterated', 'llama abliterated', 'gemma abliterated', 'mistral abliterated', 'hermes', 'dolphin']) assert.ok(asked.includes(q), `queried ${q}`);
  assert.equal(r.items.filter((i) => i.id === 'shared/Model-abliterated-GGUF').length, 1, 'merged without duplicates');
  for (let i = 1; i < r.items.length; i++) assert.ok(r.items[i - 1].downloads >= r.items[i].downloads, 'sorted by downloads');
  assert.ok(r.items.find((i) => i.id === 'shared/Model-abliterated-GGUF').labels.uncensored);
});

test('files: quants grouped, projector found (F16 first), split parts summed and loaded from part 1', async () => {
  const hub = fakeHub();
  const vl = hf.groupQuants(await hf.listFiles('unsloth/Qwen3-VL-8B-Instruct-GGUF', { fetchImpl: hub.fetchImpl }));
  assert.equal(vl.mmproj[0].path, 'mmproj-F16.gguf');
  assert.ok(vl.quants.find((q) => q.quant === 'Q4_K_M' && Math.round(q.size / 1e7) === 503));
  assert.ok(!vl.quants.some((q) => /mmproj/.test(q.first)));
  const big = hf.groupQuants(await hf.listFiles('unsloth/gpt-oss-120b-GGUF', { fetchImpl: hub.fetchImpl }));
  const q2 = big.quants.find((q) => q.quant === 'Q2_K');
  assert.equal(q2.split, true); assert.equal(q2.files.length, 2);
  assert.match(q2.first, /-00001-of-00002\.gguf$/);
  assert.equal(q2.size, q2.files[0].size + q2.files[1].size);
  assert.ok(q2.files[0].sha256 && q2.files[0].sha256.length === 64, 'sha256 from lfs.oid');
});

test('GGUF header: read over Range requests, growing the window until the metadata fits', async () => {
  const hub = fakeHub();
  const info = await hf.readHeader('ggml-org/Qwen3-0.6B-GGUF', 'Qwen3-0.6B-Q4_0.gguf', { fetchImpl: hub.fetchImpl, start: 1024 * 1024 });
  assert.deepEqual([info.arch, info.blockCount, info.headCountKv, info.keyLength, info.ctxTrain], ['qwen3', 28, 8, 128, 40960]);
  const ranges = hub.calls.filter((c) => c.host === 'cdn.example.org').map((c) => c.headers.range);
  assert.ok(ranges.length >= 2 && ranges[0] === 'bytes=0-1048575', `grew: ${ranges.join(', ')}`);
});

test('the Hugging Face token goes to huggingface.co only, never to the CDN; gated repos explain themselves', async () => {
  const hub = fakeHub();
  await hf.readHeader('ggml-org/Qwen3-0.6B-GGUF', 'Qwen3-0.6B-Q4_0.gguf', { fetchImpl: hub.fetchImpl, token: 'hf_secret' });
  assert.ok(hub.calls.filter((c) => c.host === 'huggingface.co').every((c) => c.headers.authorization === 'Bearer hf_secret'));
  assert.ok(hub.calls.filter((c) => c.host !== 'huggingface.co').every((c) => !c.headers.authorization), 'no token to the CDN');
  await assert.rejects(hf.listFiles('gated/Model-GGUF', { fetchImpl: hub.fetchImpl }), (e) => e.code === 'needs_token' && /token/.test(e.message));
});

test('fit + recommendation: small model picks the best quant that fits; MoE on 16 GB keeps experts in RAM', async () => {
  const hub = fakeHub();
  const d = await hf.describeRepo('ggml-org/Qwen3-0.6B-GGUF', HW16, { fetchImpl: hub.fetchImpl });
  const rec = d.quants.find((q) => q.recommended);
  assert.equal(rec.quant, 'Q8_0', 'best quality that fits, F16 not preferred');
  assert.equal(rec.plan.fits, 'gpu'); assert.equal(rec.plan.ctx, 32768);
  const vl = hf.groupQuants(await hf.listFiles('unsloth/Qwen3-VL-8B-Instruct-GGUF', { fetchImpl: hub.fetchImpl }));
  const vlRows = hf.planQuants(vl, { blockCount: 36, headCountKv: 8, keyLength: 128, valueLength: 128, ctxTrain: 262144, expertCount: 0 }, { vramBytes: 8 * GiB, ramBytes: 16 * GiB }, { mmprojBytes: vl.mmproj[0].size });
  const vlRec = vlRows.find((q) => q.recommended);
  assert.equal(vlRec.plan.fits, 'gpu'); assert.ok(vlRec.size < 8 * GiB);
  const big = hf.groupQuants(await hf.listFiles('unsloth/gpt-oss-120b-GGUF', { fetchImpl: hub.fetchImpl }));
  const rows = hf.planQuants(big, { arch: 'gpt-oss', blockCount: 36, headCountKv: 8, keyLength: 64, valueLength: 64, ctxTrain: 131072, expertCount: 128, slidingWindow: 128 }, HW16);
  const r = rows.find((q) => q.recommended);
  assert.equal(r.plan.fits, 'partial'); assert.ok(r.plan.nCpuMoe > 0 && r.plan.nCpuMoe <= 36);
  const cpuOnly = hf.planFor({ weights: 5e9, info: { blockCount: 36, headCountKv: 8, keyLength: 128, valueLength: 128 } }, { vramBytes: 0, ramBytes: 32 * GiB }, { ctx: 8192 });
  assert.equal(cpuOnly.fits, 'cpu');
  assert.equal(hf.planFor({ weights: 200e9, layers: 60 }, { vramBytes: 8 * GiB, ramBytes: 16 * GiB }).fits, 'no');
});

test('labels: coder, vision, uncensored', () => {
  assert.equal(hf.suggestedRole({ id: 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF' }), 'coder');
  assert.equal(hf.labels({ id: 'unsloth/Qwen3-VL-8B-Instruct-GGUF' }).vision, true);
  assert.equal(hf.labels({ id: 'mlabonne/Qwen3-8B-abliterated-GGUF' }).uncensored, true);
  assert.equal(hf.labels({ id: 'unsloth/Qwen3-8B-GGUF', tags: ['gguf'] }).uncensored, false);
  assert.equal(hf.labels({ id: 'x/y', tags: ['not-for-all-audiences'] }).adult, true);
});
