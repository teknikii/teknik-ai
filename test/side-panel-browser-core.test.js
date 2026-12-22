'use strict';
// Side panel chats drive their own browser (contracts section 45): a chat started in the Teknik extension's side
// panel carries meta.browser_endpoint, gets the browser_* tools in chat mode, routes them to that browser only, and
// still follows the permission mode. A fake extension speaks the wire (SSE down, POST up). Database: in-memory PGlite.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-sidepanel-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-sidepanel-no-env-${process.pid}`); // never read this machine's .env
process.env.TEKNIK_BROWSER_TIMEOUT_MS = '4000';

const db = require('../core/db');
const auth = require('../core/auth');
const agent = require('../core/agent');
const be = require('../core/browser-endpoint');
const { createServer } = require('../core/server');

let core; let base; let key; let otherKey; let uid; let otherUid;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function call(method, p, body, k = key) {
  const headers = { 'content-type': 'application/json' };
  if (k) headers.authorization = `Bearer ${k}`;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
async function pairCode(k = key) { const r = await call('POST', '/api/nodes/pair-codes', {}, k); assert.equal(r.status, 201, r.text); return r.json.code; }

// A fake extension: holds the SSE stream open and answers each cmd with onCmd(cmd) -> result fields.
async function fakeBrowser(token, onCmd) {
  const ac = new AbortController();
  const r = await fetch(`${base}/api/browser/connect`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
  const fb = { status: r.status, events: [], cmds: [], closed: false, close: () => ac.abort() };
  if (r.status !== 200) return fb;
  (async () => {
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf('\n\n')) >= 0) {
          const blk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = (blk.match(/^event: (\w+)/m) || [])[1]; const data = JSON.parse((blk.match(/^data: (.*)$/m) || [])[1] || '{}');
          fb.events.push({ ev, data });
          if (ev === 'cmd') {
            fb.cmds.push(data);
            Promise.resolve(onCmd(data)).then((out) => out && fetch(`${base}/api/browser/result`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ id: data.id, ...out }) }));
          }
        }
      }
    } catch { /* aborted */ }
    fb.closed = true;
  })();
  for (let i = 0; i < 50 && !fb.events.some((e) => e.ev === 'hello'); i++) await sleep(20);
  return fb;
}

const page = (extra = {}) => ({ ok: true, title: 'Shop', url: 'http://shop.test/cart', snapshot: '- heading "Cart"\n- textbox "Coupon" [ref=e1]\n- button "Place order" [ref=e2]\n- textbox "Password" [ref=e3]\n- link "Help" [ref=e4]',
  refs: [{ ref: 'e1', role: 'textbox', name: 'Coupon' }, { ref: 'e2', role: 'button', name: 'Place order' }, { ref: 'e3', role: 'textbox', name: 'Password', type: 'password' }, { ref: 'e4', role: 'link', name: 'Help', href: 'https://help.other.test/x' }], ...extra });

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'full');
  otherKey = await auth.createApiKey('someone-else', 'other');
  uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  otherUid = (await db.query("SELECT id FROM users WHERE name = 'someone-else'")).rows[0].id;
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => {
  be.closeAll();
  core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {});
  auth.stopKeyExpirySweep();
  await db.pool.end();
});

// Item "It drives this browser": a chat started in the extension's side panel names its own browser
// (meta.browser your-browser + meta.browser_endpoint). It gets the browser_* tools in plain chat mode, every call goes
// to that browser (not another paired one), the permission mode still decides, and passwords always ask.
const tools = require('../core/tools');
let ff; let chrome; let ffB; let chromeB;
test('a side panel chat gets the browser tools for its own browser in chat mode', async () => {
  ff = (await call('POST', '/api/browser/pair', { code: await pairCode(), browser: 'firefox', name: 'desk' }, null)).json;
  chrome = (await call('POST', '/api/browser/pair', { code: await pairCode(), browser: 'chrome', name: 'laptop' }, null)).json;
  ffB = await fakeBrowser(ff.token, (c) => page({ url: c.args.url || 'http://shop.test/cart' }));
  await sleep(30);
  chromeB = await fakeBrowser(chrome.token, (c) => page({ url: c.args.url || 'http://shop.test/cart' })); // connected last
  const plain = await call('POST', '/api/conversations', { mode: 'chat' });
  assert.ok(!plain.json.tools.includes('browser_open'), 'an ordinary chat has no browser tools');
  const bad = await call('POST', '/api/conversations', { mode: 'chat', meta: { browser: 'your-browser', browser_endpoint: 'a\nb' } });
  assert.equal(bad.status, 400);
  const c = await call('POST', '/api/conversations', { mode: 'chat', meta: { browser: 'your-browser', browser_endpoint: ff.id } });
  assert.equal(c.status, 201, c.text);
  assert.equal(c.json.meta.browser_endpoint, String(ff.id));
  for (const t of ['browser_open', 'browser_snapshot', 'browser_click', 'browser_type']) assert.ok(c.json.tools.includes(t), `${t} in a side panel chat`);
  const conv = (await db.query('SELECT * FROM conversations WHERE id = $1', [c.json.id])).rows[0];
  const av = tools.availability({ userId: uid, conv });
  assert.equal(av.browser_open, true, 'available while that browser is connected');
  assert.equal(tools.availability({ userId: otherUid, conv }).browser_open, false, 'never for someone else');
  const sys = (await agent.buildMessages({ userId: uid }, conv))[0].content;
  assert.match(sys, /side panel of the owner's own browser \(Firefox on desk\)/);
  assert.match(sys, /browser_open/);
});

test('"go to google": the call reaches the browser the side panel lives in, not the newest one', async () => {
  const c = await call('POST', '/api/conversations', { mode: 'chat', meta: { browser: 'your-browser', browser_endpoint: ff.id, permission_mode: 'bypass' } });
  const conv = (await db.query('SELECT * FROM conversations WHERE id = $1', [c.json.id])).rows[0];
  const before = chromeB.cmds.length;
  const r = await tools.routeBrowser('browser_open', { url: 'https://www.google.com/' }, { userId: uid, convId: conv.id, conv, permission: 'bypass' });
  assert.equal(r.ok, true, r.result);
  assert.equal(ffB.cmds.at(-1).args.url, 'https://www.google.com/');
  assert.equal(chromeB.cmds.length, before, 'the other browser got nothing');
});

test('the permission mode decides; a password always asks, also in Bypass', async () => {
  const c = await call('POST', '/api/conversations', { mode: 'chat', meta: { browser: 'your-browser', browser_endpoint: ff.id, permission_mode: 'ask' } });
  const conv = (await db.query('SELECT * FROM conversations WHERE id = $1', [c.json.id])).rows[0];
  const events = [];
  const running = tools.routeBrowser('browser_open', { url: 'http://news.test/' }, { userId: uid, convId: conv.id, conv, permission: 'ask', emit: (ev, d) => events.push({ ev, d }) });
  for (let i = 0; i < 50 && !events.length; i++) await sleep(20);
  assert.equal(events[0] && events[0].ev, 'approval_required', 'Ask mode asks before opening a site');
  assert.equal(events[0].d.computer, 'Firefox on desk');
  await call('POST', `/api/conversations/${conv.id}/approvals`, { call_id: events[0].d.call_id, approve: false });
  assert.equal((await running).ok, false);

  const b = await call('POST', '/api/conversations', { mode: 'chat', meta: { browser: 'your-browser', browser_endpoint: ff.id, permission_mode: 'bypass' } });
  const bconv = (await db.query('SELECT * FROM conversations WHERE id = $1', [b.json.id])).rows[0];
  await tools.routeBrowser('browser_open', { url: 'http://shop.test/cart' }, { userId: uid, convId: bconv.id, conv: bconv, permission: 'bypass' });
  const ev2 = [];
  const typing = tools.routeBrowser('browser_type', { ref: 'e3', text: 'hunter2' }, { userId: uid, convId: bconv.id, conv: bconv, permission: 'bypass', emit: (ev, d) => ev2.push({ ev, d }) });
  for (let i = 0; i < 50 && !ev2.length; i++) await sleep(20);
  assert.equal(ev2[0] && ev2[0].ev, 'approval_required', 'a password field asks even in Bypass');
  await call('POST', `/api/conversations/${bconv.id}/approvals`, { call_id: ev2[0].d.call_id, approve: false });
  assert.equal((await typing).ok, false);
});

test('not connected: the chat says so instead of pretending', async () => {
  ffB.close(); await sleep(80);
  const c = await call('POST', '/api/conversations', { mode: 'chat', meta: { browser: 'your-browser', browser_endpoint: ff.id } });
  const conv = (await db.query('SELECT * FROM conversations WHERE id = $1', [c.json.id])).rows[0];
  assert.equal(tools.availability({ userId: uid, conv }).browser_open, false, 'another connected browser does not stand in');
  const r = await tools.routeBrowser('browser_open', { url: 'https://www.google.com/' }, { userId: uid, convId: conv.id, conv, permission: 'bypass' });
  assert.equal(r.ok, false); assert.match(r.result, /not connected/);
  const sys = (await agent.buildMessages({ userId: uid }, conv))[0].content;
  assert.match(sys, /not connected to Teknik right now/);
  chromeB.close();
});
