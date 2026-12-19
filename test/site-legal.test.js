'use strict';
// teknik.sh legal pages for Teknik's own products, footer links, and the Luna redirect for /privacy and /terms.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-legal-'));
fs.writeFileSync(path.join(tmp, 'repos.json'), '[]');
process.env.SITE_REPOS_FILE = path.join(tmp, 'repos.json');
process.env.SITE_REPOS_DIR = path.join(tmp, 'repos');
process.env.SITE_GH_API = 'http://127.0.0.1:9'; // unused by these pages

let site;
function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: site.address().port, path: p }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: b }));
    }).on('error', reject);
  });
}

test.before(async () => {
  const { createServer } = require('../site/server');
  site = createServer();
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
});
test.after(() => site.close());

test('legal pages render with a last-updated date and no em dashes', async () => {
  for (const [p, h] of [['/legal', 'Legal'], ['/legal/privacy', 'Privacy policy'], ['/legal/terms', 'Terms of use']]) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.match(r.text, new RegExp(`<h1>${h}</h1>`), p);
    assert.match(r.text, /Last updated \d{4}-\d{2}-\d{2}\./, p);
    assert.ok(!r.text.includes('\u2014'), `${p} has an em dash`);
    assert.ok(!/@[a-z0-9-]+\.(com|sh|app)/i.test(r.text.replace(/<link[^>]*>|<meta[^>]*>/g, '')), `${p} must not list an email address`);
  }
});

test('privacy policy covers each product truthfully', async () => {
  const t = (await get('/legal/privacy')).text;
  for (const s of ['teknik.sh', 'chat.teknik.sh', 'IndexedDB', 'Use this page', 'Cloudflare', '14 days', 'not offered to the public', 'private vulnerability reporting']) {
    assert.ok(t.includes(s), `privacy page should mention "${s}"`);
  }
  assert.match(t, /no ads|show ads/i);
});

test('every page footer links the legal pages', async () => {
  for (const p of ['/', '/download', '/legal/terms']) {
    const t = (await get(p)).text;
    const footer = t.slice(t.indexOf('<footer'));
    assert.match(footer, /href="\/legal\/privacy"/, p);
    assert.match(footer, /href="\/legal\/terms"/, p);
  }
});

test('sitemap lists the legal pages', async () => {
  const t = (await get('/sitemap.xml')).text;
  for (const p of ['/legal', '/legal/privacy', '/legal/terms']) assert.ok(t.includes(`https://teknik.sh${p}<`), p);
});

test('nginx keeps /privacy and /terms redirecting to Luna on lunako.app, and does not catch /legal', () => {
  const conf = fs.readFileSync(path.join(__dirname, '..', 'site', 'deploy', 'nginx-teknik.sh.proposed'), 'utf8');
  assert.match(conf, /location ~ \^\/\(privacy\|terms\)\(\\\.html\)\?\/\?\$ \{ return 301 https:\/\/lunako\.app\/\$1; \}/);
  const oldPages = conf.match(/location ~ \^\/\((account[^)]*)\)/);
  assert.ok(oldPages, 'old-pages rule present');
  assert.ok(!oldPages[1].split('|').includes('legal'), '/legal must not be swallowed by the old-pages redirect');
});
