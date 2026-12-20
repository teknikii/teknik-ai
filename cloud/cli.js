#!/usr/bin/env node
'use strict';
// Teknik Cloud admin commands. Run on the server: node cloud/cli.js <command>
//   migrate                         apply cloud/migrations
//   stats                           accounts, space used, server cap
//   idle [--dry-run]                idle-account policy: warn after CLOUD_IDLE_WARN_DAYS (default 335) without any
//                                   signed-in use, delete after CLOUD_IDLE_DELETE_DAYS (default 365) if still idle
//                                   and warned at least 14 days ago. Run it by hand (or from your own timer).
//   quota <username> <MB|default>   per-account quota override
//   delete <username>               delete an account and all its data
const fs = require('fs');
const path = require('path');
const cfgLib = require('./config');
const { createPool, migrate } = require('./server');

const fmt = (n) => `${(Number(n) / 1048576).toFixed(1)} MB`;

async function idle(pool, cfg, { dryRun = false, now = new Date() } = {}) {
  const warnBefore = new Date(now.getTime() - cfg.idleWarnDays * 86400e3);
  const deleteBefore = new Date(now.getTime() - cfg.idleDeleteDays * 86400e3);
  const graceBefore = new Date(now.getTime() - 14 * 86400e3);
  const toWarn = (await pool.query('SELECT id, username, last_active_at FROM accounts WHERE last_active_at < $1 AND idle_warned_at IS NULL', [warnBefore])).rows;
  const toDelete = (await pool.query('SELECT id, username, last_active_at FROM accounts WHERE last_active_at < $1 AND idle_warned_at IS NOT NULL AND idle_warned_at < $2', [deleteBefore, graceBefore])).rows;
  if (!dryRun) {
    if (toWarn.length) await pool.query('UPDATE accounts SET idle_warned_at = $2 WHERE id = ANY($1::bigint[])', [toWarn.map((a) => a.id), now]);
    for (const a of toDelete) {
      await pool.query('DELETE FROM accounts WHERE id = $1', [a.id]);
      fs.rmSync(path.join(cfg.dataDir, 'backups', String(a.id)), { recursive: true, force: true });
    }
  }
  return { warned: toWarn.map((a) => a.username), deleted: toDelete.map((a) => a.username), dry_run: dryRun };
}

async function run(argv, { cfg = cfgLib.load(), pool = null, log = console.log } = {}) {
  const own = !pool;
  pool = pool || createPool(cfg);
  try {
    const [cmd, ...rest] = argv;
    if (cmd === 'migrate') { const a = await migrate(pool); log(a.length ? `applied: ${a.join(', ')}` : 'up to date'); return a; }
    if (cmd === 'stats') {
      const r = (await pool.query('SELECT COUNT(*)::int AS accounts, COALESCE(SUM(items_bytes),0)::bigint AS items, COALESCE(SUM(backups_bytes),0)::bigint AS backups FROM accounts')).rows[0];
      const used = Number(r.items) + Number(r.backups);
      log(`${r.accounts} accounts, ${fmt(used)} used of ${fmt(cfg.globalCapBytes)} (sync ${fmt(r.items)}, backups ${fmt(r.backups)})${used >= cfg.globalCapBytes ? ' FULL: signups and uploads are paused' : ''}`);
      return { ...r, used };
    }
    if (cmd === 'idle') {
      const out = await idle(pool, cfg, { dryRun: rest.includes('--dry-run') });
      log(`${out.dry_run ? '[dry run] ' : ''}warned ${out.warned.length}: ${out.warned.join(', ') || '-'}; deleted ${out.deleted.length}: ${out.deleted.join(', ') || '-'}`);
      return out;
    }
    if (cmd === 'quota') {
      const [user, mb] = rest;
      const v = mb === 'default' ? null : Math.floor(Number(mb) * 1048576);
      if (!user || (v !== null && !(v > 0))) throw new Error('usage: quota <username> <MB|default>');
      const r = await pool.query('UPDATE accounts SET quota_bytes = $2 WHERE username = $1', [user.toLowerCase(), v]);
      if (!r.rowCount) throw new Error(`no account ${user}`);
      log(`${user}: quota ${v === null ? 'default' : fmt(v)}`); return v;
    }
    if (cmd === 'delete') {
      const r = await pool.query('DELETE FROM accounts WHERE username = $1 RETURNING id', [String(rest[0] || '').toLowerCase()]);
      if (!r.rowCount) throw new Error(`no account ${rest[0]}`);
      fs.rmSync(path.join(cfg.dataDir, 'backups', String(r.rows[0].id)), { recursive: true, force: true });
      log(`deleted ${rest[0]}`); return true;
    }
    log('commands: migrate | stats | idle [--dry-run] | quota <username> <MB|default> | delete <username>');
    return null;
  } finally { if (own) await pool.end(); }
}

if (require.main === module) run(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { run, idle };
