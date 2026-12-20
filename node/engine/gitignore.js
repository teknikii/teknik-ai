'use strict';
// A .gitignore / .ignore parser and matcher that follows the Rust `ignore` crate (the one behind the desktop Code
// view's search): the last matching line of a file wins, `!` whitelists, a leading `/` or any inner `/` anchors the
// line to the file's folder, a trailing `/` matches folders only, `*` and `?` never match `/`, `**` spans folders.

// Glob text (after the gitignore rewrites) to a RegExp over a `/`-separated path relative to the file's folder.
function globToRegex(glob) {
  let re = '';
  let i = 0;
  const n = glob.length;
  while (i < n) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const atStart = i === 0 || glob[i - 1] === '/';
        const atEnd = i + 2 === n || glob[i + 2] === '/';
        if (atStart && atEnd) {
          if (i + 2 === n) { re += i === 0 ? '.*' : '.*'; i += 2; continue; } // `**` alone or `a/**`
          // `**/`: zero or more whole folders
          re += '(?:.*/)?';
          i += 3;
          continue;
        }
        re += '[^/]*'; // `**` inside a name acts like `*`
        i += 2;
        continue;
      }
      re += '[^/]*'; i++; continue;
    }
    if (c === '?') { re += '[^/]'; i++; continue; }
    if (c === '[') {
      const cls = readClass(glob, i);
      if (cls) { re += cls.re; i = cls.end; continue; }
      re += '\\['; i++; continue;
    }
    if (c === '\\' && i + 1 < n) { re += escapeRe(glob[i + 1]); i += 2; continue; }
    re += escapeRe(c); i++;
  }
  return new RegExp(`^${re}$`, 'su');
}

function readClass(glob, start) {
  let i = start + 1;
  let neg = false;
  if (glob[i] === '!' || glob[i] === '^') { neg = true; i++; }
  let body = '';
  let first = true;
  while (i < glob.length) {
    const c = glob[i];
    if (c === ']' && !first) {
      return { re: neg ? `[^/${body}]` : `[${body}]`, end: i + 1 };
    }
    if (c === '\\' && i + 1 < glob.length) { body += escapeClass(glob[i + 1]); i += 2; first = false; continue; }
    if (c === '-' && !first && glob[i + 1] && glob[i + 1] !== ']') { body += '-'; i++; continue; }
    body += escapeClass(c); i++; first = false;
  }
  return null; // unclosed: a literal `[`
}

const escapeRe = (c) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const escapeClass = (c) => c.replace(/[\\\]^[-]/g, '\\$&');

// One line of an ignore file to a rule, or null for blanks and comments.
function parseLine(raw) {
  let line = raw;
  // Trailing spaces are dropped unless escaped with a backslash.
  if (!/\\ $/.test(line)) line = line.replace(/[ \t]+$/, '');
  if (line === '' || line.startsWith('#')) return null;
  let whitelist = false;
  let anchored = false;
  if (line.startsWith('\\!') || line.startsWith('\\#')) {
    line = line.slice(1);
  } else {
    if (line.startsWith('!')) { whitelist = true; line = line.slice(1); }
    if (line.startsWith('/')) { anchored = true; line = line.slice(1); }
  }
  let dirOnly = false;
  if (line.endsWith('/')) {
    dirOnly = true;
    line = line.slice(0, -1);
  }
  if (line === '') return null;
  let glob = line;
  if (!anchored && !line.includes('/') && !line.startsWith('**/')) glob = `**/${glob}`;
  if (glob.endsWith('/**')) glob = `${glob}/*`;
  let re;
  try { re = globToRegex(glob); } catch { return null; }
  return { re, whitelist, dirOnly, source: raw };
}

class Gitignore {
  constructor(text = '') {
    this.rules = [];
    for (const l of String(text).split(/\r?\n/)) {
      const r = parseLine(l);
      if (r) this.rules.push(r);
    }
  }

  get empty() { return this.rules.length === 0; }

  // rel: path relative to the file's folder, `/`-separated. Returns 'ignore' | 'whitelist' | null.
  match(rel, isDir) {
    for (let i = this.rules.length - 1; i >= 0; i--) {
      const r = this.rules[i];
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(rel)) return r.whitelist ? 'whitelist' : 'ignore';
    }
    return null;
  }
}

module.exports = { Gitignore, parseLine, globToRegex };
