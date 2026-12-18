'use strict';
// teknik.sh: the public Teknik site (pages + code browser). No framework, no runtime deps.
const http = require('http');
const fs = require('fs');
const path = require('path');
const pages = require('./src/pages');
const code = require('./src/code');
const { loadRepos, cleanPath, GitError } = require('./src/git');
const { SITE } = require('./src/layout');
const releases = require('./src/releases');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const HOST = process.env.SITE_HOST || '127.0.0.1';
const PORT = Number(process.env.SITE_PORT || 3410);
const REPOS_FILE = process.env.SITE_REPOS_FILE || path.join(ROOT, 'repos.json');
const REPOS_DIR = process.env.SITE_REPOS_DIR || path.join(ROOT, 'data', 'repos');

let repos = loadRepos(REPOS_FILE, REPOS_DIR);
const reload = () => { try { repos = loadRepos(REPOS_FILE, REPOS_DIR); } catch (e) { console.error('[site] repo reload', e.message); } };

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2' };

function send(res, status, html, { cache = 'public, max-age=300', headers = {} } = {}) {
  const body = Buffer.from(html);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'content-length': body.length, 'cache-control': cache,
    'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY', 'permissions-policy': 'camera=(), microphone=(), geolocation=()', ...headers,
  });
  res.end(res.req.method === 'HEAD' ? undefined : body);
}
function redirect(res, to, code_ = 302) { res.writeHead(code_, { location: to, 'cache-control': 'no-cache' }); res.end(); }
function text(res, status, body, type = 'text/plain; charset=utf-8', cache = 'public, max-age=3600') {
  res.writeHead(status, { 'content-type': type, 'cache-control': cache, 'x-content-type-options': 'nosniff' }); res.end(body);
}

function serveStatic(req, res, rel) {
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) return false;
  let st; try { st = fs.statSync(file); } catch { return false; }
  if (!st.isFile()) return false;
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-length': st.size,
    'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end(), true;
  fs.createReadStream(file).pipe(res);
  return true;
}

// The old teknik.sh app registered a service worker. This replacement clears its caches and removes itself.
const KILL_SW = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) await caches.delete(k);
  await self.registration.unregister();
  for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url);
})()));`;

function sitemap() {
  const urls = ['/', '/tools', ...pages.TOOLS.map((t) => `/tools/${t.slug}`), '/docs', '/download', '/code', '/cloud', '/chat', ...[...repos.keys()].map((r) => `/code/${r}`)];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${SITE}${u}</loc></url>`).join('\n')}\n</urlset>\n`;
}

function decodeSegs(rest) {
  const segs = rest.split('/').filter((s) => s !== '');
  try { return segs.map((s) => decodeURIComponent(s)); } catch { throw new GitError('bad path', 400); }
}

// "<ref>/<path>" where ref may contain slashes: pick the longest branch or tag that matches.
async function splitRef(repo, segs) {
  if (!segs.length) return { ref: await repo.defaultBranch(), p: '' };
  if (/^[0-9a-f]{40}$/.test(segs[0])) return { ref: segs[0], p: segs.slice(1).join('/') };
  const { branches, tags } = await repo.refs();
  const names = new Set([...branches, ...tags].map((r) => r.name));
  for (let i = segs.length; i >= 1; i--) {
    const cand = segs.slice(0, i).join('/');
    if (names.has(cand)) return { ref: cand, p: segs.slice(i).join('/') };
  }
  return { ref: segs[0], p: segs.slice(1).join('/') };
}

// Keep git work bounded.
let inflight = 0;
const MAX_INFLIGHT = 12;

async function handleCode(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['code', repo, action, ...]
  if (parts.length === 1) return send(res, 200, await code.repoList(repos), { cache: 'public, max-age=60' });
  const repo = repos.get(parts[1]);
  if (!repo) return notFound(res);
  const action = parts[2];
  const rest = parts.slice(3).join('/');
  const cacheFor = (r) => (r && r.immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=60');

  if (!action) {
    const r = await code.treePage(repo, await repo.defaultBranch(), '');
    return send(res, 200, r.html, { cache: 'public, max-age=60' });
  }
  if (action === 'tree' || action === 'blob') {
    const { ref, p } = await splitRef(repo, decodeSegs(rest));
    const r = action === 'tree' ? await code.treePage(repo, ref, p) : await code.blobPage(repo, ref, p);
    if (r.redirect) return redirect(res, r.redirect, 301);
    return send(res, 200, r.html, { cache: cacheFor(r) });
  }
  if (action === 'commits') {
    const segs = decodeSegs(rest);
    const { ref } = await splitRef(repo, segs);
    const r = await code.commitsPage(repo, ref, url.searchParams.get('page'), url.searchParams.get('path') || '');
    return send(res, 200, r.html, { cache: 'public, max-age=60' });
  }
  if (action === 'commit' && parts.length === 4) {
    const r = await code.commitPage(repo, decodeSegs(rest)[0]);
    return send(res, 200, r.html, { cache: cacheFor(r) });
  }
  if (action === 'raw') {
    const { ref, p: rawP } = await splitRef(repo, decodeSegs(rest));
    const p = cleanPath(rawP);
    if (!p) return notFound(res);
    const sha = await repo.resolve(ref);
    if ((await repo.objectType(sha, p)) !== 'blob') return notFound(res);
    const { size } = await repo.blobInfo(sha, p);
    const name = p.split('/').pop();
    const ext = path.extname(name).slice(1).toLowerCase();
    let type = code.IMAGE[ext];
    if (!type) {
      const b = await repo.blob(sha, p);
      type = b.binary || b.tooBig ? 'application/octet-stream' : 'text/plain; charset=utf-8';
    }
    res.writeHead(200, {
      'content-type': type, 'content-length': size, 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'content-disposition': `${type === 'application/octet-stream' ? 'attachment' : 'inline'}; filename="${name.replace(/[^\w.-]/g, '_')}"`,
      'cache-control': sha === ref ? 'public, max-age=31536000, immutable' : 'public, max-age=60',
    });
    if (req.method === 'HEAD') return res.end();
    const child = repo.rawStream(sha, p);
    child.stdout.pipe(res);
    res.on('close', () => child.kill());
    return;
  }
  if (action === 'archive') {
    const m = rest.match(/^(.+)\.zip$/);
    if (!m) return notFound(res);
    const ref = decodeSegs(m[1]).join('/');
    const sha = await repo.resolve(ref);
    const label = `${repo.name}-${ref === sha ? sha.slice(0, 7) : ref.replace(/[^\w.-]/g, '-')}`;
    res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${label}.zip"`, 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' });
    if (req.method === 'HEAD') return res.end();
    const child = repo.archiveStream(sha, label);
    child.stdout.pipe(res);
    res.on('close', () => child.kill());
    return;
  }
  return notFound(res);
}

function notFound(res) { send(res, 404, pages.notFound(), { cache: 'public, max-age=60' }); }

async function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); return res.end(); }
  const url = new URL(req.url, 'http://site');
  const p = url.pathname;
  if (p.length > 2048) return notFound(res);
  if (p !== '/' && p.endsWith('/') && !p.startsWith('/static/')) return redirect(res, p.replace(/\/+$/, '') + url.search, 301);

  if (p.startsWith('/static/')) {
    let rel; try { rel = decodeURIComponent(p.slice(8)); } catch { return notFound(res); }
    if (serveStatic(req, res, rel)) return;
    return notFound(res);
  }
  switch (p) {
    case '/': return send(res, 200, pages.home());
    case '/tools': return send(res, 200, pages.toolsIndex());
    case '/docs': return send(res, 200, pages.docs());
    case '/download': return send(res, 200, pages.download(await releases.latest()), { cache: 'public, max-age=120' });
    case '/chat': res.writeHead(302, { location: 'https://chat.teknik.sh/' }); return res.end();
    case '/cloud': return send(res, 200, pages.cloud());
    case '/robots.txt': return text(res, 200, `User-agent: *\nAllow: /\nDisallow: /code/*/raw/\nDisallow: /code/*/archive/\nSitemap: ${SITE}/sitemap.xml\n`);
    case '/sitemap.xml': return text(res, 200, sitemap(), 'application/xml; charset=utf-8');
    case '/favicon.ico': return serveStatic(req, res, 'img/favicon-32.png') || notFound(res);
    case '/sw.js': case '/registerSW.js': case '/sw-reload.js':
      return text(res, 200, p === '/sw.js' ? KILL_SW : "navigator.serviceWorker&&navigator.serviceWorker.getRegistrations().then(r=>r.forEach(x=>x.unregister()));", 'text/javascript; charset=utf-8', 'no-cache');
    case '/healthz': return text(res, 200, 'ok', 'text/plain', 'no-cache');
    case '/install/self-host.sh': {
      // The one-command server installer (lives at install/self-host.sh in the repo).
      let sh; try { sh = fs.readFileSync(path.join(__dirname, '..', 'install', 'self-host.sh'), 'utf8'); } catch { return notFound(res); }
      return text(res, 200, sh, 'text/x-shellscript; charset=utf-8', 'no-cache');
    }
  }
  if (/^\/workbox-[\w-]+\.js$/.test(p)) return text(res, 200, '', 'text/javascript; charset=utf-8', 'no-cache');
  const tool = p.match(/^\/tools\/([a-z]+)$/);
  if (tool) { const html = pages.toolPage(tool[1]); return html ? send(res, 200, html) : notFound(res); }
  if (p === '/code' || p.startsWith('/code/')) {
    if (inflight >= MAX_INFLIGHT) return text(res, 503, 'busy, try again', 'text/plain', 'no-store');
    inflight++;
    try { return await handleCode(req, res, url); } finally { inflight--; }
  }
  return notFound(res);
}

function createServer() {
  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (e instanceof GitError) {
        if (!res.headersSent) return e.status === 413 ? text(res, 413, 'too large', 'text/plain', 'no-store') : notFound(res);
        return res.end();
      }
      console.error('[site]', req.method, req.url, e);
      if (!res.headersSent) text(res, 500, 'Something went wrong.', 'text/plain', 'no-store'); else res.end();
    });
  });
}

if (require.main === module) {
  setInterval(reload, 60000).unref();
  createServer().listen(PORT, HOST, () => console.log(`[site] teknik.sh on ${HOST}:${PORT}, ${repos.size} repo(s)`));
}

module.exports = { createServer, reload };
