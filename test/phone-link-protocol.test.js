'use strict';
// The phone link protocol (packages/phone-link, contracts section 46.2): the code's link, the claim only the right
// secret opens, the six digits both screens show, the session keys with replay refused, the order of routes, and the
// app's copy of the package (bin/sync-providers.sh) matching the package.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const load = () => import('../packages/phone-link/index.js');

test("the app's copy is the package", () => {
  const a = fs.readFileSync(path.join(__dirname, '..', 'packages/phone-link/index.js'), 'utf8');
  const b = fs.readFileSync(path.join(__dirname, '..', 'app/js/phone-link.js'), 'utf8');
  assert.equal(b, a, 'run bin/sync-providers.sh');
});

test('the link carries every way in and nothing secret beyond the one-time code', async () => {
  const PL = await load();
  const pc = await PL.newKeyPair();
  const secret = PL.b64u(PL.randomBytes(16));
  const relay = { url: 'https://relay.example', id: 'a'.repeat(32) };
  const link = PL.offerLink({ name: 'studio', pub: pc.pub, secret, direct: ['http://192.168.1.20:47325'], relay }, { https: false });
  assert.match(link, /^teknik:\/\/link\?v=1&/);
  const p = PL.parseLink(link);
  assert.deepEqual({ name: p.name, pub: p.pub, secret: p.secret, direct: p.direct, relay: p.relay },
    { name: 'studio', pub: pc.pub, secret, direct: ['http://192.168.1.20:47325'], relay });
  // The https form (a camera app opens the relay's /link page) reads the same; the part after # never reaches a server.
  const web = PL.offerLink({ name: 'studio', pub: pc.pub, secret, direct: [], relay });
  assert.match(web, /^https:\/\/relay\.example\/link#v=1&/);
  assert.equal(PL.parseLink(web).secret, secret);
  // Junk is not a link.
  for (const bad of ['', 'hello', 'https://relay.example/link?v=1', 'teknik://link?v=2&k=x&s=y', link.replace(/k=[^&]+/, 'k=abc')]) assert.equal(PL.parseLink(bad), null, bad);
  // Same Wi-Fi first, the relay last.
  assert.deepEqual(PL.routesOf(p).map((r) => r.kind), ['direct', 'relay']);
  assert.deepEqual(PL.routesOf({ ...p, relay: null }).map((r) => r.kind), ['direct']);
});

test('a claim opens only with the secret in the code', async () => {
  const PL = await load();
  const pc = await PL.newKeyPair(); const phone = await PL.newKeyPair();
  const secret = PL.b64u(PL.randomBytes(16)); const other = PL.b64u(PL.randomBytes(16));
  const { frame } = await PL.makeClaim({ computerPub: pc.pub, secret, phonePub: phone.pub, name: 'Pixel' });
  assert.equal(await PL.openClaim({ computer: pc, offers: [{ id: 'x', secret: other }], frame }), null, 'wrong secret');
  const ok = await PL.openClaim({ computer: pc, offers: [{ id: 'x', secret: other }, { id: 'y', secret }], frame });
  assert.equal(ok.offer.id, 'y'); assert.equal(ok.phonePub, phone.pub); assert.equal(ok.name, 'Pixel');
  // Another computer (the relay, say) cannot open it even with the secret.
  const stranger = await PL.newKeyPair();
  assert.equal(await PL.openClaim({ computer: stranger, offers: [{ id: 'y', secret }], frame }), null);
  // Tampered claims are refused.
  assert.equal(await PL.openClaim({ computer: pc, offers: [{ id: 'y', secret }], frame: { ...frame, x: frame.x.slice(0, -4) + 'AAAA' } }), null);
});

test('both screens show the same six digits for a signed-in phone', async () => {
  const PL = await load();
  const pc = await PL.newKeyPair(); const phone = await PL.newKeyPair();
  const ask = await PL.makeAsk({ computerPub: pc.pub, phonePub: phone.pub, name: 'Pixel' });
  const got = await PL.openAsk({ computer: pc, frame: ask.frame });
  assert.match(ask.code, /^\d{6}$/);
  assert.equal(got.code, ask.code);
  // A phone in the middle swapping in its own key changes the digits.
  const mitm = await PL.newKeyPair();
  assert.notEqual(await PL.confirmCode(pc.pub, mitm.pub, ask.frame.e), ask.code);
});

test('session: both ends agree, frames cannot be replayed or forged, and only the right computer gets in', async () => {
  const PL = await load();
  const pc = await PL.newKeyPair(); const phone = await PL.newKeyPair();
  const { frame: hello, eph } = await PL.makeHello({ computerPub: pc.pub, deviceId: 'dev-1' });
  const opened = await PL.openHello({ computer: pc, frame: hello });
  assert.equal(opened.deviceId, 'dev-1');
  const { session: cs, frame: welcome } = await PL.acceptSession({ computer: pc, phonePub: phone.pub, phoneEph: opened.eph, info: { name: 'studio' } });
  const { session: ps, info } = await PL.finishSession({ phone, eph, computerPub: pc.pub, frame: welcome });
  assert.deepEqual(info, { name: 'studio' });
  const f1 = await ps.seal({ a: 1 });
  assert.deepEqual(await cs.open(f1), { a: 1 });
  await assert.rejects(cs.open(f1), /replayed/);
  const f2 = await cs.seal({ b: 2 });
  assert.deepEqual(await ps.open(f2), { b: 2 });
  await assert.rejects(ps.open({ ...f2, n: f2.n + 1 }), 'a frame moved to another number does not open');
  // A welcome from an impostor (who does not hold the computer's private key) does not open.
  const fake = await PL.newKeyPair();
  const { frame: bad } = await PL.acceptSession({ computer: fake, phonePub: phone.pub, phoneEph: opened.eph, info: {} });
  await assert.rejects(PL.finishSession({ phone, eph, computerPub: pc.pub, frame: bad }));
});
