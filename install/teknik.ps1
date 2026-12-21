# Teknik installer for Windows. It asks what to set up; nothing is picked for you. Every choice is also a switch.
#
#   & ([scriptblock]::Create((irm <your-core>/install/teknik.ps1))) -Cli          (a Core fills in its own address)
#   powershell -ExecutionPolicy Bypass -File install\teknik.ps1 -Cli -Core https://your-core
#
# What it can set up on Windows:
#   -Cli           the teknik command: Teknik in the terminal, as teknik.cmd in %LOCALAPPDATA%\Teknik\bin
#   -Code          the coding agent (OpenCode wired to Teknik), through `teknik code` once the command has it
# Teknik Core on this computer and a Teknik Core server are Linux choices (install/teknik.sh); on Windows the
# Teknik desktop app runs Teknik Core.
#
# Where things come from: -Core URL (your Teknik Core; nothing has a built-in address), -Feed URL (a
# cli-manifest.json), -FromCheckout DIR (a Teknik checkout). Other: -Key tk_xxx (for -Code), -Login / -NoLogin,
# -NoPath (do not add the bin folder to your PATH), -Yes (never ask), -DryRun, -Help.
# Node.js 20+ runs the command: the system's, else a private copy in %LOCALAPPDATA%\Teknik\node (TEKNIK_NODE picks one).
param(
  [switch]$Cli, [switch]$Code, [switch]$CoreHere, [switch]$Server,
  [string]$Core = '', [string]$Feed = '', [string]$FromCheckout = '', [string]$Key = '',
  [switch]$Login, [switch]$NoLogin, [switch]$NoPath, [switch]$Yes, [switch]$DryRun, [switch]$Help
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Say($m) { Write-Host "`n==> $m" -ForegroundColor Yellow }
# Errors throw instead of `exit`: run as a script block, `exit` would close the person's PowerShell window.
function Bad($m) { throw "teknik.ps1: $m" }
function Die($m) { throw "teknik.ps1: $m" }

if ($Help) { Get-Content -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue | Select-Object -First 16; return }

$Served = '__TEKNIK_CORE_URL__'
$FromCore = $Served -match '^https?://'
if (-not $Core -and $FromCore) { $Core = $Served }
$Core = $Core.TrimEnd('/')
$Interactive = (-not $Yes) -and (-not $env:TEKNIK_NO_TTY) -and [Environment]::UserInteractive -and (-not [Console]::IsInputRedirected)

$TeknikHome = if ($env:TEKNIK_HOME) { $env:TEKNIK_HOME } else { Join-Path $env:LOCALAPPDATA 'Teknik' }
$BinDir = if ($env:TEKNIK_BIN_DIR) { $env:TEKNIK_BIN_DIR } else { Join-Path $TeknikHome 'bin' }

# A Teknik checkout: -FromCheckout, or the folder this script sits in.
$Checkout = ''
if ($FromCheckout) {
  if (-not (Test-Path (Join-Path $FromCheckout 'packages\cli\bin\teknik.js'))) { Bad "-FromCheckout $FromCheckout is not a Teknik checkout." }
  $Checkout = (Resolve-Path $FromCheckout).Path
} elseif (-not $FromCore -and $PSCommandPath) {
  $d = Split-Path (Split-Path $PSCommandPath -Parent) -Parent
  if ($d -and (Test-Path (Join-Path $d 'packages\cli\bin\teknik.js'))) { $Checkout = $d }
}

if ($CoreHere) { Bad 'Teknik Core on this computer is set up by the Teknik desktop app on Windows (install/teknik.sh --core-here is for Linux).' }
if ($Server) { Bad 'A Teknik Core server is set up on Linux with Docker: run install/teknik.sh --server there.' }

if (-not ($Cli -or $Code)) {
  if (-not $Interactive) { Bad 'Say what to set up: -Cli (the teknik command), -Code (the coding agent). See -Help.' }
  Write-Host ''
  Write-Host 'What do you want to set up? Pick any, separated by spaces. Nothing is picked for you.'
  Write-Host '  1) The teknik command: Teknik in the terminal (chats, Code, memory, settings)'
  Write-Host '  2) The coding agent: OpenCode wired to Teknik (needs the teknik command)'
  Write-Host '  (Teknik Core on this computer: use the Teknik desktop app. A server: install/teknik.sh on Linux.)'
  while ($true) {
    $a = Read-Host 'Your choice (for example: 1 2), or q to quit'
    if ($a -match '^(q|quit)$') { Write-Host 'Nothing installed.'; return }
    $parts = @($a -split '[ ,]+' | Where-Object { $_ })
    if ($parts.Count -and -not ($parts | Where-Object { $_ -notin @('1', '2') })) {
      $Cli = [bool]($parts -contains '1'); $Code = [bool]($parts -contains '2'); break
    }
    Write-Host 'Type 1, 2 or both.'
  }
}

$CliFrom = ''
if ($Cli) {
  if ($FromCheckout) { $CliFrom = 'checkout' }
  elseif ($Feed) { $CliFrom = 'feed' }
  elseif ($Checkout) { $CliFrom = 'checkout' }
  elseif ($Core) { $CliFrom = 'feed' }
  elseif ($Interactive) {
    $Core = (Read-Host 'Address of your Teknik Core, for example https://ai.example.net').TrimEnd('/')
    if ($Core) { $CliFrom = 'feed' }
  }
  if (-not $CliFrom) { Bad 'Where should the teknik command come from? Pass -Core https://your-core, -Feed URL or -FromCheckout DIR.' }
  if ($CliFrom -eq 'feed' -and -not $Feed) { $Feed = "$Core/install/cli-manifest.json" }
}
if ($Core -and $Core -notmatch '^https?://') { Bad "-Core needs a web address (http:// or https://): $Core" }

Say ('Setting up: ' + ((@(if ($Cli) { 'the teknik command' }) + @(if ($Code) { 'the coding agent' })) -join ', '))
if ($Core) { Write-Host "Teknik Core: $Core" }
if ($DryRun) {
  if ($Cli) {
    if ($CliFrom -eq 'checkout') { Write-Host "plan: cli from checkout $Checkout to $TeknikHome\cli, wrapper $BinDir\teknik.cmd" }
    else { Write-Host "plan: cli from feed $Feed to $TeknikHome\cli, wrapper $BinDir\teknik.cmd" }
  }
  if ($Code) { Write-Host 'plan: step code teknik code --setup' }
  Write-Host 'Dry run: nothing was changed.'
  return
}

function Find-Node {
  if ($env:TEKNIK_NODE) { return $env:TEKNIK_NODE }
  $n = Get-Command node -ErrorAction SilentlyContinue
  if ($n) {
    $major = [int](& $n.Source -p 'process.versions.node.split(".")[0]')
    if ($major -ge 20) { return $n.Source }
  }
  $private = Join-Path $TeknikHome 'node\node.exe'
  if (Test-Path $private) { return $private }
  Say 'Installing a private copy of Node.js 22 (the teknik command runs on it)'
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $index = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
  $nv = ($index | Where-Object { $_.version -like 'v22.*' } | Select-Object -First 1).version
  if (-not $nv) { Die 'Could not reach nodejs.org to get Node.js. Install Node.js 20 or newer and run this again.' }
  New-Item -ItemType Directory -Force -Path $TeknikHome | Out-Null
  $zip = Join-Path $env:TEMP "node-$nv-win-$arch.zip"
  Invoke-WebRequest "https://nodejs.org/dist/$nv/node-$nv-win-$arch.zip" -OutFile $zip
  Expand-Archive -Path $zip -DestinationPath $TeknikHome -Force
  Remove-Item $zip -Force
  $target = Join-Path $TeknikHome 'node'
  if (Test-Path $target) { Remove-Item $target -Recurse -Force }
  Rename-Item (Join-Path $TeknikHome "node-$nv-win-$arch") 'node'
  return $private
}

function Copy-FromCheckout($root, $stage) {
  $src = Join-Path $root 'packages\cli'
  Get-ChildItem -Path $src -Recurse -File | Where-Object {
    $rel = $_.FullName.Substring($src.Length + 1) -replace '\\', '/'
    ($rel -notmatch '(^|/)(node_modules|test|tests|vendor|\.[^/]+)/') -and ($_.Name -like '*.js' -or $_.Name -eq 'package.json') -and ($_.Name -notlike '*.test.js')
  } | ForEach-Object {
    $rel = $_.FullName.Substring($src.Length + 1)
    $out = Join-Path $stage $rel
    New-Item -ItemType Directory -Force -Path (Split-Path $out -Parent) | Out-Null
    Copy-Item $_.FullName $out
  }
  # vendor/<package>: what the command loads at run time (CLI_VENDOR in core/api/system.js).
  foreach ($f in 'providers/index.js', 'providers/package.json', 'local-core/index.js', 'local-core/package.json', 'local-store/index.js',
      'local-store/package.json', 'cloud-client/index.js', 'cloud-client/package.json', 'tui/index.js', 'permissions/index.js', 'permissions/package.json') {
    $p = Join-Path $root ("packages/" + $f)
    if (Test-Path $p) {
      $out = Join-Path $stage ("vendor/" + $f)
      New-Item -ItemType Directory -Force -Path (Split-Path $out -Parent) | Out-Null
      Copy-Item $p $out
    }
  }
}

function Get-FromFeed($feed, $stage) {
  $m = Invoke-RestMethod $feed
  if ($m.cli) { $m = $m.cli }
  if (-not $m.files) { Die "$feed is not a teknik command feed." }
  foreach ($f in $m.files) {
    $dest = [string]$f.dest
    if ($dest -notmatch '^[\w.-]+(/[\w.-]+)*$' -or ($dest -split '/') -contains '..') { Die "unexpected file $dest" }
    $url = if ($f.url) { [string]$f.url } else { [Uri]::new([Uri]$feed, 'files/' + [Uri]::EscapeDataString($f.name)).AbsoluteUri }
    $out = Join-Path $stage ($dest -replace '/', '\')
    New-Item -ItemType Directory -Force -Path (Split-Path $out -Parent) | Out-Null
    Invoke-WebRequest $url -OutFile $out -UseBasicParsing
    $sum = (Get-FileHash -Algorithm SHA256 -LiteralPath $out).Hash.ToLower()
    if ($sum -ne ([string]$f.sha256).ToLower()) { Die "checksum mismatch for $dest; nothing was changed." }
  }
  Write-Host "teknik $($m.version): $($m.files.Count) files checked"
}

$Done = @()
if ($Cli) {
  Say 'Installing the teknik command'
  $node = Find-Node
  Write-Host "node: $node ($(& $node -v))"
  $dest = Join-Path $TeknikHome 'cli'; $stage = Join-Path $TeknikHome 'cli.new'
  if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  $url = $null; $from = ''
  try {
    if ($CliFrom -eq 'checkout') { Copy-FromCheckout $Checkout $stage; $from = "checkout $Checkout" }
    else { Get-FromFeed $Feed $stage; $url = $Feed; $from = $Feed }
  } catch { Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue; Die "The teknik command was not installed: $($_.Exception.Message)" }
  if (-not (Test-Path (Join-Path $stage 'bin\teknik.js'))) { Die 'The teknik command is incomplete (no bin/teknik.js).' }
  # Where `teknik update` looks for new versions: the feed it came from, or none (it then says so, never guesses).
  [ordered]@{ url = $url; from = $from; installed_at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $stage 'source.json')
  if (Test-Path "$dest.old") { Remove-Item "$dest.old" -Recurse -Force }
  if (Test-Path $dest) { Rename-Item $dest 'cli.old' }
  Rename-Item $stage 'cli'
  if (Test-Path "$dest.old") { Remove-Item "$dest.old" -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  $shim = Join-Path $BinDir 'teknik.cmd'
  Set-Content -Encoding ASCII -Path $shim -Value "@echo off`r`nrem teknik: Teknik in the terminal. Installed by teknik.ps1. Update with: teknik update`r`nif not defined TEKNIK_HOME set `"TEKNIK_HOME=$TeknikHome`"`r`n`"$node`" `"$dest\bin\teknik.js`" %*`r`n"
  & $shim --version
  if ($LASTEXITCODE -ne 0) { Die 'The teknik command does not start (see above).' }
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $NoPath -and (($userPath -split ';') -notcontains $BinDir)) {
    [Environment]::SetEnvironmentVariable('Path', ($(if ($userPath) { "$userPath;" } else { '' }) + $BinDir), 'User')
    $env:Path = "$env:Path;$BinDir"
    Write-Host "Added $BinDir to your PATH (new terminals pick it up)."
  }
  $Done += "the teknik command ($shim)"
  if ($Core -and -not $NoLogin) {
    $go = [bool]$Login
    if (-not $Login -and $Interactive) { $go = (Read-Host "Sign the teknik command in to $Core now? You approve it in the Teknik app. [y/N]") -match '^(y|yes)$' }
    if ($go) { & $shim login --core $Core; if ($LASTEXITCODE -ne 0) { Write-Warning "Not signed in. Run later: teknik login --core $Core" } }
  }
}

if ($Code) {
  Say 'Setting up the coding agent'
  $shim = Join-Path $BinDir 'teknik.cmd'
  if (-not (Test-Path $shim)) { Die 'The coding agent runs through the teknik command: run this again with -Cli -Code.' }
  $features = (& $shim --features --json) | ConvertFrom-Json
  if (-not ($features.commands | Where-Object { $_.name -eq 'teknik code' })) {
    Die 'This version of the teknik command has no `teknik code` yet. Update it later with: teknik update (on Linux and macOS, install/teknik.sh --code works now).'
  }
  $codeArgs = @('code', '--setup'); if ($Key) { $env:TEKNIK_API_KEY = $Key }
  & $shim @codeArgs
  if ($LASTEXITCODE -ne 0) { Die 'Setting up the coding agent failed (see above).' }
  $Done += 'the coding agent (teknik code)'
}

Say 'Done'
foreach ($d in $Done) { Write-Host "  set up: $d" }
if ($Cli) { Write-Host 'Start with: teknik setup     (pick a Teknik Core or your own AI; teknik --help lists everything)' }
