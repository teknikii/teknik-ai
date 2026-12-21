'use strict';
// Plain http from the phone apps (contracts section 47.6): Android's network security config now permits plain http
// (it cannot list address ranges), so the app enforces the rule itself: http only to this device and the owner's own
// network, https for everything else. One rule (packages/phone-link privateHost), the same in packages/connect (the
// address typed under Advanced), the phone link's addresses and relays, and the page's guard on fetch, EventSource
// and WebSocket (app/js/plain-http.js; Chromium checks in android-core-pages).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const TC = require('../packages/connect/index.js');

// [host as URL.hostname gives it, private?]
const HOSTS = [
  ['localhost', true], ['127.0.0.1', true], ['127.8.9.10', true], ['10.0.0.5', true], ['10.255.255.255', true],
  ['172.16.0.1', true], ['172.31.255.254', true], ['172.15.0.1', false], ['172.32.0.1', false],
  ['192.168.1.20', true], ['192.169.1.20', false], ['169.254.10.2', true], ['169.253.1.1', false],
  ['100.64.0.1', true], ['100.127.255.1', true], ['100.63.0.1', false], ['100.128.0.1', false],
  ['studio.local', true], ['box.tail1234.ts.net', true], ['app.localhost', true],
  ['[::1]', true], ['[fc00::1]', true], ['[fd12:3456::1]', true], ['[fe80::1]', true], ['[febf::1]', true],
  ['[fec0::1]', false], ['[2001:db8::1]', false], ['[2606:4700::1111]', false], ['[::ffff:c0a8:114]', true], ['[::ffff:808:808]', false],
  ['8.8.8.8', false], ['93.184.216.34', false], ['example.com', false], ['local', false], ['evil.local.example.com', false],
  ['10.0.0.1.example.com', false], ['192.168.1.1.nip.io', false], ['', false], ['256.1.1.1', false],
];

test('one rule for plain http: home and office networks, link-local, CGNAT, this device, *.local; nothing else', async () => {
  const PL = await load('packages/phone-link/index.js');
  for (const [h, want] of HOSTS) {
    assert.equal(PL.privateHost(h), want, `phone-link ${h}`);
    assert.equal(TC.isPrivateHost(h), want, `connect ${h} (the two copies agree)`);
  }
  // What URL makes of odd spellings is checked too.
  for (const [u, want] of [['http://0x7f.1/', true], ['http://[::ffff:192.168.1.20]:47325/', true], ['http://2130706433/', true], ['http://8.8.8.8:80/', false]]) {
    assert.equal(PL.plainOk(u), want, u);
  }
  assert.equal(PL.plainOk('https://8.8.8.8/'), true, 'https is always fine');
  assert.equal(PL.plainOk('wss://relay.example.com/'), true);
  assert.equal(PL.plainOk('ws://relay.example.com/'), false);
  assert.equal(PL.plainOk('ws://192.168.1.2:47325/'), true);
  assert.equal(PL.plainOk('ftp://192.168.1.2/'), false);
  assert.equal(PL.plainOk('not a url'), false);
  // The app's copy is the package's.
  assert.equal(read('app/js/phone-link.js'), read('packages/phone-link/index.js'));
});

test('the address typed under Advanced: http only inside your own network', () => {
  assert.deepEqual(TC.normalizeAddress('http://192.168.1.20:3000'), { url: 'http://192.168.1.20:3000' });
  assert.deepEqual(TC.normalizeAddress('http://169.254.1.2:3000'), { url: 'http://169.254.1.2:3000' });
  assert.deepEqual(TC.normalizeAddress('http://[fd00::5]:3000'), { url: 'http://[fd00::5]:3000' });
  assert.deepEqual(TC.normalizeAddress('http://[fe80::5]:3000'), { url: 'http://[fe80::5]:3000' });
  assert.match(TC.normalizeAddress('http://8.8.8.8:3000').error, /Use https/);
  assert.match(TC.normalizeAddress('http://[2001:db8::5]:3000').error, /Use https/);
  assert.match(TC.normalizeAddress('http://core.example.com').error, /Use https/);
  assert.deepEqual(TC.normalizeAddress('core.example.com'), { url: 'https://core.example.com' });
  // The page's stand-in (when /connect-form.js is missing) has the same rule.
  const src = read('app/js/connect.js');
  assert.match(src, /if \(u\.protocol === 'http:' && !privateHost\(u\.hostname\)\) return \{ error: 'Use https/);
});

test('the phone link: public plain-http addresses and relays are dropped from codes, records and routes', async () => {
  const PL = await load('packages/phone-link/index.js');
  const kp = await PL.newKeyPair();
  const secret = PL.b64u(PL.randomBytes(16));
  const link = PL.offerLink({ name: 'studio', pub: kp.pub, secret, direct: ['http://192.168.1.20:47325', 'http://8.8.8.8:47325', 'https://core.example.com', 'http://[fe80::1]:47325'], relay: { url: 'http://relay.example.com', id: 'abcdefghijklmnop1234' } }, { https: false });
  const p = PL.parseLink(link);
  assert.deepEqual(p.direct, ['http://192.168.1.20:47325', 'https://core.example.com', 'http://[fe80::1]:47325']);
  assert.equal(p.relay, null, 'a relay over plain http on the internet is never used');
  const p2 = PL.parseLink(PL.offerLink({ name: 's', pub: kp.pub, secret, direct: [], relay: { url: 'https://relay.example.com', id: 'abcdefghijklmnop1234' } }, { https: false }));
  assert.deepEqual(p2.relay, { url: 'https://relay.example.com', id: 'abcdefghijklmnop1234' });
  // A record saved before (or changed by a computer) still never routes plain http to the internet.
  const routes = PL.routesOf({ direct: ['http://8.8.8.8:47325', 'http://10.0.0.2:47325'], relay: { url: 'http://1.2.3.4', id: 'abcdefghijklmnop1234' } });
  assert.deepEqual(routes.map((r) => r.url), ['http://10.0.0.2:47325']);
  assert.throws(() => new PL.Pipe({ kind: 'direct', url: 'http://8.8.8.8:47325', id: 'x' }), (e) => e.code === 'not_private');
  assert.ok(new PL.Pipe({ kind: 'direct', url: 'http://192.168.0.9:47325', id: 'x' }));
  // What the computer says on each connect is cleaned the same way.
  const src = read('packages/phone-link/index.js');
  assert.match(src, /record\.direct = cleanDirects\(info\.direct\)/);
  assert.match(src, /record\.relay = cleanRelayInfo\(info\.relay\)/);
});

test('Android permits plain http in the XML; the page enforces the rule from the first line of the app', () => {
  const net = read('desktop/mobile/android/core/network_security_config.xml');
  assert.match(net, /<base-config cleartextTrafficPermitted="true">/);
  assert.match(net, /<certificates src="system" \/>/, 'only the system\'s certificates, no user-added ones');
  assert.doesNotMatch(net, /src="user"/);
  assert.doesNotMatch(net, /<domain-config/);
  const app = read('app/app.js');
  const firstCode = app.split('\n').findIndex((l) => l && !l.startsWith('//') && !l.startsWith('import '));
  assert.match(app.split('\n')[firstCode], /^guardPlainHttp\(\);/, 'the guard is the first thing the app does');
  assert.match(read('app/sw.js'), /'\/js\/plain-http\.js'/);
});
