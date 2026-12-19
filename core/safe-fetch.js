'use strict';
// Fetch a public web page for the model. Blocks private, loopback and link-local addresses at
// connect time (custom DNS lookup), so redirects and DNS tricks cannot reach this server's services.
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');

// S8: every IANA special-purpose range is refused, for IPv4 and IPv6, including IPv4 hidden
// inside IPv6 (mapped, compatible, NAT64, 6to4). Numeric-host tricks (2130706433, 0x7f.1, 0177.0.0.1)
// are normalized by the WHATWG URL parser before this check, and DNS answers are checked at connect time.
const V4_BLOCK = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ['255.255.255.255', 32],
];
function v4ToInt(ip) {
  const p = ip.split('.');
  if (p.length !== 4 || p.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return null;
  return p.reduce((n, x) => (n * 256) + Number(x), 0);
}
function v4Blocked(ip) {
  const n = v4ToInt(ip);
  if (n === null) return true; // not a clean dotted quad: refuse
  return V4_BLOCK.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(n / size) === Math.floor(v4ToInt(base) / size);
  });
}
// Parse an IPv6 address (with optional embedded IPv4 tail and zone) into a 128-bit BigInt.
function v6ToBig(ip) {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const tail = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (tail) {
    const n = v4ToInt(tail[1]);
    if (n === null) return null;
    s = s.slice(0, -tail[1].length) + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const parts = [...head, ...Array(Math.max(fill, 0)).fill('0'), ...rest];
  if (parts.length !== 8 || parts.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return parts.reduce((n, x) => (n << 16n) + BigInt(parseInt(x, 16)), 0n);
}
const inV6 = (n, base, bits) => (n >> BigInt(128 - bits)) === (v6ToBig(base) >> BigInt(128 - bits));
const embeddedV4 = (n, shift) => { const v = Number((n >> BigInt(shift)) & 0xffffffffn); return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.'); };
function v6Blocked(ip) {
  const n = v6ToBig(ip);
  if (n === null) return true;
  if (n === 0n || n === 1n) return true;                                   // :: and ::1
  if (inV6(n, '::ffff:0:0', 96)) return v4Blocked(embeddedV4(n, 0));       // IPv4-mapped
  if (inV6(n, '::', 96)) return v4Blocked(embeddedV4(n, 0));               // IPv4-compatible (deprecated)
  if (inV6(n, '64:ff9b::', 96)) return v4Blocked(embeddedV4(n, 0));        // NAT64
  if (inV6(n, '64:ff9b:1::', 48)) return true;                             // local-use NAT64
  if (inV6(n, '2002::', 16)) return v4Blocked(embeddedV4(n, 80));          // 6to4
  return [['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['3fff::', 20], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]
    .some(([b, bits]) => inV6(n, b, bits));
}
function isPrivate(ip) {
  const v = String(ip || '').trim();
  if (net.isIPv4(v)) return v4Blocked(v);
  if (net.isIPv6(v.replace(/^\[|\]$/g, '').split('%')[0])) return v6Blocked(v);
  return true; // not an IP literal at all: never treat as safe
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
