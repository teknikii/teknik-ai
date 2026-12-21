'use strict';
// `teknik` with no arguments on a terminal: the full-screen home. Every area of Teknik is one section on the left;
// each section lists what you can do there, and every entry runs a real `teknik` command (the same code as typing
// it), so the home never drifts from the commands. A few things are drawn here directly: recent chats, the approvals
// waiting for your OK (with a count on the menu) and quick decisions on them.
//
// Running an entry hands the terminal to the command (cooked mode, normal screen) and takes it back after a key
// press. `:` runs any command line. Built on packages/tui (vendor/tui in an installed copy).
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const TUI_CANDIDATES = [path.join(__dirname, '..', 'tui', 'index.js'), path.join(__dirname, 'vendor', 'tui', 'index.js')];
function loadTui() {
  const file = TUI_CANDIDATES.find((f) => fs.existsSync(f));
  if (!file) throw new Error('The full-screen home is missing from this install of teknik (tui). Reinstall it, or run `teknik --help`.');
  return require(file);
}

// ---------------------------------------------------------------- what the home offers
// An entry: {label, hint, argv, ask:[{title, message, placeholder, flag, split, optional}], pause, core, native}.
// argv is the command line; each ask adds one answer (after its flag, split into words when split is set).
// core: needs a Teknik Core (shown as a hint for own-AI profiles). pause: false returns straight to the home.
const q = (title, extra = {}) => ({ title, ...extra });

function sectionList(commands, state = {}) {
  const has = (name) => commands.has(name);
  const S = [];
  const add = (id, title, desc, items) => S.push({ id, title, desc, items: items.filter((it) => it.heading || it.native || has(it.argv[0])) });

  const recent = (state.chats || []).slice(0, 6).map((c) => ({
    label: c.title || 'New chat', hint: `${String(c.id).slice(0, 8)}  ${shortWhen(c.updated_at)}`, argv: ['chat', '--continue', String(c.id)], recent: true,
  }));
  add('chats', 'Chats', 'Talk with Teknik. Answers stream as they come; Hands-on chats ask before acting on this computer.', [
    { label: 'New chat', argv: ['chat'] },
    { label: 'New Hands-on chat', hint: 'Teknik can work on this computer, with your OK', argv: ['chat', '--hands-on'] },
    { label: 'Continue the last chat', argv: ['chat', '--last'] },
    { label: 'Ask one question', argv: ['ask'], ask: [q('Ask Teknik', { placeholder: 'your question' })] },
    { label: 'Ask about a file', argv: ['ask', '-f'], ask: [q('Which file?', { placeholder: 'path to a text file or picture' }), q('Your question')] },
    { label: 'All chats', argv: ['chats'] },
    { label: 'Search chats', argv: ['chats', 'search'], ask: [q('Search chats', { placeholder: 'words to find' })] },
    { label: 'Open a chat in the desktop app or browser', argv: ['open'], ask: [q('Which chat?', { placeholder: 'id or the start of one' })], core: true },
    { label: 'Hands-on on a chosen computer', hint: 'one of the computers joined to your Core', argv: ['chat', '--computer'], ask: [q('Which computer?', { placeholder: 'name, as teknik computers lists it' })], core: true },
    { label: 'New chat, shared with the app', hint: 'watch it and send messages from your phone', argv: ['chat', '--share'], core: true },
    { label: 'Shared sessions', hint: 'teknik code --share and teknik chat --share', argv: ['live'], core: true },
    { label: 'Watch a shared session here', hint: 'Ctrl+C stops watching', argv: ['live', 'watch'], ask: [q('Which session?', { placeholder: 'id or the start of one' })], core: true },
    { label: 'Send a message to a shared session', argv: ['live', 'send'], ask: [q('Which session?', { placeholder: 'id' }), q('Message')], core: true },
    { label: 'Stop sharing a session', argv: ['live', 'stop'], ask: [q('Which session?', { placeholder: 'id' })], core: true },
    ...(recent.length ? [{ heading: true, label: 'Recent' }, ...recent] : []),
  ]);

  const codeDesc = has('code')
    ? 'OpenCode with Teknik: your history, memory and tools in the coding agent.'
    : 'OpenCode with Teknik. `teknik code` is not in this version of teknik yet; `teknik-code` still opens it. Code view settings are here.';
  add('code', 'Code', codeDesc, [
    { label: 'Open this folder in Code', argv: ['code'], pause: false },
    { label: 'Open another folder', argv: ['code'], ask: [q('Which folder?', { placeholder: 'path' })], pause: false },
    { label: 'Continue a Code session', argv: ['code', '--continue'], ask: [q('Which session?', { placeholder: 'id' })], pause: false },
    { label: 'Review the changes here', argv: ['code', '--review'] },
    { label: 'Code here, shared with the app', hint: 'watch and steer it from your phone', argv: ['code', '--share'], pause: false, core: true },
    { label: 'Write a commit message', hint: 'from the staged changes', argv: ['commit'] },
    { label: 'Code settings', hint: 'the OpenCode version teknik code uses', argv: ['settings', 'code'] },
    { label: 'Code on another computer (ssh)', hint: 'the AI key stays here', argv: ['code', '--ssh'], ask: [q('Which computer?', { placeholder: 'user@host:/path' })], pause: false },
    { label: 'Serve remote folders over ssh (run by the desktop app)', hint: 'for the Code view', argv: ['remote', '--stdio'] },
    { label: 'Install teknik on another computer (ssh)', hint: 'asks first', argv: ['remote', 'install'], ask: [q('Which computer?', { placeholder: 'user@host' })] },
  ]);

  add('crew', 'Crew', 'Your AI crew: members, the crew room, routines, the Morning brief and the task board.', [
    { label: 'Your crew', argv: ['crew'], core: true },
    { label: 'Talk in the crew room', argv: ['crew', 'talk', 'room'], core: true },
    { label: 'Talk to a member', argv: ['crew', 'talk'], ask: [q('Who?', { placeholder: 'name or id' })], core: true },
    { label: 'Task board', argv: ['crew', 'tasks'], core: true },
    { label: 'Morning brief', argv: ['crew', 'brief'], core: true },
    { label: 'Routines', argv: ['crew', 'routines'], core: true },
    { label: 'Templates and faces', argv: ['crew', 'templates'], core: true },
  ]);

  const waiting = (state.approvals || []).map((a, i) => ({
    label: `#${i + 1} ${a.tool || 'tool'}`, hint: `${a.member ? `${a.member.name}: ` : ''}${a.title || ''}`, native: 'decide', approval: a,
  }));
  add('approvals', 'Approvals', state.approvalsError
    ? state.approvalsError
    : 'What is waiting for your OK: Hands-on actions in chats and Crew tasks. Enter on one to decide.', [
    ...(waiting.length ? [{ heading: true, label: `Waiting (${waiting.length})` }, ...waiting, { heading: true, label: 'More' }] : []),
    { label: 'Check again', native: 'refresh' },
    { label: 'List them', argv: ['approvals'], core: true },
    { label: 'Watch for new ones', hint: 'asks as they come, Ctrl+C stops', argv: ['approvals', '--watch'], core: true },
  ]);

  add('projects', 'Projects', 'Chats grouped with shared instructions and files.', [
    { label: 'All projects', argv: ['projects'] },
    { label: 'New project', argv: ['projects', 'create'], ask: [q('Project name')] },
    { label: 'Show a project', argv: ['projects', 'show'], ask: [q('Which project?', { placeholder: 'name or id' })] },
    { label: 'Chat in a project', argv: ['chat', '--project'], ask: [q('Which project?', { placeholder: 'id' })] },
  ]);

  add('memory', 'Memory', 'What Teknik remembers about you, used in every chat.', [
    { label: 'What Teknik remembers', argv: ['memory'] },
    { label: 'Remember something', argv: ['memory', 'add'], ask: [q('Remember', { placeholder: 'one fact' })] },
    { label: 'Search memory', argv: ['memory', 'list'], ask: [q('Search memory', { placeholder: 'words' })] },
    { label: 'Overview', hint: 'memories, project notes and crew notes', argv: ['memory', 'overview'] },
  ]);

  add('schedules', 'Schedules', 'Have Teknik do things on its own on a timetable.', [
    { label: 'All schedules', argv: ['schedules'], core: true },
    { label: 'Add a schedule', argv: ['schedules', 'add'], core: true,
      ask: [q('Name', { flag: '--name' }), q('When (cron, UTC)', { flag: '--cron', placeholder: '0 8 * * 1-5' }), q('What should Teknik do?', { flag: '--prompt' })] },
    { label: 'Run one now', argv: ['schedules', 'run'], ask: [q('Which schedule?', { placeholder: 'name or id' })], core: true },
  ]);

  add('images', 'Images', 'Image Studio: make and edit pictures, the queue and the gallery.', [
    { label: 'Gallery', argv: ['images'], core: true },
    { label: 'Make a picture', argv: ['images', 'make'], ask: [q('Describe the picture')], core: true },
    { label: 'Edit a picture', argv: ['images', 'edit'], ask: [q('Which picture?', { placeholder: 'gallery id or a file' }), q('What to change')], core: true },
    { label: 'Image model', argv: ['images', 'info'], core: true },
  ]);

  add('voice', 'Voice and web', 'Speech to text, text to speech, web search and reading pages.', [
    { label: 'Read text aloud', argv: ['say'], ask: [q('Text to read')], core: true },
    { label: 'Turn speech into text', argv: ['listen'], ask: [q('Audio file', { placeholder: 'path' })], core: true },
    { label: 'Search the web', argv: ['search'], ask: [q('Search the web', { split: true })], core: true },
    { label: 'Read a web page', argv: ['fetch'], ask: [q('Address', { placeholder: 'https://' })], core: true },
  ]);

  add('computers', 'Computers', 'Computers joined to your Core: models, updates, logs, doctor, speed, restarts.', [
    { label: 'Your computers', argv: ['computers'], core: true },
    { label: 'One computer', argv: ['computers', 'show'], ask: [q('Which computer?')], core: true },
    { label: 'Its models', argv: ['computers', 'models'], ask: [q('Which computer?')], core: true },
    { label: 'Join a new computer', hint: 'a code to type on it', argv: ['computers', 'pair'], core: true },
    { label: 'Default computer for Hands-on', argv: ['computers', 'default'], ask: [q('Which computer? (Enter shows the current one)', { optional: true })], core: true },
    { label: 'Files on a computer', hint: 'the folders it lets you open', argv: ['computers', 'files'], ask: [q('Which computer?'), q('Which folder? (root:path, Enter lists the roots)', { optional: true, placeholder: 'workspace:' })], core: true },
    { label: 'Run a command on a computer', hint: 'asks before it runs', argv: ['computers', 'run', '--'], ask: [q('Which computer?'), q('Command')], core: true },
    { label: 'Start a coding session on a computer', hint: 'OpenCode there, steered from here or the app', argv: ['computers', 'session'], ask: [q('Which computer?'), q('Which folder? (root:path)', { placeholder: 'workspace:app' })], core: true },
  ]);

  add('computer', 'This computer', 'Teknik Core on this computer (teknik-core): models, status, health and the dashboard.', [
    { label: 'Dashboard', argv: ['core', 'ui'], pause: false },
    { label: 'Status', argv: ['core', 'status'] },
    { label: 'Models', argv: ['core', 'models'] },
    { label: 'Pick models for this computer', argv: ['core', 'models', 'setup'] },
    { label: 'Doctor', argv: ['core', 'doctor'] },
    { label: 'Logs', argv: ['core', 'logs'] },
    { label: 'Extras: voice, images, sandbox', argv: ['core', 'components'] },
    { label: 'Start with the computer', argv: ['core', 'autostart'] },
    { label: 'Join a Teknik Core', argv: ['core', 'pair'] },
    { label: 'Settings and remote access', argv: ['core', 'settings'] },
    { label: 'Folders the app may open', hint: 'only set here, on this computer', argv: ['core', 'settings', 'folders'] },
    { label: 'Update', argv: ['core', 'update'] },
    { label: 'Run a Core here', hint: 'needs a teknik-core that has serve', argv: ['core', 'serve'] },
  ]);

  add('connect', 'Tools, connectors', 'Email and calendar connections, MCP servers, plugins and quick prompts.', [
    { label: 'Connectors', argv: ['connectors'], core: true },
    { label: 'Connector presets', argv: ['connectors', 'presets'], core: true },
    { label: 'Tools', argv: ['tools'], core: true },
    { label: 'MCP servers', argv: ['tools', 'mcp'], core: true },
    { label: 'Plugins', argv: ['tools', 'plugins'], core: true },
    { label: 'Quick prompts', argv: ['tools', 'prompts'], core: true },
  ]);

  add('settings', 'Settings', 'Settings, AI providers, keys, security and this terminal.', [
    { label: 'Settings', argv: ['settings'] },
    { label: 'Instructions', argv: ['settings', 'instructions'] },
    { label: 'Edit the instructions', argv: ['settings', 'instructions', '--edit'] },
    { label: 'Permissions', argv: ['settings', 'permissions'], core: true },
    { label: 'Mode for new chats and projects', hint: 'ask, edits, auto, plan or bypass', argv: ['settings', 'permissions', 'mode'], ask: [q('Which mode?', { placeholder: 'ask, edits, auto, plan or bypass' })], core: true },
    { label: 'AI providers', argv: ['providers'], core: true },
    { label: 'API keys and device links', argv: ['keys'], core: true },
    { label: 'Security', argv: ['security'], core: true },
    { label: 'Activity', argv: ['activity'], core: true },
    { label: 'Storage', argv: ['activity', 'storage'], core: true },
    { label: 'This terminal', argv: ['settings', 'terminal'] },
    { heading: true, label: 'Account' },
    { label: 'Status', argv: ['status'] },
    { label: 'Who am I', argv: ['whoami'] },
    { label: 'Set up', hint: 'a Teknik Core or your own AI', argv: ['setup'] },
    { label: 'Sign in to a Teknik Core', argv: ['login'] },
    { label: 'Profiles', argv: ['use'] },
    { label: 'Switch profile', argv: ['use'], ask: [q('Which profile?')] },
    { label: 'Sign out', argv: ['logout'] },
    { label: 'Check for an update', argv: ['update', '--check'] },
    { label: 'Update teknik', argv: ['update'] },
    { label: 'Shell completion', argv: ['completion'], ask: [q('Which shell?', { placeholder: 'bash, zsh, fish or pwsh' })] },
  ]);

  add('sync', 'Sync and backup', 'Own-AI sync (Teknik Cloud, WebDAV, a file) and Teknik Core backups.', [
    { label: 'Sync status', argv: ['sync', 'status'] },
    { label: 'Sync now', argv: ['sync', 'now'] },
    { label: 'Push own-AI chats into a Core', argv: ['sync', 'core'] },
    { label: 'Core backups', argv: ['backup'], core: true },
    { label: 'Back up the Core now', argv: ['backup', 'now'], core: true },
    { label: 'Export everything to a file', argv: ['export', '--out'], ask: [q('File to write', { placeholder: 'teknik-export.json' })] },
    { label: 'Import a file', argv: ['import'], ask: [q('File to read')] },
  ]);

  add('server', 'Server', 'The Teknik Core admin tool, where your Core runs (a checkout or Docker).', [
    { label: 'Admin tool help', argv: ['server', 'help'] },
    { label: 'Run an admin command', argv: ['server'], ask: [q('Admin command', { placeholder: 'for example: users', split: true })] },
  ]);
  return S;
}

// Every command line the home can run without typing (argv prefixes), for the parity test.
function reachable(commands) {
  return sectionList(commands, {}).flatMap((s) => s.items.filter((it) => it.argv).map((it) => ({ section: s.id, label: it.label, argv: it.argv })));
}

// ---------------------------------------------------------------- helpers
function shortWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts); if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Words of a command line, with "double" and 'single' quotes.
function splitWords(s) {
  const out = []; let cur = ''; let quote = null; let any = false;
  for (const ch of String(s)) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

function sink() { const s = { text: '', isTTY: false, write(c) { s.text += c; return true; } }; return s; }

// Can plain `teknik` open the home here? A terminal on stdout and /dev/tty, and not turned off.
function canHome(io = {}, env = process.env) {
  if (env.TEKNIK_NO_TUI === '1' || env.TERM === 'dumb') return false;
  const out = io.stdout || process.stdout;
  if (!out.isTTY) return false;
  try { return loadTui().canTui(); } catch { return false; }
}

// ---------------------------------------------------------------- the screen
async function run({ commands, env = process.env, stdout = process.stdout, stderr = process.stderr, term: given } = {}) {
  const tui = loadTui();
  const router = require('./router');
  const { Config } = require('./config');
  const term = given || tui.Term.open();
  const S = term.style;
  const state = { chats: [], approvals: [], approvalsError: null, profile: null, profileError: null, cmd: null };

  // Ctrl+C while a command runs stops that command; the home itself reads Ctrl+C as a key.
  process.removeAllListeners('SIGINT');
  process.on('SIGINT', () => { if (state.cmd) state.cmd.abort(); });

  const capture = async (argv) => {
    const out = sink(); const err = sink();
    const code = await router.main([...argv, '--json'], { env, stdout: out, stderr: err, interactive: false, stdin: Readable.from([]), commands, home: false });
    let json = null; try { json = JSON.parse(out.text); } catch { /* not json */ }
    return { code, json };
  };

  const readProfile = () => {
    try { state.profile = new Config(env).active(); state.profileError = null; } catch (e) { state.profile = null; state.profileError = e.message; }
  };

  const lists = new Map();
  const model = (sec) => {
    let m = lists.get(sec.id);
    if (!m) { m = new tui.ListModel(sec.items); lists.set(sec.id, m); } else m.setItems(sec.items);
    return m;
  };
  // One array for the whole run: appFrame keeps the one it is given, so it is refilled in place.
  const sections = [];
  const rebuild = () => {
    const next = sectionList(commands, state);
    const n = state.approvals.length;
    for (const s of next) if (s.id === 'approvals' && n) s.title = `Approvals ${n}`;
    sections.splice(0, sections.length, ...next);
  };

  let refreshing = null;
  const refresh = () => {
    if (refreshing) return refreshing;
    readProfile();
    const p = state.profile;
    refreshing = (async () => {
      const jobs = [];
      if (p) {
        jobs.push(capture(['chats', '--limit', '6']).then((r) => { state.chats = r.code === 0 && r.json && Array.isArray(r.json.data) ? r.json.data : []; }));
        if (p.kind === 'core') {
          jobs.push(capture(['approvals']).then((r) => {
            if (r.code === 0 && r.json && Array.isArray(r.json.data)) { state.approvals = r.json.data; state.approvalsError = null; } else {
              state.approvals = []; state.approvalsError = `Could not check approvals: ${(r.json && r.json.error && r.json.error.message) || 'no answer'}`;
            }
          }));
        } else { state.approvals = []; state.approvalsError = 'Approvals come from a Teknik Core. Own-AI chats do not use any.'; }
      } else { state.chats = []; state.approvals = []; state.approvalsError = null; }
      await Promise.all(jobs);
    })().catch(() => {}).finally(() => { refreshing = null; rebuild(); term.render(); });
    return refreshing;
  };

  const profileLine = () => {
    const p = state.profile;
    if (state.profileError) return S.bad(state.profileError);
    if (!p) return S.warn('Not set up yet: Settings > Set up');
    const who = p.kind === 'core' ? `Teknik Core at ${p.core}` : `your own AI${p.provider && p.provider.model ? ` (${p.provider.model})` : ''}`;
    const n = state.approvals.length;
    return `${S.muted(p.name ? `${p.name}:` : 'profile:')} ${who}${n ? `   ${S.warn(`${n} waiting for your OK`)}` : ''}`;
  };

  // Hand the terminal to a command, then take it back.
  const runCommand = async (argv, { pause = true } = {}) => {
    term.suspend();
    stdout.write(`\n${S.accent(`$ teknik ${argv.map((a) => (/[\s"']/.test(a) || a === '' ? JSON.stringify(a) : a)).join(' ')}`)}\n\n`);
    const ctrl = new AbortController(); state.cmd = ctrl;
    let code;
    try {
      code = await router.main(argv, { env, stdout, stderr, stdin: term.input, interactive: true, signal: ctrl.signal, commands, home: false });
    } catch (e) { stderr.write(`teknik: ${e && e.message}\n`); code = 1; }
    state.cmd = null;
    if (pause) {
      stdout.write(`\n${S.muted(`${code ? `Finished with exit code ${code}. ` : ''}Press Enter to go back to Teknik.`)}`);
      await waitEnter(term.input);
    }
    term.resume();
    refresh();
    return code;
  };

  const answer = async (it) => {
    const argv = [...it.argv];
    for (const a of it.ask || []) {
      const v = await tui.input(term, { title: a.title, message: a.message, placeholder: a.placeholder, validate: a.optional ? null : (x) => (x.trim() ? null : 'Type something, or Esc to cancel.') });
      if (v === null) return null;
      if (!v.trim()) continue;
      if (a.flag) argv.push(a.flag);
      if (a.split) argv.push(...splitWords(v)); else argv.push(v.trim());
    }
    return argv;
  };

  const decide = async (a) => {
    const choices = [{ label: 'Allow once', value: 'allow' }, ...((a.decisions || []).includes('always') ? [{ label: 'Always allow', value: 'always' }] : []), { label: 'Refuse', value: 'deny' }];
    const lines = [`${a.tool || 'tool'}: ${a.title || ''}`];
    const v = await tui.select(term, { overlay: true, title: `Teknik wants to use ${a.tool || 'a tool'}`, help: lines.join(' '), items: choices, filter: false, width: 60 });
    if (!v) return;
    const r = await term.work('Sending your answer', () => capture(['approvals', v, a.id]));
    if (r.code === 0) term.toast(v === 'deny' ? `Refused ${a.tool}.` : `Allowed ${a.tool}${v === 'always' ? ' (always)' : ''}.`, 'good');
    else term.toast((r.json && r.json.error && r.json.error.message) || 'That did not work.', 'error');
    await refresh();
  };

  const activate = async (it) => {
    if (!it || it.heading || it.disabled) return;
    if (it.native === 'refresh') { await term.work('Checking', refresh); return; }
    if (it.native === 'decide') { await decide(it.approval); return; }
    const argv = await answer(it);
    if (argv) await runCommand(argv, { pause: it.pause !== false });
  };

  const runLine = async () => {
    const v = await tui.input(term, { title: 'Run a teknik command', message: 'Any command, as you would type it after `teknik`.', placeholder: 'chats search invoice' });
    if (!v || !v.trim()) return;
    const argv = splitWords(v.replace(/^\s*teknik\s+/, ''));
    await runCommand(argv);
  };

  let busy = false;
  const go = (fn) => { if (busy) return; busy = true; Promise.resolve().then(fn).catch((e) => term.toast(e.message, 'error')).finally(() => { busy = false; term.render(); }); };

  readProfile();
  rebuild();
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const quit = () => { term.stop(); resolveDone(0); };
  term.on('interrupt', () => { term.stop(); resolveDone(130); });
  if (!given) term.start();

  const frame = tui.appFrame(term, {
    brand: ' Teknik ',
    sections,
    initial: state.profile ? 'chats' : 'settings',
    status: profileLine,
    navHints: ['Up/Down sections', 'Enter open', ': run a command', 'q quit'],
    navKey: (k) => { if (k.ch === ':') { go(runLine); return true; } if (k.name === 'r' && !k.shift) { go(() => term.work('Checking', refresh)); return true; } return false; },
    onQuit: quit,
    draw(id, W, H, focused) {
      const sec = sections.find((s) => s.id === id); if (!sec) return [];
      const m = model(sec);
      const head = [S.bold(sec.title.replace(/ \d+$/, '')), ...tui.wrap(sec.desc, Math.max(20, W - 1)).map((l) => S.muted(l)), ''];
      const h = Math.max(3, H - head.length);
      const own = state.profile && state.profile.kind === 'local';
      const rows = m.window(h, (it, sel) => {
        if (it.heading) return S.bold(it.label);
        const mark = focused && sel ? S.accent('>') : ' ';
        const label = focused && sel ? S.bold(it.label) : it.label;
        const hint = it.hint ? `  ${S.muted(it.hint)}` : own && it.core ? `  ${S.muted('needs a Teknik Core')}` : '';
        return tui.cut(`${mark} ${label}${hint}`, W);
      });
      return [...head, ...rows];
    },
    hints: () => ['Up/Down move', 'Enter run', ': run a command', 'r check again'],
    keys(id, k) {
      const sec = sections.find((s) => s.id === id); if (!sec) return false;
      const m = model(sec);
      // Up from the first entry goes back to the menu; otherwise the usual list keys.
      if (k.name === 'up' && m.visible().slice(0, m.index).every((x) => x.heading)) { frame.setFocus('nav'); return true; }
      if (tui.listKeys(m, k, term.rows - 8)) return true;
      if (k.name === 'enter' || k.name === 'right') { const it = m.current(); go(() => activate(it)); return true; }
      if (k.ch === ':') { go(runLine); return true; }
      if (k.name === 'r') { go(() => term.work('Checking', refresh)); return true; }
      if (k.name === 'q') { quit(); return true; }
      return false;
    },
    onEnter(id) { const sec = sections.find((s) => s.id === id); if (sec) { const m = model(sec); m.index = 0; m.firstEnabled(); } },
  });
  refresh();
  return done;
}

// Waits for Enter (or any key that ends a line) on a terminal stream in cooked mode.
function waitEnter(input) {
  return new Promise((resolve) => {
    const on = (d) => { if (/[\r\n]/.test(String(d))) { input.removeListener('data', on); if (input.pause) input.pause(); resolve(); } };
    input.on('data', on);
    if (input.resume) input.resume();
  });
}

module.exports = { run, canHome, sectionList, reachable, splitWords, loadTui, TUI_CANDIDATES };
