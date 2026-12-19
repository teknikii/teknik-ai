'use strict';
// Database access. Two backends behind one pg-compatible interface (pool.query, pool.connect, pool.end):
//   TEKNIK_DB=postgres (default): a real Postgres server via node-postgres (the server/Docker Core).
//   TEKNIK_DB=pglite: embedded Postgres compiled to WebAssembly (@electric-sql/pglite), used by the
//     Teknik Core desktop app so normal people need no database server. Data lives in TEKNIK_PGLITE_DIR
//     (a folder), or in memory when that is unset or "memory://".
const fs = require('fs');
const path = require('path');
const config = require('./config');

const KIND = (process.env.TEKNIK_DB || 'postgres').toLowerCase() === 'pglite' ? 'pglite' : 'postgres';

function createPostgresPool() {
  const { Pool } = require('pg');
  const p = new Pool({ connectionString: config.databaseUrl, max: 5 });
  p.on('error', (err) => console.error('[db] idle client error', err.message));
  return p;
}

// PGlite is a single connection. A promise-chain mutex serializes statements; a client taken with
// connect() holds the lock until release(), so BEGIN ... COMMIT blocks run alone.
function createPglitePool() {
  let dbP = null;
  const dir = process.env.TEKNIK_PGLITE_DIR && process.env.TEKNIK_PGLITE_DIR !== 'memory://' ? process.env.TEKNIK_PGLITE_DIR : undefined;
  const open = () => dbP || (dbP = (async () => {
    const { PGlite, types } = await import('@electric-sql/pglite');
    if (dir) fs.mkdirSync(dir, { recursive: true });
    // Return bigint and numeric as strings, exactly like node-postgres, so code and API output match.
    const asText = (x) => x;
    return PGlite.create(dir, { parsers: { [types.INT8]: asText, [types.NUMERIC]: asText } });
  })());

  let chain = Promise.resolve();
  const lock = () => {
    let release;
    const held = new Promise((r) => { release = r; });
    const turn = chain.then(() => release);
    chain = chain.then(() => held);
    return turn;
  };
  // node-postgres rowCount = rows returned (SELECT) or rows changed (INSERT/UPDATE/DELETE); PGlite reports 0 for SELECT.
  const shape = (r) => ({ rows: r.rows || [], rowCount: Math.max((r.rows || []).length, r.affectedRows || 0), fields: r.fields || [] });
  async function run(db, text, params) {
    if (params && params.length) return shape(await db.query(text, params.map(toParam)));
    // No parameters: may hold several statements (migrations, test resets), like node-postgres' simple query.
    const res = await db.exec(text);
    return shape(res[res.length - 1] || { rows: [], affectedRows: 0 });
  }
  // node-postgres turns Dates into timestamps and plain objects/arrays-of-objects into JSON text; mirror that.
  function toParam(v) {
    if (v === undefined) return null;
    if (Buffer.isBuffer(v)) return v;
    if (Array.isArray(v)) return v.some((x) => x && typeof x === 'object' && !(x instanceof Date)) ? JSON.stringify(v) : v;
    if (v && typeof v === 'object' && !(v instanceof Date)) return JSON.stringify(v);
    return v;
  }

  let ended = false;
  const pool = {
    kind: 'pglite',
    async query(text, params) {
      if (ended) throw new Error('database is closed');
      const db = await open();
      const release = await lock();
      try { return await run(db, text, params); } finally { release(); }
    },
    async connect() {
      const db = await open();
      const release = await lock();
      let done = false;
      return {
        query: (text, params) => run(db, text, params),
        release: () => { if (!done) { done = true; release(); } },
      };
    },
    async end() {
      if (ended) return; ended = true;
      if (dbP) { const db = await dbP; await chain; await db.close().catch(() => {}); }
    },
    on() { /* node-postgres compatibility */ },
    async listen(channel, fn) { const db = await open(); return db.listen(channel, fn); },
  };
  return pool;
}

const pool = KIND === 'pglite' ? createPglitePool() : createPostgresPool();

async function migrate() {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const dir = path.join(config.ROOT, 'migrations');
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const applied = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(fs.readFileSync(path.join(dir, file), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      applied.push(file);
    } catch (err) {
      await client.query('ROLLBACK');
      throw new Error(`migration ${file} failed: ${err.message}`);
    } finally {
      client.release();
    }
  }
  return applied;
}

module.exports = { pool, kind: KIND, query: (text, params) => pool.query(text, params), migrate };
