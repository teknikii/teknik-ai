'use strict';
// Fetch a public web page for the model. Blocks private, loopback and link-local addresses at
// connect time (custom DNS lookup), so redirects and DNS tricks cannot reach this server's services.
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivate(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('ff');
}

function safeLookup(hostname, opts, cb) {
  dns.lookup(hostname, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: opts.family || 4 }];
    const bad = list.find((a) => isPrivate(a.address));
    if (bad) return cb(Object.assign(new Error(`blocked private address ${bad.address}`), { code: 'EBLOCKED' }));
    if (opts.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

function getOnce(url, timeoutMs, maxBytes) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) return reject(new Error('only http and https URLs'));
    if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && isPrivate(u.hostname.replace(/^\[|\]$/g, ''))) return reject(new Error('blocked private address'));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { lookup: safeLookup, timeout: timeoutMs, headers: { 'user-agent': 'Mozilla/5.0 (compatible; TeknikAI/0.2)', accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume(); return resolve({ redirect: new URL(res.headers.location, u).toString() });
      }
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > maxBytes) { res.destroy(); return; } chunks.push(c); });
      res.on('close', () => resolve({ status: res.statusCode, type: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks), truncated: size > maxBytes }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

async function safeFetch(url, { timeoutMs = 15000, maxBytes = 2 * 1024 * 1024 } = {}) {
  let cur = url;
  for (let i = 0; i < 6; i++) {
    const r = await getOnce(cur, timeoutMs, maxBytes);
    if (r.redirect) { cur = r.redirect; continue; }
    return { ...r, url: cur };
  }
  throw new Error('too many redirects');
}

function decodeEntities(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) || 32))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16) || 32));
}

function htmlToText(html) {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  let s = html.replace(/<(script|style|noscript|svg|nav|footer|header|form|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s).replace(/[ \t\f\v\r]+/g, ' ').replace(/\n\s*\n\s*/g, '\n\n').trim();
  return { title: title ? decodeEntities(title).trim() : '', text: s };
}

module.exports = { safeFetch, htmlToText, isPrivate };
