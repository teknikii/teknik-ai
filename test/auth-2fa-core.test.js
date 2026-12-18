'use strict';
// Two-factor login: TOTP (RFC 6238 vectors), recovery codes, single-use tickets, rate limits,
// passkeys (a synthetic WebAuthn authenticator built here with real keys and real CBOR), CLI recovery.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
const TEST_DB = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test');
process.env.DATABASE_URL = TEST_DB;
process.env.NODE_ENV = 'test';
process.env.TEKNIK_PUBLIC_URL = 'https://teknik.test';
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-files-2fa-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const { createServer } = require('../core/server');

let core, base;
const PW = 'correct horse battery staple';

async function call(method, p, body, { cookie, key, headers = {} } = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  if (cookie) { h.cookie = cookie; h['x-teknik-app'] = '1'; }
  if (key) h.authorization = `Bearer ${key}`;
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, cookie: (r.headers.get('set-cookie') || '').split(';')[0] || null };
}
const loginPw = (pw = PW, ip = '198.51.100.1') => call('POST', '/api/auth/login', { password: pw }, { headers: { 'x-forwarded-for': ip } });
const currentStep = () => Math.floor(Date.now() / 1000 / 30);
const codeAt = (secret, step) => auth.hotp(auth.base32Decode(secret), step);

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  await auth.setPassword('owner', PW);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => { core.closeAllConnections?.(); core.close(); await db.pool.end(); });
test.beforeEach(() => { auth._userFails.clear(); });

test('RFC 6238 test vectors (SHA1, SHA256, SHA512, 8 digits)', () => {
  const k1 = Buffer.from('12345678901234567890');
  const k256 = Buffer.from('12345678901234567890123456789012');
  const k512 = Buffer.from('1234567890123456789012345678901234567890123456789012345678901234');
  const vectors = [
    [59, '94287082', '46119246', '90693936'], [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'], [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'], [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [t, s1, s256, s512] of vectors) {
    assert.equal(auth.totpAt(k1, t * 1000, 8, 'sha1'), s1, `sha1 @${t}`);
    assert.equal(auth.totpAt(k256, t * 1000, 8, 'sha256'), s256, `sha256 @${t}`);
    assert.equal(auth.totpAt(k512, t * 1000, 8, 'sha512'), s512, `sha512 @${t}`);
  }
  const b = crypto.randomBytes(20);
  assert.ok(auth.base32Decode(auth.base32Encode(b)).equals(b));
});

test('no 2FA yet: password alone signs in', async () => {
  const r = await loginPw();
  assert.equal(r.status, 200); assert.ok(r.cookie);
  assert.equal(r.json.needs_2fa, undefined);
});

let totpSecret = null; let recovery = null; let apiKey = null;

test('enroll TOTP: needs a session and the password, confirm returns 10 recovery codes, other sessions end', async () => {
  apiKey = await auth.createApiKey('owner', 'k');
  const other = (await loginPw()).cookie;
  const mine = (await loginPw()).cookie;
  assert.equal((await call('POST', '/api/security/totp/setup', { password: PW }, { key: apiKey })).status, 403, 'API keys cannot change sign-in security');
  assert.equal((await call('POST', '/api/security/totp/setup', { password: 'nope' }, { cookie: mine })).status, 401);
  const setup = await call('POST', '/api/security/totp/setup', { password: PW }, { cookie: mine });
  assert.equal(setup.status, 200);
  assert.match(setup.json.uri, /^otpauth:\/\/totp\/Teknik%3Aowner\?secret=[A-Z2-7]+&issuer=/);
  totpSecret = setup.json.secret;
  assert.equal((await call('POST', '/api/security/totp/confirm', { code: '000000' }, { cookie: mine })).status, 400);
  const conf = await call('POST', '/api/security/totp/confirm', { code: codeAt(totpSecret, currentStep()) }, { cookie: mine });
  assert.equal(conf.status, 200);
  recovery = conf.json.recovery_codes;
  assert.equal(recovery.length, 10); assert.match(recovery[0], /^[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}$/);
  const row = (await db.query('SELECT totp_secret FROM users WHERE name = $1', ['owner'])).rows[0];
  assert.ok(!row.totp_secret.includes(totpSecret), 'secret is encrypted at rest');
  assert.equal((await call('GET', '/api/me', undefined, { cookie: other })).status, 401, 'other sessions were signed out');
  assert.equal((await call('GET', '/api/me', undefined, { cookie: mine })).status, 200, 'the current one stays');
  assert.equal((await call('GET', '/api/me', undefined, { key: apiKey })).status, 200, 'API keys keep working');
  const sec = await call('GET', '/api/security', undefined, { cookie: mine });
  assert.equal(sec.json.totp.enabled, true); assert.equal(sec.json.recovery_codes_left, 10);
});

test('login now needs a second step; a used code cannot be replayed; tickets are single use', async () => {
  const r = await loginPw();
  assert.equal(r.status, 200); assert.equal(r.json.needs_2fa, true); assert.equal(r.cookie, null, 'no session before the second step');
  assert.deepEqual(r.json.methods, ['totp', 'recovery_code']);
  const next = codeAt(totpSecret, currentStep() + 1); // the confirm step was used up
  assert.equal((await call('POST', '/api/auth/2fa', { ticket: r.json.ticket, code: '123456' })).status, 401);
  const ok = await call('POST', '/api/auth/2fa', { ticket: r.json.ticket, code: next });
  assert.equal(ok.status, 200); assert.ok(ok.cookie);
  assert.equal((await call('GET', '/api/me', undefined, { cookie: ok.cookie })).status, 200);
  const again = await call('POST', '/api/auth/2fa', { ticket: r.json.ticket, code: next });
  assert.equal(again.status, 401); assert.equal(again.json.error.type, 'ticket_expired', 'ticket is single use');
  const r2 = await loginPw();
  const replay = await call('POST', '/api/auth/2fa', { ticket: r2.json.ticket, code: next });
  assert.equal(replay.status, 401, 'the same code cannot be used twice');
});

test('recovery codes work once each', async () => {
  const r = await loginPw();
  const ok = await call('POST', '/api/auth/2fa', { ticket: r.json.ticket, recovery_code: recovery[0].toUpperCase() });
  assert.equal(ok.status, 200); assert.equal(ok.json.used_recovery_code, true); assert.equal(ok.json.recovery_codes_left, 9);
  const r2 = await loginPw();
  assert.equal((await call('POST', '/api/auth/2fa', { ticket: r2.json.ticket, recovery_code: recovery[0] })).status, 401);
});

test('tickets expire', async () => {
  const r = await loginPw();
  for (const v of auth._tickets.values()) v.exp = Date.now() - 1;
  const x = await call('POST', '/api/auth/2fa', { ticket: r.json.ticket, code: codeAt(totpSecret, currentStep() + 1) });
  assert.equal(x.status, 401); assert.equal(x.json.error.type, 'ticket_expired');
});

test('wrong codes: a ticket dies after 5, the account locks after 10 in 15 minutes', async () => {
  const r = await loginPw();
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/auth/2fa', { ticket: r.json.ticket, code: '000001' })).json.error.type, 'bad_code');
  assert.equal((await call('POST', '/api/auth/2fa', { ticket: r.json.ticket, code: '000001' })).json.error.type, 'ticket_expired');
  const r2 = await loginPw();
  for (let i = 0; i < 5; i++) await call('POST', '/api/auth/2fa', { ticket: r2.json.ticket, code: '000002' });
  const r3 = await loginPw();
  const locked = await call('POST', '/api/auth/2fa', { ticket: r3.json.ticket, code: codeAt(totpSecret, currentStep() + 1) });
  assert.equal(locked.status, 429, 'even a right code is refused while locked');
});

// ---------- passkeys with a synthetic authenticator ----------
function cbor(v) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
    const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
  };
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor: unsupported');
}
const RP_HASH = crypto.createHash('sha256').update('teknik.test').digest();
function authData(flags, count, attested) {
  const c = Buffer.alloc(4); c.writeUInt32BE(count);
  return Buffer.concat([RP_HASH, Buffer.from([flags]), c, attested || Buffer.alloc(0)]);
}
function makeAuthenticator(kind = 'ec') {
  const { privateKey, publicKey } = kind === 'ec'
    ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
    : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = kind === 'ec'
    ? new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]])
    : new Map([[1, 3], [3, -257], [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]]);
  const credId = crypto.randomBytes(32);
  let count = 0;
  return {
    credId,
    create(challenge, origin = 'https://teknik.test') {
      const idLen = Buffer.alloc(2); idLen.writeUInt16BE(credId.length);
      const attested = Buffer.concat([Buffer.alloc(16), idLen, credId, cbor(cose)]);
      const att = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData(0x41, 0, attested)]]));
      const cd = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin }));
      return { id: credId.toString('base64url'), rawId: credId.toString('base64url'), type: 'public-key',
        response: { clientDataJSON: cd.toString('base64url'), attestationObject: att.toString('base64url'), transports: ['internal'] } };
    },
    get(challenge, { origin = 'https://teknik.test', counter, tamper } = {}) {
      count = counter ?? count + 1;
      const ad = authData(0x05, count);
      const cd = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
      const data = Buffer.concat([ad, crypto.createHash('sha256').update(cd).digest()]);
      let sig = kind === 'ec' ? crypto.sign('sha256', data, privateKey) : crypto.sign('sha256', data, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
      if (tamper) sig = Buffer.from(sig.map((b, i) => (i === 10 ? b ^ 1 : b)));
      return { id: credId.toString('base64url'), rawId: credId.toString('base64url'), type: 'public-key',
        response: { clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: sig.toString('base64url'), userHandle: null } };
    },
  };
}

async function sessionWith2fa() {
  const r = await loginPw();
  const s = await call('POST', '/api/auth/2fa', { ticket: r.json.ticket, recovery_code: recovery.pop() });
  assert.equal(s.status, 200);
  return s.cookie;
}

const ec = makeAuthenticator('ec');
const rsa = makeAuthenticator('rsa');

test('register passkeys (ES256 and RS256); wrong origin or reused challenge is refused', async () => {
  const cookie = await sessionWith2fa();
  assert.equal((await call('POST', '/api/security/passkeys/options', { password: 'x' }, { cookie })).status, 401);
  let o = (await call('POST', '/api/security/passkeys/options', { password: PW }, { cookie })).json;
  assert.equal(o.rp.id, 'teknik.test'); assert.equal(o.attestation, 'none');
  assert.equal((await call('POST', '/api/security/passkeys', { name: 'Evil', credential: ec.create(o.challenge, 'https://evil.test') }, { cookie })).status, 400);
  assert.equal((await call('POST', '/api/security/passkeys', { name: 'Phone', credential: ec.create(o.challenge) }, { cookie })).status, 400, 'challenge was used up by the failed try');
  o = (await call('POST', '/api/security/passkeys/options', { password: PW }, { cookie })).json;
  const ok = await call('POST', '/api/security/passkeys', { name: 'Phone', credential: ec.create(o.challenge) }, { cookie });
  assert.equal(ok.status, 201, JSON.stringify(ok.json)); assert.equal(ok.json.recovery_codes, null, 'already had 2FA: codes unchanged');
  o = (await call('POST', '/api/security/passkeys/options', { password: PW }, { cookie })).json;
  assert.equal(o.excludeCredentials.length, 1);
  assert.equal((await call('POST', '/api/security/passkeys', { name: 'Laptop', credential: rsa.create(o.challenge) }, { cookie })).status, 201);
  const sec = await call('GET', '/api/security', undefined, { cookie });
  assert.deepEqual(sec.json.passkeys.map((p) => p.name), ['Phone', 'Laptop']);
});

async function passkeyLogin(authn, opts) {
  const r = await loginPw();
  assert.ok(r.json.methods.includes('passkey'));
  const o = (await call('POST', '/api/auth/2fa/passkey/options', { ticket: r.json.ticket })).json;
  assert.equal(o.allowCredentials.length, 2);
  return { r, res: await call('POST', '/api/auth/2fa/passkey', { ticket: r.json.ticket, credential: authn.get(o.challenge, opts) }) };
}

test('sign in with a passkey (EC and RSA); bad signature, wrong origin and old counters are refused', async () => {
  const a = await passkeyLogin(ec);
  assert.equal(a.res.status, 200, JSON.stringify(a.res.json)); assert.ok(a.res.cookie);
  const b = await passkeyLogin(rsa);
  assert.equal(b.res.status, 200, JSON.stringify(b.res.json));
  assert.equal((await passkeyLogin(ec, { tamper: true })).res.status, 401);
  assert.equal((await passkeyLogin(ec, { origin: 'https://evil.test' })).res.status, 401);
  const stale = await passkeyLogin(ec, { counter: 1 });
  assert.equal(stale.res.status, 401); assert.match(stale.res.json.error.message, /counter/);
  // an assertion cannot be replayed with the same challenge
  const r = await loginPw();
  const o = (await call('POST', '/api/auth/2fa/passkey/options', { ticket: r.json.ticket })).json;
  const cred = ec.get(o.challenge, { counter: 50 });
  assert.equal((await call('POST', '/api/auth/2fa/passkey', { ticket: r.json.ticket, credential: cred })).status, 200);
  const r2 = await loginPw();
  await call('POST', '/api/auth/2fa/passkey/options', { ticket: r2.json.ticket });
  assert.equal((await call('POST', '/api/auth/2fa/passkey', { ticket: r2.json.ticket, credential: cred })).status, 401);
});

test('turning things off: disable TOTP needs password and code; removing the last factor drops recovery codes', async () => {
  const cookie = await sessionWith2fa();
  assert.equal((await call('POST', '/api/security/totp/disable', { password: PW, code: '000000' }, { cookie })).status, 401);
  assert.equal((await call('POST', '/api/security/totp/disable', { password: PW, recovery_code: recovery.pop() }, { cookie })).status, 200);
  let sec = (await call('GET', '/api/security', undefined, { cookie })).json;
  assert.equal(sec.totp.enabled, false); assert.equal(sec.two_factor, true, 'passkeys still on');
  for (const p of sec.passkeys) assert.equal((await call('DELETE', `/api/security/passkeys/${p.id}`, { password: PW }, { cookie })).status, 200);
  sec = (await call('GET', '/api/security', undefined, { cookie })).json;
  assert.equal(sec.two_factor, false); assert.equal(sec.recovery_codes_left, 0);
  const r = await loginPw(); assert.ok(r.cookie, 'password alone again');
});

test('sessions list and revoke', async () => {
  const a = (await loginPw()).cookie; const b = (await loginPw()).cookie;
  const sec = (await call('GET', '/api/security', undefined, { cookie: a })).json;
  const mine = sec.sessions.find((s) => s.current); const other = sec.sessions.find((s) => !s.current);
  assert.ok(mine && other);
  assert.equal((await call('DELETE', `/api/security/sessions/${other.id}`, undefined, { cookie: a })).status, 200);
  assert.equal((await call('GET', '/api/me', undefined, { cookie: b })).status, 401);
});

test('CLI: 2fa status and 2fa disable recover a locked-out owner', async () => {
  const cookie = (await loginPw()).cookie;
  const s = (await call('POST', '/api/security/totp/setup', { password: PW }, { cookie })).json.secret;
  await call('POST', '/api/security/totp/confirm', { code: codeAt(s, currentStep()) }, { cookie });
  const env = { ...process.env, DATABASE_URL: TEST_DB };
  const cli = (...a) => execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'teknik.js'), ...a], { env, encoding: 'utf8' });
  assert.match(cli('2fa', 'status'), /two-factor: ON \| authenticator app: on/);
  assert.equal((await loginPw()).json.needs_2fa, true);
  assert.match(cli('2fa', 'disable'), /turned off/);
  assert.match(cli('2fa', 'status'), /two-factor: off/);
  assert.ok((await loginPw()).cookie);
});
