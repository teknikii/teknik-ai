'use strict';
// Marketing, tool, docs and download pages.
const { page, esc, ICONS, codeBlock } = require('./layout');

const GH = 'https://github.com/teknikii/teknik-ai';

const TOOLS = [
  {
    slug: 'teknik', name: 'Teknik', kind: 'The app: web, phone and desktop',
    tagline: 'The app you open: chat, Crew and tools, using the AI you choose.',
    blurb: 'Streaming answers, code highlighting, image input, memory, Crew and a clean phone layout. On the web at chat.teknik.sh with your own API key or local model, or connected to your own Teknik Core on desktop and phone.',
    img: 'app-desktop-chat.webp', imgAlt: 'Teknik with a code answer',
    status: 'Teknik on the web: chat.teknik.sh',
    actions: [['https://chat.teknik.sh/', 'Open in your browser'], ['/download', 'Desktop and Android apps']],
    points: ['Works on desktop and phone, installable as an app', 'Your key and chats stay in your browser', 'Any OpenAI-compatible endpoint (OpenAI, OpenRouter, Groq, Ollama, llama.cpp, LM Studio, vLLM) or Anthropic'],
  },
  {
    slug: 'core', name: 'Teknik Core', kind: 'For your computer or a server',
    tagline: 'The brain: your chats, Crew, memory and tools, on your own computer or a server.',
    blurb: 'Teknik Core is the part that keeps your chats and runs your models. On your computer it runs inside the Teknik app when you choose "Run Teknik Core on this computer". On a server it runs with Docker, and your computer joins it to run the models, connecting out so you never open a port at home. Every Teknik app then shares one history, one memory and one set of tools.',
    img: 'ext-02-approval.webp', imgAlt: 'A command waiting for approval in Hands-on mode, with Allow and Deny',
    status: 'Available',
    actions: [['/download#teknik-core', 'Get Teknik for your computer'], ['/docs#server', 'Install on a server']],
    points: ['OpenAI-compatible API for any tool you already use', 'Hands-on mode: the AI works in a folder on your computer, you approve each command', 'Web search, memory, Crew, schedules, voice and image tools'],
  },
  {
    slug: 'chrome', name: 'Teknik for Chrome', kind: 'Browser extension',
    tagline: 'Ask about the page you are on, in a side panel.',
    blurb: 'Read the current page or a screenshot of it, ask about a selection from the right-click menu, and keep the chat in the side panel while you browse.',
    img: 'ext-04-page.webp', imgAlt: 'The Chrome side panel answering about the current page',
    status: 'Available, load unpacked',
    actions: [['/download#chrome', 'Get the extension']],
    points: ['Use this page and Screenshot buttons', 'Right-click: Ask Teknik about selection, Summarize this page', 'Only reads a page when you ask it to'],
  },
  {
    slug: 'code', name: 'Teknik Code', kind: 'The Code view in Teknik, and teknik code in the terminal',
    tagline: 'A code editor with your own AI inside the Teknik desktop app, and the same in your terminal.',
    blurb: 'Code is part of the Teknik desktop app: open a project folder and get an editor with git, a terminal and an AI panel that reviews every change with you. In a terminal, teknik code does the same job, wired to your own models and your Teknik history.',
    img: 'app-settings-install.webp', imgAlt: 'Install commands in Teknik settings',
    status: 'In the Teknik desktop app and the teknik command',
    actions: [['/download#teknik-code', 'Get Teknik'], ['/download#cli', 'Install the teknik command']],
    points: ['Reads, edits and runs code in your project', 'Uses any model you connect, local or hosted', 'MIT licensed, like everything here'],
  },
];

// The buttons that take you to an app: first one is the main action.
function actionRow(t, small = false) {
  if (!t.actions || !t.actions.length) return '';
  return `<div class="cta-row${small ? ' tight' : ''}">${t.actions.map(([href, label], i) => `<a class="btn${i === 0 ? ' primary' : ''}${small ? ' small' : ''}" href="${esc(href)}">${esc(label)}</a>`).join('')}</div>`;
}

// One row per app: name, what it is, links, and a picture (or the command, for Teknik Code).
function appShot(t) {
  if (t.slug === 'code') return `<div class="app-shot ink-block" aria-hidden="true"><pre><code>$ cd my-project
$ teknik code</code></pre></div>`;
  if (t.slug === 'teknik') {
    return `<div class="app-shot crop-bottom"><picture><source srcset="/static/img/app-desktop-chat.webp" media="(prefers-color-scheme: dark)"><img src="/static/img/app-desktop-light.webp" alt="${esc(t.imgAlt)}" width="1600" height="1000" loading="lazy"></picture></div>`;
  }
  return `<div class="app-shot${t.slug === 'chrome' ? ' crop-top' : ''}"><img src="/static/img/${t.img}" alt="${esc(t.imgAlt)}" loading="lazy"></div>`;
}

function appList(tools, level = 'h3') {
  return `<ul class="app-list">${tools.map((t) => `<li class="app-row">
  <div class="app-text">
    <${level}><a href="/tools/${t.slug}">${esc(t.name)}</a></${level}>
    <p class="app-kind">${esc(t.kind)}</p>
    <p>${esc(t.tagline)}</p>
    ${actionRow(t, true)}
  </div>
  ${appShot(t)}
</li>`).join('')}</ul>`;
}

// The setup builder. Options and the empty state are plain HTML; site.js writes the steps.
const SETUP = [
  { name: 'ai', legend: 'Where does your AI run?', opts: [
    ['gpu', 'On my computer', 'Teknik Core runs models on your GPU'],
    ['key', 'With an API key', 'OpenAI, Anthropic, OpenRouter and others'],
    ['local', 'In Ollama or LM Studio', 'Already running on your machine'],
    ['shared', 'On someone else\'s Core', 'A friend or your team gave you access'],
  ] },
  { name: 'data', legend: 'Where should your chats live?', opts: [
    ['browser', 'Only in this browser', 'Nothing leaves your device'],
    ['core', 'On my Teknik Core', 'Shared by all your apps and devices'],
  ] },
  { name: 'bk', legend: 'Backups', opts: [
    ['file', 'A file I keep', 'Download and restore by hand'],
    ['webdav', 'My WebDAV folder', 'Nextcloud, a NAS or any WebDAV server'],
    ['cloud', 'A Teknik Cloud server', 'Ours at cloud.teknik.sh is free, or run your own'],
    ['none', 'No backups', 'You can add them later'],
  ] },
];

function setupBuilder() {
  const sets = SETUP.map((q) => `<fieldset>
    <legend>${esc(q.legend)}</legend>
    <div class="opts">${q.opts.map(([v, title, sub]) => `<label class="opt"><input type="radio" name="${q.name}" value="${v}"><span class="opt-title">${esc(title)}</span><span class="opt-sub">${esc(sub)}</span></label>`).join('')}</div>
  </fieldset>`).join('\n  ');
  return `<form class="builder" id="setup" aria-label="Plan your setup">
  <div class="questions">
  ${sets}
  </div>
  <a class="plan-jump" href="#plan-title" hidden>See your steps</a>
  <aside class="plan" aria-labelledby="plan-title">
    <h2 id="plan-title">Your setup</h2>
    <ol class="plan-steps" id="setup-steps" aria-live="polite"><li class="plan-empty">Answer the questions and the steps show up here.</li></ol>
    <noscript><p class="plan-empty">The steps need JavaScript. Everything is also on the <a href="/download">download page</a> and in the <a href="/docs">docs</a>.</p></noscript>
  </aside>
</form>`;
}

function home() {
  const body = `
<section class="top">
  <h1>AI apps that fit the setup you already have.</h1>
  <p class="lede">Teknik is open source and doesn't need our servers. Tell it where your AI runs and where your chats should live, and it shows you the steps.</p>
  <div class="cta-row">
    <a class="btn primary" href="https://chat.teknik.sh/">Open Teknik in your browser</a>
    <a class="btn" href="/download">Download the apps</a>
  </div>
  <p class="cta-note">No account needed: your key and chats stay on your device. Every Teknik Core also serves this app at its own address, so you can <a href="/docs#server">run it yourself</a>.</p>
</section>

${setupBuilder()}

<section class="section apps" aria-labelledby="apps-title">
  <div class="section-head"><h2 id="apps-title">The apps</h2><p>Use one on its own, or connect them all to one Teknik Core so they share history, memory and tools.</p></div>
  ${appList(TOOLS)}
  <p class="apps-more"><a href="/tools">All the details on each app</a></p>
</section>

<section class="section source" aria-labelledby="source-title">
  <div class="source-text">
    <h2 id="source-title">Read every line</h2>
    <p>All of Teknik is MIT licensed. You can browse the source here, project by project, with its history and diffs, or download all of it.</p>
    <div class="cta-row"><a class="btn primary" href="/code">Browse the code</a><a class="btn" href="/code/all/archive/main.zip">${ICONS.download}<span>Download all of it (ZIP)</span></a></div>
  </div>
  <div class="source-cmd">${codeBlock(`git clone ${GH}.git`, 'Or clone it with git')}</div>
</section>`;
  return page({ title: '', body, path: '/', active: '' });
}

function toolsIndex() {
  const body = `<section class="page-head"><h1>Tools</h1><p>Open-source apps that work with the AI you already have.</p></section>
${appList(TOOLS, 'h2')}`;
  return page({ title: 'Tools', body, path: '/tools', active: '/tools', description: 'Teknik, Teknik Core, Teknik for Chrome and Teknik Code.' });
}

const INSTALL = {
  teknik: () => `
<h2>Use it</h2>
<p>Teknik on the web runs entirely in your browser: you paste your endpoint and key, and the app calls your provider straight from your browser. Open it at <a href="https://chat.teknik.sh/">chat.teknik.sh</a>.</p>
<p>Running your own Teknik Core? Teknik is built in: open your Core's address in a browser and sign in, or get the desktop and phone apps from <a href="/download">Download</a>.</p>
<h2>Works with</h2>
<ul class="checks"><li>OpenAI and OpenRouter API keys</li><li>Ollama (<code>OLLAMA_ORIGINS</code> must allow the page)</li><li>llama.cpp <code>llama-server</code>, LM Studio, vLLM and other OpenAI-compatible servers</li></ul>`,
  core: () => `
<h2>Teknik Core for your computer</h2>
<p>Part of the Teknik app for Windows, macOS and Linux: choose "Run Teknik Core on this computer" and it keeps your chats, Crew and tools, downloads models that fit your GPU and runs them, from the tray if you like. Get Teknik from <a href="/download#teknik-core">Download</a>.</p>
<h2>Teknik Core for servers</h2>
<p>One command on a fresh Ubuntu or Debian server. It installs Docker if needed, asks for a domain (optional) and a password, and starts Teknik Core with PostgreSQL and private web search. Point your domain at the server first to get HTTPS automatically.</p>
${codeBlock('curl -fsSL https://teknik.sh/install/self-host.sh | bash', 'Server')}
<p>It prints your web address, an API key and a computer token once. Run the same command again to upgrade. Prefer no Docker? See the <a href="/docs#server">docs</a>.</p>
<h2>Join your computer to it</h2>
<p>A computer with a GPU runs the models for your server and dials out to it. Easiest: install Teknik on that computer, choose Run Teknik Core on this computer, then "Use this computer's GPU for another Teknik Core" and pair it with a code from Settings. On a Linux machine without a desktop, your Core serves an installer for Teknik Core without a window:</p>
${codeBlock('curl -fsSL https://YOUR-CORE/install/core.sh | bash -s -- --token tn_...', 'Teknik Core without a window (Linux)')}
<p>Add <code>--voice</code> or <code>--images</code> for speech and image generation. See the <a href="/docs#engine">docs</a> for VRAM tuning.</p>
<h2>Use it from anything</h2>
<p>The Core is OpenAI-compatible. Base URL <code>https://YOUR-CORE/v1</code>, an API key from your settings, model <code>main</code>, <code>coder</code> or <code>quick</code>.</p>`,
  chrome: () => `
<h2>Install</h2>
<ol class="steps">
  <li>Download <a href="/install/teknik-chrome.zip">teknik-chrome.zip</a> and unzip it.</li>
  <li>Open <code>chrome://extensions</code> and turn on Developer mode.</li>
  <li>Click Load unpacked and pick the unzipped folder.</li>
  <li>Open the side panel and choose Just chat (your own AI key) or Connect to a Teknik Core. With a Core, the extension shows a code that you approve in Teknik under Settings, API keys (pasting a key also works).</li>
</ol>
<p>Works in Chrome, Edge, Brave and other Chromium browsers. For Firefox, see <a href="/download#firefox">Download</a>.</p>`,
  code: () => `
<h2>Code in the Teknik app</h2>
<p>A fast, from-scratch editor inside the Teknik desktop app, with git, a terminal and an AI panel that shows every change for you to accept or reject. Open a project folder with File, Open folder. Get Teknik from <a href="/download#teknik-code">Download</a>.</p>
<h2>teknik code (terminal)</h2>
<p>Runs an open-source terminal coding agent, points it at your models and keeps its sessions in your Teknik history. Install the teknik command, then run it inside any project folder.</p>
${codeBlock('curl -fsSL https://teknik.sh/install/teknik.sh | bash', 'Linux and macOS')}
${codeBlock('teknik code', 'Then, in your project')}
<p>Windows and more ways to install: <a href="/download#cli">Download</a>. The older <code>teknik-code</code> command still works.</p>
<h2>Code on another computer</h2>
<p>Your project can live on a server or another computer while the AI stays on the one in front of you. <code>teknik code --ssh</code> runs the coding agent over there through your own ssh. The AI key never leaves this computer: the other end only gets a short-lived token for a tunnel that closes with ssh. It asks before it installs the teknik command over there.</p>
${codeBlock('teknik code --ssh me@my-server:/srv/app', 'Code in a folder on another computer')}
<p>In the desktop app, Open remote folder in the Code view does the same over ssh. Files, search, git, the terminal and language servers run on the other computer. The AI panel and its key stay in the app.</p>
<h2>From your phone</h2>
<p>With a Teknik Core of your own, the Teknik app on your phone can open the folders a linked computer shares, edit a file, see git status and run a command there. Share a terminal session with <code>teknik code --share</code> and the app can watch it, send messages and answer its questions. Each computer decides which folders it shares, and coding sessions started from the app stay off until you turn them on on that computer.</p>`,
};

function toolPage(slug) {
  const t = TOOLS.find((x) => x.slug === slug);
  if (!t) return null;
  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/tools">Tools</a><span aria-hidden="true">/</span><span>${esc(t.name)}</span></nav>
<section class="tool-hero">
  <div>
    <h1>${esc(t.name)}</h1>
    <p class="app-kind">${esc(t.kind)}</p>
    <p class="lede">${esc(t.tagline)}</p>
    <p>${esc(t.blurb)}</p>
    <p class="status-line"><span class="status-pill">${esc(t.status)}</span></p>
    ${actionRow(t)}
  </div>
  ${appShot(t).replace('class="app-shot', 'class="tool-shot app-shot').replace(' loading="lazy"', '')}
</section>
<ul class="checks points">${t.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>
<section class="prose">${INSTALL[slug]()}</section>`;
  return page({ title: t.name, body, path: `/tools/${slug}`, active: '/tools', description: t.tagline });
}

function cloud() {
  const body = `<article class="prose cloud-page">
  <span class="status-pill">Free</span>
  <h1>Teknik Cloud</h1>
  <p class="lede">Free sync and backup for Teknik, end-to-end encrypted. Your chats are encrypted on your device with a passphrase only you know, so the server stores data it cannot read. Use the one the Teknik project runs at cloud.teknik.sh, run your own, or skip it and keep backups somewhere else.</p>
  <ul class="checks left">
    <li><strong>Sync</strong> your chats, projects, memories and settings between browsers and devices when you use Teknik with your own AI.</li>
    <li><strong>Back up</strong> your Teknik Core (chats, memory, projects, Crew, schedules, settings) every day or with one click, and restore it on the same or another computer.</li>
    <li><strong>Never touches your AI.</strong> It only stores encrypted copies. It does not run or route any model.</li>
    <li><strong>Free.</strong> No email, no card, no ads. A username and a password are enough.</li>
  </ul>

  <h2 id="choices">Where your data goes is up to you</h2>
  <p>In Teknik, Settings &gt; Sync and backup (or Backups in Teknik Core) lists every option side by side, and none is picked for you:</p>
  <ul>
    <li><strong>A Teknik Cloud server</strong>: cloud.teknik.sh, or any other server running this code, including your own. Sync and backups.</li>
    <li><strong>A WebDAV folder</strong>: Nextcloud, a NAS, or any WebDAV server. Encrypted backups with the same passphrase scheme.</li>
    <li><strong>A file</strong>: download a backup, encrypted with a passphrase or as plain JSON, and keep it wherever you like. Restore it from the same screen.</li>
  </ul>

  <h2 id="how">How the encryption works</h2>
  <ol class="steps">
    <li>You pick a <strong>password</strong> (to sign in) and a separate <strong>sync passphrase</strong> (to encrypt).</li>
    <li>Your device turns the passphrase into a key (PBKDF2-SHA256, 600,000 rounds, a random salt per account) and encrypts each item with AES-256-GCM before it is sent.</li>
    <li>The server keeps only the encrypted items, the time they changed and their size. Every other device you connect uses the same passphrase to read them.</li>
  </ol>
  <p><strong>If you lose the sync passphrase, your Cloud data cannot be recovered</strong>, by you or by whoever runs the server. The copy on your own devices is not affected. Write the passphrase down somewhere safe.</p>

  <h2 id="limits">Limits on cloud.teknik.sh</h2>
  <table>
    <tr><th>Space per account</th><td>100 MB (sync and backups together)</td></tr>
    <tr><th>Largest single upload</th><td>50 MB</td></tr>
    <tr><th>Backups kept</th><td>the newest 7; older ones are deleted automatically</td></tr>
    <tr><th>Unused accounts</th><td>deleted after 12 months without any sign-in or sync; the app warns you first if you open it</td></tr>
  </table>
  <p>cloud.teknik.sh runs on a small server. When it is full, new sign-ups and uploads pause with a clear message, and data already stored stays available to download. A server you run yourself has whatever limits you set. Provider API keys are left out unless you turn them on, and Core backups leave out uploaded files unless you include them.</p>

  <h2 id="use">How to use it</h2>
  <ul>
    <li><strong>Teknik with your own AI</strong> (on the web or your own Core): Settings &gt; Sync and backup. Choose a Teknik Cloud server, create an account, set the sync passphrase, and turn on auto-sync. On your other browsers, sign in with the same passphrase.</li>
    <li><strong>Teknik Core</strong>: Settings &gt; Backups. Choose a Teknik Cloud server or a WebDAV folder, then back up now or every day, or download a file. Restore adds what is missing, or replaces this Core's data with the backup (it asks first).</li>
  </ul>

  <h2 id="run-your-own">Run your own</h2>
  <p>Teknik Cloud is part of the same MIT-licensed code as the rest of Teknik (<a href="/code/cloud">cloud/</a>). It needs Node.js 18+ and PostgreSQL. With the Docker self-host stack:</p>
  <div class="cmd"><pre>docker compose --profile cloud up -d --build</pre></div>
  <p>Then choose "Another Teknik Cloud server" in the app or in Core and enter your address. Quotas and limits are set with environment variables; see the README in <code>cloud/</code>.</p>

  <p class="legal-meta">cloud.teknik.sh is provided as is, with no warranty. See the <a href="/legal/privacy#cloud">privacy policy</a> and <a href="/legal/terms#cloud">terms</a>.</p>
  <div class="cta-row"><a class="btn primary" href="https://chat.teknik.sh">Open Teknik</a><a class="btn" href="/download">Get Teknik Core</a></div>
</article>`;
  return page({ title: 'Cloud', body, path: '/cloud', active: '/cloud', description: 'Teknik Cloud: free, end-to-end encrypted sync and backup for Teknik. Use cloud.teknik.sh, run your own, or back up to WebDAV or a file.' });
}

function chat() {
  const body = `<section class="placeholder">
  <span class="logo-mark big" aria-hidden="true"></span>
  <h1>Teknik on the web</h1>
  <p>A chat app that calls your own AI straight from this page, with your key kept in your browser. Open it at chat.teknik.sh.</p>
  <div class="cta-row"><a class="btn primary" href="/tools/teknik">What it does</a><a class="btn" href="/tools/core">Self-host instead</a></div>
</section>`;
  return page({ title: 'Chat', body, path: '/chat', description: 'Teknik on the web runs in your browser with your own AI.' });
}

function download(rel) {
  const R = require('./releases');
  const has = rel && !rel.none && rel.assets;
  const asset = (f) => (has && rel.assets[f]) || null;
  // Full releases use the stable /latest/download links; previews link to the file directly.
  // Every download goes through teknik.sh (/dl/<name>), which redirects to the file in the current release.
  const link = (f) => `/dl/${encodeURIComponent(f)}`;
  const when = has && rel.published ? new Date(rel.published).toISOString().slice(0, 10) : '';

  // One hidden primary button per platform; site.js reveals the visitor's. Without JS the cards below do the job.
  const primaries = R.PLATFORMS.map((p) => {
    const a = asset(p.file);
    if (!a) return '';
    return `<a class="btn primary big dl-primary" data-os="${p.os}" href="${esc(link(p.file))}" hidden>${ICONS.download}<span>Download for ${esc(p.label)}</span></a>`;
  }).join('') + `<a class="btn primary big dl-primary" data-os="ios" href="#iphone" hidden><span>Install on iPhone or iPad</span></a>`;

  const cards = R.PLATFORMS.map((p) => {
    const a = asset(p.file);
    const alt = p.alt && asset(p.alt.file);
    const buttons = a
      ? `<a class="btn primary" href="${esc(link(p.file))}">${ICONS.download}<span>${esc(p.file.split('.').pop() === 'exe' ? 'Installer' : 'Download')}</span></a>${alt ? `<a class="btn" href="${esc(link(p.alt.file))}">${esc(p.alt.label)}</a>` : ''}`
      : `<span class="btn disabled">Builds coming soon</span>`;
    return `<div class="dl-card" data-os="${p.os}">
  <div class="dl-card-head"><strong>${esc(p.label)}</strong>${a ? `<span class="dl-size">${esc(R.fmtSize(a.size))}</span>` : ''}</div>
  <span class="dl-detail">${esc(p.detail)}</span>
  <div class="cta-row">${buttons}</div>
  <p class="dl-note">${esc(p.note)}</p>
</div>`;
  }).join('') + iphoneCard();

  // iPhone and iPad: the web app first; sideloading the unsigned app is the second option, with the 7-day catch said
  // up front. The tools are examples, none is required or ours.
  function iphoneCard() {
    const ipa = asset(R.IOS.file);
    return `<div class="dl-card" data-os="ios" id="iphone">
  <div class="dl-card-head"><strong>${esc(R.IOS.label)}</strong>${ipa ? `<span class="dl-size">${esc(R.fmtSize(ipa.size))}</span>` : ''}</div>
  <span class="dl-detail">The web app, or the app if you sideload it</span>
  <div class="cta-row"><a class="btn primary" href="#web-app">Install the web app</a>${ipa ? `<a class="btn" href="${esc(link(R.IOS.file))}">Sideload the app</a>` : '<span class="btn disabled">Sideload build coming soon</span>'}</div>
  <p class="dl-note">The web app is the easy way: in Safari, tap Share, then Add to Home Screen. The app is not in the App Store and is not signed. A sideloading tool on your computer signs it with your own Apple ID. With a free Apple ID it has to be refreshed every 7 days. <a href="#ios-sideload">How to sideload</a>.</p>
</div>`;
  }

  // The old Teknik Code and Teknik Core apps are inside Teknik now. While the newest release is still from before
  // the merge (no Core pack in it), their separate downloads stay reachable from one short line.
  const oldApps = asset('core-pack.json') ? [] : R.RETIRED_APPS.map((app) => {
    const links = app.platforms.filter((p) => asset(p.file)).map((p) => `<a href="${esc(link(p.file))}">${esc(p.label)}</a>`);
    return links.length ? `${esc(app.name)} (${links.join(', ')})` : '';
  }).filter(Boolean);
  const oldLine = oldApps.length
    ? ` The current release still has them as separate apps: ${oldApps.join(' and ')}.`
    : '';

  const chromeZip = asset('teknik-chrome.zip') ? link('teknik-chrome.zip') : '/install/teknik-chrome.zip';
  const firefoxZip = asset('teknik-firefox.zip') ? link('teknik-firefox.zip') : '';
  const status = has
    ? `<p class="dl-version">${rel.preview ? 'Preview' : 'Latest'}: <a href="${esc(rel.url)}">${esc(rel.preview ? (rel.name || rel.tag) : rel.tag)}</a>${when ? `, ${when}` : ''}.${asset('SHA256SUMS') ? ` <a href="${esc(link('SHA256SUMS'))}">Checksums</a>` : ''}${rel.preview ? ' Other platforms arrive with the first full release.' : ''}</p>`
    : `<p class="dl-version">Builds coming soon (see the <a href="/changelog">changelog</a>); until then the web app below works everywhere.</p>`;

  const body = `<section class="page-head"><h1>Download Teknik</h1><p>Free and MIT licensed. Teknik works with the AI you choose: an API key from any provider, a model on your own computer, or your own Teknik Core.</p>${status}
<div class="dl-hero">${primaries}</div></section>

<h2 class="dl-h2" id="apps">Teknik for desktop and phones</h2>
<p class="dl-sub">One app. On Windows, macOS and Linux it includes Code (the editor) and, if you choose, Teknik Core on this computer. On Android, iPhone and iPad it is chat, Waiting for you and the folders on your linked computers.</p>
<div class="dl-grid">${cards}</div>

<h2 class="dl-h2" id="teknik-code">Code, inside Teknik</h2>
<p class="dl-sub">Open a project folder with File, Open folder, or from Code in the sidebar. Each folder gets its own window with a file tree, tabs, search, a terminal, git and language servers. The AI panel shows every change for you to accept or reject, and its chats appear in your Teknik history. In a terminal, the <a href="#cli">teknik code command</a> does the same job.</p>

<h2 class="dl-h2" id="teknik-core">Teknik Core on this computer</h2>
<p class="dl-sub">When Teknik starts for the first time it asks how you want to use it: Just chat, Connect to a Teknik Core, or Run Teknik Core on this computer. Nothing is picked for you. The last choice downloads Teknik Core (about 60 MB) and then only the models you pick. Your chats, Crew and tools stay on this computer, and your phone can use it too. It can also lend this computer's GPU to a Teknik Core somewhere else. You can change your choice later with Teknik, Change server.</p>
<p class="dl-sub">Already using the Teknik Code or Teknik Core app? Their last update offers to move you to Teknik. Your settings come along, and Teknik Core keeps its chats and models where they are.${oldLine}</p>

<section class="prose" id="cli">
<h2>The teknik command</h2>
<p>Everything Teknik does, in a terminal: chats, Code with <code>teknik code</code>, memory, projects, settings and this computer's models. The installer asks what to set up and which Teknik Core to use. Nothing is picked for you.</p>
${codeBlock('curl -fsSL https://teknik.sh/install/teknik.sh | bash', 'Linux and macOS')}
${codeBlock('& ([scriptblock]::Create((irm https://teknik.sh/install/teknik.ps1)))', 'Windows (PowerShell)')}
${codeBlock('teknik', 'Then')}
${codeBlock('cd my-project && teknik code', 'Code in a project folder')}
<p>A Teknik Core serves its own copy with its address filled in, at <code>https://YOUR-CORE/install/teknik.sh</code>. The older <code>teknik-code</code> command still works.</p>
</section>

<section class="prose" id="web-app">
<h2>Web app on any device</h2>
<p>Teknik on the web runs in the browser and installs like an app. Open your own Teknik Core's address, or <a href="https://chat.teknik.sh/">chat.teknik.sh</a> to use your own AI key in the browser, then:</p>
<ul>
<li><strong>iPhone and iPad:</strong> in Safari, tap Share, then Add to Home Screen.</li>
<li><strong>Android:</strong> in Chrome, open the menu and choose Install app (or Add to Home screen).</li>
<li><strong>Desktop:</strong> in Chrome or Edge, click the install icon at the right end of the address bar.</li>
</ul>
</section>

<section class="prose" id="ios-sideload">
<h2>Sideload the iPhone and iPad app</h2>
<p><code>Teknik-ios-unsigned.ipa</code> is Teknik for iPhone and iPad without a signature. Apple only runs signed apps, so a sideloading tool signs it for your own device with your own Apple ID while it installs it. No paid developer account is needed, and nothing is sent to us.</p>
<ol>
<li>On your computer, download <code>Teknik-ios-unsigned.ipa</code> from the iPhone and iPad card above.</li>
<li>Install a sideloading tool, for example AltStore, SideStore or Sideloadly, and follow its own setup. Any tool that signs an .ipa with your Apple ID works.</li>
<li>Connect your iPhone or iPad, open the .ipa in the tool and sign in with your Apple ID when it asks. A free Apple ID is enough.</li>
<li>On the iPhone or iPad: Settings, General, VPN and Device Management, then trust your Apple ID. On iOS 16 and later, turn on Developer Mode in Settings, Privacy and Security when iOS asks.</li>
<li>Open Teknik and connect it to your own Teknik Core or your own AI, the same as on any other device.</li>
</ol>
<p>With a free Apple ID the signature lasts 7 days. After that the app does not open until you refresh it in the tool (some tools can refresh it from the phone itself). Your settings stay. A free Apple ID can also keep only a few sideloaded apps at a time. If that is too much bother, the web app above does the same job and never expires.</p>
</section>

<section class="prose" id="extension">
<h2>Browser extension</h2>
<p>A side panel that can read the page you are on when you ask it to. After loading it, open the side panel and choose Just chat (your own AI key) or Connect to a Teknik Core. With a Core, the extension shows a code that you approve in Teknik under Settings, API keys (pasting a key also works).</p>
</section>
<div class="dl-grid dl-ext">
<div class="dl-card" id="chrome" data-browser="chrome">
  <div class="dl-card-head"><strong>Teknik for Chrome</strong>${asset('teknik-chrome.zip') ? `<span class="dl-size">${esc(R.fmtSize(asset('teknik-chrome.zip').size))}</span>` : ''}</div>
  <span class="dl-detail">Also Edge, Brave and other Chromium browsers</span>
  <div class="cta-row"><a class="btn primary" href="${esc(chromeZip)}">${ICONS.download}<span>teknik-chrome.zip</span></a></div>
  <p class="dl-note">Unzip it into a folder you will keep. Open <code>chrome://extensions</code>, turn on Developer mode, click Load unpacked and pick the folder.</p>
</div>
<div class="dl-card" id="firefox" data-browser="firefox">
  <div class="dl-card-head"><strong>Teknik for Firefox</strong>${asset('teknik-firefox.zip') ? `<span class="dl-size">${esc(R.fmtSize(asset('teknik-firefox.zip').size))}</span>` : ''}</div>
  <span class="dl-detail">Firefox on Windows, macOS and Linux</span>
  <div class="cta-row">${firefoxZip ? `<a class="btn primary" href="${esc(firefoxZip)}">${ICONS.download}<span>teknik-firefox.zip</span></a>` : '<span class="btn disabled">Comes with the next release</span>'}</div>
  <p class="dl-note">Not on the Firefox add-ons site yet, so Firefox loads it as a temporary add-on: unzip it, open <code>about:debugging</code>, choose This Firefox, then Load Temporary Add-on and pick <code>manifest.json</code>. Firefox removes it when it closes, so load it again after a restart.</p>
</div>
<div class="dl-card" id="safari" data-browser="safari">
  <div class="dl-card-head"><strong>Safari</strong></div>
  <span class="dl-detail">No Safari version</span>
  <div class="cta-row"><a class="btn" href="#web-app">Use the web app</a></div>
  <p class="dl-note">There is no Teknik extension for Safari. On a Mac, iPhone or iPad, use Teknik on the web, or the desktop app on a Mac.</p>
</div>
</div>

<section class="prose" id="self-host">
<h2>Run your own Teknik Core</h2>
<p>One command on a Linux server or home box installs the core, the web app, history, tools and web search with Docker:</p>
${codeBlock('curl -fsSL https://teknik.sh/install/self-host.sh | bash', 'Self-host')}
<p>The <a href="#cli">teknik installer</a> can do the same as one of its choices. Your core then serves its own installers, already set up with its address:</p>
${codeBlock('curl -fsSL https://YOUR-CORE/install/teknik.sh | bash', 'The teknik command, from your core')}
${codeBlock('curl -fsSL https://YOUR-CORE/install/core.sh | bash -s -- --token tn_...', 'Teknik Core without a window, on a Linux computer with a GPU')}
<p>More in the <a href="/docs">docs</a>. Source: <a href="/code/core">browse Core</a>, <a href="/code">every project</a>, or <a href="/code/all/archive/main.zip">download it all as a ZIP</a>.</p>
</section>`;
  return page({ title: 'Download', body, path: '/download', active: '/download', description: 'Download Teknik for Windows, macOS, Linux and Android, the teknik command, the browser extension and the web app.' });
}

function docs() {
  const toc = [['overview', 'Overview'], ['server', 'Install Teknik Core'], ['engine', 'Join your computer'], ['models', 'Models'], ['apps', 'Connect apps'], ['api', 'API'], ['tools', 'Tools and approvals'], ['security', 'Security']];
  const body = `<div class="docs">
<aside class="docs-toc"><nav aria-label="On this page">${toc.map(([id, l]) => `<a href="#${id}">${l}</a>`).join('')}</nav></aside>
<article class="prose">
<h1>Self-hosting guide</h1>
<p class="lede">Run Teknik Core on your computer or a small server, and let a computer with a GPU (also running Teknik Core) do the thinking.</p>

<h2 id="overview">Overview</h2>
<p>Teknik Core is one Node.js service. It keeps conversations, memory and settings in PostgreSQL, routes model requests, and runs tools. A computer that runs the models (Teknik Core on your PC, joined to the server) connects out to it over a WebSocket, so nothing on your home network is exposed. Teknik Core on your computer runs inside the Teknik desktop app with its own built-in database; this page covers Teknik Core for servers.</p>
<pre class="ascii">apps (web, Chrome, terminal, scripts)
        |  HTTPS, OpenAI-compatible + /api
   Teknik Core  (server: Node.js + PostgreSQL)
        |  WebSocket, opened BY your computer
   Teknik Core on your PC -> llama-swap -> llama.cpp  (your GPU)</pre>

<h2 id="server">Install Teknik Core for servers</h2>
<p>One command on a fresh Ubuntu or Debian server (1 CPU and 1 GB of RAM is enough; the AI runs on your computer or at your provider):</p>
${codeBlock('curl -fsSL https://teknik.sh/install/self-host.sh | bash', 'Server')}
<p>It installs Docker if needed, puts Teknik in <code>/opt/teknik</code>, asks for a domain and a web app password, and starts four containers: Teknik Core (API and web app), PostgreSQL, SearXNG for private web search, and Caddy for automatic HTTPS when you give a domain. Without a domain it serves plain http on port 3420. At the end it prints your address, an API key and a computer token, once.</p>
${codeBlock(`curl -fsSL https://teknik.sh/install/self-host.sh | bash -s -- --domain ai.example.com --password 'a long password' --yes`, 'Unattended')}
<ul>
<li><strong>Upgrade:</strong> run the same command again. Your data stays in Docker volumes.</li>
<li><strong>More keys:</strong> <code>cd /opt/teknik && docker compose exec core node bin/teknik.js key create laptop</code></li>
<li><strong>Logs:</strong> <code>cd /opt/teknik && docker compose logs -f core</code></li>
<li><strong>No GPU:</strong> add a provider (OpenRouter, OpenAI, Anthropic, Groq, a vLLM box) in Teknik under Settings, Providers.</li>
<li><strong>Without Docker:</strong> Node.js 18+, PostgreSQL 14+, <code>npm install</code>, a <code>.env</code> with <code>DATABASE_URL</code> and <code>TEKNIK_PUBLIC_URL</code>, then <code>npm start</code> behind nginx or Caddy on port 3420. Full steps in <a href="/code/docs/blob/main/docs/self-host.md">docs/self-host.md</a>.</li>
</ul>

<h2 id="engine">Join your computer to it</h2>
<p>A computer with a GPU runs the models and connects out to your server. On Windows, macOS or a Linux desktop, install Teknik Core there, choose "Join another Teknik Core", then pair it with a code from Settings, Install. On a Linux machine without a desktop, use the computer token the server installer printed and run the installer for Teknik Core without a window. It installs the Vulkan driver, llama.cpp, llama-swap, the models and two systemd user services.</p>
${codeBlock('cd /opt/teknik && docker compose exec core node bin/teknik.js engine-token create my-computer', 'Server (if you need another token)')}
${codeBlock('curl -fsSL https://ai.example.com/install/core.sh | bash -s -- --token tn_...', 'Teknik Core without a window (Linux)')}
<p>Options: <code>--models main,coder,fast</code>, <code>--voice</code>, <code>--images</code>, <code>--name</code>. Edit <code>~/.config/teknik/llama-swap.yaml</code> to tune VRAM: raise <code>--n-cpu-moe</code> if a model does not fit, lower it for speed.</p>

<h2 id="models">Models</h2>
<table><thead><tr><th>Role</th><th>Default model</th><th>Use</th></tr></thead><tbody>
<tr><td><code>main</code></td><td>Qwen3-VL-30B-A3B</td><td>Main: the everyday brain, reads images</td></tr>
<tr><td><code>coder</code></td><td>Qwen3-Coder-30B-A3B</td><td>Coder: coding agent</td></tr>
<tr><td><code>quick</code></td><td>gpt-oss-20b</td><td>Quick: fast replies</td></tr>
</tbody></table>
<p>Roles are aliases in <code>models.json</code>; the old names <code>teknik</code>, <code>teknik-code</code> and <code>teknik-fast</code> still work. Any model your computer offers also works by its own name. A 16 GB GPU with 64 GB of RAM runs all three, one at a time.</p>

<h2 id="apps">Connect apps</h2>
<ul>
<li><strong>Teknik:</strong> open your Core's address and sign in, or use the desktop and phone apps. Install the web version from the browser menu on desktop or phone.</li>
<li><strong>Chrome and Firefox:</strong> load the extension, then choose Connect to a Teknik Core and type your Core's address. The extension shows a code that you approve in Teknik under Settings, API keys (pasting a key also works).</li>
<li><strong>Anything OpenAI-compatible:</strong> base URL <code>https://ai.example.com/v1</code>, your key, model <code>main</code>.</li>
</ul>

<h2 id="api">API</h2>
<p>All routes need <code>Authorization: Bearer tk_...</code> except <code>/health</code> and <code>/install</code>.</p>
<table><thead><tr><th>Route</th><th>What it does</th></tr></thead><tbody>
<tr><td><code>GET /v1/models</code>, <code>POST /v1/chat/completions</code></td><td>OpenAI-compatible, streaming supported</td></tr>
<tr><td><code>/api/conversations</code></td><td>Saved chats, shared by every app; sending streams events: start, reasoning, delta, tool_call, approval_required, tool_result, done</td></tr>
<tr><td><code>/api/files</code></td><td>Uploads for images and attachments</td></tr>
<tr><td><code>/api/memories</code>, <code>/api/settings</code></td><td>Long-term memory and custom instructions</td></tr>
<tr><td><code>/api/schedules</code></td><td>Prompts that run on a cron schedule</td></tr>
<tr><td><code>/api/audio/transcribe</code>, <code>/api/audio/speech</code></td><td>Voice in and out (needs the voice models on your computer)</td></tr>
<tr><td><code>GET /api/status</code></td><td>Connected computers, models and available features</td></tr>
</tbody></table>
<p>The full contract is in <a href="/code/docs/blob/main/docs/contracts.md">docs/contracts.md</a>.</p>

<h2 id="tools">Tools and approvals</h2>
<p>Chat mode can search the web (your own SearXNG), read public pages, remember things and make images. Hands-on mode adds four computer tools that work only inside one workspace folder on your computer: run a command, read, write and list files. Commands and file writes wait for your Allow unless you turn on auto-approve for them. Scheduled runs never get approval tools.</p>

<h2 id="security">Security</h2>
<ul>
<li>Only hashes of API keys, computer tokens and session cookies are stored.</li>
<li>The page reader blocks private and loopback addresses at connect time, so the AI cannot reach services on your server.</li>
<li>Commands on your computer run in bubblewrap when it is installed: the system is read-only, the workspace is writable.</li>
<li>Web sessions use HttpOnly, SameSite cookies and a header check against cross-site requests.</li>
</ul>
</article></div>`;
  return page({ title: 'Docs', body, path: '/docs', active: '/docs', wide: true, description: 'Run Teknik Core on your computer or a server, and join your computers to it.' });
}

function notFound() {
  return page({ title: 'Not found', body: `<section class="placeholder"><h1>Page not found</h1><p>That page does not exist, or it moved.</p><div class="cta-row"><a class="btn primary" href="/">Go home</a></div></section>` });
}

module.exports = { home, toolsIndex, toolPage, chat, cloud, download, docs, notFound, TOOLS };
