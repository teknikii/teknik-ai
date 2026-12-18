'use strict';
// Projects group chats with shared instructions and files. Text files (and PDFs, as text) are put
// into the system prompt of every chat in the project, within a size budget.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const db = require('./db');
const files = require('./files');

const BUDGET_CHARS = 60000;
const PER_FILE_CHARS = 30000;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|sh|bash|zsh|sql|toml|ini|cfg|conf|env|log|tex|rst)$/i;

function isText(f) {
  const mime = String(f.mime || '');
  return mime.startsWith('text/') || /json|xml|yaml|javascript|markdown|csv|x-sh|toml/.test(mime) || TEXT_EXT.test(f.name || '');
}
const isPdf = (f) => f.mime === 'application/pdf' || /\.pdf$/i.test(f.name || '');
const isImage = (f) => String(f.mime || '').startsWith('image/');

const cache = new Map(); // file id -> extracted text (files never change)

function pdfText(file) {
  return new Promise((resolve) => {
    execFile('pdftotext', ['-layout', '-nopgbrk', '-l', '50', file, '-'], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      resolve(err ? null : String(out));
    });
  });
}

async function fileText(f) {
  if (cache.has(f.id)) return cache.get(f.id);
  const p = files.filePath(f.id);
  if (!fs.existsSync(p)) return null;
  let text = null;
  if (isText(f)) {
    const fd = fs.openSync(p, 'r');
    try { const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, PER_FILE_CHARS * 4)); fs.readSync(fd, buf, 0, buf.length, 0); text = buf.toString('utf8'); }
    finally { fs.closeSync(fd); }
    if (text.includes('\u0000')) text = null;
  } else if (isPdf(f)) text = await pdfText(p);
  if (text !== null) cache.set(f.id, text);
  return text;
}

async function filesOf(projectId) {
  const r = await db.query(
    `SELECT f.id, f.name, f.mime, f.size, pf.added_at FROM project_files pf JOIN files f ON f.id = pf.file_id WHERE pf.project_id = $1 ORDER BY pf.added_at`, [projectId]);
  return r.rows.map((f) => ({ ...f, size: Number(f.size), url: `/api/files/${f.id}`, kind: isImage(f) ? 'image' : (isText(f) || isPdf(f)) ? 'text' : 'other' }));
}

// The project part of a chat's system prompt.
async function context(projectId) {
  const r = await db.query('SELECT id, name, instructions FROM projects WHERE id = $1', [projectId]);
  const p = r.rows[0];
  if (!p) return '';
  const lines = [`This chat is part of the project "${p.name}".`];
  if (p.instructions && p.instructions.trim()) lines.push(`Project instructions:\n${p.instructions.trim()}`);
  let budget = BUDGET_CHARS; const skipped = []; const images = [];
  for (const f of await filesOf(p.id)) {
    if (f.kind === 'image') { images.push(f.name); continue; }
    if (f.kind !== 'text') { skipped.push(f.name); continue; }
    const t = await fileText(f);
    if (t === null || !t.trim()) { skipped.push(f.name); continue; }
    if (budget <= 200) { skipped.push(f.name); continue; }
    let body = t.slice(0, Math.min(PER_FILE_CHARS, budget));
    if (body.length < t.length) body += `\n[file truncated, ${t.length - body.length} more characters not shown]`;
    budget -= body.length;
    lines.push(`<project_file name="${f.name.replace(/"/g, "'")}">\n${body}\n</project_file>`);
  }
  if (images.length) lines.push(`Project images the owner can attach to a message: ${images.join(', ')}.`);
  if (skipped.length) lines.push(`Project files not shown here (too large or not text): ${skipped.join(', ')}.`);
  return lines.join('\n\n');
}

module.exports = { context, filesOf, isText, isPdf, isImage, BUDGET_CHARS, _cache: cache, _path: path };
