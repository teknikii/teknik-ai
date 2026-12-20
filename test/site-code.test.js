'use strict';
// teknik.sh site + code browser against a temporary bare repo.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-site-'));
const work = path.join(tmp, 'work');
const bare = path.join(tmp, 'repos', 'demo.git');
const g = (args, cwd = work) => execFileSync('git', args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 't@example.com' } }).toString();

fs.mkdirSync(work, { recursive: true });
g(['init', '-q', '-b', 'main']);
fs.writeFileSync(path.join(work, 'README.md'), '# Demo\n\n</textarea><script>alert(1)</script>\n\n[docs](docs/guide.md)\n');
fs.writeFileSync(path.join(work, 'LICENSE'), 'MIT License\n\nPermission is hereby granted, free of charge, to any person');
fs.mkdirSync(path.join(work, 'src'));
fs.writeFileSync(path.join(work, 'src', 'app.js'), 'const a = 1;\nconsole.log(a);\n');
fs.writeFileSync(path.join(work, 'src', '<img src=x onerror=alert(1)>.txt'), 'hi\n');
g(['add', '.']); g(['commit', '-q', '-m', 'First commit']);
fs.writeFileSync(path.join(work, 'src', 'app.js'), 'const a = 2;\nconsole.log(a);\n// more\n');
fs.writeFileSync(path.join(work, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
fs.writeFileSync(path.join(work, 'big.txt'), 'x'.repeat(1024 * 1024 + 10));
g(['add', '.']); g(['commit', '-q', '-m', 'Second commit <script>']);
g(['checkout', '-q', '-b', 'feature/x']);
fs.writeFileSync(path.join(work, 'feature.txt'), 'on a branch\n');
g(['add', '.']); g(['commit', '-q', '-m', 'Feature work']);
g(['checkout', '-q', 'main']);
g(['tag', 'v1.0']);
fs.mkdirSync(path.dirname(bare), { recursive: true });
g(['clone', '-q', '--bare', work, bare], tmp);
const head = g(['rev-parse', 'main']).trim();
const first = g(['rev-parse', 'main~1']).trim();

fs.writeFileSync(path.join(tmp, 'repos.json'), JSON.stringify([{ name: 'demo', github: 'example/demo', description: 'A demo repo' }, { name: 'hidden', visible: false }]));
process.env.SITE_REPOS_FILE = path.join(tmp, 'repos.json');
process.env.SITE_REPOS_DIR = path.join(tmp, 'repos');
const { createServer } = require('../site/server');

let server; let port;
// Raw request so paths are NOT normalized by a URL parser on the client side.
function get(p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET' }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.end();
  });
}
const html = async (p) => { const r = await get(p); return { ...r, text: r.body.toString() }; };

test.before(async () => { server = createServer(); await new Promise((r) => server.listen(0, '127.0.0.1', r)); port = server.address().port; });
test.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('/chat sends visitors to the browser app', async () => {
  const r = await html('/chat');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, 'https://chat.teknik.sh/');
});

test('pages render and have no em dashes or Luna leftovers', async () => {
  for (const p of ['/', '/tools', '/tools/teknik', '/tools/core', '/tools/chrome', '/tools/code', '/docs', '/download', '/cloud', '/code']) {
    const r = await html(p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
    assert.ok(!r.text.includes('—'), `${p} has an em dash`);
    assert.ok(!/lunako|Luna\b|Minecraft/i.test(r.text), `${p} mentions old products`);
  }
  assert.equal((await html('/tools/nope')).status, 404);
  const cl = (await html('/cloud')).text;
  assert.ok(!/Coming soon/.test(cl), 'Teknik Cloud is live, not a teaser');
  for (const w of ['end-to-end encrypted', 'cannot be recovered', '100 MB', '50 MB', '12 months', 'docker compose --profile cloud']) assert.ok(cl.includes(w), `cloud page mentions ${w}`);
});

test('repo list hides invisible repos; repo home shows tree, README, license, ZIP', async () => {
  const list = await html('/code');
  assert.match(list.text, /\/code\/demo/); assert.ok(!list.text.includes('/code/hidden'));
  assert.match(list.text, /MIT/);
  const r = await html('/code/demo');
  assert.equal(r.status, 200);
  for (const s of ['README.md', 'LICENSE', 'src', 'Second commit &lt;script&gt;', 'MIT license', '2 commits', 'archive/main.zip', 'https://github.com/example/demo']) assert.ok(r.text.includes(s), s);
  // README text is escaped inside the textarea: no raw closing tag or script
  assert.ok(!r.text.includes('</textarea><script>alert(1)'));
  assert.ok(r.text.includes('&lt;/textarea&gt;&lt;script&gt;'));
  // file names are escaped
  const t = await html('/code/demo/tree/main/src');
  assert.ok(t.text.includes('&lt;img src=x onerror=alert(1)&gt;.txt')); assert.ok(!t.text.includes('<img src=x onerror'));
});

test('blob view, raw, binary, too big, images', async () => {
  const b = await html('/code/demo/blob/main/src/app.js');
  assert.equal(b.status, 200);
  assert.match(b.text, /class="language-javascript"/);
  assert.match(b.text, /id="L3"/);
  const raw = await get('/code/demo/raw/main/src/app.js');
  assert.equal(raw.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(raw.body.toString(), 'const a = 2;\nconsole.log(a);\n// more\n');
  assert.match(raw.headers['content-security-policy'], /sandbox/);
  assert.match((await html('/code/demo/blob/main/blob.bin')).text, /Binary file/);
  assert.equal((await get('/code/demo/raw/main/blob.bin')).headers['content-type'], 'application/octet-stream');
  assert.match((await html('/code/demo/blob/main/big.txt')).text, /too big to show/);
  const rawSha = await get(`/code/demo/raw/${head}/src/app.js`);
  assert.match(rawSha.headers['cache-control'], /immutable/);
});

test('branches with slashes, tags and old commits resolve', async () => {
  const f = await html('/code/demo/blob/feature/x/feature.txt');
  assert.equal(f.status, 200); assert.match(f.text, /on a branch/);
  assert.equal((await html('/code/demo/tree/v1.0')).status, 200);
  const old = await get(`/code/demo/raw/${first}/src/app.js`);
  assert.equal(old.body.toString(), 'const a = 1;\nconsole.log(a);\n');
  assert.equal((await html('/code/demo/tree/main/src/app.js')).status, 301);
  assert.equal((await html('/code/demo/blob/main/src')).status, 301);
});

test('commits list and commit diff', async () => {
  const c = await html('/code/demo/commits/main');
  assert.equal(c.status, 200); assert.match(c.text, /First commit/); assert.match(c.text, /Second commit/);
  assert.ok(!c.text.includes('Feature work'));
  const hist = await html('/code/demo/commits/main?path=big.txt');
  assert.ok(hist.text.includes('Second commit') && !hist.text.includes('First commit'));
  const d = await html(`/code/demo/commit/${head}`);
  assert.equal(d.status, 200);
  assert.match(d.text, /class="del"><td class="ln">1<\/td><td class="ln"><\/td><td class="tx"><span class="sg">-<\/span>const a = 1;/);
  assert.match(d.text, /class="add"><td class="ln"><\/td><td class="ln">1<\/td><td class="tx"><span class="sg">\+<\/span>const a = 2;/);
  assert.match(d.text, /Binary file changed/);
  assert.match(d.text, /<span class="st st-added">added<\/span>/);
});

test('zip download is a real archive of that ref', async () => {
  const z = await get('/code/demo/archive/main.zip');
  assert.equal(z.status, 200); assert.equal(z.headers['content-type'], 'application/zip');
  assert.equal(z.body.slice(0, 2).toString(), 'PK');
  const zf = path.join(tmp, 'a.zip'); fs.writeFileSync(zf, z.body);
  const listing = execFileSync('unzip', ['-l', zf]).toString();
  assert.match(listing, /demo-main\/src\/app\.js/);
});

test('404s, traversal and option injection are refused', async () => {
  const bad = [
    '/code/nope', '/code/hidden', '/code/demo/blob/main/nope.txt', '/code/demo/tree/nope-branch',
    '/code/demo/blob/main/../../../../etc/passwd', '/code/demo/raw/main/../../../etc/passwd', '/code/demo/raw/main/src/%2e%2e/%2e%2e/%2e%2e/etc/passwd',
    '/code/demo/raw/main/..%2f..%2fetc%2fpasswd', '/code/demo/blob/--output=%2ftmp%2fpwned/README.md', '/code/demo/tree/-n', '/code/demo/commits/--all',
    '/code/demo/archive/--remote=x.zip', '/code/demo/archive/--output=%2ftmp%2fz.zip', '/code/demo/commit/HEAD~1', '/code/demo/blob/main@%7B0%7D/README.md',
    '/code/demo/raw/main/%00x', '/code/demo/commits/main?path=../../etc', '/static/../server.js', '/static/%2e%2e/server.js',
  ];
  for (const p of bad) {
    const r = await get(p);
    assert.ok([301, 400, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.ok(!r.body.toString().includes('root:x:0'), p);
    assert.ok(!r.body.toString().includes("require('./src/pages')"), p);
  }
  assert.ok(!fs.existsSync('/tmp/pwned') && !fs.existsSync('/tmp/z.zip'));
});

test('robots, sitemap, old service worker killer', async () => {
  assert.match((await html('/robots.txt')).text, /Sitemap: https:\/\/teknik\.sh\/sitemap\.xml/);
  assert.match((await html('/sitemap.xml')).text, /<loc>https:\/\/teknik\.sh\/code\/demo<\/loc>/);
  const sw = await html('/sw.js');
  assert.match(sw.text, /unregister/); assert.equal(sw.headers['cache-control'], 'no-cache');
  assert.equal((await get('/workbox-abc123.js')).status, 200);
  assert.equal((await get('/registerSW.js')).status, 200);
});
