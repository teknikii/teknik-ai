'use strict';
// `search` for `teknik remote --stdio`: the same hits as desktop/src-tauri/src/code/search.rs, which walks with the
// Rust `ignore` crate's defaults. Those defaults, followed here:
// - hidden files and folders (name starting with ".") are skipped, unless an ignore rule whitelists them;
// - `.ignore` files apply everywhere; `.gitignore`, `.git/info/exclude` and the global git excludes apply only
//   inside a git repository (a folder at or above with `.git`), and git rules stop at the repository root;
// - ignore files in the folders above the search root count too;
// - a more specific `.ignore` match beats any git match; within one kind, the deepest folder with a match wins;
// - symlinks are not followed (a symlinked file or folder is never searched).
// Files over 2 MB and files with a NUL byte in their first 8000 bytes are skipped. One hit per line.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Gitignore } = require('./gitignore');

const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_HITS = 10000;
const SEP = path.sep;

const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const toSlash = (p) => (SEP === '/' ? p : p.split(SEP).join('/'));

// The git folder of a repository whose top is `dir` (`.git` folder, or a `.git` file pointing elsewhere).
function gitCommonDir(dir) {
  const dotgit = path.join(dir, '.git');
  let st;
  try { st = fs.statSync(dotgit); } catch { return null; }
  if (st.isDirectory()) return dotgit;
  const t = readText(dotgit);
  const m = t && /^gitdir:\s*(.+?)\s*$/m.exec(t);
  if (!m) return null;
  const gitdir = path.resolve(dir, m[1]);
  const common = readText(path.join(gitdir, 'commondir'));
  return common ? path.resolve(gitdir, common.trim()) : gitdir;
}

// core.excludesFile as the `ignore` crate finds it: ~/.gitconfig first, then the XDG git config; default
// $XDG_CONFIG_HOME/git/ignore (or ~/.config/git/ignore).
function globalExcludesFile(env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const xdg = env.XDG_CONFIG_HOME || (home && path.join(home, '.config'));
  const configs = [home && path.join(home, '.gitconfig'), xdg && path.join(xdg, 'git', 'config')].filter(Boolean);
  for (const c of configs) {
    const t = readText(c);
    const m = t && /^\s*excludesfile\s*=\s*"?\s*(\S+?)\s*"?\s*$/im.exec(t);
    if (m) {
      let f = m[1];
      if (f.startsWith('~/') && home) f = path.join(home, f.slice(2));
      return f;
    }
  }
  return xdg ? path.join(xdg, 'git', 'ignore') : null;
}

const exists = (p) => { try { fs.statSync(p); return true; } catch { return false; } };
const loadIgnore = (f) => { const t = readText(f); return t === null ? null : new Gitignore(t); };

// One folder's rules, linked to its parent folder's.
function dirNode(dir, parentNode) {
  const hasGit = exists(path.join(dir, '.git'));
  let exclude = null;
  if (hasGit) {
    const common = gitCommonDir(dir);
    if (common) exclude = loadIgnore(path.join(common, 'info', 'exclude'));
  }
  return {
    dir,
    parent: parentNode,
    hasGit,
    anyGit: hasGit || !!(parentNode && parentNode.anyGit),
    ignore: loadIgnore(path.join(dir, '.ignore')),
    gitignore: loadIgnore(path.join(dir, '.gitignore')),
    exclude,
  };
}

// 'ignore' | 'whitelist' | null for an absolute path seen from the folder node it sits in.
function matched(node, abs, isDir, globalIg, globalRoot) {
  let mIgnore = null; let mGi = null; let mEx = null;
  let sawGit = false;
  for (let n = node; n; n = n.parent) {
    const rel = toSlash(path.relative(n.dir, abs));
    if (!mIgnore && n.ignore) mIgnore = n.ignore.match(rel, isDir);
    if (node.anyGit && !sawGit) {
      if (!mGi && n.gitignore) mGi = n.gitignore.match(rel, isDir);
      if (!mEx && n.exclude) mEx = n.exclude.match(rel, isDir);
    }
    sawGit = sawGit || n.hasGit;
  }
  let mGlobal = null;
  if (node.anyGit && globalIg) mGlobal = globalIg.match(toSlash(path.relative(globalRoot, abs)), isDir);
  return mIgnore || mGi || mEx || mGlobal;
}

function repoTop(node) {
  for (let n = node; n; n = n.parent) if (n.hasGit) return n.dir;
  return null;
}

// Rust str::lines(): split on \n, drop one \r before each \n, no empty last line after a final \n.
function rustLines(text) {
  if (text === '') return [];
  const parts = text.split('\n');
  const endsNl = parts[parts.length - 1] === '';
  if (endsNl) parts.pop();
  for (let i = 0; i < parts.length; i++) {
    if ((i < parts.length - 1 || endsNl) && parts[i].endsWith('\r')) parts[i] = parts[i].slice(0, -1);
  }
  return parts;
}

const cpCount = (s) => { let n = 0; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 0xd800 || c > 0xdbff || i + 1 >= s.length) n++; else { const d = s.charCodeAt(i + 1); n++; if (d >= 0xdc00 && d <= 0xdfff) i++; } } return n; };
const cpTake = (s, k) => { let out = ''; let n = 0; for (const ch of s) { if (n++ >= k) break; out += ch; } return out; };

// search(root, query, caseSensitive, max, {cancelled, env}) -> [{path, line, col, text}]
async function search(root, query, caseSensitive, max, opts = {}) {
  const hits = [];
  if (query === '') return hits;
  max = Math.min(max, MAX_HITS);
  const cancelled = opts.cancelled || (() => false);
  const env = opts.env || process.env;
  const needle = caseSensitive ? query : query.toLowerCase();

  const absRoot = path.resolve(root);
  // The folders above the root, top first, then the root itself.
  const chain = [];
  for (let d = path.dirname(absRoot), prev = absRoot; d !== prev; prev = d, d = path.dirname(d)) chain.unshift(d);
  let node = null;
  for (const d of chain) node = dirNode(d, node);
  const rootNode = dirNode(absRoot, node);
  let globalIg = null; let globalRoot = null;
  if (rootNode.anyGit) {
    const gf = globalExcludesFile(env);
    globalIg = gf ? loadIgnore(gf) : null;
    globalRoot = repoTop(rootNode) || absRoot;
  }

  // Rust joins on the root as given, so hit paths start with `root` exactly as sent.
  const shown = (abs) => (abs === absRoot ? root : (root.endsWith(SEP) || root.endsWith('/') ? root : root + SEP) + path.relative(absRoot, abs));

  let steps = 0;
  // Pre-order walk, entries in name order.
  async function walkDir(dirAbs, dnode) {
    let ents;
    try { ents = await fs.promises.readdir(dirAbs, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of ents) {
      if (hits.length >= max || cancelled()) return;
      const abs = path.join(dirAbs, ent.name);
      const isDir = ent.isDirectory();
      const m = matched(dnode, abs, isDir, globalIg, globalRoot);
      if (m === 'ignore') continue;
      if (m === null && ent.name.startsWith('.')) continue;
      if (isDir) {
        await walkDir(abs, dirNode(abs, dnode));
        continue;
      }
      if (!ent.isFile()) continue; // symlinks, sockets, devices
      if (++steps % 64 === 0) await new Promise((r) => setImmediate(r));
      if (cancelled()) return;
      await searchFile(abs);
    }
  }

  async function searchFile(abs) {
    let st;
    try { st = await fs.promises.stat(abs); } catch { return; }
    if (st.size > MAX_SEARCH_FILE_BYTES) return;
    let bytes;
    try { bytes = await fs.promises.readFile(abs); } catch { return; }
    const head = bytes.subarray(0, 8000);
    if (head.includes(0)) return;
    const text = bytes.toString('utf8');
    const lines = rustLines(text);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const hay = caseSensitive ? line : line.toLowerCase();
      const at = hay.indexOf(needle);
      if (at < 0) continue;
      hits.push({ path: shown(abs), line: i + 1, col: cpCount(hay.slice(0, at)) + 1, text: cpTake(line, 300) });
      if (hits.length >= max) break;
    }
  }

  if (max > 0) {
    let st = null;
    try { st = await fs.promises.stat(absRoot); } catch { /* nothing to search */ }
    if (st && st.isFile()) await searchFile(absRoot);
    else if (st) await walkDir(absRoot, rootNode);
  }
  return hits;
}

module.exports = { search, rustLines, globalExcludesFile, MAX_SEARCH_FILE_BYTES, MAX_HITS };
