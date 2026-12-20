'use strict';
// A tiny in-memory WebDAV server for tests: PROPFIND (depth 0/1), MKCOL, PUT, GET, DELETE under one folder tree,
// Basic auth, and CORS so a browser page can call it. Files live in a Map (path -> Buffer).
const http = require('http');

function startWebDav({ user = 'dav', pass = 'dav pass 1', cors = true } = {}) {
  const files = new Map(); // '/dav/a/b.tkc' -> Buffer
  const dirs = new Set(['/dav/']); // folders, with trailing slash
  const log = [];
  const okAuth = (req) => req.headers.authorization === `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      log.push(`${req.method} ${p}`);
      if (cors) {
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('access-control-allow-methods', 'GET, PUT, DELETE, PROPFIND, MKCOL, OPTIONS');
        res.setHeader('access-control-allow-headers', 'authorization, content-type, depth');
      }
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      if (!okAuth(req)) { res.writeHead(401, { 'www-authenticate': 'Basic realm="dav"' }); return res.end(); }
      const dir = p.endsWith('/') ? p : `${p}/`;
      if (req.method === 'MKCOL') {
        if (dirs.has(dir)) { res.writeHead(405); return res.end(); }
        const parent = dir.replace(/[^/]+\/$/, '');
        if (!dirs.has(parent)) { res.writeHead(409); return res.end(); }
        dirs.add(dir); res.writeHead(201); return res.end();
      }
      if (req.method === 'PROPFIND') {
        if (!dirs.has(dir)) { res.writeHead(404); return res.end(); }
        const entry = (href, len) => `<d:response><d:href>${encodeURI(href)}</d:href><d:propstat><d:prop>${len == null ? '<d:resourcetype><d:collection/></d:resourcetype>' : `<d:getcontentlength>${len}</d:getcontentlength>`}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        let xml = entry(dir, null);
        if (req.headers.depth === '1') for (const [f, b] of files) if (f.startsWith(dir) && !f.slice(dir.length).includes('/')) xml += entry(f, b.length);
        res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
        return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${xml}</d:multistatus>`);
      }
      if (req.method === 'PUT') {
        const parent = p.replace(/[^/]+$/, '');
        if (!dirs.has(parent)) { res.writeHead(409); return res.end(); }
        const existed = files.has(p); files.set(p, body); res.writeHead(existed ? 204 : 201); return res.end();
      }
      if (req.method === 'GET') {
        if (!files.has(p)) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(files.get(p));
      }
      if (req.method === 'DELETE') {
        if (!files.delete(p)) { res.writeHead(404); return res.end(); }
        res.writeHead(204); return res.end();
      }
      res.writeHead(405); res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}`;
    resolve({ url, folder: `${url}/dav/teknik-backups/`, user, pass, files, dirs, log, server,
      stop: () => new Promise((r) => { server.closeAllConnections && server.closeAllConnections(); server.close(r); }) });
  }));
}

module.exports = { startWebDav };
