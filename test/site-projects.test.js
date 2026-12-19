'use strict';
// teknik.sh/code split into projects (site/projects.json) over one repo mirror:
// project list, project trees (single- and multi-root), shared copies shown as links, Uses / Used by,
// filtered commits and commit pages, per-project ZIP, old /code/teknik-ai URLs redirecting, path safety,
// and a check against the REAL working tree that every file belongs to exactly one project.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'site', 'projects.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-proj-'));
const work = path.join(tmp, 'work');
const bare = path.join(tmp, 'repos', 'teknik-ai.git');
let clock = 1766100000;
const g = (args, cwd = work) => { clock += 600; return execFileSync('git', args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'd@x', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'd@x', GIT_AUTHOR_DATE: `${clock} +0000`, GIT_COMMITTER_DATE: `${clock} +0000` } }).toString().trim(); };
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true }); fs.writeFileSync(path.join(work, rel), text); };
const PROVIDERS = 'export const v = 1;\n';
const sha = {};

function buildRepo() {
  fs.mkdirSync(work, { recursive: true });
  g(['init', '-q', '-b', 'main']);
  write('README.md', '# Teknik\n'); write('LICENSE', 'MIT License\n');
  write('docs/contracts.md', '# Contracts\n\nThe API.\n');
  write('core/agent.js', 'module.exports = 1;\n'); write('migrations/001.sql', 'select 1;\n'); write('bin/teknik.js', '#!/usr/bin/env node\n');
  write('app/README.md', '# The App\n\nWeb app readme.\n'); write('app/index.html', '<!doctype html>\n'); write('app/js/app.js', 'console.log(1);\n');
  write('app/js/providers/index.js', PROVIDERS); write('packages/providers/index.js', PROVIDERS);
  write('brand/teknik-logo.svg', '<svg/>\n'); write('app/icons/logo.svg', '<svg/>\n');
  write('app/-rf.txt', 'a file whose name looks like an option\n');
  write('site/server.js', '// site\n'); write('unowned.txt', 'nobody owns me\n');
  g(['add', '.']); sha.init = g(['commit', '-qm', 'Initial commit']) && g(['rev-parse', 'HEAD']);
  write('core/agent.js', 'module.exports = 2;\n'); g(['commit', '-qam', 'Core only change']); sha.core = g(['rev-parse', 'HEAD']);
  write('app/js/app.js', 'console.log(2);\n'); write('core/agent.js', 'module.exports = 3;\n');
  write('packages/providers/index.js', PROVIDERS + 'export const w = 2;\n'); write('app/js/providers/index.js', PROVIDERS + 'export const w = 2;\n');
  g(['commit', '-qam', 'App, Core and Providers together']); sha.mixed = g(['rev-parse', 'HEAD']);
  write('app/index.html', '<!doctype html>\n<title>x</title>\n'); g(['commit', '-qam', 'App only change']); sha.app = g(['rev-parse', 'HEAD']);
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  g(['clone', '-q', '--mirror', work, bare], tmp);
}

let site; let port;
function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const buf = Buffer.concat(chunks); resolve({ status: res.statusCode, text: buf.toString('utf8'), buf, location: res.headers.location, type: res.headers['content-type'] }); });
    }).on('error', reject);
  });
}
const main = (html) => html.split('<main')[1].split('</main>')[0];

test.before(async () => {
  buildRepo();
  fs.writeFileSync(path.join(tmp, 'repos.json'), JSON.stringify([{ name: 'teknik-ai', github: 'teknikii/teknik-ai', description: 'Teknik' }]));
  process.env.SITE_REPOS_FILE = path.join(tmp, 'repos.json');
  process.env.SITE_REPOS_DIR = path.join(tmp, 'repos');
  process.env.SITE_PROJECTS_FILE = path.join(ROOT, 'site', 'projects.json');
  const { createServer } = require('../site/server');
  site = createServer();
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  port = site.address().port;
});
test.after(() => { site.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('/code lists every project, then All code; no GitHub call to action', async () => {
  const r = await get('/code');
  assert.equal(r.status, 200);
  const slugs = [...r.text.matchAll(/class="repo-card proj-card" href="\/code\/([a-z0-9-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(slugs, CONFIG.projects.map((p) => p.slug));
  assert.match(r.text, /href="\/code\/all"/);
  assert.ok(r.text.indexOf('href="/code/all"') > r.text.lastIndexOf('proj-card'), 'All code comes last');
  assert.doesNotMatch(main(r.text), /github\.com/);
});

test('single-folder project: its folder is the root, README, Uses chips, ZIP, small GitHub link', async () => {
  const r = await get('/code/app');
  assert.equal(r.status, 200);
  const m = main(r.text);
  assert.match(m, /href="\/code\/app\/blob\/main\/index\.html"/);
  assert.match(m, /href="\/code\/app\/tree\/main\/js"/);
  assert.doesNotMatch(m, /href="\/code\/app\/tree\/main\/app"/, 'no app/ level inside the App project');
  assert.match(m, /Web app readme/);
  assert.match(m, /<span>Uses<\/span><a class="chip" href="\/code\/providers">Providers<\/a><a class="chip" href="\/code\/core">Teknik Core<\/a>/);
  assert.match(m, /href="\/code\/app\/archive\/main\.zip"/);
  assert.match(m, /<p class="gh-foot"><a href="https:\/\/github\.com\/teknikii\/teknik-ai\/tree\/main\/app"/);
  assert.doesNotMatch(m, /class="btn[^"]*" href="https:\/\/github/, 'GitHub is never a button');
  assert.doesNotMatch(m, /readonly value="https:\/\/github/, 'no clone URL for a project');
});

test('shared copies are one linked entry, never a normal folder or file', async () => {
  const js = await get('/code/app/tree/main/js');
  assert.match(js.text, /<a class="tree-row shared dir" href="\/code\/providers"[^>]*>.*providers\/ <span class="shared-tag">shared: Providers<\/span>/);
  assert.doesNotMatch(js.text, /href="\/code\/app\/tree\/main\/js\/providers"/);
  const icons = await get('/code/app/tree/main/icons');
  assert.match(icons.text, /class="tree-row shared" href="\/code\/brand\/blob\/main\/teknik-logo\.svg"/);
  const dir = await get('/code/app/tree/main/js/providers');
  assert.equal(dir.status, 301); assert.equal(dir.location, '/code/providers');
  const file = await get('/code/app/blob/main/js/providers/index.js');
  assert.equal(file.status, 301); assert.equal(file.location, '/code/providers/blob/main/index.js');
  const raw = await get('/code/app/raw/main/icons/logo.svg');
  assert.equal(raw.status, 301); assert.equal(raw.location, '/code/brand/raw/main/teknik-logo.svg');
  const prov = await get('/code/providers');
  assert.match(prov.text, /<span>Used by<\/span>(<a class="chip"[^>]*>[^<]*<\/a>)*<a class="chip" href="\/code\/app">Teknik \(the app\)<\/a>/);
});

test('multi-root project: each root is a top-level entry; README from docs, linked to its project', async () => {
  const r = await get('/code/core');
  const m = main(r.text);
  for (const root of ['core', 'migrations', 'bin']) assert.match(m, new RegExp(`href="/code/core/tree/main/${root}"`), root);
  assert.doesNotMatch(m, /href="\/code\/core\/(tree|blob)\/main\/(app|README\.md|unowned\.txt)"/);
  assert.match(m, /<a href="\/code\/docs\/blob\/main\/docs\/contracts\.md">docs\/contracts\.md<\/a>/);
  assert.match(m, /The API\./);
  const f = await get('/code/core/blob/main/core/agent.js');
  assert.equal(f.status, 200); assert.match(f.text, /module\.exports = 3;/);
});

test('history is filtered to the project; commit pages show only its files and point to the rest', async () => {
  const c = await get('/code/core/commits/main');
  assert.match(c.text, /Core only change/); assert.match(c.text, /App, Core and Providers together/);
  assert.doesNotMatch(c.text, /App only change/);
  const a = await get('/code/app/commits/main');
  assert.match(a.text, /App only change/); assert.doesNotMatch(a.text, /Core only change/);
  const page = await get(`/code/app/commit/${sha.mixed}`);
  const m = main(page.text);
  assert.match(m, /1 file changed in Teknik \(the app\)/);
  assert.match(m, /<span class="fname mono">js\/app\.js<\/span>/, 'paths are project-relative');
  assert.doesNotMatch(m, /core\/agent\.js|providers\/index\.js/);
  assert.match(m, /Also changed 3 files in other projects: <a href="\/code\/core\/commit\/[0-9a-f]{40}">Teknik Core \(1\)<\/a>, <a href="\/code\/providers\/commit\/[0-9a-f]{40}">Providers \(2\)<\/a>/);
  assert.match(m, new RegExp(`href="/code/app/blob/${sha.mixed}/js/app.js"`));
});

test('per-project ZIP holds only that project', async () => {
  const z = await get('/code/app/archive/main.zip');
  assert.equal(z.status, 200);
  const f = path.join(tmp, 'app.zip'); fs.writeFileSync(f, z.buf);
  const list = spawnSync('unzip', ['-Z1', f], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  assert.ok(list.includes('app-main/app/js/app.js'), list.join(','));
  assert.ok(!list.some((x) => /core\/|packages\/|unowned/.test(x)), list.join(','));
});

test('old /code/teknik-ai URLs redirect to the owning project, the original of a copy, or All code', async () => {
  const cases = [
    ['/code/teknik-ai', '/code/all'],
    ['/code/teknik-ai/blob/main/app/js/app.js', '/code/app/blob/main/js/app.js'],
    ['/code/teknik-ai/tree/main/app', '/code/app/tree/main'],
    ['/code/teknik-ai/tree/main/core', '/code/core/tree/main/core'],
    ['/code/teknik-ai/blob/main/app/js/providers/index.js', '/code/providers/blob/main/index.js'],
    ['/code/teknik-ai/raw/main/core/agent.js', '/code/core/raw/main/core/agent.js'],
    ['/code/teknik-ai/blob/main/unowned.txt', '/code/all/blob/main/unowned.txt'],
    ['/code/teknik-ai/tree/main', '/code/all/tree/main'],
    ['/code/teknik-ai/commits/main?path=app%2Fjs%2Fapp.js', '/code/app/commits/main?path=js%2Fapp.js'],
    [`/code/teknik-ai/commit/${sha.mixed}`, `/code/all/commit/${sha.mixed}`],
    ['/code/teknik-ai/archive/main.zip', '/code/all/archive/main.zip'],
  ];
  for (const [from, to] of cases) {
    const r = await get(from);
    assert.equal(r.status, 301, from); assert.equal(r.location, to, from);
  }
  const all = await get('/code/all/blob/main/unowned.txt');
  assert.equal(all.status, 200); assert.match(all.text, /nobody owns me/);
});

test('paths cannot leave a project; option-looking refs and paths are inert', async () => {
  const notOk = async (p) => { const r = await get(p); assert.ok([400, 404].includes(r.status), `${p} -> ${r.status} ${r.location || ''}`); return r; };
  await notOk('/code/app/blob/main/..%2Fcore%2Fagent.js');
  await notOk('/code/app/blob/main/%2e%2e/core/agent.js');
  await notOk('/code/app/raw/main/..%2F..%2Fetc%2Fpasswd');
  await notOk('/code/core/blob/main/app/index.html'); // a real file, but not Core's
  await notOk('/code/core/blob/main/unowned.txt');
  await notOk('/code/app/blob/--output=%2Ftmp%2Fx/index.html');
  await notOk('/code/app/archive/--remote=evil.zip');
  await notOk('/code/app/blob/main/js/%00x');
  const opt = await get('/code/app/blob/main/-rf.txt');
  assert.equal(opt.status, 200, 'a file named like an option is just a file'); assert.match(opt.text, /looks like an option/);
  const hist = await get('/code/app/commits/main?path=--all');
  assert.ok([200, 404].includes(hist.status)); assert.doesNotMatch(hist.text, /Core only change/, 'not treated as git log --all');
  const unknown = await get('/code/nope'); assert.equal(unknown.status, 404);
});

test('sitemap lists projects and All code, not the old repo URL', async () => {
  const r = await get('/sitemap.xml');
  for (const p of CONFIG.projects) assert.ok(r.text.includes(`/code/${p.slug}</loc>`), p.slug);
  assert.ok(r.text.includes('/code/all</loc>'));
  assert.ok(!r.text.includes('/code/teknik-ai</loc>'));
});

/* ---------- the real repository: every file has exactly one project, and duplicates are declared ---------- */
function realFiles() {
  const out = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  return [...new Set([...out(['ls-files']), ...out(['ls-files', '--others', '--exclude-standard'])])].filter((f) => fs.existsSync(path.join(ROOT, f)));
}
const under = (f, r) => f === r || f.startsWith(r + '/');

test('every tracked path belongs to exactly one project (add new top-level paths to site/projects.json)', () => {
  const files = realFiles();
  assert.ok(files.length > 100);
  const bad = [];
  for (const f of files) {
    const owners = CONFIG.projects.filter((p) => p.roots.some((r) => under(f, r))).map((p) => p.slug);
    if (owners.length !== 1) bad.push(`${f}: ${owners.join(', ') || 'no project'}`);
  }
  assert.deepEqual(bad, [], `unassigned or double-assigned paths:\n${bad.slice(0, 20).join('\n')}`);
  const roots = CONFIG.projects.flatMap((p) => p.roots.map((r) => [p.slug, r]));
  for (const [a, ra] of roots) for (const [b, rb] of roots) if (a !== b) assert.ok(!under(ra, rb), `${a}:${ra} overlaps ${b}:${rb}`);
});

test('shared entries point at real originals, and no undeclared copy hides in another project', () => {
  const files = new Set(realFiles());
  const slugOf = (f) => (CONFIG.projects.find((p) => p.roots.some((r) => under(f, r))) || {}).slug;
  for (const s of CONFIG.shared) {
    assert.ok(CONFIG.projects.some((p) => p.slug === s.project), `${s.path}: unknown project ${s.project}`);
    if (s.target) { assert.ok(files.has(s.target), `${s.path}: target ${s.target} missing`); assert.equal(slugOf(s.target), s.project, `${s.target} is not in ${s.project}`); }
    assert.notEqual(slugOf(s.path), s.project, `${s.path} is shared with its own project`);
  }
  const isShared = (f) => CONFIG.shared.some((s) => under(f, s.path));
  const byHash = new Map();
  for (const f of files) {
    const p = path.join(ROOT, f);
    if (fs.statSync(p).size < 200) continue;
    const h = require('crypto').createHash('sha1').update(fs.readFileSync(p)).digest('hex');
    if (!byHash.has(h)) byHash.set(h, []); byHash.get(h).push(f);
  }
  const undeclared = [];
  for (const group of byHash.values()) {
    const projs = new Set(group.map(slugOf));
    if (projs.size < 2) continue;
    // all copies but one (the original) must be declared shared
    const plain = group.filter((f) => !isShared(f));
    if (plain.length > 1) undeclared.push(plain.join(' = '));
  }
  assert.deepEqual(undeclared, [], `identical files in different projects; declare the copies in "shared":\n${undeclared.join('\n')}`);
});
