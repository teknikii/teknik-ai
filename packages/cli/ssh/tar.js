'use strict';
// A ustar archive written in plain Node, so `teknik remote install` needs no tar.exe on Windows: the remote's own
// `tar -xf -` unpacks it. Only regular files (directories are made by tar as needed).
// cliFiles(): the command's own files, the same set as /install/cli-manifest.json (core/api/system.js cliFiles and
// copy_cli_from_checkout in install/teknik.sh): every .js and package.json under packages/cli (no tests, no
// node_modules) plus vendor/<package> for what it loads at run time.
const fs = require('fs');
const path = require('path');

const BLOCK = 512;
const VENDOR = [['providers', ['index.js', 'package.json']], ['local-core', ['index.js', 'package.json']],
  ['local-store', ['index.js', 'package.json']], ['cloud-client', ['index.js', 'package.json']], ['tui', ['index.js']],
  ['permissions', ['index.js', 'package.json']]];

function octal(n, width) {
  const s = Math.floor(n).toString(8);
  if (s.length > width - 1) throw new Error(`tar: ${n} does not fit in ${width} bytes`);
  return s.padStart(width - 1, '0') + '\0';
}

// name -> [prefix, name] that fit ustar's 155 + 100 bytes, split at a '/'.
function splitName(name) {
  if (Buffer.byteLength(name) <= 100) return ['', name];
  for (let i = name.length - 1; i > 0; i--) {
    if (name[i] !== '/') continue;
    const pre = name.slice(0, i); const rest = name.slice(i + 1);
    if (Buffer.byteLength(pre) <= 155 && Buffer.byteLength(rest) <= 100 && rest) return [pre, rest];
  }
  throw new Error(`tar: the path ${name} is too long`);
}

function header({ name, size, mode = 0o644, mtime = 0, type = '0' }) {
  if (!/^[\w.@+-]+(\/[\w.@+-]+)*$/.test(name) || name.split('/').includes('..')) throw new Error(`tar: unexpected file name ${name}`);
  const h = Buffer.alloc(BLOCK, 0);
  const [prefix, short] = splitName(name);
  h.write(short, 0, 100, 'utf8');
  h.write(octal(mode & 0o7777, 8), 100, 8, 'ascii');
  h.write(octal(0, 8), 108, 8, 'ascii');
  h.write(octal(0, 8), 116, 8, 'ascii');
  h.write(octal(size, 12), 124, 12, 'ascii');
  h.write(octal(mtime, 12), 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write('teknik', 265, 32, 'ascii');
  h.write('teknik', 297, 32, 'ascii');
  if (prefix) h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

// entries: [{name, data: Buffer|string, mode?, mtime?}] -> one Buffer (ends with two zero blocks).
function ustar(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    parts.push(header({ name: e.name, size: data.length, mode: e.mode || 0o644, mtime: e.mtime || 0 }), data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

// Reads a ustar Buffer back: [{name, mode, data}] (tests and checks; regular files only).
function untar(buf) {
  const out = [];
  for (let off = 0; off + BLOCK <= buf.length;) {
    const h = buf.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    const str = (a, n) => h.subarray(a, a + n).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 12).trim() || '0', 8);
    const stored = parseInt(str(148, 8).trim(), 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== stored) throw new Error('tar: bad header checksum');
    const prefix = str(345, 155);
    const name = prefix ? `${prefix}/${str(0, 100)}` : str(0, 100);
    out.push({ name, mode: parseInt(str(100, 8).trim(), 8), type: str(156, 1) || '0', data: buf.subarray(off + BLOCK, off + BLOCK + size) });
    off += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  return out;
}

// The CLI's own files: [{dest, file}]. root: this copy's packages/cli folder (a checkout, with packages/<name> next
// to it) or an installed $TEKNIK_HOME/cli (with vendor/<name> inside).
function cliFiles(root = path.join(__dirname, '..')) {
  const rels = [];
  const walk = (dir, rel) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!['node_modules', 'test', 'tests', 'vendor'].includes(e.name)) walk(path.join(dir, e.name), r); continue; }
      if ((e.name.endsWith('.js') || e.name === 'package.json') && !e.name.endsWith('.test.js')) rels.push({ dest: r, file: path.join(dir, e.name) });
    }
  };
  walk(root, '');
  for (const [pkg, names] of VENDOR) {
    for (const n of names) {
      const sibling = path.join(root, '..', pkg, n);
      const vendored = path.join(root, 'vendor', pkg, n);
      const file = fs.existsSync(sibling) ? sibling : fs.existsSync(vendored) ? vendored : null;
      if (file) rels.push({ dest: `vendor/${pkg}/${n}`, file });
    }
  }
  return rels;
}

// The archive `teknik remote install` sends: the CLI's files, bin/teknik.js executable.
function cliArchive(root) {
  const entries = cliFiles(root).map((f) => ({ name: f.dest, data: fs.readFileSync(f.file), mode: f.dest === 'bin/teknik.js' ? 0o755 : 0o644 }));
  return { buffer: ustar(entries), count: entries.length };
}

module.exports = { ustar, untar, cliFiles, cliArchive, header, VENDOR };
