'use strict';
// The Code view (desktop/code), pure modules without a browser:
// - code/src/git.js against the REAL git binary (the same argument lists the native git_run command receives)
// - code/src/project-ai.js path containment and the tool loop with a scripted model
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SRC = path.join(__dirname, '..', 'desktop', 'code', 'src');
const load = (f) => import('data:text/javascript;charset=utf-8,' + encodeURIComponent(fs.readFileSync(path.join(SRC, f), 'utf8')));
const hasGit = spawnSync('git', ['--version']).status === 0;

// Runner equivalent to git_run in src-tauri/src/lib.rs: argument list, no shell, same -c flags and allow-list.
const ALLOWED = ['status', 'diff', 'show', 'add', 'restore', 'commit', 'branch', 'switch', 'log', 'rev-parse'];
const calls = [];
async function run(cwd, args) {
  calls.push(args);
  if (!ALLOWED.includes(args[0])) throw new Error(`git ${args[0]} is not allowed here`);
  const r = spawnSync('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args], { cwd, encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

let repo;
test.before(() => {
  if (!hasGit) return;
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-git-'));
  const g = (...a) => execFileSync('git', a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' } });
  g('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'one\n');
  fs.writeFileSync(path.join(repo, 'name with space.txt'), 'x\n');
  g('add', '.'); g('commit', '-qm', 'first');
  g('branch', 'feature/x');
});
test.after(() => { if (repo) fs.rmSync(repo, { recursive: true, force: true }); });

test('parseStatus reads porcelain -z output (rename, untracked, branch header)', async () => {
  const { parseStatus, badge } = await load('git.js');
  const s = parseStatus('## main...origin/main [ahead 1]\0 M src/a.js\0R  new.js\0old.js\0?? notes.md\0A  added.js\0');
  assert.equal(s.branch, 'main');
  assert.deepEqual(s.files.map((f) => [f.path, f.staged, f.unstaged]), [['src/a.js', false, true], ['new.js', true, false], ['notes.md', false, true], ['added.js', true, false]]);
  assert.equal(s.files[1].from, 'old.js');
  assert.equal(badge(s.files[2]).letter, 'U');
  assert.equal(parseStatus('## No commits yet on trunk\0').branch, 'trunk');
});

test('real git: status, diff base, stage, unstage, commit, branches, switch, log', { skip: !hasGit }, async () => {
  const { makeGit } = await load('git.js');
  const git = makeGit(run);
  assert.equal(await git.isRepo(repo), true);
  assert.equal(await git.isRepo(os.tmpdir()), false);
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'one\ntwo\n');
  fs.writeFileSync(path.join(repo, 'name with space.txt'), 'y\n');
  fs.writeFileSync(path.join(repo, 'src', 'new.js'), 'n\n');
  let st = await git.status(repo);
  assert.equal(st.branch, 'main');
  assert.deepEqual(st.files.map((f) => f.path).sort(), ['name with space.txt', 'src/a.js', 'src/new.js']);
  assert.equal(await git.headText(repo, 'src/a.js'), 'one\n');
  assert.equal(await git.headText(repo, 'src/new.js'), null, 'new file has no committed text');
  await git.stage(repo, ['src/a.js', 'src/new.js']);
  st = await git.status(repo);
  assert.ok(st.files.find((f) => f.path === 'src/a.js').staged);
  await git.unstage(repo, ['src/new.js']);
  st = await git.status(repo);
  assert.ok(st.files.find((f) => f.path === 'src/new.js').untracked);
  await assert.rejects(git.commit(repo, '   '), /commit message/);
  const hash = await git.commit(repo, 'Second: a.js grows');
  assert.match(hash, /^[0-9a-f]{7,}$/);
  const log = await git.log(repo, 5);
  assert.equal(log[0].subject, 'Second: a.js grows');
  const br = await git.branches(repo);
  assert.equal(br.current, 'main'); assert.deepEqual(br.list.sort(), ['feature/x', 'main']);
  await git.stage(repo, ['src/new.js', 'name with space.txt']); await git.commit(repo, 'clean tree');
  await git.switchBranch(repo, 'feature/x');
  assert.equal((await git.branches(repo)).current, 'feature/x');
  // paths always come after "--", so a file named like an option is still a path
  assert.ok(calls.some((a) => a[0] === 'add' && a[1] === '--'));
});

test('branch names that look like options or are malformed are refused before git runs', async () => {
  const { makeGit, BRANCH_RE } = await load('git.js');
  const seen = []; const git = makeGit(async (cwd, args) => { seen.push(args); return { code: 0, stdout: '', stderr: '' }; });
  for (const bad of ['-c', '--orphan', 'a..b', 'x//y', '', 'semi;colon', 'sp ace']) {
    await assert.rejects(git.switchBranch('/r', bad), /not a valid branch name/, bad);
  }
  assert.equal(seen.length, 0);
  assert.ok(BRANCH_RE.test('feature/login-2'));
});

test('project AI: paths cannot leave the project', async () => {
  const { resolveIn } = await load('project-ai.js');
  assert.deepEqual(resolveIn('/p', 'src/../src/a.js'), { abs: '/p/src/a.js', rel: 'src/a.js' });
  assert.deepEqual(resolveIn('/p', '.'), { abs: '/p', rel: '.' });
  for (const bad of ['../x', 'src/../../x', '/etc/passwd', 'C:/Windows/x', '~/x', '..\\x']) assert.throws(() => resolveIn('/p', bad), /outside|inside the project/, bad);
});

test('project AI: tool loop reads, refuses escapes, and records proposals (nothing written)', async () => {
  const { runProject, lineStats } = await load('project-ai.js');
  const files = new Map([['/p/a.js', 'one\ntwo\n']]);
  const writes = [];
  const adapter = {
    listDir: async () => [{ name: 'a.js', path: '/p/a.js', dir: false }],
    readFile: async (p) => { if (!files.has(p)) throw new Error('nope'); return files.get(p); },
    search: async () => [{ path: '/p/a.js', line: 2, col: 1, text: 'two' }],
    writeFile: async (p) => writes.push(p),
  };
  const rounds = [
    [{ type: 'tool_call', id: '1', name: 'read_file', arguments: { path: 'a.js' } }, { type: 'tool_call', id: '2', name: 'read_file', arguments: { path: '../secret' } }, { type: 'tool_call', id: '3', name: 'search', arguments: { query: 'two' } }],
    [{ type: 'tool_call', id: '4', name: 'propose_edit', arguments: { path: 'a.js', content: 'one\nTWO\n', summary: 'caps' } }, { type: 'tool_call', id: '5', name: 'propose_edit', arguments: { path: 'b/c.js', content: 'new\n' } }],
    [{ type: 'text', text: 'Done.' }],
  ];
  let i = 0; const sent = [];
  async function* streamChat(p, o) { sent.push(JSON.parse(JSON.stringify(o.messages))); for (const ev of rounds[i++]) yield ev; yield { type: 'done' }; }
  const steps = []; const props = [];
  const res = await runProject({ streamChat, provider: {}, model: 'm', messages: [{ role: 'user', content: 'go' }], system: 's',
    io: { adapter, root: '/p', readOpen: () => null, coreTool: async () => null }, ui: { onText() {}, onTool: (n, a, r, ok) => steps.push([n, ok, r]), onProposal: (p) => props.push(p) } });
  assert.equal(res.text, 'Done.');
  assert.deepEqual(steps.map((s) => [s[0], s[1]]), [['read_file', true], ['read_file', false], ['search', true], ['propose_edit', true], ['propose_edit', true]]);
  assert.match(steps[1][2], /outside the project/);
  assert.equal(res.proposals.length, 2);
  assert.equal(res.proposals[1].original, null, 'b/c.js is a new file');
  assert.deepEqual(res.proposals[0].stats, { add: 1, del: 1 });
  assert.equal(writes.length, 0, 'proposals never write to disk');
  // the second request carried the tool results back to the model
  assert.equal(sent[1].filter((m) => m.role === 'tool').length, 3);
  assert.deepEqual(lineStats(null, 'a\nb\n'), { add: 2, del: 0 });
});
