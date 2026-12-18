'use strict';
// teknik.sh serves the one-command self-host installer, and the docs are written around it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'site-selfhost-'));
fs.writeFileSync(path.join(tmp, 'repos.json'), '[]');
process.env.SITE_REPOS_FILE = path.join(tmp, 'repos.json');
process.env.SITE_REPOS_DIR = path.join(tmp, 'repos');
const { createServer } = require('../site/server');

let server; let base;
test.before(async () => { server = createServer(); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('serves install/self-host.sh as a shell script, byte for byte', async () => {
  const r = await fetch(`${base}/install/self-host.sh`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /shellscript/);
  assert.equal(r.headers.get('cache-control'), 'no-cache');
  assert.equal(await r.text(), fs.readFileSync(path.join(__dirname, '..', 'install', 'self-host.sh'), 'utf8'));
  assert.equal((await fetch(`${base}/install/other.sh`)).status, 404, 'only the self-host script is served by the site');
});

test('installer script parses and has no em dashes', () => {
  const f = path.join(__dirname, '..', 'install', 'self-host.sh');
  execFileSync('bash', ['-n', f]);
  assert.ok(!fs.readFileSync(f, 'utf8').includes('—'));
});

test('docs and the Core tool page lead with the one command', async () => {
  for (const p of ['/docs', '/tools/core']) {
    const t = await (await fetch(base + p)).text();
    assert.ok(t.includes('curl -fsSL https://teknik.sh/install/self-host.sh | bash'), p);
    assert.ok(!t.includes('3400'), `${p} still mentions port 3400`);
    assert.ok(!t.includes('—'), `${p} has an em dash`);
  }
});
