'use strict';
// GitHub release lookups survive an API refusal (anonymous rate limit = HTTP 403) by reading github.com pages.
const test = require('node:test');
const assert = require('node:assert');

const REPO = 'ggml-org/llama.cpp';
const D1 = 'a'.repeat(64); const D2 = 'b'.repeat(64);
// Shaped like github.com's expanded_assets page: a link per file and a copy button carrying name + digest.
const assetsPage = (tag) => `
<li><a href="/${REPO}/releases/download/${tag}/llama-${tag}-bin-ubuntu-vulkan-x64.tar.gz" rel="nofollow">x</a>
<clipboard-copy id="c1" aria-label="Copy to clipboard digest for llama-${tag}-bin-ubuntu-vulkan-x64.tar.gz" type="button" value="sha256:${D1}" class="b"></clipboard-copy></li>
<li><a href="/${REPO}/releases/download/${tag}/llama-${tag}-bin-win-vulkan-x64.zip" rel="nofollow">y</a>
<clipboard-copy aria-label="Copy to clipboard digest for llama-${tag}-bin-win-vulkan-x64.zip" value="sha256:${D2}"></clipboard-copy></li>
<li><a href="/${REPO}/archive/refs/tags/${tag}.zip">Source code</a></li>`;
const atom = `<feed><entry><link rel="alternate" type="text/html" href="https://github.com/${REPO}/releases/tag/b200"/></entry>
<entry><link href="https://github.com/${REPO}/releases/tag/b199"/></entry><entry><link href="https://github.com/${REPO}/releases/tag/b200"/></entry></feed>`;

function fakeFetch({ apiStatus = 403 } = {}) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    const res = (status, body) => ({ ok: status === 200, status, json: async () => JSON.parse(body), text: async () => body });
    if (url.startsWith('https://api.github.com/')) return apiStatus === 200 ? res(200, JSON.stringify([{ tag_name: 'b300', assets: [] }])) : res(apiStatus, '{"message":"API rate limit exceeded"}');
    if (url === `https://github.com/${REPO}/releases.atom`) return res(200, atom);
    const m = url.match(/\/releases\/expanded_assets\/(.+)$/);
    if (m) return res(200, assetsPage(decodeURIComponent(m[1])));
    return res(404, 'nope');
  };
  return { f, calls };
}

const fresh = () => { delete require.cache[require.resolve('../packages/hf-models/gh-releases')]; return require('../packages/hf-models/gh-releases'); };

test('parses tags from the feed (newest first, no repeats) and assets with their digests', () => {
  const g = fresh();
  assert.deepStrictEqual(g.parseAtomTags(atom), ['b200', 'b199']);
  const a = g.parseExpandedAssets(assetsPage('b200'), REPO, 'b200', 'https://github.com');
  assert.deepStrictEqual(a.map((x) => x.name), ['llama-b200-bin-ubuntu-vulkan-x64.tar.gz', 'llama-b200-bin-win-vulkan-x64.zip']);
  assert.strictEqual(a[0].browser_download_url, `https://github.com/${REPO}/releases/download/b200/llama-b200-bin-ubuntu-vulkan-x64.tar.gz`);
  assert.strictEqual(a[0].digest, `sha256:${D1}`);
  assert.strictEqual(a[1].digest, `sha256:${D2}`);
});

test('API refused (403): the same release list comes from github.com', async () => {
  delete process.env.TEKNIK_GH_API; delete process.env.TEKNIK_GH_WEB;
  const g = fresh(); const { f, calls } = fakeFetch();
  const list = await g.listReleases(REPO, { n: 10, fetch: f });
  assert.strictEqual(list.source, 'web');
  assert.deepStrictEqual(list.map((r) => r.tag_name), ['b200', 'b199']);
  assert.ok(list[0].assets.find((a) => a.name.endsWith('ubuntu-vulkan-x64.tar.gz')).digest.startsWith('sha256:'));
  assert.ok(calls[0].startsWith('https://api.github.com/repos/'), 'API tried first');
});

test('API working: no github.com pages are read', async () => {
  const g = fresh(); const { f, calls } = fakeFetch({ apiStatus: 200 });
  const list = await g.listReleases(REPO, { fetch: f });
  assert.strictEqual(list.source, 'api');
  assert.strictEqual(calls.length, 1);
});

test('a custom API (tests, mirrors) never falls back to the real github.com', async () => {
  process.env.TEKNIK_GH_API = 'http://127.0.0.1:9/gh';
  try {
    const g = fresh(); const { f, calls } = fakeFetch();
    await assert.rejects(g.listReleases(REPO, { fetch: f, reposBase: 'https://api.github.com/repos' }), /HTTP 403/);
    assert.ok(!calls.some((u) => u.startsWith('https://github.com/')));
    assert.strictEqual(calls.length, 1, 'only the API was asked');
  } finally { delete process.env.TEKNIK_GH_API; }
});

test('latestRelease falls back too', async () => {
  const g = fresh(); const { f } = fakeFetch();
  const r = await g.latestRelease(REPO, { fetch: f });
  assert.strictEqual(r.tag_name, 'b200');
});
