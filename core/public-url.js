'use strict';
// The address people use to reach this Core. TEKNIK_PUBLIC_URL wins when it is set. Without it, Core works it out
// from each request: the Host header, plus X-Forwarded-Proto / X-Forwarded-Host when the request comes from a proxy
// on this machine (127.0.0.1 or ::1, or an address in TEKNIK_TRUSTED_PROXIES). It never falls back to someone
// else's server.
const { AsyncLocalStorage } = require('async_hooks');

const store = new AsyncLocalStorage();
let lastSeen = '';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function trustedProxy(addr) {
  if (!addr) return false;
  if (LOOPBACK.has(addr)) return true;
  const extra = String(process.env.TEKNIK_TRUSTED_PROXIES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return extra.includes(addr) || extra.includes(addr.replace(/^::ffff:/, ''));
}

const HOST_RE = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/;

// Derive "proto://host[:port]" from one request, or '' if the request has no usable Host header.
function fromRequest(req) {
  if (!req || !req.headers) return '';
  const viaProxy = trustedProxy(req.socket && req.socket.remoteAddress);
  const first = (v) => String(v || '').split(',')[0].trim();
  let proto = req.socket && req.socket.encrypted ? 'https' : 'http';
  let host = first(req.headers.host);
  if (viaProxy) {
    const p = first(req.headers['x-forwarded-proto']).toLowerCase();
    if (p === 'https' || p === 'http') proto = p;
    const h = first(req.headers['x-forwarded-host']);
    if (h) host = h;
  }
  if (!host || !HOST_RE.test(host)) return '';
  return `${proto}://${host.toLowerCase()}`;
}

function configured() { return String(process.env.TEKNIK_PUBLIC_URL || '').trim().replace(/\/+$/, ''); }

// Run fn with this request as the source of the public address (server.js wraps every request).
function run(req, fn) {
  const url = configured() ? '' : fromRequest(req);
  if (url) lastSeen = url;
  return store.run({ url }, fn);
}

// The public address for the current request; outside a request, the last one seen, else this Core's local address.
function current() {
  const set = configured();
  if (set) return set;
  const ctx = store.getStore();
  if (ctx && ctx.url) return ctx.url;
  if (lastSeen) return lastSeen;
  return `http://${process.env.TEKNIK_HOST && process.env.TEKNIK_HOST !== '0.0.0.0' ? process.env.TEKNIK_HOST : '127.0.0.1'}:${process.env.TEKNIK_PORT || 3420}`;
}

module.exports = { run, current, configured, fromRequest, trustedProxy, _reset() { lastSeen = ''; } };
