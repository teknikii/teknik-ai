'use strict';
// GitHub release lists that keep working when the GitHub API refuses us.
// The API allows 60 anonymous requests per hour per address, so shared networks (CI, offices, a few re-runs at
// home) get HTTP 403/429. When that happens we read the same facts from github.com itself, which has no such limit:
// the releases Atom feed for the newest tags, and each release's asset list page for file names and sha256 digests.
// Result shape matches the API's (`tag_name`, `assets[].name|browser_download_url|digest|size`), so callers don't
// change; `size` is unknown on the fallback path (null) and `source` says which path answered.

// reposBase = the API's .../repos URL (callers with their own TEKNIK_GH_API convention pass it in).
const REPOS = () => `${(process.env.TEKNIK_GH_API || 'https://api.github.com').replace(/\/+$/, '').replace(/\/repos$/, '')}/repos`;
// The github.com fallback runs only against the real GitHub (or TEKNIK_GH_WEB), never behind a test/mirror API.
const WEB = () => { const w = process.env.TEKNIK_GH_WEB || (process.env.TEKNIK_GH_API ? '' : 'https://github.com'); return w.replace(/\/+$/, ''); };
const UA = { 'user-agent': 'TeknikCore', accept: 'application/vnd.github+json' };

async function get(url, f, { json = false } = {}) {
  const r = await f(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(15000) });
  if (!r.ok) { const e = new Error(`${url}: HTTP ${r.status}`); e.status = r.status; throw e; }
  return json ? r.json() : r.text();
}

// Tags from the releases Atom feed, newest first, without repeats.
function parseAtomTags(xml) {
  const out = [];
  for (const m of String(xml).matchAll(/\/releases\/tag\/([^"<>\s]+)/g)) {
    const t = decodeURIComponent(m[1]);
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

const unescapeHtml = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

// Assets of one release from its expanded_assets page: download links, plus the digest GitHub shows per file
// (the copy button carries both: aria-label="Copy to clipboard digest for NAME" ... value="sha256:HEX").
function parseExpandedAssets(html, repo, tag, web = WEB()) {
  const page = String(html);
  const digests = new Map();
  for (const m of page.matchAll(/<clipboard-copy\b[^>]*>/g)) {
    const tagHtml = m[0];
    const name = (tagHtml.match(/aria-label="Copy to clipboard digest for ([^"]+)"/) || [])[1];
    const value = (tagHtml.match(/value="(sha256:[0-9a-f]{64})"/) || [])[1];
    if (name && value) digests.set(unescapeHtml(name), value);
  }
  const prefix = `/${repo}/releases/download/${tag}/`;
  const assets = [];
  for (const m of page.matchAll(/href="([^"]+)"/g)) {
    const href = unescapeHtml(m[1]);
    if (!href.startsWith(prefix)) continue;
    const name = decodeURIComponent(href.slice(prefix.length));
    if (!name || name.includes('/') || assets.some((a) => a.name === name)) continue;
    assets.push({ name, browser_download_url: `${web}${href}`, digest: digests.get(name) || null, size: null });
  }
  return assets;
}

// Like GET /repos/{repo}/releases?per_page=n. On an API refusal, reads up to `fallbackMax` releases from github.com.
async function listReleases(repo, { n = 15, fallbackMax = 6, fetch: f = globalThis.fetch, reposBase = REPOS() } = {}) {
  try {
    const list = await get(`${reposBase}/${repo}/releases?per_page=${n}`, f, { json: true });
    if (Array.isArray(list)) return Object.assign(list, { source: 'api' });
    throw new Error('unexpected API answer');
  } catch (apiErr) {
    if (!WEB()) throw apiErr;
    let tags;
    try { tags = parseAtomTags(await get(`${WEB()}/${repo}/releases.atom`, f)).slice(0, Math.min(n, fallbackMax)); }
    catch (e) { throw new Error(`GitHub releases of ${repo} are unreachable (${apiErr.message}; ${e.message})`); }
    const out = [];
    for (const tag of tags) {
      try {
        const assets = parseExpandedAssets(await get(`${WEB()}/${repo}/releases/expanded_assets/${encodeURIComponent(tag)}`, f), repo, tag);
        out.push({ tag_name: tag, draft: false, prerelease: false, assets });
      } catch { /* skip a release page that fails; the next one may do */ }
    }
    if (!out.length) throw new Error(`GitHub releases of ${repo} are unreachable (${apiErr.message})`);
    return Object.assign(out, { source: 'web' });
  }
}

// Like GET /repos/{repo}/releases/latest (newest non-prerelease on the API path; newest in the feed otherwise).
async function latestRelease(repo, opts = {}) {
  const f = opts.fetch || globalThis.fetch;
  try { return await get(`${opts.reposBase || REPOS()}/${repo}/releases/latest`, f, { json: true }); }
  catch { const list = await listReleases(repo, { ...opts, n: 1, fallbackMax: 1 }); return list[0]; }
}

module.exports = { listReleases, latestRelease, parseAtomTags, parseExpandedAssets };
