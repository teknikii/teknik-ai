'use strict';
// fs.* methods of `teknik remote --stdio`: the same results and error strings as desktop/src-tauri/src/code/fs.rs
// (list_dir, read_file, write_file, create_file, create_dir, rename_path, remove_path).
const fs = require('fs');
const os = require('os');
const { failed } = require('./rpc');

const MAX_OPEN_BYTES = 20 * 1024 * 1024;
const WIN = process.platform === 'win32';

// Rust's io::Error Display for an OS error: "<strerror> (os error <n>)". Node gives the code; these are the C
// library texts Rust prints (glibc wording; macOS differs only in a few rare ones).
const STRERROR = {
  EPERM: 'Operation not permitted', ENOENT: 'No such file or directory', EIO: 'Input/output error',
  EBADF: 'Bad file descriptor', EAGAIN: 'Resource temporarily unavailable', ENOMEM: 'Cannot allocate memory',
  EACCES: 'Permission denied', EBUSY: 'Device or resource busy', EEXIST: 'File exists',
  EXDEV: 'Invalid cross-device link', ENOTDIR: 'Not a directory', EISDIR: 'Is a directory',
  EINVAL: 'Invalid argument', ENFILE: 'Too many open files in system', EMFILE: 'Too many open files',
  ETXTBSY: 'Text file busy', EFBIG: 'File too large', ENOSPC: 'No space left on device', EROFS: 'Read-only file system',
  EMLINK: 'Too many links', EPIPE: 'Broken pipe', ENAMETOOLONG: 'File name too long', ENOTEMPTY: 'Directory not empty',
  ELOOP: 'Too many levels of symbolic links', EDQUOT: 'Disk quota exceeded', ENOEXEC: 'Exec format error',
  E2BIG: 'Argument list too long', ECONNRESET: 'Connection reset by peer',
};
if (process.platform === 'darwin') Object.assign(STRERROR, { EXDEV: 'Cross-device link', EAGAIN: 'Resource temporarily unavailable', EIO: 'Input/output error' });

function ioMessage(e) {
  if (!e || typeof e !== 'object') return String(e);
  const code = e.code;
  const n = code && os.constants.errno[code];
  if (code && n !== undefined) {
    const text = STRERROR[code] || describe(e) || code;
    return `${text} (os error ${n})`;
  }
  return describe(e) || String(e.message || e);
}
// "ENOENT: no such file or directory, open '/x'" -> "No such file or directory"
function describe(e) {
  const m = /^[A-Z0-9]+: ([^,]+)/.exec(String(e.message || ''));
  if (!m) return '';
  return m[1].charAt(0).toUpperCase() + m[1].slice(1);
}
const osFail = (e) => failed(ioMessage(e));

// Path::join as Rust does it for a single file name: no normalising.
const SEPS = WIN ? ['/', '\\'] : ['/'];
function join(dir, name) {
  if (dir === '') return name;
  return SEPS.includes(dir[dir.length - 1]) ? dir + name : dir + (WIN ? '\\' : '/') + name;
}
// Path::parent: null for a root or an empty path; trailing separators and "." parts ignored.
function parent(p) {
  const sep = WIN ? /[\\/]+/ : /\/+/;
  const abs = WIN ? /^([a-zA-Z]:)?[\\/]/.test(p) : p.startsWith('/');
  const parts = p.split(sep).filter((x, i) => x !== '' && !(x === '.' && i > 0));
  if (WIN && /^[a-zA-Z]:$/.test(parts[0] || '')) {
    if (parts.length <= 1) return null;
    const rest = parts.slice(1, -1);
    return `${parts[0]}${abs ? '\\' : ''}${rest.join('\\')}`;
  }
  if (!parts.length) return null;
  const rest = parts.slice(0, -1);
  if (abs) return (WIN ? '\\' : '/') + rest.join(WIN ? '\\' : '/');
  return rest.join(WIN ? '\\' : '/');
}

// Compare as Rust compares Strings: by code point.
function cmpCodePoints(a, b) {
  const A = Array.from(a); const B = Array.from(b);
  const n = Math.min(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const x = A[i].codePointAt(0); const y = B[i].codePointAt(0);
    if (x !== y) return x < y ? -1 : 1;
  }
  return A.length - B.length;
}

// A new file or folder name: one path part, never "." or "..", no separators.
function checkName(name) {
  const n = rustTrim(name);
  if (n === '' || n === '.' || n === '..' || n.includes('/') || n.includes('\\')) throw failed(`"${name}" is not a valid name`);
}

async function listDir(dir) {
  let ents;
  try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { throw osFail(e); }
  const out = [];
  for (const ent of ents) {
    const p = join(dir, ent.name);
    let isDir = false;
    if (ent.isSymbolicLink()) {
      try { isDir = (await fs.promises.stat(p)).isDirectory(); } catch { isDir = false; }
    } else isDir = ent.isDirectory();
    out.push({ name: ent.name, path: p, dir: isDir });
  }
  out.sort((a, b) => (a.dir === b.dir ? cmpCodePoints(a.name.toLowerCase(), b.name.toLowerCase()) : a.dir ? -1 : 1));
  return out;
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
async function readFile(p) {
  let st;
  try { st = await fs.promises.stat(p); } catch (e) { throw osFail(e); }
  if (st.size > MAX_OPEN_BYTES) throw failed('This file is too large to open in the editor (over 20 MB).');
  let bytes;
  try { bytes = await fs.promises.readFile(p); } catch (e) { throw osFail(e); }
  try { return utf8Strict.decode(bytes); } catch { throw failed('This file is not text (or not UTF-8), so it cannot be opened here.'); }
}

async function writeFile(p, text) {
  try { await fs.promises.writeFile(p, text, 'utf8'); } catch (e) { throw osFail(e); }
  return null;
}

const existsMsg = (e, name) => (e && e.code === 'EEXIST' ? failed(`${rustTrim(name)} already exists`) : osFail(e));

async function createFile(dir, name) {
  checkName(name);
  const p = join(dir, rustTrim(name));
  let fh;
  try { fh = await fs.promises.open(p, 'wx'); } catch (e) { throw existsMsg(e, name); }
  await fh.close();
  return p;
}

async function createDir(dir, name) {
  checkName(name);
  const p = join(dir, rustTrim(name));
  try { await fs.promises.mkdir(p); } catch (e) { throw existsMsg(e, name); }
  return p;
}

async function rename(p, newName) {
  checkName(newName);
  const par = parent(p);
  if (par === null) throw failed('cannot rename this path');
  const to = join(par, rustTrim(newName));
  if (fs.existsSync(to)) throw failed(`${rustTrim(newName)} already exists`);
  try { await fs.promises.rename(p, to); } catch (e) { throw osFail(e); }
  return to;
}

async function remove(p) {
  let st;
  try { st = await fs.promises.lstat(p); } catch (e) { throw osFail(e); }
  try {
    if (st.isDirectory()) await fs.promises.rm(p, { recursive: true });
    else await fs.promises.unlink(p);
  } catch (e) { throw osFail(e); }
  return null;
}

// str::trim: Unicode White_Space at both ends (JS trim() additionally strips U+FEFF; Rust keeps it).
function rustTrim(s) {
  // White_Space written out (no \p{}: Node built without ICU cannot compile it); unlike \s it keeps U+FEFF and strips U+0085.
  const WS = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
  return s.replace(new RegExp(`^${WS}+`), '').replace(new RegExp(`${WS}+$`), '');
}

module.exports = {
  listDir, readFile, writeFile, createFile, createDir, rename, remove,
  checkName, ioMessage, join, parent, cmpCodePoints, rustTrim, MAX_OPEN_BYTES,
};
