'use strict';
// Back up a Teknik Core to Teknik Cloud (Settings > Backups), end-to-end encrypted, and restore it.
// What goes in: conversations + messages (+ summaries), memories, projects, Crew (members, routines, tasks),
// schedules, settings and provider setups. Provider API keys only with include_secrets; uploaded files and Image
// Studio pictures only with include_files. Never: passwords, API keys of this Core, sessions, 2FA, computers,
// connector logins, MCP servers and plugins.
// Format: JSON {format:'teknik-core-backup', version:1, ...} -> gzip -> AES-256-GCM (packages/cloud-client).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const db = require('./db');
const secrets = require('./secrets');
const files = require('./files');

let LIB = null;
const lib = () => LIB || (LIB = import('../packages/cloud-client/index.js'));
const DEFAULT_URL = () => (process.env.TEKNIK_CLOUD_URL || 'https://cloud.teknik.sh').replace(/\/+$/, '');
const bad = (msg, status = 400, type = 'invalid_request') => Object.assign(new Error(msg), { status, type });

// Tables in insert order. serial = bigserial id that is renumbered on restore; refs = columns pointing at a
// renumbered table; needFile = row is restored only if that file exists here.
const TABLES = [
  { name: 'providers', serial: true, where: 'user_id = $1' },
  { name: 'memories', serial: true, where: 'user_id = $1' },
  { name: 'projects', where: 'user_id = $1' },
  { name: 'files', where: 'user_id = $1', filesOnly: true },
  { name: 'project_files', where: 'project_id IN (SELECT id FROM projects WHERE user_id = $1)', needFile: 'file_id', key: ['project_id', 'file_id'] },
  { name: 'images', where: 'user_id = $1', needFile: 'file_id', nullIfMissing: ['source_file_id'] },
  { name: 'crew_members', serial: true, where: 'user_id = $1' },
  { name: 'conversations', where: 'user_id = $1', refs: { crew_id: 'crew_members' } },
  { name: 'messages', serial: true, where: 'conversation_id IN (SELECT id FROM conversations WHERE user_id = $1)', refs: { crew_id: 'crew_members' }, order: 'id' },
  { name: 'conversation_summaries', where: 'conversation_id IN (SELECT id FROM conversations WHERE user_id = $1)', refs: { upto_message_id: 'messages' }, key: ['conversation_id'] },
  { name: 'crew_routines', serial: true, where: 'user_id = $1', refs: { member_id: 'crew_members' } },
  { name: 'crew_tasks', serial: true, where: 'user_id = $1', refs: { member_id: 'crew_members' } },
  { name: 'schedules', serial: true, where: 'user_id = $1' },
];
// Columns never copied: secrets of this Core and run state.
const SKIP_COLS = { providers: ['key_enc'], schedules: ['running'], crew_routines: ['running'], crew_members: [] };

const colCache = new Map();
async function columns(q, table) {
  if (colCache.has(table)) return colCache.get(table);
  const r = await q(`SELECT column_name, data_type, is_generated FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = $1`, [table]);
  const cols = new Map(r.rows.filter((c) => c.is_generated !== 'ALWAYS').map((c) => [c.column_name, c.data_type]));
  colCache.set(table, cols);
  return cols;
}

/* ---------- export ---------- */
async function exportData(userId, { includeSecrets = false, includeFiles = false } = {}) {
  const q = (t, p) => db.query(t, p);
  const out = { format: 'teknik-core-backup', version: 1, created_at: new Date().toISOString(), include_secrets: !!includeSecrets, include_files: !!includeFiles, tables: {}, settings: {}, file_bytes: {} };
  const u = await q('SELECT settings FROM users WHERE id = $1', [userId]);
  out.settings = (u.rows[0] && u.rows[0].settings) || {};
  for (const t of TABLES) {
    if (t.filesOnly && !includeFiles) continue;
    const r = await q(`SELECT * FROM ${t.name} WHERE ${t.where}${t.order ? ` ORDER BY ${t.order}` : ''}`, [userId]);
    out.tables[t.name] = r.rows.map((row) => {
      const o = { ...row };
      for (const c of SKIP_COLS[t.name] || []) delete o[c];
      if (t.name === 'memories') delete o.tsv;
      if (t.name === 'providers') {
        o.api_key = null;
        if (includeSecrets && row.key_enc) { try { o.api_key = secrets.decrypt(row.key_enc); } catch { o.api_key = null; } }
      }
      return o;
    });
  }
  if (includeFiles) {
    for (const f of out.tables.files || []) {
      try { out.file_bytes[f.id] = fs.readFileSync(files.filePath(f.id)).toString('base64'); } catch { /* missing on disk */ }
    }
  }
  out.counts = Object.fromEntries(Object.entries(out.tables).map(([k, v]) => [k, v.length]));
  return out;
}

/* ---------- restore ---------- */
// mode 'replace': this user's conversations, memories, projects, Crew and schedules are deleted first, then the
// backup is written (ids kept where possible). mode 'merge': only what is missing here is added.
async function restoreData(userId, data, { mode = 'merge' } = {}) {
  if (!data || data.format !== 'teknik-core-backup' || !data.tables) throw bad('This is not a Teknik Core backup.');
  if (!['merge', 'replace'].includes(mode)) throw bad('mode is merge or replace');
  const client = await db.pool.connect();
  const q = (t, p) => client.query(t, p);
  const idMap = {}; // table -> Map(oldId -> newId)
  const fresh = { crew_members: new Set(), conversations: new Set() }; // rows this restore created
  const counts = {};
  const writtenFiles = [];
  const filesDeleted = [];
  try {
    await q('BEGIN');
    if (mode === 'replace') {
      await q('DELETE FROM schedules WHERE user_id = $1', [userId]);
      await q('DELETE FROM crew_tasks WHERE user_id = $1', [userId]);
      await q('DELETE FROM crew_routines WHERE user_id = $1', [userId]);
      await q('DELETE FROM conversations WHERE user_id = $1', [userId]);
      await q('DELETE FROM crew_members WHERE user_id = $1', [userId]);
      await q('DELETE FROM projects WHERE user_id = $1', [userId]);
      await q('DELETE FROM memories WHERE user_id = $1', [userId]);
      if (data.include_files) {
        const gone = await q('DELETE FROM files WHERE user_id = $1 RETURNING id', [userId]);
        filesDeleted.push(...gone.rows.map((r) => r.id));
      }
    }
    for (const t of TABLES) {
      const rows = data.tables[t.name];
      if (!Array.isArray(rows)) continue;
      const cols = await columns(q, t.name);
      const map = new Map(); idMap[t.name] = map;
      let n = 0;
      for (const src of rows) {
        const row = { ...src };
        if ('user_id' in row || cols.has('user_id')) row.user_id = userId;
        for (const [c, ref] of Object.entries(t.refs || {})) {
          if (row[c] == null) continue;
          const m = idMap[ref];
          row[c] = m && m.has(String(row[c])) ? m.get(String(row[c])) : null;
        }
        if (t.refs && t.refs.member_id && row.member_id == null && t.name === 'crew_routines') continue; // routine without its member
        if (t.name === 'conversation_summaries' && row.upto_message_id == null) continue;
        if ((t.name === 'messages' || t.name === 'conversation_summaries') && !fresh.conversations.has(String(row.conversation_id))) continue; // that chat was already here
        if (mode === 'merge' && (t.name === 'crew_routines' || t.name === 'crew_tasks') && !(row.member_id != null && fresh.crew_members.has(String(row.member_id)))) continue;
        if (t.needFile) {
          const ok = await q('SELECT 1 FROM files WHERE id = $1 AND user_id = $2', [row[t.needFile], userId]);
          if (!ok.rowCount) continue;
        }
        for (const c of t.nullIfMissing || []) {
          if (row[c] && !(await q('SELECT 1 FROM files WHERE id = $1', [row[c]])).rowCount) row[c] = null;
        }
        const ins = await insertRow(q, t, row, cols, mode, userId);
        if (ins === undefined) continue; // skipped (already here)
        const newId = ins.id;
        if (row.id != null) map.set(String(src.id), newId);
        if (ins.created && fresh[t.name]) fresh[t.name].add(String(newId));
        if (!ins.created) continue;
        if (t.name === 'files' && data.file_bytes && data.file_bytes[src.id]) writtenFiles.push([newId, data.file_bytes[src.id]]);
        n++;
      }
      counts[t.name] = n;
    }
    // Settings: replace takes the backup's; merge only fills what is not set here. Role aliases point at providers.
    const s = { ...(data.settings || {}) };
    if (s.aliases && typeof s.aliases === 'object') {
      const pm = idMap.providers || new Map();
      const a = {};
      for (const [role, v] of Object.entries(s.aliases)) if (v && pm.has(String(v.provider_id))) a[role] = { ...v, provider_id: Number(pm.get(String(v.provider_id))) };
      s.aliases = a;
    }
    const cur = (await q('SELECT settings FROM users WHERE id = $1', [userId])).rows[0];
    const curS = (cur && cur.settings) || {};
    const next = mode === 'replace' ? s : { ...s, ...curS, aliases: { ...(s.aliases || {}), ...(curS.aliases || {}) } };
    await q('UPDATE users SET settings = $2 WHERE id = $1', [userId, JSON.stringify(next)]);
    await q('COMMIT');
  } catch (e) {
    await q('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  for (const id of filesDeleted) fs.rmSync(files.filePath(id), { force: true });
  for (const [id, b64] of writtenFiles) fs.writeFileSync(files.filePath(id), Buffer.from(b64, 'base64'));
  return { mode, counts };
}

async function insertRow(q, t, row, cols, mode, userId) {
  // Providers: matched by slug, so a restore never duplicates them; the backup's key is used only if it has one.
  if (t.name === 'providers') {
    const ex = (await q('SELECT id FROM providers WHERE user_id = $1 AND slug = $2', [userId, row.slug])).rows[0];
    const keyEnc = row.api_key ? secrets.encrypt(row.api_key) : null;
    const last4 = row.api_key ? String(row.api_key).slice(-4) : null;
    if (ex) {
      if (mode === 'replace') {
        await q(`UPDATE providers SET name = $2, kind = $3, preset = $4, base_url = $5, default_model = $6, thinking = $7, enabled = $8, models = $9::jsonb
          ${keyEnc ? ', key_enc = $10, key_last4 = $11' : ''} WHERE id = $1`,
        [ex.id, row.name, row.kind, row.preset, row.base_url, row.default_model, !!row.thinking, row.enabled !== false, JSON.stringify(row.models || []), ...(keyEnc ? [keyEnc, last4] : [])]);
      }
      return { id: ex.id, created: false };
    }
    row = { ...row, key_enc: keyEnc, key_last4: keyEnc ? last4 : null };
  }
  if (t.name === 'memories' && mode === 'merge') {
    const ex = (await q('SELECT id FROM memories WHERE user_id = $1 AND text = $2', [userId, row.text])).rows[0];
    if (ex) return undefined;
  }
  if (t.name === 'crew_members') {
    const ex = (await q('SELECT id FROM crew_members WHERE user_id = $1 AND lower(name) = lower($2)', [userId, row.name])).rows[0];
    if (ex) return { id: ex.id, created: false }; // merge: reuse the member with that name (replace mode deleted them first)
  }
  if (mode === 'merge' && t.name === 'schedules') {
    if ((await q('SELECT 1 FROM schedules WHERE user_id = $1 AND name = $2', [userId, row.name])).rowCount) return undefined;
  }
  const names = []; const vals = []; const ph = [];
  for (const [c, type] of cols) {
    if (!(c in row)) continue;
    if (t.serial && c === 'id') continue;
    let v = row[c];
    if (type === 'jsonb' || type === 'json') { v = v == null ? null : JSON.stringify(v); ph.push(`$${vals.length + 1}::jsonb`); }
    else ph.push(`$${vals.length + 1}`);
    names.push(c); vals.push(v);
  }
  if (t.name === 'schedules' && cols.has('running')) { names.push('running'); ph.push('false'); }
  const keyCols = t.key || (t.serial ? null : ['id']);
  const conflict = keyCols ? ` ON CONFLICT (${keyCols.join(', ')}) DO NOTHING` : '';
  const ret = cols.has('id') ? ' RETURNING id' : ' RETURNING 1 AS ok';
  const r = await q(`INSERT INTO ${t.name} (${names.join(', ')}) VALUES (${ph.join(', ')})${conflict}${ret}`, vals);
  if (!r.rowCount) return undefined;
  return { id: r.rows[0].id !== undefined ? r.rows[0].id : true, created: true };
}

/* ---------- encryption + Cloud link ---------- */
async function pack(data, key) {
  const { encryptBlob } = await lib();
  return Buffer.from(await encryptBlob(key, new Uint8Array(zlib.gzipSync(Buffer.from(JSON.stringify(data)))), 'teknik-core-backup'));
}
async function unpack(bytes, key) {
  const { decryptBlob } = await lib();
  const plain = await decryptBlob(key, new Uint8Array(bytes), 'teknik-core-backup');
  return JSON.parse(zlib.gunzipSync(Buffer.from(plain)).toString('utf8'));
}

async function getLink(userId) {
  return (await db.query('SELECT * FROM cloud_links WHERE user_id = $1', [userId])).rows[0] || null;
}
async function clientFor(link) {
  const { CloudClient, importRawKey } = await lib();
  const client = new CloudClient(link.url, { token: secrets.decrypt(link.token_enc) });
  const key = await importRawKey(secrets.decrypt(link.key_enc));
  return { client, key };
}
function linkView(link) {
  if (!link) return { linked: false, default_url: DEFAULT_URL() };
  return { linked: true, url: link.url, username: link.username, include_secrets: link.include_secrets, include_files: link.include_files,
    schedule: link.schedule, last_backup_at: link.last_backup_at, last_status: link.last_status, next_run_at: link.next_run_at, running: link.running };
}

async function link(userId, { url, username, password, passphrase, create = false, deviceName = 'Teknik Core' }) {
  const { connect, exportRawKey } = await lib();
  url = String(url || DEFAULT_URL()).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/.test(url)) throw bad('Cloud address must start with https://');
  if (!username || !password) throw bad('Enter your Teknik Cloud username and password.');
  if (!passphrase || String(passphrase).length < 8) throw bad('The sync passphrase needs at least 8 characters.');
  let r;
  try {
    r = await connect({ url, username, password, passphrase, create: !!create, device: deviceName, extractable: true });
  } catch (e) { throw bad(e.message, e.status === 401 || e.code === 'wrong_passphrase' ? 400 : (e.status && e.status < 500 ? e.status : 502), e.type || e.code || 'cloud_error'); }
  const tokenEnc = secrets.encrypt(r.client.token);
  const keyEnc = secrets.encrypt(await exportRawKey(r.key));
  await db.query(`INSERT INTO cloud_links (user_id, url, username, token_enc, key_enc, next_run_at) VALUES ($1,$2,$3,$4,$5, now() + interval '1 hour')
    ON CONFLICT (user_id) DO UPDATE SET url = EXCLUDED.url, username = EXCLUDED.username, token_enc = EXCLUDED.token_enc, key_enc = EXCLUDED.key_enc, last_status = NULL`,
  [userId, url, r.account.username, tokenEnc, keyEnc]);
  return linkView(await getLink(userId));
}

async function unlink(userId) {
  const l = await getLink(userId);
  if (!l) return { linked: false };
  try { const { client } = await clientFor(l); await client.logout(); } catch { /* offline: forget anyway */ }
  await db.query('DELETE FROM cloud_links WHERE user_id = $1', [userId]);
  return { linked: false, default_url: DEFAULT_URL() };
}

async function patchLink(userId, b) {
  const l = await getLink(userId);
  if (!l) throw bad('Connect a Teknik Cloud account first.', 409, 'not_linked');
  const sets = []; const vals = [userId];
  if (typeof b.include_secrets === 'boolean') { vals.push(b.include_secrets); sets.push(`include_secrets = $${vals.length}`); }
  if (typeof b.include_files === 'boolean') { vals.push(b.include_files); sets.push(`include_files = $${vals.length}`); }
  if (b.schedule !== undefined) {
    if (!['off', 'daily'].includes(b.schedule)) throw bad('schedule is off or daily');
    vals.push(b.schedule); sets.push(`schedule = $${vals.length}`);
    if (b.schedule === 'daily') sets.push("next_run_at = COALESCE(next_run_at, now() + interval '1 hour')");
  }
  if (sets.length) await db.query(`UPDATE cloud_links SET ${sets.join(', ')} WHERE user_id = $1`, vals);
  return linkView(await getLink(userId));
}

async function backupNow(userId, { reason = 'manual' } = {}) {
  const l = await getLink(userId);
  if (!l) throw bad('Connect a Teknik Cloud account first.', 409, 'not_linked');
  const claim = await db.query('UPDATE cloud_links SET running = true WHERE user_id = $1 AND running = false RETURNING user_id', [userId]);
  if (!claim.rowCount) throw bad('A backup is already running.', 409, 'busy');
  let status = 'ok'; let result = null;
  try {
    const { client, key } = await clientFor(l);
    const data = await exportData(userId, { includeSecrets: l.include_secrets, includeFiles: l.include_files });
    const blob = await pack(data, key);
    let max = null; try { max = (await client.info()).limits.max_upload_bytes; } catch { /* the upload says */ }
    if (max && blob.length > max) throw bad(`This backup is ${(blob.length / 1048576).toFixed(1)} MB, over the ${Math.round(max / 1048576)} MB limit. Turn off "Include files" or delete old files.`, 413, 'too_large');
    const up = await client.uploadBackup(new Uint8Array(blob), { name: `${reason} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, kind: 'core' });
    result = { ...up, counts: data.counts };
  } catch (e) {
    status = `error: ${e.message}`.slice(0, 300);
    throw Object.assign(e, { status: e.status && e.status < 600 ? (e.status === 401 ? 502 : e.status) : 502 });
  } finally {
    await db.query(`UPDATE cloud_links SET running = false, last_status = $2, last_backup_at = CASE WHEN $2 = 'ok' THEN now() ELSE last_backup_at END,
      next_run_at = CASE WHEN schedule = 'daily' THEN now() + (CASE WHEN $2 = 'ok' THEN interval '24 hours' ELSE interval '6 hours' END) ELSE NULL END
      WHERE user_id = $1`, [userId, status]);
  }
  return result;
}

async function listBackups(userId) {
  const l = await getLink(userId);
  if (!l) throw bad('Connect a Teknik Cloud account first.', 409, 'not_linked');
  const { client } = await clientFor(l);
  const [list, usage] = await Promise.all([client.listBackups(), client.usage().catch(() => null)]);
  return { data: list.data, keep: list.keep, usage };
}

async function restoreBackup(userId, id, { mode }) {
  const l = await getLink(userId);
  if (!l) throw bad('Connect a Teknik Cloud account first.', 409, 'not_linked');
  const { client, key } = await clientFor(l);
  const bytes = await client.downloadBackup(id);
  const data = await unpack(bytes, key);
  return restoreData(userId, data, { mode });
}

async function deleteBackup(userId, id) {
  const l = await getLink(userId);
  if (!l) throw bad('Connect a Teknik Cloud account first.', 409, 'not_linked');
  const { client } = await clientFor(l);
  return client.deleteBackup(id);
}

/* ---------- daily schedule ---------- */
async function tick() {
  const due = await db.query("SELECT user_id FROM cloud_links WHERE schedule = 'daily' AND NOT running AND next_run_at IS NOT NULL AND next_run_at <= now()");
  for (const r of due.rows) await backupNow(r.user_id, { reason: 'daily' }).catch((e) => console.error('[cloud-backup]', e.message));
  return due.rowCount;
}
let timer = null;
async function start() {
  await db.query('UPDATE cloud_links SET running = false WHERE running').catch(() => {});
  timer = setInterval(() => tick().catch((e) => console.error('[cloud-backup] tick', e.message)), 10 * 60 * 1000);
  timer.unref();
}
function stop() { clearInterval(timer); timer = null; }

module.exports = { exportData, restoreData, pack, unpack, link, unlink, patchLink, getLink, linkView, backupNow, listBackups, restoreBackup, deleteBackup, tick, start, stop, DEFAULT_URL };
