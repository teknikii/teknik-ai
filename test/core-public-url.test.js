'use strict';
// Core without TEKNIK_PUBLIC_URL: every address it hands out comes from the request that asked (Host header, plus
// X-Forwarded-* only from a trusted proxy). Nothing points at a server the owner didn't choose. PGlite in memory.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-no-env-${process.pid}`); // no .env: nothing preset
process.env.TEKNIK_PUBLIC_URL = '';
delete process.env.TEKNIK_TRUSTED_PROXIES;
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-puburl-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');

const http = require('http');
const db = require('../core/db');
const auth = require('../core/auth');
const config = require('../core/config');
const publicUrl = require('../core/public-url');
const oauth = require('../core/connectors/oauth');
const { createServer } = require('../core/server');

let core; let port; let key;
// Raw http so the Host header can be anything (fetch won't let a test set it).
const call = (method, p, { host, headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: {
    host: host || `127.0.0.1:${port}`, authorization: `Bearer ${key}`, ...(data ? { 'content-type': 'application/json' } : {}), ...headers,
  } }, (res) => {
    const chunks = []; res.on('data', (c) => chunks.push(c));
    res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, text, json }); });
  });
  req.on('error', reject); if (data) req.write(data); req.end();
});

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'test');
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  port = core.address().port;
});
test.after(async () => {
  core.closeAllConnections?.(); core.close();
  await db.pool.end();
  fs.rmSync(process.env.TEKNIK_FILES_DIR, { recursive: true, force: true });
});

test('no TEKNIK_PUBLIC_URL is set and nothing defaults to a hosted server', () => {
  assert.equal(config.publicUrlConfigured, false);
  publicUrl._reset();
  assert.equal(config.publicUrl, 'http://127.0.0.1:3420'.replace('3420', String(process.env.TEKNIK_PORT || 3420)));
  assert.doesNotMatch(config.publicUrl, /teknik\.sh/);
});

test('pairing codes name the Core the way the caller reached it', async () => {
  const r = await call('POST', '/api/nodes/pair-codes', { host: 'core.example.com:8443', body: { name: 'laptop' } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.core, 'http://core.example.com:8443');
  const lan = await call('POST', '/api/nodes/pair-codes', { host: '192.168.1.20:3420', body: {} });
  assert.equal(lan.json.core, 'http://192.168.1.20:3420');
});

test('installer scripts carry the address they were downloaded from', async () => {
  const sh = await call('GET', '/install/core.sh', { host: 'ai.myhouse.lan' });
  assert.equal(sh.status, 200);
  assert.match(sh.text, /http:\/\/ai\.myhouse\.lan/);
  assert.doesNotMatch(sh.text, /__TEKNIK_CORE_URL__/);
  assert.doesNotMatch(sh.text, /ai\.teknik\.sh/);
  const code = await call('GET', '/install/code.sh', { host: 'ai.myhouse.lan' });
  if (code.status === 200) {
    assert.match(code.text, /http:\/\/ai\.myhouse\.lan/);
    assert.doesNotMatch(code.text, /__TEKNIK_CORE_URL__/);
  }
});

test('a proxy on this machine can say the outside address is https', async () => {
  const r = await call('POST', '/api/nodes/pair-codes', { host: '127.0.0.1:3420', headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'ai.example.org' }, body: {} });
  assert.equal(r.json.core, 'https://ai.example.org');
});

test('forwarded headers from an untrusted address are ignored', () => {
  const req = { headers: { host: 'core.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example' }, socket: { remoteAddress: '203.0.113.9' } };
  assert.equal(publicUrl.fromRequest(req), 'http://core.example.com');
  process.env.TEKNIK_TRUSTED_PROXIES = '203.0.113.9';
  try { assert.equal(publicUrl.fromRequest(req), 'https://evil.example'); } finally { delete process.env.TEKNIK_TRUSTED_PROXIES; }
  assert.equal(publicUrl.fromRequest({ headers: { host: 'bad host/<x>' }, socket: {} }), '');
});

test('TOTP issuer and OAuth callback use the request address', async () => {
  const uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  const req = { headers: { host: 'notes.example.net' }, socket: { remoteAddress: '198.51.100.4' } };
  await publicUrl.run(req, async () => {
    const t = await auth.totpSetup({ userId: uid, userName: 'owner' });
    assert.match(t.uri, /issuer=Teknik%20\(notes\.example\.net\)/);
    assert.equal(oauth.redirectUri('google'), 'http://notes.example.net/api/connectors/oauth/google/callback');
  });
});

test('TEKNIK_PUBLIC_URL still wins when the owner sets it', async () => {
  process.env.TEKNIK_PUBLIC_URL = 'https://mine.example.com/';
  try {
    const r = await call('POST', '/api/nodes/pair-codes', { host: 'other.example', body: {} });
    assert.equal(r.json.core, 'https://mine.example.com');
  } finally { process.env.TEKNIK_PUBLIC_URL = ''; }
});
