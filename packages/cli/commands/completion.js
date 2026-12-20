'use strict';
// teknik completion bash|zsh|fish|pwsh prints a shell completion script. The scripts ask `teknik __complete` for
// candidates, so commands added later complete without regenerating the script.
const { GLOBAL_FLAGS } = require('../router');
const { usage } = require('../errors');

const SHELLS = ['bash', 'zsh', 'fish', 'pwsh'];

const SCRIPTS = {
  bash: `# teknik completion for bash. Add to ~/.bashrc:  eval "$(teknik completion bash)"
_teknik_complete() {
  local IFS=$'\\n'
  COMPREPLY=( $(teknik __complete -- "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null) )
}
complete -o default -F _teknik_complete teknik
`,
  zsh: `#compdef teknik
# teknik completion for zsh. Add to ~/.zshrc:  eval "$(teknik completion zsh)"
_teknik_complete() {
  local -a c
  c=("\${(@f)$(teknik __complete -- "\${(@)words[2,CURRENT]}" 2>/dev/null)}")
  compadd -a c
}
compdef _teknik_complete teknik
`,
  fish: `# teknik completion for fish. Save as ~/.config/fish/completions/teknik.fish:  teknik completion fish > ~/.config/fish/completions/teknik.fish
complete -c teknik -f -a '(teknik __complete -- (commandline -opc)[2..-1] (commandline -ct) 2>/dev/null)'
`,
  pwsh: `# teknik completion for PowerShell. Add to $PROFILE:  teknik completion pwsh | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName teknik -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $words = @($commandAst.CommandElements | Select-Object -Skip 1 | ForEach-Object { $_.ToString() })
  if ($wordToComplete -eq '') { $words += '""' }
  teknik __complete -- @words 2>$null | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`,
};

// words: what follows `teknik` on the command line, the last one being the word under the cursor (maybe empty).
function candidates(ctx, words) {
  const cmds = ctx.commands;
  const list = words.length ? words.map((w) => (w === '""' ? '' : w)) : [''];
  const cur = list[list.length - 1];
  const before = list.slice(0, -1);
  const prev = before[before.length - 1];
  const name = before.find((w) => !w.startsWith('-') && before[before.indexOf(w) - 1] !== '--profile');
  const cmd = name ? cmds.get(name) : null;
  let out;
  if (prev === '--profile') out = ctx.config.profileNames();
  else if (cur.startsWith('-')) {
    const spec = { ...GLOBAL_FLAGS, ...(cmd ? cmd.flags : { version: {}, features: {} }) };
    out = Object.keys(spec).map((k) => `--${k}`);
  } else if (!cmd) out = [...cmds.values()].filter((c) => !c.hidden).map((c) => c.name).concat('help');
  else if (typeof cmd.complete === 'function') out = cmd.complete(ctx, before.slice(before.indexOf(name) + 1)) || [];
  else out = [];
  return out.filter((c) => c.startsWith(cur)).sort();
}

const completion = {
  name: 'completion',
  summary: 'Print a shell completion script (bash, zsh, fish or pwsh)',
  usage: 'teknik completion bash|zsh|fish|pwsh',
  help: `
bash:  eval "$(teknik completion bash)"           in ~/.bashrc
zsh:   eval "$(teknik completion zsh)"            in ~/.zshrc
fish:  teknik completion fish > ~/.config/fish/completions/teknik.fish
pwsh:  teknik completion pwsh | Out-String | Invoke-Expression   in $PROFILE`,
  flags: {},
  features: [],
  async run(ctx) {
    const shell = ctx.args[0];
    if (!shell) throw usage(`Name a shell: teknik completion ${SHELLS.join('|')}`);
    if (!SCRIPTS[shell]) throw usage(`No completion for "${shell}". Shells: ${SHELLS.join(', ')}.`);
    if (ctx.json) return { shell, script: SCRIPTS[shell] };
    ctx.say(SCRIPTS[shell].trimEnd());
    return undefined;
  },
  complete() { return SHELLS; },
};

const complete = {
  name: '__complete',
  hidden: true,
  summary: 'candidates for shell completion',
  flags: {},
  features: [],
  async run(ctx) {
    let found = [];
    try { found = candidates(ctx, ctx.rest.length ? ctx.rest : ctx.args); } catch { found = []; }
    if (ctx.json) return { data: found };
    if (found.length) ctx.say(found.join('\n'));
    return undefined;
  },
};

module.exports = [completion, complete];
module.exports.candidates = candidates;
module.exports.SCRIPTS = SCRIPTS;
