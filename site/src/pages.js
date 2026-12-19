'use strict';
// Marketing, tool, docs and download pages.
const { page, esc, ICONS, codeBlock } = require('./layout');

const GH = 'https://github.com/teknikii/teknik-ai';

const TOOLS = [
  {
    slug: 'chat', name: 'Teknik Chat', kind: 'Web app',
    tagline: 'A full chat app that runs in your browser and talks to the AI you choose.',
    blurb: 'Streaming answers, code highlighting, image input, memory and a clean phone layout. Point it at your own API key or a model running on your own machine.',
    img: 'app-desktop-chat.webp', imgAlt: 'Teknik Chat with a code answer',
    status: 'Available at chat.teknik.sh',
    open: { href: 'https://chat.teknik.sh/', label: 'Open Teknik Chat' },
    more: { href: '/download', label: 'Desktop and phone apps' },
    points: ['Works on desktop and phone, installable as an app', 'Your key and chats stay in your browser', 'Any OpenAI-compatible endpoint (OpenAI, OpenRouter, Groq, Ollama, llama.cpp, LM Studio, vLLM) or Anthropic'],
  },
  {
    slug: 'core', name: 'Teknik Core', kind: 'Self-hosted server',
    tagline: 'Your own AI hub: history, tools and a link to the GPU in your home PC.',
    blurb: 'Run the core on any small server. Your home PC connects out to it, so you never open a port at home. Every Teknik app then shares one history, one memory and one set of tools.',
    img: 'app-desktop-approval.webp', imgAlt: 'A PC command waiting for approval in Cowork mode',
    status: 'Available',
    points: ['OpenAI-compatible API for any tool you already use', 'Cowork mode: the AI works in a folder on your PC, you approve each command', 'Web search, memory, schedules, voice and image tools'],
  },
  {
    slug: 'chrome', name: 'Teknik for Chrome', kind: 'Browser extension',
    tagline: 'Ask about the page you are on, in a side panel.',
    blurb: 'Read the current page or a screenshot of it, ask about a selection from the right-click menu, and keep the chat in the side panel while you browse.',
    img: 'ext-04-page.webp', imgAlt: 'The Chrome side panel answering about the current page',
    status: 'Available, load unpacked',
    points: ['Use this page and Screenshot buttons', 'Right-click: Ask Teknik about selection, Summarize this page', 'Only reads a page when you ask it to'],
  },
  {
    slug: 'code', name: 'Teknik Code', kind: 'Terminal agent, desktop editor coming',
    tagline: 'A coding agent for your terminal, and soon a fast desktop editor.',
    blurb: 'Teknik Code sets up an open-source terminal agent wired to your own models. A from-scratch desktop editor with the same agent built in is in the works.',
    img: 'app-settings-install.webp', imgAlt: 'Install commands in Teknik settings',
    status: 'Terminal: available. Editor: in development',
    points: ['Reads, edits and runs code in your project', 'Uses any model you connect, local or hosted', 'MIT licensed, like everything here'],
  },
];

function toolCard(t) {
  return `<a class="tool-card" href="/tools/${t.slug}">
  <div class="tool-shot"><img src="/static/img/${t.img}" alt="${esc(t.imgAlt)}" loading="lazy"></div>
  <div class="tool-body">
    <div class="kind">${esc(t.kind)}</div>
    <h3>${esc(t.name)}</h3>
    <p>${esc(t.tagline)}</p>
    <span class="more">Learn more ${ICONS.arrow}</span>
  </div>
</a>`;
}

function home() {
  const body = `
<section class="hero">
  <div class="hero-copy">
    <p class="eyebrow">Open source. MIT licensed.</p>
    <h1>AI tools you run with <span class="accent">your own AI</span>.</h1>
    <p class="lede">A chat app, a self-hosted AI hub, a browser extension and a coding agent. Bring your API key, or run models on your own GPU. Nothing goes through us.</p>
    <div class="cta-row">
      <a class="btn primary" href="/download">${ICONS.download}<span>Download</span></a>
      <a class="btn" href="/tools">Explore the tools</a>
      <a class="btn" href="/code">${ICONS.folder}<span>Browse the code</span></a>
    </div>
  </div>
  <div class="hero-shot">
    <picture>
      <source srcset="/static/img/app-desktop-light.webp" media="(prefers-color-scheme: light)">
      <img src="/static/img/app-desktop-approval.webp" alt="Teknik Chat in Cowork mode asking to run a command" width="1600" height="1000">
    </picture>
    <img class="hero-phone" src="/static/img/app-phone-chat.webp" alt="Teknik Chat on a phone" loading="lazy">
  </div>
</section>

<section class="strip" aria-label="Highlights">
  <div><strong>Your AI</strong><span>OpenAI, OpenRouter, Ollama, llama.cpp or anything OpenAI-compatible</span></div>
  <div><strong>Your hardware</strong><span>Point it at the GPU in your own PC, no ports opened</span></div>
  <div><strong>Your data</strong><span>History lives in your browser or on your own server</span></div>
  <div><strong>Your code</strong><span>MIT licensed, fork it, ship it, sell it</span></div>
</section>

<section class="section">
  <div class="section-head"><h2>The tools</h2><p>Use one, or connect them all to your own Teknik Core so they share history, memory and tools.</p></div>
  <div class="tool-grid">${TOOLS.map(toolCard).join('')}</div>
  <a class="cloud-strip" href="/cloud"><span class="status-pill soon">Coming soon</span><strong>Teknik Cloud</strong><span>Hosted storage and sync for your Teknik tools.</span>${ICONS.arrow}</a>
</section>

<section class="section how">
  <div class="section-head"><h2>How it fits together</h2><p>Every app speaks the same API. Start in the browser, pick it up in the terminal.</p></div>
  <div class="diagram" role="img" aria-label="Apps connect to Teknik Core or straight to your AI provider; Core connects to your home PC">
    <div class="d-row">
      <div class="d-box">Teknik Chat</div><div class="d-box">Teknik for Chrome</div><div class="d-box">Teknik Code</div><div class="d-box">Your own scripts</div>
    </div>
    <div class="d-line"></div>
    <div class="d-row"><div class="d-box core">Teknik Core <small>or any OpenAI-compatible endpoint</small></div></div>
    <div class="d-line"></div>
    <div class="d-row"><div class="d-box">Your API key</div><div class="d-box">Your home PC GPU <small>llama.cpp, Vulkan or CUDA</small></div></div>
  </div>
</section>

<section class="section split">
  <div>
    <h2>You approve what it does</h2>
    <p>In Cowork mode the AI can run commands and edit files on your PC, inside one workspace folder, in a sandbox. Every command waits for your Allow, unless you choose otherwise.</p>
    <a class="text-link" href="/tools/core">How Cowork works ${ICONS.arrow}</a>
  </div>
  <img src="/static/img/ext-02-approval.webp" alt="An approval card with Allow and Deny" loading="lazy" width="800" height="500" class="framed narrow">
</section>

<section class="section open">
  <div class="open-card">
    <h2>Read every line</h2>
    <p>The source is browsable right here, project by project, with history, diffs and downloads.</p>
    <div class="cta-row"><a class="btn primary" href="/code">Browse the code</a><a class="btn" href="/code/all/archive/main.zip">${ICONS.download}<span>Download all of it (ZIP)</span></a></div>
  </div>
</section>`;
  return page({ title: '', body, path: '/', active: '' });
}

function toolsIndex() {
  const body = `<section class="page-head"><h1>Tools</h1><p>Open-source apps that work with the AI you already have.</p></section>
<div class="tool-grid">${TOOLS.map(toolCard).join('')}</div>`;
  return page({ title: 'Tools', body, path: '/tools', active: '/tools', description: 'Teknik Chat, Teknik Core, Teknik for Chrome and Teknik Code.' });
}

const INSTALL = {
  chat: () => `
<h2>Use it</h2>
<p>The browser version runs entirely on this page: you paste your endpoint and key, and the app calls your provider straight from your browser. Open it at <a href="https://chat.teknik.sh/">chat.teknik.sh</a>.</p>
<p>Already running your own Teknik Core? Its web app is built in: open your core's address in a browser and sign in.</p>
<h2>Works with</h2>
<ul class="checks"><li>OpenAI and OpenRouter API keys</li><li>Ollama (<code>OLLAMA_ORIGINS</code> must allow the page)</li><li>llama.cpp <code>llama-server</code>, LM Studio, vLLM and other OpenAI-compatible servers</li></ul>`,
  core: () => `
<h2>Install the core on a server</h2>
<p>One command on a fresh Ubuntu or Debian server. It installs Docker if needed, asks for a domain (optional) and a password, and starts Teknik Core with PostgreSQL and private web search. Point your domain at the server first to get HTTPS automatically.</p>
${codeBlock('curl -fsSL https://teknik.sh/install/self-host.sh | bash', 'Server')}
<p>It prints your web address, an API key and a node token once. Run the same command again to upgrade. Prefer no Docker? See the <a href="/docs#server">docs</a>.</p>
<h2>Connect your home PC</h2>
<p>Your core serves its own installer. It sets up llama.cpp with your GPU, llama-swap, the models and a small connector that dials out to your core.</p>
${codeBlock('curl -fsSL https://YOUR-CORE/install/node.sh | bash -s -- --token tn_...', 'Home PC (Linux)')}
<p>Add <code>--voice</code> or <code>--images</code> for speech and image generation. See the <a href="/docs#home-pc">docs</a> for VRAM tuning.</p>
<h2>Use it from anything</h2>
<p>The core is OpenAI-compatible. Base URL <code>https://YOUR-CORE/v1</code>, an API key from your settings, model <code>teknik</code>.</p>`,
  chrome: () => `
<h2>Install</h2>
<ol class="steps">
  <li>Download <a href="/install/teknik-chrome.zip">teknik-chrome.zip</a> and unzip it.</li>
  <li>Open <code>chrome://extensions</code> and turn on Developer mode.</li>
  <li>Click Load unpacked and pick the unzipped folder.</li>
  <li>Open the side panel, enter your core address and an API key.</li>
</ol>
<p>Works in Chrome, Edge, Brave and other Chromium browsers.</p>`,
  code: () => `
<h2>Terminal agent</h2>
<p>Installs an open-source terminal coding agent and points it at your models. Run it inside any project folder.</p>
${codeBlock('curl -fsSL https://YOUR-CORE/install/code.sh | bash', 'Linux and macOS')}
${codeBlock('teknik-code', 'Then, in your project')}
<h2>Desktop editor</h2>
<p>A fast, from-scratch desktop editor with the agent built in. Follow along in <a href="/code">the code</a>.</p>`,
};

function toolPage(slug) {
  const t = TOOLS.find((x) => x.slug === slug);
  if (!t) return null;
  const body = `
<nav class="crumbs"><a href="/tools">Tools</a><span>/</span><span>${esc(t.name)}</span></nav>
<section class="tool-hero">
  <div>
    <div class="kind">${esc(t.kind)}</div>
    <h1>${esc(t.name)}</h1>
    <p class="lede">${esc(t.tagline)}</p>
    <p>${esc(t.blurb)}</p>
    <span class="status-pill">${esc(t.status)}</span>
    ${t.open ? `<div class="cta-row"><a class="btn primary" href="${esc(t.open.href)}">${esc(t.open.label)}</a>${t.more ? `<a class="btn" href="${esc(t.more.href)}">${esc(t.more.label)}</a>` : ''}</div>` : ''}
  </div>
  <img class="framed" src="/static/img/${t.img}" alt="${esc(t.imgAlt)}">
</section>
<ul class="points">${t.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>
<section class="prose">${INSTALL[slug]()}</section>`;
  return page({ title: t.name, body, path: `/tools/${slug}`, active: '/tools', description: t.tagline });
}

function cloud() {
  const body = `<section class="placeholder cloud">
  <span class="status-pill soon">Coming soon</span>
  <h1>Teknik Cloud</h1>
  <p class="lede">Hosted storage and sync for your Teknik tools.</p>
  <ul class="checks left">
    <li>Your files, chats and settings in sync across desktop, phone and browser</li>
    <li>Share files and folders with a link</li>
    <li>Works alongside your own Teknik Core, or on its own</li>
  </ul>
  <div class="cta-row"><a class="btn primary" href="/tools">See the tools available today</a></div>
</section>`;
  return page({ title: 'Cloud', body, path: '/cloud', active: '/cloud', description: 'Teknik Cloud: hosted storage and sync for your Teknik tools. Coming soon.' });
}

function chat() {
  const body = `<section class="placeholder">
  <span class="logo-mark big" aria-hidden="true"></span>
  <h1>Teknik Chat in your browser</h1>
  <p>A chat app that calls your own AI straight from this page, with your key kept in your browser. Open it at chat.teknik.sh.</p>
  <div class="cta-row"><a class="btn primary" href="/tools/chat">What it does</a><a class="btn" href="/tools/core">Self-host instead</a></div>
</section>`;
  return page({ title: 'Chat', body, path: '/chat', description: 'Teknik Chat runs in your browser with your own AI.' });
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
  }).join('') + `<a class="btn primary big dl-primary" data-os="ios" href="#web-app" hidden><span>Install on iPhone or iPad</span></a>`;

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
  }).join('');

  // Teknik Code editor builds live in the same release (TeknikCode-* files); until a release has them, say so.
  const hasEditor = R.EDITOR_PLATFORMS.some((p) => asset(p.file));
  const editorSection = hasEditor
    ? `<p class="dl-sub">A fast, open-source editor with an AI panel that uses your own AI, git built in and change-by-change review. Same unsigned-build notes as the apps above.</p><div class="dl-grid">${R.EDITOR_PLATFORMS.map((p) => {
      const a = asset(p.file); const alt = p.alt && asset(p.alt.file);
      return `<div class="dl-card" data-os="${p.os}">
  <div class="dl-card-head"><strong>${esc(p.label)}</strong>${a ? `<span class="dl-size">${esc(R.fmtSize(a.size))}</span>` : ''}</div>
  <span class="dl-detail">${esc(p.detail)}</span>
  <div class="cta-row">${a ? `<a class="btn primary" href="${esc(link(p.file))}">${ICONS.download}<span>${p.file.endsWith('.exe') ? 'Installer' : 'Download'}</span></a>${alt ? `<a class="btn" href="${esc(link(p.alt.file))}">${esc(p.alt.label)}</a>` : ''}` : '<span class="dl-detail">Coming with the next release</span>'}</div>
</div>`;
    }).join('')}</div>`
    : `<p class="dl-sub">A fast, open-source editor with an AI panel that uses your own AI, git built in and change-by-change review. Coming with the next release for Windows, macOS and Linux. Read about it on <a href="/tools/code">the Teknik Code page</a> or follow along in the <a href="/changelog">changelog</a>.</p>`;

  // Teknik Core desktop app: same pattern as the editor section.
  const hasCore = R.CORE_PLATFORMS.some((p) => asset(p.file));
  const coreIntro = 'Run your own AI on this computer, like Ollama: one app that keeps your chats, Crew and tools, downloads models that fit your GPU, and starts or stops the AI from the tray. It can also lend your GPU to a Teknik Core on a server.';
  const coreSection = hasCore
    ? `<p class="dl-sub">${esc(coreIntro)} Same unsigned-build notes as the apps above.</p><div class="dl-grid">${R.CORE_PLATFORMS.map((p) => {
      const a = asset(p.file); const alt = p.alt && asset(p.alt.file);
      return `<div class="dl-card" data-os="${p.os}">
  <div class="dl-card-head"><strong>${esc(p.label)}</strong>${a ? `<span class="dl-size">${esc(R.fmtSize(a.size))}</span>` : ''}</div>
  <span class="dl-detail">${esc(p.detail)}</span>
  <div class="cta-row">${a ? `<a class="btn primary" href="${esc(link(p.file))}">${ICONS.download}<span>${p.file.endsWith('.exe') ? 'Installer' : 'Download'}</span></a>${alt ? `<a class="btn" href="${esc(link(p.alt.file))}">${esc(p.alt.label)}</a>` : ''}` : '<span class="dl-detail">Coming with the next release</span>'}</div>
</div>`;
    }).join('')}</div>`
    : `<p class="dl-sub">${esc(coreIntro)} Coming with the next release for Windows, macOS and Linux.</p>`;

  const chromeZip = asset('teknik-chrome.zip') ? link('teknik-chrome.zip') : '/install/teknik-chrome.zip';
  const status = has
    ? `<p class="dl-version">${rel.preview ? 'Preview' : 'Latest'}: <a href="${esc(rel.url)}">${esc(rel.preview ? (rel.name || rel.tag) : rel.tag)}</a>${when ? `, ${when}` : ''}.${asset('SHA256SUMS') ? ` <a href="${esc(link('SHA256SUMS'))}">Checksums</a>` : ''}${rel.preview ? ' Other platforms arrive with the first full release.' : ''}</p>`
    : `<p class="dl-version">Builds coming soon (see the <a href="/changelog">changelog</a>); until then the web app below works everywhere.</p>`;

  const body = `<section class="page-head"><h1>Download Teknik</h1><p>Free and MIT licensed. Every app works with your own AI: your API key or a model on your own machine.</p>${status}
<div class="dl-hero">${primaries}</div></section>

<h2 class="dl-h2">Desktop and Android apps</h2>
<div class="dl-grid">${cards}</div>

<h2 class="dl-h2" id="teknik-core">Teknik Core (run AI on this computer)</h2>
${coreSection}

<h2 class="dl-h2" id="teknik-code">Teknik Code (desktop editor)</h2>
${editorSection}

<section class="prose" id="web-app">
<h2>Web app on any device</h2>
<p>Teknik Chat runs in the browser and installs like an app. Open <a href="https://chat.teknik.sh/">chat.teknik.sh</a> (or your own Teknik Core), then:</p>
<ul>
<li><strong>iPhone and iPad:</strong> in Safari, tap Share, then Add to Home Screen.</li>
<li><strong>Android:</strong> in Chrome, open the menu and choose Install app (or Add to Home screen).</li>
<li><strong>Desktop:</strong> in Chrome or Edge, click the install icon at the right end of the address bar.</li>
</ul>
</section>

<section class="prose" id="chrome">
<h2>Teknik for Chrome</h2>
<div class="cta-row"><a class="btn primary" href="${esc(chromeZip)}">${ICONS.download}<span>teknik-chrome.zip</span></a></div>
<ol>
<li>Unzip it into a folder you will keep.</li>
<li>Open <code>chrome://extensions</code> and turn on Developer mode.</li>
<li>Click Load unpacked and pick the folder.</li>
<li>Open the Teknik side panel and choose Teknik Core (address + API key) or Your own AI.</li>
</ol>
</section>

<section class="prose" id="self-host">
<h2>Run your own Teknik Core</h2>
<p>One command on a Linux server or home box installs the core, the web app, history, tools and web search with Docker:</p>
${codeBlock('curl -fsSL https://teknik.sh/install/self-host.sh | bash', 'Self-host')}
<p>Your core then serves its own installers, already set up with its address:</p>
${codeBlock('curl -fsSL https://YOUR-CORE/install/code.sh | bash', 'Teknik Code (terminal agent)')}
${codeBlock('curl -fsSL https://YOUR-CORE/install/node.sh | bash -s -- --token tn_...', 'Home PC with a GPU')}
<p>More in the <a href="/docs">docs</a>. Source: <a href="/code/core">browse Core</a>, <a href="/code">every project</a>, or <a href="/code/all/archive/main.zip">download it all as a ZIP</a>.</p>
</section>`;
  return page({ title: 'Download', body, path: '/download', active: '/download', description: 'Download Teknik for Windows, macOS, Linux, Android, Chrome and the web.' });
}

function docs() {
  const toc = [['overview', 'Overview'], ['server', 'Install the core'], ['home-pc', 'Connect a home PC'], ['models', 'Models'], ['apps', 'Connect apps'], ['api', 'API'], ['tools', 'Tools and approvals'], ['security', 'Security']];
  const body = `<div class="docs">
<aside class="docs-toc"><nav aria-label="On this page">${toc.map(([id, l]) => `<a href="#${id}">${l}</a>`).join('')}</nav></aside>
<article class="prose">
<h1>Self-hosting guide</h1>
<p class="lede">Run Teknik Core on a small server and let the GPU in your home PC do the thinking.</p>

<h2 id="overview">Overview</h2>
<p>Teknik Core is one Node.js service. It keeps conversations, memory and settings in PostgreSQL, routes model requests, and runs tools. A home PC runs the models with llama.cpp and a small connector, <code>teknik-node</code>, that opens an outgoing WebSocket to the core. Nothing at home listens on the internet.</p>
<pre class="ascii">apps (web, Chrome, terminal, scripts)
        |  HTTPS, OpenAI-compatible + /api
   Teknik Core  (server: Node.js + PostgreSQL)
        |  WebSocket, opened BY the PC
   teknik-node -> llama-swap -> llama.cpp  (home PC GPU)</pre>

<h2 id="server">Install the core</h2>
<p>One command on a fresh Ubuntu or Debian server (1 CPU and 1 GB of RAM is enough; the AI runs on your PC or at your provider):</p>
${codeBlock('curl -fsSL https://teknik.sh/install/self-host.sh | bash', 'Server')}
<p>It installs Docker if needed, puts Teknik in <code>/opt/teknik</code>, asks for a domain and a web app password, and starts four containers: Teknik Core (API and web app), PostgreSQL, SearXNG for private web search, and Caddy for automatic HTTPS when you give a domain. Without a domain it serves plain http on port 3420. At the end it prints your address, an API key and a node token, once.</p>
${codeBlock(`curl -fsSL https://teknik.sh/install/self-host.sh | bash -s -- --domain ai.example.com --password 'a long password' --yes`, 'Unattended')}
<ul>
<li><strong>Upgrade:</strong> run the same command again. Your data stays in Docker volumes.</li>
<li><strong>More keys:</strong> <code>cd /opt/teknik && docker compose exec core node bin/teknik.js key create laptop</code></li>
<li><strong>Logs:</strong> <code>cd /opt/teknik && docker compose logs -f core</code></li>
<li><strong>No GPU:</strong> add any OpenAI-compatible endpoint (OpenRouter, OpenAI, Groq, a vLLM box) to <code>TEKNIK_DIRECT_BACKENDS</code> in <code>/opt/teknik/.env</code> and rerun the command. A settings page for providers is coming.</li>
<li><strong>Without Docker:</strong> Node.js 18+, PostgreSQL 14+, <code>npm install</code>, a <code>.env</code> with <code>DATABASE_URL</code> and <code>TEKNIK_PUBLIC_URL</code>, then <code>npm start</code> behind nginx or Caddy on port 3420. Full steps in <a href="/code/teknik-ai/blob/main/docs/self-host.md">docs/self-host.md</a>.</li>
</ul>

<h2 id="home-pc">Connect a home PC</h2>
<p>Use the node token the server installer printed, then run the installer on the PC. It installs the Vulkan driver, llama.cpp, llama-swap, the models and two systemd user services.</p>
${codeBlock('cd /opt/teknik && docker compose exec core node bin/teknik.js node-token create home-pc', 'Server (if you need another token)')}
${codeBlock('curl -fsSL https://ai.example.com/install/node.sh | bash -s -- --token tn_...', 'Home PC')}
<p>Options: <code>--models main,coder,fast</code>, <code>--voice</code>, <code>--images</code>, <code>--name</code>. Edit <code>~/.config/teknik/llama-swap.yaml</code> to tune VRAM: raise <code>--n-cpu-moe</code> if a model does not fit, lower it for speed.</p>

<h2 id="models">Models</h2>
<table><thead><tr><th>Name</th><th>Default model</th><th>Use</th></tr></thead><tbody>
<tr><td><code>teknik</code></td><td>Qwen3-VL-30B-A3B</td><td>Main, reads images</td></tr>
<tr><td><code>teknik-code</code></td><td>Qwen3-Coder-30B-A3B</td><td>Coding agent</td></tr>
<tr><td><code>teknik-fast</code></td><td>gpt-oss-20b</td><td>Quick replies</td></tr>
</tbody></table>
<p>Names are aliases in <code>models.json</code>; any model your PC advertises also works by its own name. A 16 GB GPU with 64 GB of RAM runs all three, one at a time.</p>

<h2 id="apps">Connect apps</h2>
<ul>
<li><strong>Web app:</strong> open your core's address and sign in. Install it from the browser menu on desktop or phone.</li>
<li><strong>Chrome:</strong> load the extension, enter your core address and an API key.</li>
<li><strong>Anything OpenAI-compatible:</strong> base URL <code>https://ai.example.com/v1</code>, your key, model <code>teknik</code>.</li>
</ul>

<h2 id="api">API</h2>
<p>All routes need <code>Authorization: Bearer tk_...</code> except <code>/health</code> and <code>/install</code>.</p>
<table><thead><tr><th>Route</th><th>What it does</th></tr></thead><tbody>
<tr><td><code>GET /v1/models</code>, <code>POST /v1/chat/completions</code></td><td>OpenAI-compatible, streaming supported</td></tr>
<tr><td><code>/api/conversations</code></td><td>Saved chats, shared by every app; sending streams events: start, reasoning, delta, tool_call, approval_required, tool_result, done</td></tr>
<tr><td><code>/api/files</code></td><td>Uploads for images and attachments</td></tr>
<tr><td><code>/api/memories</code>, <code>/api/settings</code></td><td>Long-term memory and custom instructions</td></tr>
<tr><td><code>/api/schedules</code></td><td>Prompts that run on a cron schedule</td></tr>
<tr><td><code>/api/audio/transcribe</code>, <code>/api/audio/speech</code></td><td>Voice in and out (needs the voice models on a PC)</td></tr>
<tr><td><code>GET /api/status</code></td><td>Connected PCs, models and available features</td></tr>
</tbody></table>
<p>The full contract is in <a href="/code/docs/blob/main/docs/contracts.md">docs/contracts.md</a>.</p>

<h2 id="tools">Tools and approvals</h2>
<p>Chat mode can search the web (your own SearXNG), read public pages, remember things and make images. Cowork mode adds four PC tools that work only inside one workspace folder: run a command, read, write and list files. Commands and file writes wait for your Allow unless you turn on auto-approve for them. Scheduled runs never get approval tools.</p>

<h2 id="security">Security</h2>
<ul>
<li>Only hashes of API keys, node tokens and session cookies are stored.</li>
<li>The page reader blocks private and loopback addresses at connect time, so the AI cannot reach services on your server.</li>
<li>PC commands run in bubblewrap when it is installed: the system is read-only, the workspace is writable.</li>
<li>Web sessions use HttpOnly, SameSite cookies and a header check against cross-site requests.</li>
</ul>
</article></div>`;
  return page({ title: 'Docs', body, path: '/docs', active: '/docs', wide: true, description: 'Self-host Teknik Core and connect your home PC.' });
}

function notFound() {
  return page({ title: 'Not found', body: `<section class="placeholder"><h1>Page not found</h1><p>That page does not exist, or it moved.</p><div class="cta-row"><a class="btn primary" href="/">Go home</a></div></section>` });
}

module.exports = { home, toolsIndex, toolPage, chat, cloud, download, docs, notFound, TOOLS };
