'use strict';
// The Code view's History graph (desktop/code/src/git.js), without a browser:
// - layout(): lanes and colours for linear history, a merge, two branches side by side, an octopus merge, a branch
//   that joins a lane to its left, a parent beyond the page, and paging (a layout continued page by page is the same
//   as one done at once). Every row's lines meet the next row's: what leaves a row at the bottom enters the next one
//   at the top, in the same lane and colour.
// - the parsers: refs (%D with --decorate=full and short names), the graph log records, numstat.
// - makeGit().graph / filesMatch / commitFiles / commitPatch / checkout against the REAL git binary, with the same
//   allow-list as the native git_run, and the `switch --detach <commit>` rule in packages/cli/remote/git.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SRC = path.join(__dirname, '..', 'desktop', 'code', 'src');
const load = (f) => import('data:text/javascript;charset=utf-8,' + encodeURIComponent(fs.readFileSync(path.join(SRC, f), 'utf8')));
const hasGit = spawnSync('git', ['--version']).status === 0;
const { gitCheckArgs, GIT_ALLOWED } = require('../packages/cli/remote/git');

const C = (hash, ...parents) => ({ hash, parents });
// What leaves row i at the bottom must enter row i+1 at the top (lane and colour), and each row has its dot's lane.
function assertJoined(rows) {
  for (let i = 0; i + 1 < rows.length; i++) {
    const down = rows[i].segs.filter((s) => s[3] === 2).map((s) => `${s[2]}:${s[4]}`);
    const up = rows[i + 1].segs.filter((s) => s[1] === 0).map((s) => `${s[0]}:${s[4]}`);
    assert.deepStrictEqual([...new Set(down)].sort(), [...new Set(up)].sort(), `rows ${rows[i].hash} -> ${rows[i + 1].hash}`);
  }
  for (const r of rows) assert.ok(r.width > r.lane && r.segs.every((s) => s[0] < r.width && s[2] < r.width), `width covers row ${r.hash}`);
}
const lanes = (rows) => rows.map((r) => r.lane).join('');

test('layout: linear history stays in one lane and one colour', async () => {
  const { layout } = await load('git.js');
  const { rows, state } = layout([C('d', 'c'), C('c', 'b'), C('b', 'a'), C('a')]);
  assert.strictEqual(lanes(rows), '0000');
  assert.deepStrictEqual(new Set(rows.map((r) => r.color)), new Set([0]));
  assert.deepStrictEqual(rows[0].segs, [[0, 1, 0, 2, 0]], 'the newest commit has no line above it');
  assert.deepStrictEqual(rows[3].segs, [[0, 0, 0, 1, 0]], 'the root has no line below it');
  assert.deepStrictEqual(state.lanes, [], 'nothing waits after the root');
  assertJoined(rows);
});

test('layout: a merge opens a lane for the merged branch and closes it at the fork', async () => {
  const { layout } = await load('git.js');
  // m merges f2 into main; f1 forked from a.
  const { rows } = layout([C('m', 'b', 'f2'), C('f2', 'f1'), C('b', 'a'), C('f1', 'a'), C('a')]);
  assert.strictEqual(lanes(rows), '01010');
  const [m, f2, b, f1, a] = rows;
  assert.strictEqual(m.color, 0); assert.strictEqual(b.color, 0); assert.strictEqual(a.color, 0, 'main keeps its colour through the merge');
  assert.strictEqual(f2.color, 1); assert.strictEqual(f1.color, 1, 'the branch keeps its own colour');
  assert.ok(m.segs.some((s) => s[0] === 0 && s[1] === 1 && s[2] === 1 && s[3] === 2), 'the merge line goes from main to the branch lane');
  assert.ok(f1.segs.some((s) => s[0] === 1 && s[1] === 1 && s[2] === 0 && s[3] === 2), 'the branch\'s first commit bends into main, which waits for the fork point');
  assert.strictEqual(a.width, 1);
  assert.deepStrictEqual(a.segs, [[0, 0, 0, 1, 0]]);
  assertJoined(rows);
});

test('layout: two branches side by side keep steady lanes and colours', async () => {
  const { layout } = await load('git.js');
  const list = [C('x3', 'x2'), C('y2', 'y1'), C('x2', 'x1'), C('y1', 'base'), C('x1', 'base'), C('base')];
  const { rows } = layout(list);
  assert.strictEqual(lanes(rows), '010100');
  const color = Object.fromEntries(rows.map((r) => [r.hash, r.color]));
  assert.strictEqual(color.x3, color.x2); assert.strictEqual(color.x2, color.x1);
  assert.strictEqual(color.y2, color.y1);
  assert.notStrictEqual(color.x1, color.y1);
  // While both are open every row draws both lanes.
  for (const r of rows.slice(1, 5)) assert.deepStrictEqual([...new Set(r.segs.flatMap((s) => [s[0], s[2]]))].sort(), [0, 1], r.hash);
  assertJoined(rows);
});

test('layout: an octopus merge opens a lane per extra parent', async () => {
  const { layout, LANE_COLORS } = await load('git.js');
  const { rows } = layout([C('o', 'a', 'b', 'c', 'd'), C('d', 'r'), C('c', 'r'), C('b', 'r'), C('a', 'r'), C('r')]);
  assert.strictEqual(rows[0].segs.filter((s) => s[1] === 1).length, 4, 'four lines leave the merge');
  assert.strictEqual(rows[0].width, 4);
  assert.strictEqual(new Set(rows.slice(0, 5).map((r) => r.color)).size, 4, 'each parent its own colour');
  assert.strictEqual(rows[5].lane, 0);
  assert.strictEqual(rows[5].segs.filter((s) => s[1] === 0).length, 4, 'all four come back at the root');
  assertJoined(rows);
  assert.ok(LANE_COLORS >= 5);
});

test('layout: edge cases (a tip whose parent is waited for to its left, a parent beyond the page, many tips)', async () => {
  const { layout, LANE_COLORS } = await load('git.js');
  // t is a new tip; its parent b is already awaited by main in lane 0: it joins at once.
  let r = layout([C('a', 'b'), C('t', 'b'), C('b')]).rows;
  assert.strictEqual(lanes(r), '010');
  assert.ok(r[1].segs.some((s) => s[0] === 1 && s[1] === 1 && s[2] === 0 && s[3] === 2), 'the tip bends into lane 0');
  assert.strictEqual(r[2].width, 1, 'one lane at the shared parent');
  assertJoined(r);
  // A parent that is not loaded: the lane stays open at the bottom.
  const one = layout([C('a', 'missing')]);
  assert.deepStrictEqual(one.state.lanes, ['missing']);
  // More tips than colours: colours repeat in order, lanes do not collide.
  const tips = Array.from({ length: LANE_COLORS + 2 }, (_, i) => C(`t${i}`, 'root'));
  r = layout([...tips, C('root')]).rows;
  assert.deepStrictEqual(r.slice(0, -1).map((x) => x.lane), tips.map((_, i) => (i === 0 ? 0 : 1)), 'each later tip takes lane 1 and joins lane 0 at once');
  assert.deepStrictEqual(r.slice(1, -1).map((x) => x.color), tips.slice(1).map((_, i) => (i + 1) % LANE_COLORS), 'colours go round');
  assertJoined(r);
  assert.deepStrictEqual(layout([]).rows, []);
});

test('layout: paging gives the same rows as one pass', async () => {
  const { layout } = await load('git.js');
  const list = [C('m2', 'm1', 'f3'), C('f3', 'f2'), C('m1', 'b2'), C('f2', 'f1'), C('b2', 'b1', 'g1'), C('g1', 'b0'), C('b1', 'b0'), C('f1', 'b0'), C('b0')];
  const whole = layout(list).rows;
  const p1 = layout(list.slice(0, 4));
  const p2 = layout(list.slice(4), p1.state);
  assert.deepStrictEqual([...p1.rows, ...p2.rows], whole);
  assert.deepStrictEqual(p1.state.lanes.length > 0, true);
  assertJoined(whole);
});

test('parseRefs, parseGraphLog and parseNumstat', async () => {
  const { parseRefs, parseGraphLog, parseNumstat } = await load('git.js');
  assert.deepStrictEqual(parseRefs('tag: refs/tags/v1, refs/remotes/origin/main, HEAD -> refs/heads/main, refs/heads/wp/x, refs/remotes/origin/HEAD, refs/stash'), [
    { name: 'main', kind: 'branch', head: true }, { name: 'wp/x', kind: 'branch', head: false }, { name: 'origin/main', kind: 'remote' }, { name: 'v1', kind: 'tag' }]);
  assert.deepStrictEqual(parseRefs('HEAD, tag: v2'), [{ name: 'HEAD', kind: 'head', head: true }, { name: 'v2', kind: 'tag' }]);
  assert.deepStrictEqual(parseRefs(''), []);
  const h1 = 'a'.repeat(40); const h2 = 'b'.repeat(40);
  const out = `${h1}\x1f${h2}\x1fHEAD -> refs/heads/main\x1fAna\x1f1700000000\x1fFix: the \x1f odd subject\x1e\n${h2}\x1f\x1f\x1fBo\x1f1690000000\x1fFirst\x1e\nnot a record\x1e`;
  const log = parseGraphLog(out);
  assert.strictEqual(log.length, 2);
  assert.deepStrictEqual(log[0], { hash: h1, parents: [h2], refs: [{ name: 'main', kind: 'branch', head: true }], author: 'Ana', at: 1700000000, subject: 'Fix: the \x1f odd subject' });
  assert.deepStrictEqual(log[1].parents, []);
  const ns = parseNumstat('3\t1\tsrc/a.js\n-\t-\timg.png\n10\t0\tname with space.txt\n\n');
  assert.deepStrictEqual(ns, { files: [{ path: 'src/a.js', add: 3, del: 1, binary: false }, { path: 'img.png', add: 0, del: 0, binary: true }, { path: 'name with space.txt', add: 10, del: 0, binary: false }], add: 13, del: 1 });
});

test('remote git rules: switch --detach takes only a commit id', () => {
  assert.doesNotThrow(() => gitCheckArgs(['switch', '--detach', '0123abc']));
  assert.doesNotThrow(() => gitCheckArgs(['switch', '--detach', 'a'.repeat(40)]));
  for (const a of [['switch', '--detach'], ['switch', '--detach', 'main'], ['switch', '--detach', '0123abc', '-c'], ['switch', '-c', 'x'], ['switch', '--detach', 'ABCDEF0']]) assert.throws(() => gitCheckArgs(a), a.join(' '));
  assert.ok(!GIT_ALLOWED.includes('checkout'), 'no git checkout: switch only');
});

// Same rules as git_run (desktop/src-tauri/src/code/git.rs) and packages/cli/remote/git.js.
async function run(cwd, args) {
  gitCheckArgs(args);
  const r = spawnSync('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('real git: graph with every branch, search by file, a commit\'s files and patch, check out', { skip: !hasGit }, async () => {
  const { makeGit, layout } = await load('git.js');
  const git = makeGit(run);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-graph-'));
  try {
    const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
    const g = (...a) => execFileSync('git', a, { cwd: repo, env, encoding: 'utf8' }).trim();
    assert.deepStrictEqual(await git.graph(repo).catch(() => 'not a repo'), 'not a repo');
    g('init', '-q', '-b', 'main');
    assert.deepStrictEqual(await git.graph(repo), [], 'no commits yet: an empty graph');
    const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); };
    put('README.md', 'one\n'); g('add', '.'); g('commit', '-qm', 'first');
    g('switch', '-q', '-c', 'feature/login');
    put('src/login.js', 'a\nb\n'); g('add', '.'); g('commit', '-qm', 'login form');
    g('switch', '-q', 'main');
    put('README.md', 'one\ntwo\n'); g('add', '.'); g('commit', '-qm', 'readme two');
    g('merge', '-q', '--no-ff', '-m', 'Merge feature/login', 'feature/login');
    g('tag', 'v1');
    g('switch', '-q', '-c', 'docs');
    put('docs/how.md', 'how\n'); g('add', '.'); g('commit', '-qm', 'docs: how');
    g('switch', '-q', 'main');

    const all = await git.graph(repo);
    assert.deepStrictEqual(all.map((c) => c.subject).sort(), ['Merge feature/login', 'docs: how', 'first', 'login form', 'readme two']);
    const by = (s) => all.find((c) => c.subject === s);
    assert.deepStrictEqual([all[0].subject, all[1].subject, all[4].subject], ['docs: how', 'Merge feature/login', 'first'], 'children before parents');
    const merge = all[1];
    assert.strictEqual(merge.parents.length, 2);
    assert.deepStrictEqual(merge.refs, [{ name: 'main', kind: 'branch', head: true }, { name: 'v1', kind: 'tag' }]);
    assert.deepStrictEqual(all[0].refs, [{ name: 'docs', kind: 'branch', head: false }]);
    const rows = layout(all).rows;
    assert.ok(Math.max(...rows.map((r) => r.width)) >= 2, 'the merge needs two lanes');
    assertJoined(rows);
    assert.deepStrictEqual((await git.graph(repo, { all: false })).map((c) => c.subject).filter((x) => x === 'docs: how'), [], 'this branch only');
    assert.strictEqual((await git.graph(repo, { all: false })).length, 4);
    assert.deepStrictEqual((await git.graph(repo, { skip: 3, max: 10 })).map((c) => c.hash), all.slice(3).map((c) => c.hash), 'pages');

    const hits = await git.filesMatch(repo, 'LOGIN');
    assert.deepStrictEqual([...hits], [by('login form').hash], 'file names match, any case');
    assert.strictEqual((await git.filesMatch(repo, '*?[')).size, 0, 'wildcards are not a search');

    const files = await git.commitFiles(repo, merge.hash);
    assert.deepStrictEqual(files, { files: [{ path: 'src/login.js', add: 2, del: 0, binary: false }], add: 2, del: 0 }, 'a merge against its first parent');
    assert.deepStrictEqual((await git.commitFiles(repo, all[4].hash)).files.map((f) => f.path), ['README.md'], 'the root commit');
    assert.match(await git.commitPatch(repo, by('readme two').hash), /\+two/);
    await assert.rejects(git.commitFiles(repo, '--all'), /Not a commit id/);

    const two = by('readme two').hash;
    await git.checkout(repo, two.slice(0, 7));
    assert.strictEqual(g('rev-parse', 'HEAD'), two);
    assert.match(g('status', '--porcelain=v1', '--branch'), /no branch/);
    const detached = await git.graph(repo);
    assert.deepStrictEqual(detached.find((c) => c.hash === two).refs, [{ name: 'HEAD', kind: 'head', head: true }]);
    await git.checkout(repo, 'docs');
    assert.strictEqual(g('rev-parse', '--abbrev-ref', 'HEAD'), 'docs');
    await assert.rejects(git.checkout(repo, '-x'), /not a branch or a commit/);
    await assert.rejects(git.checkout(repo, 'a..b'), /not a branch or a commit/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});
