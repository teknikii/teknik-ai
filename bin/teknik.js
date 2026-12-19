#!/usr/bin/env node
'use strict';
// Admin CLI for Teknik Core (run on the server).
//   node bin/teknik.js migrate
//   node bin/teknik.js key create <name> [--user owner] [--scopes chat,conversations,...]   (default: full access)
//   node bin/teknik.js scopes                  (lists the API key scopes)
//   node bin/teknik.js key list
//   node bin/teknik.js key revoke <id>
//   node bin/teknik.js engine-token create <name>   (token for a computer that joins this Teknik Core; old name: node-token)
//   node bin/teknik.js engine-token list
//   node bin/teknik.js engine-token revoke <id>
//   node bin/teknik.js password set            (reads the new password from stdin or prompts)
//   node bin/teknik.js 2fa status [--user owner]
//   node bin/teknik.js 2fa disable [--user owner]   (turns off codes, passkeys and recovery codes; for lockouts)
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
  let [a, b, c] = process.argv.slice(2);
  if (a === 'engine-token') a = 'node-token'; // Teknik Engine tokens are node tokens in the protocol
  const userIdx = process.argv.indexOf('--user');
  const user = userIdx > 0 ? process.argv[userIdx + 1] : 'owner';
  if (a === 'migrate') { if (require('../core/secrets').ensureSecretKey()) console.log('created TEKNIK_SECRET_KEY in .env'); console.log('applied:', (await db.migrate()).join(', ') || 'nothing new'); }
  else if (a === 'key' && b === 'create' && c) {
    await db.migrate();
    const si = process.argv.indexOf('--scopes');
    const scopes = si > 0 ? String(process.argv[si + 1] || '').split(',').map((x) => x.trim()).filter(Boolean) : null;
    console.log(await auth.createApiKey(user, c, scopes));
  }
  else if (a === 'scopes') { for (const [k, v] of Object.entries(auth.SCOPES)) console.log(`${k.padEnd(14)} ${v}`); }
  else if (a === 'key' && b === 'list') {
    const r = await db.query(`SELECT k.id, u.name AS user, k.name, k.prefix, COALESCE(array_to_string(k.scopes, ','), 'full') AS scopes, k.created_at, k.last_used_at, k.revoked_at FROM api_keys k JOIN users u ON u.id = k.user_id ORDER BY k.id`);
    console.table(r.rows);
  } else if (a === 'key' && b === 'revoke' && c) { await db.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [c]); console.log('revoked', c, '(open streams on that key are cut at once)'); }
  else if (a === 'node-token' && b === 'create' && c) { await db.migrate(); console.log(await auth.createNodeToken(c)); }
  else if (a === 'node-token' && b === 'list') { console.table((await db.query('SELECT id, name, prefix, created_at, last_seen_at, revoked_at FROM node_tokens ORDER BY id')).rows); }
  else if (a === 'node-token' && b === 'revoke' && c) { await db.query('UPDATE node_tokens SET revoked_at = now() WHERE id = $1', [c]); console.log('revoked', c, '(a running Core disconnects that Engine within a second)'); }
  else if (a === '2fa' && b === 'status') {
    await db.migrate();
    const u = (await db.query('SELECT id FROM users WHERE name = $1', [user])).rows[0];
    if (!u) throw new Error(`no user "${user}"`);
    const st = await auth.twoFactorState(u.id);
    console.log(`two-factor: ${st.enabled ? 'ON' : 'off'} | authenticator app: ${st.totp ? 'on' : 'off'} | passkeys: ${st.passkeys} | recovery codes left: ${st.recovery_codes_left}`);
  }
  else if (a === '2fa' && b === 'disable') {
    await db.migrate();
    if (!(await auth.disableAllTwoFactor(user))) throw new Error(`no user "${user}"`);
    console.log(`two-factor sign-in turned off for "${user}" (authenticator app, passkeys and recovery codes removed)`);
  }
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
