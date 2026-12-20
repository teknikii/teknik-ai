#!/usr/bin/env node
'use strict';
// A fake OpenCode for `teknik code --headless` (docs/contracts.md section 36): `--version` prints 2.6.4, and
// `serve --stdio ...` listens on 127.0.0.1, prints {"url"} first like OpenCode 2.6.4, checks the basic auth
// (opencode:$OPENCODE_PASSWORD), and on the first GET /api/command does what the Teknik plugin does when it loads with
// share:{mode:'full'}: POST $TEKNIK_CORE/api/live with $TEKNIK_API_KEY (folder = this process's cwd), then keeps the
// host stream open. It ends when its stdin closes. Writes {argv, cwd, config, has_password, key_env} and later events
// as JSON lines to $FAKE_OC_LOG.
const fs = require('fs');
const http = require('http');
const argv = process.argv.slice(2);
const log = (o) => { if (process.env.FAKE_OC_LOG) fs.appendFileSync(process.env.FAKE_OC_LOG, `${JSON.stringify({ pid: process.pid, ...o })}\n`); };
if (argv.includes('--version')) { process.stdout.write('2.6.4\n'); process.exit(0); }
if (argv[0] !== 'serve') { process.stderr.write('fake opencode: only serve\n'); process.exit(2); }
let config = null; try { config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || 'null'); } catch { /* bad */ }
log({ argv, cwd: process.cwd(), config, has_password: !!process.env.OPENCODE_PASSWORD, key_env: process.env.TEKNIK_API_KEY || null, core_env: process.env.TEKNIK_CORE || null });
const want = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD || ''}`).toString('base64')}`;
let shared = false;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== want) { res.writeHead(401); res.end(); return; }
  if (req.url === '/api/command' && !shared) {
    shared = true;
    const core = process.env.TEKNIK_CORE; const key = process.env.TEKNIK_API_KEY;
    const h = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    const r = await fetch(`${core}/api/live`, { method: 'POST', headers: h, body: JSON.stringify({ kind: 'code', mode: 'full', folder: process.cwd(), agent: { name: 'opencode', version: '2.6.4' } }) });
    const j = await r.json().catch(() => ({}));
    log({ shared: r.status, id: j.id });
    if (j.id) {
      fetch(`${core}/api/live/${j.id}/host`, { headers: { authorization: `Bearer ${key}` } }).then(async (s) => { for await (const c of s.body) log({ host: Buffer.from(c).toString('utf8').slice(0, 200) }); }).catch(() => {});
      setInterval(() => fetch(`${core}/api/live/${j.id}/events`, { method: 'POST', headers: h, body: JSON.stringify({ events: [{ type: 'status', state: 'idle' }] }) }).catch(() => {}), 1000).unref();
    }
  }
  res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}');
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`${JSON.stringify({ url: `http://127.0.0.1:${server.address().port}` })}\n`));
process.stdin.on('end', () => { log({ stdin_closed: true }); process.exit(0); });
process.stdin.resume();
process.on('SIGTERM', () => { log({ signal: 'SIGTERM' }); process.exit(0); });
