// @teknik/permissions: the ONE permission-mode decision for every Teknik agent (docs/plans/permission-modes.md).
// No dependencies and no imports. Runs in browsers (the app, the Code view) and Node 18+ (Core, the `teknik`
// command, the OpenCode plugin).
//
// Keep this file the single source. The copy in app/js/permissions.js is synced by bin/sync-providers.sh and
// checked by test/permissions.test.js.
//
//   decide(mode, call, ctx) -> 'allow' | 'ask' | 'deny'
//   explain(mode, call, ctx) -> {decision, category, action, reason}
//
// call: {tool, args} (a tool name and its arguments), or {category, action, ...} when the caller already knows.
// ctx (all optional):
//   root           the project or workspace folder (absolute). Relative paths resolve against cwd, then root.
//   cwd            where a command runs (default root)
//   home           the home folder, to expand ~
//   alwaysAllowed  true when the owner said "Always allow here" for this tool (core/settings.js auto_approve)
//   needsApproval  for tools this module does not know (MCP, plugins, Crew): what the tool itself says
//   readOnly       for tools this module does not know: true when the tool only reads
//   sensitive      'password' | 'card' | 'payment' when the caller knows a browser step is one (always asks)
//   source         'opencode' when call.tool is an OpenCode permission action (edit, shell, webfetch, ...)
//
// The model's own words never decide anything: only the tool name, its arguments and these facts do.

export const VERSION = '1.0.0';

export const MODES = ['ask', 'edits', 'auto', 'plan', 'bypass'];
export const DEFAULT_MODE = 'auto';
// Shift+Tab order. Bypass is last and only joins the cycle once the owner has accepted its warning.
export const CYCLE = ['ask', 'edits', 'auto', 'plan', 'bypass'];
export const MODE_INFO = {
  ask: { label: 'Ask', description: 'Asks before it edits files or runs commands' },
  edits: { label: 'Accept edits', description: 'Edits project files without asking, asks before commands' },
  auto: { label: 'Auto', description: 'Does safe steps on its own, asks before risky ones' },
  plan: { label: 'Plan', description: 'Reads and plans, changes nothing until you approve' },
  bypass: { label: 'Bypass', description: 'Never asks, except for passwords, cards and payments' },
};
export const BYPASS_WARNING = 'In Bypass the AI runs every command and changes any file without asking, including deleting files and sending things over the internet. It still asks before it types a password or card number or pays for something. Use it only in a project you can restore.';
export const PLAN_PROMPT = 'You are in Plan mode. Explore with read-only tools (read files, list folders, search, run commands that only read) and then present a short, numbered plan of the changes you would make. Do not change files, run commands that change things or send anything: those steps are blocked until the owner approves the plan.';
export const PLAN_DENIED = 'Plan mode: this step changes things, so it was not run. Finish exploring with read-only tools and present your plan; the owner approves it before anything changes.';

const ALIASES = {
  ask: 'ask', manual: 'ask', default: 'ask', normal: 'ask',
  edits: 'edits', 'accept-edits': 'edits', accept_edits: 'edits', acceptedits: 'edits', accept: 'edits', 'accept edits': 'edits',
  auto: 'auto', plan: 'plan',
  bypass: 'bypass', bypasspermissions: 'bypass', 'bypass-permissions': 'bypass', yolo: 'bypass',
};
// A mode id from what a person or a stored value says, or null.
export function normalizeMode(m) {
  if (typeof m !== 'string') return null;
  return ALIASES[m.trim().toLowerCase()] || null;
}
// The mode after `m` for Shift+Tab. bypass: false leaves Bypass out of the cycle.
export function nextMode(m, { bypass = true } = {}) {
  const list = bypass ? CYCLE : CYCLE.filter((x) => x !== 'bypass');
  const i = list.indexOf(normalizeMode(m) || DEFAULT_MODE);
  return list[(i + 1) % list.length];
}
// Which mode applies: a chat in a project uses the project's mode; a chat outside one uses its own; else the default.
export function resolveMode({ chat = null, project = null, inProject = false, fallback = DEFAULT_MODE } = {}) {
  const fb = normalizeMode(fallback) || DEFAULT_MODE;
  if (inProject) return normalizeMode(project) || fb;
  return normalizeMode(chat) || fb;
}

export const CATEGORIES = ['read', 'app', 'edit', 'edit-outside', 'outside', 'shell', 'network', 'browser', 'browser-sensitive', 'computer', 'tool', 'other'];

/* ---------------- paths ---------------- */

const WIN = /^[A-Za-z]:[\\/]/;
function norm(p) {
  const win = WIN.test(p);
  const s = String(p).replace(/\\/g, '/');
  const lead = win ? s.slice(0, 2).toLowerCase() : '';
  const rest = win ? s.slice(2) : s;
  const out = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; }
    out.push(win ? seg.toLowerCase() : seg);
  }
  return `${lead}/${out.join('/')}`;
}
const isAbs = (p) => p.startsWith('/') || WIN.test(p) || p.startsWith('\\\\');

// Files that hold secrets: keys, tokens, passwords. Reading or changing them always asks (Bypass aside).
const SECRET = /(^|[\\/])(\.env(\.[\w.-]+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|known_hosts|authorized_keys|credentials(\.json)?|secrets?(\.\w+)?|[\w.-]*\.(pem|key|p12|pfx|keystore|jks|kdbx|gpg|asc))$|(^|[\\/])(\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.password-store|\.config[\\/](gh|gcloud|teknik))([\\/]|$)/i;
const SAFE_EXAMPLE = /\.env\.(example|sample|template|dist)$/i;
export function isSecretPath(p) { const s = String(p || ''); return SECRET.test(s) && !SAFE_EXAMPLE.test(s); }

// {abs, inside, secret} for a path as a tool or a command names it.
export function classifyPath(p, ctx = {}) {
  let s = String(p || '').trim();
  const home = ctx.home || null;
  if (s === '~' || s.startsWith('~/')) s = home ? `${home}${s.slice(1)}` : `/~home${s.slice(1)}`;
  else if (s.startsWith('~') || s.startsWith('$HOME') || s.startsWith('${HOME}')) s = home ? s.replace(/^(\$\{?HOME\}?)/, home) : '/~home/x';
  const root = ctx.root ? norm(ctx.root) : null;
  const cwd = ctx.cwd ? (isAbs(ctx.cwd) ? norm(ctx.cwd) : norm(`${root || '/~project'}/${ctx.cwd}`)) : (root || '/~project');
  const abs = isAbs(s) ? norm(s) : norm(`${cwd}/${s}`);
  const base = root || '/~project';
  const inside = abs === base || abs.startsWith(`${base === '/' ? '' : base}/`);
  return { abs, inside, secret: isSecretPath(s) || isSecretPath(abs) };
}
const DEV_SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);

/* ---------------- shell commands ---------------- */

// Splits a command line into simple commands. Returns {parts:[{tokens, redirects, pipedFrom}], complex}.
// complex: command substitution, process substitution, subshells, here-documents or an unterminated quote.
function parseShell(cmd) {
  const s = String(cmd || '');
  const parts = [];
  let toks = []; let cur = ''; let has = false; let quoted = false; let quote = null; let complex = false; let piped = false;
  const pushTok = () => { if (has) toks.push({ t: cur, q: quoted }); cur = ''; has = false; quoted = false; };
  const endPart = (pipeNext) => {
    pushTok();
    // Redirections (unquoted only): >, >>, >|, 2>, &>, <, with the target attached or as the next word.
    const plain = []; const reds = [];
    for (let i = 0; i < toks.length; i++) {
      const { t, q } = toks[i];
      const m = q ? null : /^(\d*|&)(>>|>\||>|<)(.*)$/.exec(t);
      if (m) {
        if (m[3].startsWith('&')) continue; // 2>&1
        const target = m[3] || (toks[++i] ? toks[i].t : '');
        if (m[2] !== '<') reds.push(target);
        continue;
      }
      plain.push(t);
    }
    if (plain.length || reds.length) parts.push({ tokens: plain, redirects: reds, pipedFrom: piped });
    toks = []; piped = pipeNext;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) { quote = null; continue; }
      if (quote === '"' && c === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) { cur += s[++i]; continue; }
      if (quote === '"' && (c === '`' || (c === '$' && s[i + 1] === '('))) complex = true;
      cur += c; continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; quoted = true; continue; }
    if (c === '\\' && i + 1 < s.length) { if (s[i + 1] === '\n') { i++; continue; } cur += s[++i]; has = true; quoted = true; continue; }
    if (c === '`' || (c === '$' && s[i + 1] === '(') || ((c === '<' || c === '>') && s[i + 1] === '(')) complex = true;
    if (c === '<' && s[i + 1] === '<') complex = true; // here-document or here-string
    if (c === '#' && !has) { while (i + 1 < s.length && s[i + 1] !== '\n') i++; continue; }
    if (c === '\n' || c === ';') { endPart(false); continue; }
    if (c === '&' && s[i + 1] === '&') { i++; endPart(false); continue; }
    if (c === '|' && s[i + 1] === '|') { i++; endPart(false); continue; }
    if (c === '|' && !(cur.endsWith('>') && has)) { endPart(true); continue; }
    if (c === '&' && !(cur.endsWith('>') && has) && s[i + 1] !== '>') { endPart(false); continue; } // background
    if ((c === '(' || c === ')') && !has) { complex = true; continue; }
    if ((c === '{' || c === '}') && !has && (i + 1 >= s.length || /[\s;]/.test(s[i + 1]) || (c === '{' && s[i + 1] === '}'))) { if (c === '{' && s[i + 1] === '}') i++; continue; }
    if (/\s/.test(c)) { pushTok(); continue; }
    cur += c; has = true;
  }
  if (quote) complex = true;
  endPart(false);
  return { parts, complex };
}

const base = (t) => String(t || '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
const flagsOf = (args) => args.filter((a) => a.startsWith('-'));
const nonFlags = (args) => args.filter((a) => !a.startsWith('-'));
const hasFlag = (args, ...names) => args.some((a) => names.includes(a) || names.some((n) => n.length === 2 && /^-[A-Za-z]+$/.test(a) && a.includes(n[1])));

// Programs that only read (and print). Plan mode may run these.
const READ_ONLY = new Set(['ls', 'll', 'dir', 'cat', 'bat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'pwd', 'echo', 'printf',
  'which', 'whereis', 'type', 'file', 'stat', 'du', 'df', 'tree', 'diff', 'cmp', 'comm', 'sort', 'uniq', 'cut', 'tr', 'nl', 'column', 'jq', 'yq', 'basename',
  'dirname', 'realpath', 'readlink', 'date', 'cal', 'whoami', 'id', 'uname', 'hostname', 'true', 'false', 'test', '[', 'seq', 'sha1sum', 'sha256sum',
  'sha512sum', 'md5sum', 'shasum', 'cksum', 'b2sum', 'xxd', 'hexdump', 'od', 'strings', 'ps', 'uptime', 'free', 'nproc', 'lscpu', 'arch', 'tac', 'rev',
  'fold', 'fmt', 'expand', 'unexpand', 'paste', 'join', 'look', 'less', 'more', 'man', 'tldr', 'help', 'sleep', 'wait', 'locale', 'tty', 'groups',
  'lsb_release', 'sw_vers', 'ver', 'getconf', 'numfmt', 'expr', 'bc', 'factor', 'cd', 'pushd', 'popd', 'exit', 'clear', 'history']);
// Programs whose job is to change files; every path they are given must be inside the project.
const WRITERS = { mkdir: 'all', touch: 'all', rm: 'all', rmdir: 'all', unlink: 'all', ln: 'all', chmod: 'skip1', truncate: 'all', tee: 'all', cp: 'last', mv: 'all', install: 'last', shred: 'all' };
// Always ask (Auto): admin rights, system settings, installs, outward sends, power, disks, processes.
const RISKY = {
  sudo: 'needs admin rights', su: 'needs admin rights', doas: 'needs admin rights', pkexec: 'needs admin rights', runas: 'needs admin rights',
  systemctl: 'changes system services', service: 'changes system services', launchctl: 'changes system services', sc: 'changes system services',
  shutdown: 'turns the computer off', reboot: 'restarts the computer', halt: 'turns the computer off', poweroff: 'turns the computer off',
  mount: 'changes disks', umount: 'changes disks', fdisk: 'changes disks', parted: 'changes disks', dd: 'writes raw disk data', diskutil: 'changes disks', format: 'changes disks',
  crontab: 'changes scheduled jobs', defaults: 'changes system settings', gsettings: 'changes system settings', dconf: 'changes system settings', reg: 'changes system settings',
  regedit: 'changes system settings', setx: 'changes system settings', netsh: 'changes network settings', iptables: 'changes the firewall', ufw: 'changes the firewall',
  sysctl: 'changes system settings', modprobe: 'changes the kernel', insmod: 'changes the kernel', useradd: 'changes user accounts', usermod: 'changes user accounts',
  userdel: 'changes user accounts', passwd: 'changes a password', chpasswd: 'changes a password', visudo: 'changes admin rights', chown: 'changes who owns files',
  chattr: 'changes file attributes', kill: 'stops processes', killall: 'stops processes', pkill: 'stops processes', taskkill: 'stops processes',
  apt: 'installs system packages', 'apt-get': 'installs system packages', dpkg: 'installs system packages', yum: 'installs system packages', dnf: 'installs system packages',
  pacman: 'installs system packages', zypper: 'installs system packages', apk: 'installs system packages', brew: 'installs system packages', snap: 'installs system packages',
  flatpak: 'installs system packages', choco: 'installs system packages', winget: 'installs system packages', scoop: 'installs system packages', port: 'installs system packages',
  'nix-env': 'installs system packages', rpm: 'installs system packages',
  ssh: 'connects to another computer', scp: 'sends files to another computer', sftp: 'sends files to another computer', ftp: 'sends files to another computer',
  telnet: 'connects to another computer', nc: 'sends data over the network', ncat: 'sends data over the network', netcat: 'sends data over the network', socat: 'sends data over the network',
  mail: 'sends email', mailx: 'sends email', sendmail: 'sends email', mutt: 'sends email', msmtp: 'sends email', swaks: 'sends email',
  aws: 'changes cloud resources', gcloud: 'changes cloud resources', az: 'changes cloud resources', doctl: 'changes cloud resources', flyctl: 'deploys', vercel: 'deploys', netlify: 'deploys', heroku: 'deploys', terraform: 'changes cloud resources', pulumi: 'changes cloud resources',
  env: 'prints secrets from the environment', printenv: 'prints secrets from the environment',
  security: 'reads the keychain', gpg: 'uses secret keys', pass: 'reads saved passwords', op: 'reads saved passwords', 'secret-tool': 'reads saved passwords', keyring: 'reads saved passwords',
  mkfs: 'changes disks', wipefs: 'changes disks', format_disk: 'changes disks', eval: 'runs text as a command',
  powershell: 'runs another shell', pwsh: 'runs another shell', cmd: 'runs another shell', osascript: 'controls other apps',
};
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const INTERPRETERS = new Set(['python', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'lua']);
// Build, test and format tools: lower-risk in a project (they change build output, not your files elsewhere).
const BUILD_SUBS = {
  npm: ['test', 't', 'tst', 'run', 'run-script', 'build', 'ci', 'install', 'i', 'ls', 'list', 'outdated', 'view', 'info', 'why', 'explain', 'pack', 'start', 'version', 'help', 'config', 'doctor', 'prune', 'dedupe', 'rebuild'],
  pnpm: ['test', 'run', 'build', 'install', 'i', 'list', 'ls', 'outdated', 'why', 'lint', 'format', 'exec', 'start', 'dev', 'typecheck'],
  yarn: ['test', 'run', 'build', 'install', 'list', 'outdated', 'why', 'lint', 'format', 'start', 'dev', 'typecheck', 'workspaces', ''],
  bun: ['test', 'run', 'build', 'install', 'i', 'pm', 'outdated'],
  cargo: ['build', 'b', 'test', 't', 'check', 'c', 'fmt', 'clippy', 'doc', 'tree', 'metadata', 'bench', 'run', 'r', 'clean', 'update', 'fetch', 'version', 'search'],
  go: ['build', 'test', 'vet', 'fmt', 'list', 'version', 'env', 'run', 'mod', 'generate', 'doc', 'tool'],
  mvn: ['test', 'compile', 'package', 'verify', 'clean', 'validate', 'dependency:tree', '-q', '-B'],
  gradle: ['test', 'build', 'check', 'assemble', 'clean', 'tasks', 'dependencies', 'lint'],
  gradlew: ['test', 'build', 'check', 'assemble', 'clean', 'tasks', 'dependencies', 'lint'],
  dotnet: ['build', 'test', 'format', 'restore', 'run', 'clean', 'list', '--info', '--version'],
  swift: ['build', 'test', 'run', 'package'], zig: ['build', 'test', 'fmt', 'run'], mix: ['test', 'compile', 'format', 'deps.get'],
  composer: ['install', 'test', 'dump-autoload', 'validate', 'show'], bundle: ['install', 'exec', 'list'], poetry: ['install', 'run', 'show', 'check', 'build'],
  uv: ['run', 'sync', 'pip', 'lock', 'tree'], pip: ['list', 'show', 'freeze', 'check', 'download', 'help'], pip3: ['list', 'show', 'freeze', 'check', 'help'],
  deno: ['test', 'check', 'fmt', 'lint', 'task', 'info', 'doc', 'bench'], flutter: ['test', 'analyze', 'build', 'pub', 'doctor'], dart: ['test', 'analyze', 'format', 'pub'],
  rake: ['test', 'spec', 'build'], cmake: null, ctest: null, meson: null, ninja: null, bazel: ['build', 'test', 'query'],
};
const BUILD_TOOLS = new Set(['make', 'pytest', 'jest', 'vitest', 'mocha', 'ava', 'tap', 'tsc', 'eslint', 'prettier', 'biome', 'black', 'ruff', 'isort', 'flake8', 'pylint',
  'mypy', 'pyright', 'gofmt', 'goimports', 'golangci-lint', 'rustfmt', 'clang-format', 'shellcheck', 'shfmt', 'stylelint', 'tox', 'nox', 'rspec', 'phpunit', 'phpstan',
  'cmake', 'ctest', 'meson', 'ninja', 'webpack', 'vite', 'esbuild', 'rollup', 'turbo', 'nx', 'tsx', 'ts-node', 'playwright', 'cypress', 'hadolint', 'markdownlint']);
const MAKE_RISKY = /^(install|uninstall|deploy|publish|release|push|upload)$/i;
// git subcommands that only read.
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'blame', 'ls-files', 'ls-tree', 'describe', 'shortlog', 'reflog', 'cat-file', 'merge-base',
  'show-ref', 'grep', 'whatchanged', 'name-rev', 'count-objects', 'check-ignore', 'var', 'version', 'help', 'for-each-ref', 'rev-list', 'range-diff']);
// git subcommands that change the project only (lower-risk).
const GIT_LOCAL = new Set(['add', 'commit', 'switch', 'fetch', 'init', 'mv', 'stage', 'notes', 'apply', 'am', 'cherry-pick', 'merge', 'pull', 'worktree', 'bisect', 'format-patch', 'archive']);

function verdictOf(v, reason, readOnly = false) { return { verdict: v, reason, readOnly }; }

function classifyGit(args, ctx) {
  let i = 0;
  // git -C <dir>, -c k=v, --no-pager ...
  const rest = args.slice();
  while (i < rest.length && rest[i].startsWith('-')) {
    if (rest[i] === '-C') { const p = classifyPath(rest[i + 1] || '', ctx); if (!p.inside) return verdictOf('risky', 'works outside the project'); i += 2; continue; }
    if (rest[i] === '-c') { i += 2; continue; }
    i++;
  }
  const sub = rest[i] || '';
  const a = rest.slice(i + 1);
  if (!sub) return verdictOf('safe', 'git help', true);
  if (sub === 'push') return verdictOf('risky', 'git push sends your code to another computer');
  if (GIT_READ.has(sub)) return verdictOf('safe', `git ${sub} only reads`, true);
  if (sub === 'branch') {
    if (hasFlag(a, '-D', '-d', '--delete', '-M', '-m', '--move', '-f', '--force')) return verdictOf('risky', 'deletes or renames a branch');
    return verdictOf('safe', 'git branch', !nonFlags(a).length);
  }
  if (sub === 'tag') return nonFlags(a).length && !hasFlag(a, '-l', '--list') ? verdictOf('safe', 'adds a tag') : verdictOf('safe', 'lists tags', true);
  if (sub === 'remote') return !a.length || hasFlag(a, '-v') || a[0] === 'show' || a[0] === 'get-url' ? verdictOf('safe', 'lists remotes', true) : verdictOf('risky', 'changes where git sends code');
  if (sub === 'stash') return !a.length || a[0] === 'push' || a[0] === 'save' ? verdictOf('safe', 'git stash') : a[0] === 'list' || a[0] === 'show' ? verdictOf('safe', 'lists stashes', true) : a[0] === 'drop' || a[0] === 'clear' ? verdictOf('risky', 'throws away saved changes') : verdictOf('safe', 'git stash');
  if (sub === 'config') return hasFlag(a, '--get', '--list', '-l', '--get-all', '--get-regexp') ? verdictOf('safe', 'reads git settings', true) : verdictOf('risky', 'changes git settings');
  if (sub === 'checkout') {
    if (hasFlag(a, '-b', '-B')) return verdictOf('safe', 'makes a branch');
    if (a.includes('--') || a.includes('.') || hasFlag(a, '-f', '--force')) return verdictOf('risky', 'throws away changes');
    return verdictOf('safe', 'switches branch');
  }
  if (sub === 'restore') return hasFlag(a, '--staged', '-S') && !hasFlag(a, '--worktree', '-W') ? verdictOf('safe', 'unstages') : verdictOf('risky', 'throws away changes');
  if (sub === 'reset') return hasFlag(a, '--hard', '--merge', '--keep') ? verdictOf('risky', 'git reset --hard throws away changes') : verdictOf('safe', 'git reset');
  if (sub === 'clean') return hasFlag(a, '-n', '--dry-run') ? verdictOf('safe', 'lists files git would remove', true) : verdictOf('risky', 'git clean deletes files');
  if (sub === 'commit' || sub === 'add') return verdictOf('safe', `git ${sub}`);
  if (sub === 'rebase' || sub === 'filter-branch' || sub === 'filter-repo' || sub === 'gc' || sub === 'prune' || sub === 'update-ref' || sub === 'replace') return verdictOf('risky', `git ${sub} rewrites history`);
  if (sub === 'clone') { const dest = nonFlags(a)[1]; return dest && !classifyPath(dest, ctx).inside ? verdictOf('risky', 'writes outside the project') : verdictOf('safe', 'git clone'); }
  if (sub === 'submodule') return a[0] === 'status' || !a.length ? verdictOf('safe', 'lists submodules', true) : verdictOf('safe', 'git submodule');
  if (GIT_LOCAL.has(sub)) return verdictOf('safe', `git ${sub}`);
  if (sub === 'send-email' || sub === 'request-pull' || sub === 'daemon' || sub === 'credential' || sub === 'credential-store') return verdictOf('risky', `git ${sub}`);
  return verdictOf('unknown', `git ${sub}`);
}

function classifyCurl(prog, args, ctx) {
  const sends = prog === 'curl'
    ? args.some((a, i) => /^(-d|--data.*|-F|--form.*|-T|--upload-file|--json)$/.test(a) || /^-[a-zA-Z]*[dFT]$/.test(a) || ((a === '-X' || a === '--request') && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] || '')) || /^-X(POST|PUT|PATCH|DELETE)$/i.test(a))
    : args.some((a) => /^--(post-data|post-file|body-data|body-file|method)/.test(a));
  if (sends) return verdictOf('risky', `${prog} sends data to the internet`);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-o' || a === '--output' || a === '-O' && prog === 'wget' || a === '-P' || a === '--directory-prefix') {
      const p = args[i + 1];
      if (p && p !== '-' && !classifyPath(p, ctx).inside && !DEV_SINKS.has(classifyPath(p, ctx).abs)) return verdictOf('risky', 'saves a download outside the project');
    }
  }
  const writes = args.some((a) => a === '-o' || a === '--output' || a === '-O' || a === '--remote-name') || prog === 'wget';
  return verdictOf('safe', `${prog} downloads a page`, !writes);
}

// One simple command: {verdict, reason, readOnly}.
function classifySimple(tokens, ctx, depth) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
    if (/^(PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w+|NODE_OPTIONS|PYTHONPATH|BASH_ENV|ENV|PROMPT_COMMAND)=/.test(tokens[i])) return verdictOf('risky', 'changes how programs load');
    i++;
  }
  let words = tokens.slice(i);
  // Wrappers that run the rest: time, nice, nohup, command, timeout N, env VAR=x ...
  for (;;) {
    const w = base(words[0]);
    if (['time', 'nice', 'nohup', 'command', 'builtin', 'stdbuf', 'ionice', 'timeout', 'env'].includes(w) && words.length > 1) {
      if (w === 'env' && words.slice(1).every((x) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(x) || x.startsWith('-'))) break; // env alone prints secrets
      let k = 1;
      while (k < words.length && (words[k].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(words[k]) || (w === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k])))) k++;
      words = words.slice(k);
      continue;
    }
    break;
  }
  if (!words.length) return verdictOf('safe', 'nothing to run', true);
  const prog = base(words[0]);
  const args = words.slice(1);
  if (args.some((a) => isSecretPath(a))) return verdictOf('risky', 'touches a file that may hold secrets');
  if (prog === 'set' || prog === 'export' || prog === 'declare' || prog === 'typeset') {
    // `set -e`, `export FOO=1`: this shell only. Alone (or -p, -x) they print the environment, secrets included.
    if (!args.length || args.every((a) => a === '-p' || a === '-x')) return verdictOf('risky', 'prints secrets from the environment');
    return verdictOf('safe', `${prog} changes this shell only`, true);
  }
  if (prog === 'source' || prog === '.') return verdictOf('unknown', 'runs a script in this shell');
  if (prog === 'exec') return args.length ? classifySimple(args, ctx, depth + 1) : verdictOf('safe', 'exec', true);
  if (RISKY[prog]) return verdictOf('risky', RISKY[prog]);
  if (/^mkfs\./.test(prog)) return verdictOf('risky', 'changes disks');
  if (prog === 'xargs') {
    // xargs' own options come first (-0, -n 1, -I {}); the command and its flags follow.
    let k = 0;
    while (k < args.length && args[k].startsWith('-')) k += /^-[nILPsdE]$/.test(args[k]) ? 2 : 1;
    const inner = args.slice(k);
    return inner.length ? classifySimple(inner, ctx, depth + 1) : verdictOf('safe', 'xargs echo', true);
  }
  if (SHELLS.has(prog)) {
    const c = args.indexOf('-c');
    if (c >= 0 && args[c + 1] !== undefined && depth < 3) return classifyCommand(args[c + 1], ctx, depth + 1);
    return verdictOf('unknown', 'runs a script');
  }
  if (prog === 'git') return classifyGit(args, ctx);
  if (prog === 'curl' || prog === 'wget') return classifyCurl(prog, args, ctx);
  if (prog === 'find') {
    if (hasFlag(args, '-delete') || args.some((a) => a === '-delete')) return verdictOf('risky', 'find -delete deletes files');
    const x = args.findIndex((a) => ['-exec', '-execdir', '-ok', '-okdir'].includes(a));
    if (x >= 0) {
      let end = args.findIndex((a, k) => k > x && (a === ';' || a === '+'));
      if (end < 0) end = args.length;
      const inner = args.slice(x + 1, end).filter((a) => a !== '{}');
      const from = nonFlags(args.slice(0, x))[0] || '.';
      if (!classifyPath(from, ctx).inside && inner.length && (WRITERS[base(inner[0])] || base(inner[0]) === 'sed')) return verdictOf('risky', 'changes files outside the project');
      return depth < 3 ? classifySimple(inner, ctx, depth + 1) : verdictOf('unknown', 'find -exec');
    }
    if (args.some((a) => /^-f(print|ls)/.test(a))) return verdictOf('unknown', 'find writes a file');
    const start = nonFlags(args)[0];
    if (start && classifyPath(start, ctx).secret) return verdictOf('risky', 'touches a file that may hold secrets');
    return verdictOf('safe', 'find only lists', true);
  }
  if (prog === 'sed' || prog === 'perl' && hasFlag(args, '-i', '-pi')) {
    if (args.some((a) => /^-i|^--in-place/.test(a) || /^-[a-zA-Z]*i/.test(a) && prog === 'perl')) {
      const files = nonFlags(args).slice(1);
      if (files.some((f) => !classifyPath(f, ctx).inside)) return verdictOf('risky', 'changes files outside the project');
      return verdictOf('safe', 'edits files in the project');
    }
    if (prog === 'sed') return args.some((a) => /(^|;)\s*[wWe]\s|\/w\s/.test(a)) ? verdictOf('unknown', 'sed writes a file') : verdictOf('safe', 'sed prints', true);
  }
  if (prog === 'awk' || prog === 'gawk' || prog === 'mawk') return args.some((a) => /system\s*\(|\|\s*"|print[^;]*>\s*"/.test(a)) ? verdictOf('unknown', 'awk runs commands or writes files') : verdictOf('safe', 'awk prints', true);
  if (READ_ONLY.has(prog)) {
    if (prog === 'cd' || prog === 'pushd') return verdictOf('safe', 'changes folder', true);
    return verdictOf('safe', `${prog} only reads`, true);
  }
  if (WRITERS[prog]) {
    if (prog === 'rm' && (hasFlag(args, '-r', '-R') || args.includes('--recursive'))) return verdictOf('risky', 'rm -r deletes whole folders');
    const paths = nonFlags(args);
    const targets = WRITERS[prog] === 'last' ? paths.slice(-1) : WRITERS[prog] === 'skip1' ? paths.slice(1) : paths;
    if (!targets.length) return verdictOf('safe', prog);
    const out = targets.find((p) => !classifyPath(p, ctx).inside);
    if (out) return verdictOf('risky', prog === 'rm' || prog === 'mv' || prog === 'shred' || prog === 'unlink' || prog === 'rmdir' ? 'deletes or moves files outside the project' : 'changes files outside the project');
    return verdictOf('safe', 'changes files in the project');
  }
  if (prog === 'make' || prog === 'gmake') return nonFlags(args).some((t) => MAKE_RISKY.test(t)) ? verdictOf('risky', 'make install or deploy') : verdictOf('safe', 'make builds the project');
  if (prog === 'npm' || prog === 'pnpm' || prog === 'yarn' || prog === 'bun') {
    if (hasFlag(args, '-g') || args.includes('--global') || args[0] === 'global' || args.includes('--location=global')) return verdictOf('risky', 'installs packages for the whole computer');
    if (['publish', 'unpublish', 'deprecate', 'owner', 'access', 'adduser', 'login', 'logout', 'token', 'dist-tag', 'team'].includes(args[0])) return verdictOf('risky', `${prog} ${args[0]} changes the package registry`);
    if (prog === 'npm' && args[0] === 'audit') return hasFlag(args, 'fix') || args.includes('fix') ? verdictOf('safe', 'npm audit fix') : verdictOf('safe', 'npm audit', true);
    if (prog === 'npm' && (args[0] === 'exec' || args[0] === 'x')) return verdictOf('unknown', 'runs a package');
    if (prog === 'npm' && args[0] === 'config' && args[1] !== 'get' && args[1] !== 'list' && args[1] !== 'ls') return verdictOf('risky', 'changes npm settings');
    const sub = args[0] || '';
    if (prog === 'yarn' && sub && !BUILD_SUBS.yarn.includes(sub)) return verdictOf('safe', `yarn ${sub} runs a project script`);
    return (BUILD_SUBS[prog] || []).includes(sub) || (prog !== 'npm' && !sub) ? verdictOf('safe', `${prog} ${sub}`.trim(), ['ls', 'list', 'outdated', 'view', 'info', 'why', 'explain'].includes(sub)) : verdictOf('unknown', `${prog} ${sub}`.trim());
  }
  if (prog === 'pip' || prog === 'pip3') {
    if (args[0] === 'install' || args[0] === 'uninstall') return verdictOf('risky', 'installs Python packages');
    return BUILD_SUBS.pip.includes(args[0]) ? verdictOf('safe', `pip ${args[0]}`, true) : verdictOf('unknown', 'pip');
  }
  if (prog === 'cargo' && (args[0] === 'install' || args[0] === 'publish' || args[0] === 'login' || args[0] === 'yank' || args[0] === 'owner')) return verdictOf('risky', args[0] === 'install' ? 'installs a program for the whole computer' : 'changes the package registry');
  if (prog === 'go' && args[0] === 'install') return verdictOf('risky', 'installs a program for the whole computer');
  if (prog === 'gem' && args[0] === 'install') return verdictOf('risky', 'installs packages for the whole computer');
  if (prog === 'docker' || prog === 'podman') {
    const sub = args.find((a) => !a.startsWith('-')) || '';
    if (['ps', 'images', 'logs', 'inspect', 'version', 'info', 'stats', 'top', 'port', 'diff', 'history', 'search'].includes(sub)) return verdictOf('safe', `${prog} ${sub} only reads`, true);
    if (['push', 'login', 'rm', 'rmi', 'prune', 'system', 'volume', 'network', 'kill', 'stop'].includes(sub)) return verdictOf('risky', `${prog} ${sub}`);
    return verdictOf('unknown', `${prog} ${sub}`);
  }
  if (prog === 'gh' || prog === 'glab') {
    const [a0, a1] = args;
    if (['view', 'list', 'status', 'diff', 'checks'].includes(a1) || a0 === 'status' || a0 === 'search' || a0 === 'browse') return verdictOf('safe', `${prog} only reads`, true);
    return verdictOf('risky', `${prog} ${a0 || ''} ${a1 || ''} changes things on GitHub`.replace(/\s+/g, ' '));
  }
  if (prog === 'kubectl' || prog === 'helm') return ['get', 'describe', 'logs', 'version', 'list', 'status', 'top', 'explain'].includes(args[0]) ? verdictOf('safe', `${prog} only reads`, true) : verdictOf('risky', `${prog} ${args[0] || ''} changes a cluster`.trim());
  if (BUILD_SUBS[prog] !== undefined || BUILD_TOOLS.has(prog) || prog === 'gradlew' || words[0] === './gradlew' || words[0] === './mvnw') {
    const subs = BUILD_SUBS[prog];
    const sub = nonFlags(args)[0] || '';
    if (Array.isArray(subs) && sub && !subs.includes(sub)) return verdictOf('unknown', `${prog} ${sub}`);
    if (prog === 'go' && sub === 'env' && args.includes('-w')) return verdictOf('risky', 'changes Go settings');
    return verdictOf('safe', `${prog} ${sub}`.trim() + ' builds, tests or formats the project');
  }
  if (INTERPRETERS.has(prog)) {
    if (!args.length) return verdictOf('unknown', `runs ${prog}`);
    if (args.length === 1 && /^(-v|-V|--version|-h|--help)$/.test(args[0])) return verdictOf('safe', `${prog} version`, true);
    if ((prog === 'python' || prog === 'python3') && args[0] === '-m') {
      const mod = args[1] || '';
      if (['pytest', 'unittest', 'py_compile', 'compileall', 'mypy', 'black', 'ruff', 'flake8', 'pylint', 'isort', 'doctest', 'tox', 'build'].includes(mod)) return verdictOf('safe', `python -m ${mod}`);
      if (mod === 'pip') return classifySimple(['pip', ...args.slice(2)], ctx, depth + 1);
      if (mod === 'json.tool') return verdictOf('safe', 'formats JSON', true);
      if (mod === 'venv' || mod === 'virtualenv') return nonFlags(args.slice(2)).every((p) => classifyPath(p, ctx).inside) ? verdictOf('safe', 'makes a virtual environment') : verdictOf('risky', 'writes outside the project');
      if (mod === 'http.server') return verdictOf('unknown', 'starts a web server');
    }
    if (prog === 'node' && (args[0] === '--test' || args[0] === '--check' || args[0] === '-c')) return verdictOf('safe', 'node runs the tests');
    return verdictOf('unknown', `runs ${prog} code`);
  }
  return verdictOf('unknown', `${prog} is not on the list of known safe commands`);
}

// classifyCommand(command, ctx) -> {verdict: 'safe' | 'risky' | 'unknown', reason, readOnly}
// safe: lower-risk in the project (reading, listing, searching, tests, builds, formatters, git status/diff/log,
// changes to files inside the project). risky: admin rights, deleting outside the project, rm -r, git push,
// installs for the whole computer, sending data out, system settings, secrets. unknown: anything else.
export function classifyCommand(command, ctx = {}, depth = 0) {
  const text = String(command || '').trim();
  if (!text) return verdictOf('safe', 'empty command', true);
  const { parts, complex } = parseShell(text);
  let cwd = ctx.cwd || ctx.root || null;
  let worst = verdictOf('safe', 'nothing to run', true);
  let first = true;
  const rank = { safe: 0, unknown: 1, risky: 2 };
  const take = (v) => {
    if (first || rank[v.verdict] > rank[worst.verdict]) worst = { ...v, readOnly: (first || worst.readOnly) && v.readOnly };
    else worst = { ...worst, readOnly: worst.readOnly && v.readOnly };
    first = false;
  };
  for (const part of parts) {
    const pctx = { ...ctx, cwd };
    const words = part.tokens;
    for (const r of part.redirects) {
      const p = classifyPath(r, pctx);
      if (DEV_SINKS.has(p.abs) || /^\/dev\/fd\//.test(p.abs)) continue;
      if (p.secret) take(verdictOf('risky', 'writes a file that may hold secrets'));
      else if (!p.inside) take(verdictOf('risky', 'writes a file outside the project'));
      else take(verdictOf('safe', 'writes a file in the project', false));
    }
    if (!words.length) continue;
    // Piping into a shell or an interpreter runs whatever came down the pipe.
    if (part.pipedFrom && (SHELLS.has(base(words[0])) || (INTERPRETERS.has(base(words[0])) && nonFlags(words.slice(1)).length === 0) || (base(words[0]) === 'sudo'))) {
      take(verdictOf('risky', 'runs downloaded or generated code'));
      continue;
    }
    const v = classifySimple(words, pctx, depth);
    take(v);
    if (base(words[0]) === 'cd' || base(words[0]) === 'pushd') {
      const to = words[1];
      if (to && to !== '-') cwd = classifyPath(to, pctx).abs;
      else if (!to) cwd = ctx.home || '/~home';
    }
  }
  if (complex && worst.verdict === 'safe') worst = verdictOf('unknown', 'uses command substitution, which the rules cannot check');
  return worst;
}

/* ---------------- browser: passwords, cards, payments ---------------- */

const luhn = (digits) => {
  let sum = 0; let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) { let d = digits.charCodeAt(i) - 48; if (dbl) { d *= 2; if (d > 9) d -= 9; } sum += d; dbl = !dbl; }
  return sum % 10 === 0;
};
export function looksLikeCardNumber(text) {
  const d = String(text || '').replace(/[\s-]/g, '');
  return /^\d{13,19}$/.test(d) && luhn(d);
}
// 'password' | 'card' | 'payment' | null for one browser step: the field it types into and what it types, or the
// button it presses. Fields: {type, autocomplete, name, id, label, placeholder}; text: what is typed; button text.
export function sensitiveStep({ field = {}, text = '', button = '', url = '', action = '' } = {}) {
  const f = field || {};
  const desc = [f.name, f.id, f.label, f.placeholder, f.ariaLabel].filter(Boolean).join(' ').toLowerCase();
  const ac = String(f.autocomplete || '').toLowerCase();
  if (String(f.type || '').toLowerCase() === 'password' || /current-password|new-password|one-time-code/.test(ac) || /pass(word|code|phrase)|\bpin\b|\botp\b|2fa|security code/.test(desc)) return 'password';
  if (/^cc-|cc-number|cc-csc|cc-exp/.test(ac) || /card.?(number|no)|\bcvc\b|\bcvv\b|\bcsc\b|expir/.test(desc) || looksLikeCardNumber(text)) return 'card';
  const b = `${button} ${action}`.toLowerCase();
  if (/\b(pay|buy|purchase|place (your )?order|checkout|check out|subscribe|confirm (payment|order)|donate|send money|transfer)\b/.test(b)) return 'payment';
  if (/\/(checkout|payment|pay)(\/|$|\?)/i.test(String(url || '')) && /submit|confirm|continue|complete/.test(b)) return 'payment';
  return null;
}

/* ---------------- tools -> categories ---------------- */

const CORE_TOOLS = {
  web_search: 'read', fetch_url: 'read', recall: 'read', pc_read_file: 'read', pc_list_dir: 'read',
  remember: 'app', generate_image: 'app', edit_image: 'app',
  pc_write_file: 'edit', pc_shell: 'shell',
};
// OpenCode 2.6 permission actions (the Code view and `teknik code`).
const OPENCODE = {
  read: 'read', glob: 'read', grep: 'read', list: 'read', websearch: 'read', webfetch: 'read', skill: 'read', opencode_read_mcp_resource: 'read', opencode_list_mcp_resources: 'read', opencode_list_mcp_events: 'read',
  question: 'app', todowrite: 'app', todoread: 'app', subagent: 'app', task: 'app',
  edit: 'edit', write: 'edit', patch: 'edit', shell: 'shell', bash: 'shell', execute: 'shell', external_directory: 'outside',
};
const BROWSER_READ = /^(screenshot|snapshot|read|get|text|content|html|tabs|list_tabs|find|query|wait|scroll|hover|page|title|url|console|network_requests|accessibility|extract)/;
const BROWSER_NAV = /^(navigate|open|goto|go_to|visit|back|forward|reload|refresh|new_tab|switch_tab|select_tab|close_tab|close)/;
const BROWSER_SUBMIT = /^(submit|send|post)/;
const SUBMIT_WORDS = /\b(submit|send|post|publish|reply|comment|delete|remove|save|apply|confirm|sign up|register|update settings|unsubscribe)\b/i;
const COMPUTER_READ = /^(screenshot|cursor_position|zoom|get_screen|screen_size|list_windows|list_apps|read)/;

function pathArg(args) { return args && (args.path || args.file || args.filePath || args.file_path || args.target || args.filename); }
function commandArg(args) { return args && (args.command || args.cmd || args.script); }

// {category, action, path?, command?} for a call.
export function classifyTool(call = {}, ctx = {}) {
  if (call.category && CATEGORIES.includes(call.category)) return { category: call.category, action: call.action || null, path: call.path, command: call.command };
  const name = String(call.tool || call.name || '');
  const args = call.args || call.arguments || {};
  if (ctx.source === 'opencode' || name.startsWith('opencode:')) {
    const action = name.replace(/^opencode:/, '');
    const res = Array.isArray(call.resources) ? call.resources : Array.isArray(args.resources) ? args.resources : [];
    const cat = OPENCODE[action];
    if (cat === 'shell') return { category: 'shell', action, command: commandArg(args) || res.join(' && ') };
    if (cat === 'edit') return { category: 'edit', action, path: pathArg(args) || res[0], paths: res };
    if (cat === 'read') return { category: 'read', action, path: pathArg(args) || (action === 'read' ? res[0] : undefined), paths: action === 'read' ? res : [] };
    if (cat) return { category: cat, action };
    return { category: 'tool', action };
  }
  if (CORE_TOOLS[name]) {
    const cat = CORE_TOOLS[name];
    if (cat === 'shell') return { category: 'shell', action: name, command: commandArg(args) };
    if (cat === 'edit' || name === 'pc_read_file' || name === 'pc_list_dir') return { category: cat, action: name, path: pathArg(args) || '.' };
    return { category: cat, action: name };
  }
  if (/^browser_/.test(name)) {
    const verb = name.slice(8);
    const sens = ctx.sensitive || sensitiveStep({ field: args.field || { type: args.field_type || args.input_type, autocomplete: args.autocomplete, name: args.field_name, label: args.label || args.element, placeholder: args.placeholder }, text: args.text || args.value, button: args.button || args.element || args.label, url: args.url, action: verb });
    if (sens || /pay|purchase|checkout|password|credential/.test(verb)) return { category: 'browser-sensitive', action: verb, sensitive: sens || 'payment' };
    if (BROWSER_READ.test(verb)) return { category: 'browser', action: 'read' };
    if (BROWSER_NAV.test(verb)) return { category: 'browser', action: 'navigate' };
    // Submitting: a submit verb, `submit: true` on a type step (docs/plans/browser-control.md B0), the browser side's
    // own knowledge (ctx.submits) or a control whose words send, post, delete or change settings.
    if (BROWSER_SUBMIT.test(verb) || args.submit === true || ctx.submits === true
      || (!/^(type|fill|select)/.test(verb) && SUBMIT_WORDS.test(String(args.button || args.element || args.label || '')))) return { category: 'browser', action: 'submit' };
    return { category: 'browser', action: 'act' };
  }
  if (/^computer_/.test(name)) {
    const verb = name.slice(9);
    if (ctx.sensitive) return { category: 'browser-sensitive', action: verb, sensitive: ctx.sensitive };
    if (looksLikeCardNumber(args.text)) return { category: 'browser-sensitive', action: verb, sensitive: 'card' };
    return { category: 'computer', action: COMPUTER_READ.test(verb) ? 'read' : 'act' };
  }
  if (ctx.sensitive) return { category: 'browser-sensitive', action: name, sensitive: ctx.sensitive };
  if (ctx.needsApproval !== undefined || ctx.readOnly !== undefined) return { category: 'tool', action: name };
  return { category: 'other', action: name };
}

/* ---------------- the decision ---------------- */

const R = (decision, category, action, reason, extra = {}) => ({ decision, category, action, reason, ...extra });

export function explain(mode, call = {}, ctx = {}) {
  const m = normalizeMode(mode) || DEFAULT_MODE;
  const t = classifyTool(call, ctx);
  const { category, action } = t;
  const out = (() => {
    switch (category) {
      case 'read': {
        const paths = [t.path, ...(t.paths || [])].filter(Boolean);
        if (paths.some((p) => classifyPath(p, ctx).secret)) return m === 'bypass' ? R('allow', category, action, 'Bypass') : R('ask', category, action, 'reads a file that may hold secrets');
        return R('allow', category, action, 'only reads');
      }
      case 'app': return R('allow', category, action, 'stays inside Teknik');
      case 'edit': {
        const paths = [t.path, ...(t.paths || [])].filter(Boolean);
        const info = paths.map((p) => classifyPath(p, ctx));
        if (m === 'plan') return R('deny', category, action, 'Plan mode changes nothing');
        if (m === 'bypass') return R('allow', category, action, 'Bypass');
        if (info.some((p) => p.secret)) return R('ask', 'edit', action, 'changes a file that may hold secrets');
        if (info.some((p) => !p.inside)) return R('ask', 'edit-outside', action, 'changes a file outside the project');
        return m === 'ask' ? R('ask', category, action, 'Ask mode asks before edits') : R('allow', category, action, 'edits a file in the project');
      }
      case 'edit-outside':
        return m === 'plan' ? R('deny', category, action, 'Plan mode changes nothing') : m === 'bypass' ? R('allow', category, action, 'Bypass') : R('ask', category, action, 'changes a file outside the project');
      case 'outside':
        return m === 'bypass' ? R('allow', category, action, 'Bypass') : R('ask', category, action, 'works outside the project');
      case 'shell': {
        const v = classifyCommand(t.command || '', ctx);
        if (m === 'bypass') return R('allow', category, action, 'Bypass', { verdict: v.verdict });
        if (m === 'plan') return v.verdict === 'safe' && v.readOnly ? R('allow', category, action, v.reason, { verdict: v.verdict }) : R('deny', category, action, 'Plan mode only runs commands that read', { verdict: v.verdict });
        if (m === 'auto') return v.verdict === 'safe' ? R('allow', category, action, v.reason, { verdict: v.verdict }) : R('ask', category, action, v.reason, { verdict: v.verdict });
        return R('ask', category, action, m === 'ask' ? 'Ask mode asks before commands' : 'Accept edits asks before commands', { verdict: v.verdict });
      }
      case 'network':
        return m === 'plan' ? R('deny', category, action, 'Plan mode sends nothing') : m === 'bypass' ? R('allow', category, action, 'Bypass') : R('ask', category, action, 'sends something outside');
      case 'browser':
        if (action === 'read') return R('allow', category, action, 'only reads the page');
        if (m === 'bypass') return R('allow', category, action, 'Bypass');
        if (action === 'navigate') return m === 'ask' || m === 'edits' ? R('ask', category, action, 'opens a page') : R('allow', category, action, 'opens a page');
        if (m === 'plan') return R('deny', category, action, 'Plan mode only reads pages');
        if (action === 'submit') return R('ask', category, action, 'submits a form');
        return m === 'auto' ? R('allow', category, action, 'clicks or types on a page') : R('ask', category, action, 'clicks or types on a page');
      case 'browser-sensitive':
        return m === 'plan' ? R('deny', category, action, 'Plan mode changes nothing') : R('ask', category, action, t.sensitive === 'password' ? 'types a password' : t.sensitive === 'card' ? 'types a card number' : 'pays or orders something', { sensitive: t.sensitive || null });
      case 'computer':
        if (action === 'read') return R('allow', category, action, 'only looks at the screen');
        return m === 'bypass' ? R('allow', category, action, 'Bypass') : m === 'plan' ? R('deny', category, action, 'Plan mode only looks') : R('ask', category, action, 'controls the mouse and keyboard');
      case 'tool':
        if (m === 'bypass') return R('allow', category, action, 'Bypass');
        if (m === 'plan') return ctx.readOnly === true ? R('allow', category, action, 'only reads') : R('deny', category, action, 'Plan mode only uses tools that read');
        return ctx.needsApproval ? R('ask', category, action, 'this tool asks first') : R('allow', category, action, 'this tool does not need approval');
      default:
        return m === 'bypass' ? R('allow', category, action, 'Bypass') : m === 'plan' ? R('deny', category, action, 'Plan mode only reads') : R('ask', category, action, 'not a known tool');
    }
  })();
  // "Always allow here" (core/settings.js auto_approve) settles an ask, never a Plan refusal or a sensitive step.
  if (out.decision === 'ask' && ctx.alwaysAllowed && out.category !== 'browser-sensitive') return { ...out, decision: 'allow', reason: 'you chose Always allow here' };
  return out;
}

export function decide(mode, call, ctx) { return explain(mode, call, ctx).decision; }

/* ---------------- an optional second opinion (Auto) ---------------- */

// Messages for a cheap model check of a command the rules could not place (Auto, setting permissions.model_check).
// Only the command and the folder go in, never the conversation, so the model's own text cannot approve itself.
// The answer counts only when it is exactly SAFE.
export function modelCheckMessages(command, ctx = {}) {
  return [
    { role: 'system', content: 'You check one shell command before it runs on a developer\'s computer. Answer SAFE only if it is lower-risk: it reads, lists, searches, builds, tests or formats, or changes files only inside the project folder. Answer RISKY if it deletes outside the project or recursively, needs admin rights, installs for the whole computer, pushes or sends data over the network, changes system settings, touches secrets, or you are unsure. Answer with one word: SAFE or RISKY.' },
    { role: 'user', content: `Project folder: ${ctx.root || '(the current folder)'}\nCommand:\n${String(command || '').slice(0, 4000)}` },
  ];
}
export const modelCheckSafe = (answer) => String(answer || '').trim().toUpperCase().replace(/[.!]$/, '') === 'SAFE';

/* ---------------- OpenCode rules ---------------- */

// OpenCode 2.6 permission rules (last match wins) for a run where Teknik answers its questions by decide()
// (the Code view panel and the Teknik plugin): everything that can change things asks, reads of secrets ask.
// With no Teknik on the other end (answer: false) the rules carry the mode themselves as far as OpenCode's
// patterns can: Bypass allows everything, Auto allows the known safe commands.
export function opencodeRules(mode, { answer = true } = {}) {
  const m = normalizeMode(mode) || DEFAULT_MODE;
  const ask = (action, resource = '*') => ({ action, resource, effect: 'ask' });
  const allow = (action, resource = '*') => ({ action, resource, effect: 'allow' });
  const deny = (action, resource = '*') => ({ action, resource, effect: 'deny' });
  const secrets = [ask('read', '*.env'), ask('read', '*.env.*'), allow('read', '*.env.example'), ask('read', '*.pem'), ask('read', '*.key'), ask('read', '*/.ssh/*')];
  if (answer) return [ask('edit'), ask('shell'), ask('webfetch'), ask('external_directory'), ...secrets];
  if (m === 'bypass') return [allow('*')];
  if (m === 'plan') return [deny('edit'), ...SAFE_PATTERNS.read.map((p) => allow('shell', p)), ask('shell'), ask('external_directory'), ...secrets].sort((a, b) => (a.resource === '*' && a.effect === 'ask' && a.action === 'shell' ? -1 : 0) - (b.resource === '*' && b.effect === 'ask' && b.action === 'shell' ? -1 : 0));
  const base = [m === 'ask' ? ask('edit') : allow('edit'), ask('shell'), ask('external_directory')];
  if (m === 'auto') base.push(...[...SAFE_PATTERNS.read, ...SAFE_PATTERNS.build].map((p) => allow('shell', p)), ...RISKY_PATTERNS.map((p) => ask('shell', p)));
  return [...base, ...secrets];
}
const SAFE_PATTERNS = {
  read: ['ls*', 'cat *', 'head *', 'tail *', 'wc *', 'grep *', 'rg *', 'find *', 'pwd', 'tree*', 'diff *', 'git status*', 'git diff*', 'git log*', 'git show*', 'git branch', 'git blame *', 'which *', 'echo *'],
  build: ['npm test*', 'npm run *', 'npm ci', 'npm install', 'pnpm test*', 'pnpm run *', 'yarn test*', 'yarn run *', 'cargo build*', 'cargo test*', 'cargo check*', 'cargo fmt*', 'cargo clippy*',
    'go build*', 'go test*', 'go vet*', 'go fmt*', 'make', 'make test*', 'make build*', 'pytest*', 'python -m pytest*', 'tsc*', 'eslint *', 'prettier *', 'black *', 'ruff *', 'gofmt *', 'git add *', 'git commit *'],
};
const RISKY_PATTERNS = ['* -g *', '*--global*', 'sudo *', 'rm -r*', 'rm -f*', '*find * -delete*', '*git push*', '*curl * -d *', '*curl * -X *', '* > /*', '*.env*'];
