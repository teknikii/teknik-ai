'use strict';
// ssh targets for `teknik code --ssh` and `teknik remote install` (docs/contracts.md section 32, shared with 33).
//
//   [user@]host[:port][:path]   host, an ssh config alias, or [IPv6] in brackets; path absolute or ~/...
//   ssh://[user@]host[:port][/path]
//
// Refused (exit 2, "not a valid ssh target"): empty, longer than 255 characters, starting with `-`, containing
// whitespace, control characters, ' " ; ` $ | & < or >. The parsed target is always handed to ssh after `--`, so
// nothing a user types can become an ssh option (no -oProxyCommand=...).
const { usage } = require('../errors');

const MAX = 255;
const BAD = /[\s\x00-\x1f\x7f'";`$|&<>]/;
const HOST = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?$/;
const IPV6 = /^\[[0-9A-Fa-f:.]+(?:%[A-Za-z0-9_.-]+)?\]$/;
const USER = /^[A-Za-z0-9_.][A-Za-z0-9_.+\\-]*$/;
const PATH_OK = (p) => p === '~' || p.startsWith('/') || p.startsWith('~/');

function bad(raw, why) {
  return usage(`"${String(raw).slice(0, 80)}" is not a valid ssh target${why ? ` (${why})` : ''}. Use user@host, user@host:/path or ssh://user@host:port/path.`);
}

function port(raw, s) {
  if (!/^\d{1,5}$/.test(s)) throw bad(raw, 'the port must be a number');
  const n = Number(s);
  if (n < 1 || n > 65535) throw bad(raw, 'the port must be 1 to 65535');
  return n;
}

// Returns {user, host, port, path, destination, display, raw}.
//   destination: what ssh gets after `--` ([user@]host, IPv6 without brackets)
//   display:     the target as typed without the path ([user@]host[:port]), used for meta.remote and messages
function parseTarget(input) {
  const raw = String(input == null ? '' : input);
  if (!raw) throw bad(raw, 'it is empty');
  if (raw.length > MAX) throw bad(raw, `longer than ${MAX} characters`);
  if (raw.startsWith('-')) throw bad(raw, 'it starts with -');
  if (BAD.test(raw)) throw bad(raw, 'it has spaces, quotes or shell characters');
  let user = null; let hostPart; let rest = ''; let p = null; let prt = null;
  if (/^ssh:\/\//i.test(raw)) {
    const s = raw.slice(6);
    const slash = s.indexOf('/');
    const auth = slash < 0 ? s : s.slice(0, slash);
    if (slash >= 0) {
      const pathPart = s.slice(slash);
      // ssh://host/~/x and ssh://host/srv/x
      p = pathPart.startsWith('/~') ? pathPart.slice(1) : pathPart;
    }
    const at = auth.lastIndexOf('@');
    if (at >= 0) { user = auth.slice(0, at); hostPart = auth.slice(at + 1); } else hostPart = auth;
    if (hostPart.startsWith('[')) {
      const end = hostPart.indexOf(']');
      if (end < 0) throw bad(raw, 'unclosed [');
      rest = hostPart.slice(end + 1); hostPart = hostPart.slice(0, end + 1);
      if (rest) { if (!rest.startsWith(':')) throw bad(raw); prt = port(raw, rest.slice(1)); }
    } else {
      const c = hostPart.indexOf(':');
      if (c >= 0) { prt = port(raw, hostPart.slice(c + 1)); hostPart = hostPart.slice(0, c); }
    }
  } else {
    const at = raw.indexOf('@');
    const colonBeforeAt = raw.indexOf(':');
    if (at >= 0 && (colonBeforeAt < 0 || at < colonBeforeAt)) { user = raw.slice(0, at); rest = raw.slice(at + 1); } else rest = raw;
    if (rest.startsWith('[')) {
      const end = rest.indexOf(']');
      if (end < 0) throw bad(raw, 'unclosed [');
      hostPart = rest.slice(0, end + 1); rest = rest.slice(end + 1);
    } else {
      const c = rest.indexOf(':');
      hostPart = c < 0 ? rest : rest.slice(0, c);
      rest = c < 0 ? '' : rest.slice(c);
    }
    // rest: '' | ':port' | ':path' | ':port:path'
    if (rest) {
      if (!rest.startsWith(':')) throw bad(raw);
      rest = rest.slice(1);
      const m = rest.match(/^(\d+)(?::(.*))?$/);
      if (m) { prt = port(raw, m[1]); if (m[2] !== undefined) p = m[2]; } else p = rest;
      if (p === '') throw bad(raw, 'nothing after :');
    }
  }
  if (user !== null && !USER.test(user)) throw bad(raw, 'the user name');
  if (!hostPart) throw bad(raw, 'no host');
  if (!HOST.test(hostPart) && !IPV6.test(hostPart)) throw bad(raw, 'the host name');
  if (p !== null) {
    if (!PATH_OK(p)) throw bad(raw, 'the path must start with / or ~/');
    if (p.length > 1 && p.endsWith('/') && p !== '~/') p = p.replace(/\/+$/, '') || '/';
  }
  const host = hostPart.startsWith('[') ? hostPart.slice(1, -1) : hostPart;
  const destination = `${user !== null ? `${user}@` : ''}${host}`;
  const display = `${user !== null ? `${user}@` : ''}${hostPart}${prt ? `:${prt}` : ''}`;
  return { user, host, port: prt, path: p, destination, display, raw };
}

// True when the string parses (for quick checks without try/catch).
function isTarget(s) { try { parseTarget(s); return true; } catch { return false; } }

module.exports = { parseTarget, isTarget, MAX };
