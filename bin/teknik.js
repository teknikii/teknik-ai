#!/usr/bin/env node
'use strict';
// Admin CLI for Teknik Core (run on the server).
//   node bin/teknik.js migrate
//   node bin/teknik.js key create <name> [--user owner]
//   node bin/teknik.js key list
//   node bin/teknik.js key revoke <id>
//   node bin/teknik.js node-token create <name>
//   node bin/teknik.js node-token list
//   node bin/teknik.js node-token revoke <id>
//   node bin/teknik.js password set            (reads the new password from stdin or prompts)
const db = require('../core/db');
const auth = require('../core/auth');

function readSecret(prompt) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) { let d = ''; process.stdin.on('data', (c) => { d += c; }); process.stdin.on('end', () => resolve(d.split('\n')[0].trim())); return; }
    process.stdout.write(prompt);
    const rl = require('readline').createInterface({ input: process.stdin, output: null, terminal: true });
    rl.question('', (a) => { rl.close(); process.stdout.write('\n'); resolve(a.trim()); });
  });
}

async function main() {
  const [a, b, c] = process.argv.slice(2);
  const userIdx = process.argv.indexOf('--user');
  const user = userIdx > 0 ? process.argv[userIdx + 1] : 'owner';
  if (a === 'migrate') { if (require('../core/secrets').ensureSecretKey()) console.log('created TEKNIK_SECRET_KEY in .env'); console.log('applied:', (await db.migrate()).join(', ') || 'nothing new'); }
  else if (a === 'key' && b === 'create' && c) { await db.migrate(); console.log(await auth.createApiKey(user, c)); }
  else if (a === 'key' && b === 'list') {
    const r = await db.query(`SELECT k.id, u.name AS user, k.name, k.prefix, k.created_at, k.last_used_at, k.revoked_at FROM api_keys k JOIN users u ON u.id = k.user_id ORDER BY k.id`);
    console.table(r.rows);
  } else if (a === 'key' && b === 'revoke' && c) { await db.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [c]); console.log('revoked', c); }
  else if (a === 'node-token' && b === 'create' && c) { await db.migrate(); console.log(await auth.createNodeToken(c)); }
  else if (a === 'node-token' && b === 'list') { console.table((await db.query('SELECT id, name, prefix, created_at, last_seen_at, revoked_at FROM node_tokens ORDER BY id')).rows); }
  else if (a === 'node-token' && b === 'revoke' && c) { await db.query('UPDATE node_tokens SET revoked_at = now() WHERE id = $1', [c]); console.log('revoked', c, '(it disconnects on its next reconnect; restart the core to cut it now)'); }
  else if (a === 'password' && b === 'set') {
    await db.migrate();
    const pw = await readSecret('New password for the web app: ');
    if (!pw || pw.length < 10) throw new Error('use at least 10 characters');
    await auth.setPassword(user, pw);
    console.log(`password set for "${user}" (all web sessions signed out)`);
  }
  else { console.log(require('fs').readFileSync(__filename, 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exitCode = 1; }
  await db.pool.end();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
