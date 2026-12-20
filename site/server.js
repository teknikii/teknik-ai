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
const extra = require('./src/extra');
const legal = require('./src/legal');
const { loadProjects, enc, codeLinks } = require('./src/projects');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const HOST = process.env.SITE_HOST || '127.0.0.1';
const PORT = Number(process.env.SITE_PORT || 3410);
const REPOS_FILE = process.env.SITE_REPOS_FILE || path.join(ROOT, 'repos.json');
const REPOS_DIR = process.env.SITE_REPOS_DIR || path.join(ROOT, 'data', 'repos');

const PROJECTS_FILE = process.env.SITE_PROJECTS_FILE || path.join(ROOT, 'projects.json');
let repos = loadRepos(REPOS_FILE, REPOS_DIR);
let projects = loadProjects(PROJECTS_FILE, repos);
const reload = () => {
  try { repos = loadRepos(REPOS_FILE, REPOS_DIR); projects = loadProjects(PROJECTS_FILE, repos); } catch (e) { console.error('[site] repo reload', e.message); }
};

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
  const urls = ['/', '/tools', ...pages.TOOLS.map((t) => `/tools/${t.slug}`), '/docs', '/download', '/code', '/cloud', '/chat', '/plugins', '/roadmap', '/changelog', '/help/local-ai', '/legal', '/legal/privacy', '/legal/terms',
    ...(projects ? [...projects.list.map((p) => `/code/${p.name}`), '/code/all'] : []),
    ...[...repos.keys()].filter((r) => !projects || r !== projects.repoName).map((r) => `/code/${r}`)];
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

// Old /code/teknik-ai/... URLs (before the split into projects): send each to the project that owns the
// path, to the original of a shared copy, or to "All code" when it spans projects.
async function legacyTarget(url, parts) {
  const action = parts[2];
  const rest = parts.slice(3).join('/');
  if (!action) return '/code/all';
  if (action === 'tree' || action === 'blob' || action === 'raw') {
    const { ref, p } = await splitRef(projects.repo, decodeSegs(rest));
    const cp = cleanPath(p);
    const r = projects.route(cp);
    if (!cp || !r) return `/code/all/${action}/${enc(ref)}${cp ? `/${enc(cp)}` : ''}`;
    if (r.shared) return r.href;
    if (!r.vp) return `/code/${r.slug}/tree/${enc(ref)}`;
    return `/code/${r.slug}/${action}/${enc(ref)}/${enc(r.vp)}`;
  }
  if (action === 'commits') {
    const { ref } = await splitRef(projects.repo, decodeSegs(rest));
    const p = cleanPath(url.searchParams.get('path') || '');
    const r = p ? projects.route(p) : null;
    if (r && r.slug) return `/code/${r.slug}/commits/${enc(ref)}${r.vp ? `?path=${encodeURIComponent(r.vp)}` : ''}`;
    return `/code/all/commits/${enc(ref)}${p ? `?path=${encodeURIComponent(p)}` : ''}`;
  }
  return `/code/all/${parts.slice(2).join('/')}${url.search}`; // pieces are still URL-encoded

}

// Inside a project: a path that is a shared copy redirects to the original; a path outside the project is 404.
function projectGuard(repo, p) {
  if (!repo.meta || !repo.meta.project) return null;
  const real = repo.toReal(p);
  if (real === null) throw new GitError('not part of this project');
  return repo.sharedFor(real) ? repo.ctx.sharedHrefFor(real) : null;
}

async function handleCode(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['code', repo, action, ...]
  if (parts.length === 1) {
    if (projects) return send(res, 200, await code.projectList(projects, [...repos.values()].filter((r) => r.name !== projects.repoName)), { cache: 'public, max-age=60' });
    return send(res, 200, await code.repoList(repos), { cache: 'public, max-age=60' });
  }
  if (projects && parts[1] === projects.repoName) return redirect(res, await legacyTarget(url, parts), 301);
  const repo = (projects && projects.get(parts[1])) || repos.get(parts[1]);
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
    const to = projectGuard(repo, p);
    if (to) return redirect(res, to, 301);
    const r = action === 'tree' ? await code.treePage(repo, ref, p) : await code.blobPage(repo, ref, p);
    if (r.redirect) return redirect(res, r.redirect, 301);
    return send(res, 200, r.html, { cache: cacheFor(r) });
  }
  if (action === 'commits') {
    const segs = decodeSegs(rest);
    const { ref } = await splitRef(repo, segs);
    const hp = url.searchParams.get('path') || '';
    if (hp) { const to = projectGuard(repo, cleanPath(hp)); if (to) return redirect(res, to, 301); }
    const r = await code.commitsPage(repo, ref, url.searchParams.get('page'), hp);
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
    const to = projectGuard(repo, p);
    if (to) return redirect(res, to.replace('/blob/', '/raw/'), 301);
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
    case '/help/local-ai': return send(res, 200, extra.helpLocalAi());
    case '/legal': return send(res, 200, legal.index());
    case '/legal/privacy': return send(res, 200, legal.privacy());
    case '/legal/terms': return send(res, 200, legal.terms());
    case '/changelog': case '/roadmap': case '/plugins': {
      // Built from the mirror of the main repo (refreshed every 10 minutes by bin/sync-repos.sh).
      const repo = repos.get('teknik-ai') || [...repos.values()][0];
      if (!repo) return send(res, 503, pages.notFound(), { cache: 'no-store' });
      const links = codeLinks(projects && projects.repo === repo ? projects : null, repo.name);
      if (p === '/changelog') return send(res, 200, extra.changelog(await extra.changelogData(repo, links)));
      if (p === '/plugins') return send(res, 200, extra.plugins(await extra.pluginsData(repo, links), SITE));
      let md = '';
      try { const sha = await repo.resolve(await repo.defaultBranch()); const b = await repo.blob(sha, 'docs/PLAN.md'); md = b.text || ''; } catch { md = ''; }
      return send(res, 200, extra.roadmap(extra.parseRoadmap(md), links));
    }
    case '/robots.txt': return text(res, 200, `User-agent: *\nAllow: /\nDisallow: /code/*/raw/\nDisallow: /code/*/archive/\nSitemap: ${SITE}/sitemap.xml\n`);
    case '/sitemap.xml': return text(res, 200, sitemap(), 'application/xml; charset=utf-8');
    case '/favicon.ico': return serveStatic(req, res, 'img/favicon-32.png') || notFound(res);
    case '/sw.js': case '/registerSW.js': case '/sw-reload.js':
      return text(res, 200, p === '/sw.js' ? KILL_SW : "navigator.serviceWorker&&navigator.serviceWorker.getRegistrations().then(r=>r.forEach(x=>x.unregister()));", 'text/javascript; charset=utf-8', 'no-cache');
    case '/healthz': return text(res, 200, 'ok', 'text/plain', 'no-cache');
    case '/dl': return redirect(res, '/download', 302);
    case '/install/self-host.sh': {
      // The one-command server installer (lives at install/self-host.sh in the repo).
      let sh; try { sh = fs.readFileSync(path.join(__dirname, '..', 'install', 'self-host.sh'), 'utf8'); } catch { return notFound(res); }
      return text(res, 200, sh, 'text/x-shellscript; charset=utf-8', 'no-cache');
    }
    case '/install/teknik.sh': case '/install/teknik.ps1': {
      // The one installer, with no Core address in it: it asks which Core (a Core serves its own filled-in copy).
      let s; try { s = fs.readFileSync(path.join(__dirname, '..', 'install', p.slice('/install/'.length)), 'utf8'); } catch { return notFound(res); }
      return text(res, 200, s, p.endsWith('.sh') ? 'text/x-shellscript; charset=utf-8' : 'text/plain; charset=utf-8', 'no-cache');
    }
  }
  // Downloads go through teknik.sh: /dl/<stable name> -> the file in the current release (GitHub is the backend).
  const dl = p.match(/^\/dl\/([A-Za-z0-9._-]{1,80})$/);
  if (dl) {
    const name = dl[1];
    if (!releases.KNOWN_FILES.has(name)) return notFound(res);
    const rel = await releases.latest();
    const asset = rel && !rel.none && rel.assets && rel.assets[name];
    res.writeHead(302, { location: asset ? asset.url : releases.latestUrl(name), 'cache-control': 'public, max-age=120' });
    return res.end();
  }
  if (/^\/workbox-[\w-]+\.js$/.test(p)) return text(res, 200, '', 'text/javascript; charset=utf-8', 'no-cache');
  // /tools/chat was the old name of the Teknik app's page (before "Teknik Chat" became just "Teknik").
  if (p === '/tools/chat') { res.writeHead(301, { location: '/tools/teknik' }); return res.end(); }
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
