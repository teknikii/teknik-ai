'use strict';
// Pages built from the mirrored repo (changelog, roadmap, plugins) plus the local-AI help page.
// Everything read from git goes through site/src/git.js (execFile, resolved SHAs) and is escaped here.
const { page, esc, ICONS, codeBlock } = require('./layout');

const GH = 'https://github.com/teknikii/teknik-ai';
const ymd = (d) => (d instanceof Date && !isNaN(d) ? d.toISOString().slice(0, 10) : '');

/* ------------------------------ changelog ------------------------------ */

// Group the default branch's history by version tag. Returns [{name, date, sha, commits, more}] newest first,
// with an "Unreleased" group on top when the branch has moved past the newest tag.
async function changelogData(repo, links) {
  const branch = await repo.defaultBranch();
  const head = await repo.resolve(branch);
  const tags = (await repo.versionTags()).filter((t) => !t.name.includes('-'));
  const groups = [];
  if (!tags.length || tags[0].sha !== head) {
    const r = await repo.range(tags[0] ? tags[0].sha : null, head, 200);
    if (r.commits.length) groups.push({ name: tags.length ? 'Unreleased' : 'Development', date: r.commits[0].date, sha: head, ...r, unreleased: true });
  }
  for (let i = 0; i < tags.length; i++) {
    const r = await repo.range(tags[i + 1] ? tags[i + 1].sha : null, tags[i].sha, 200);
    groups.push({ name: tags[i].name, date: tags[i].date, sha: tags[i].sha, ...r });
  }
  return { repo: repo.name, branch, groups, links };
}

// Docs-only and merge commits are noise for most readers; keep them, but quieter.
const kindOf = (subject) => (/^(docs|chore|ci|test)(\(|:)/i.test(subject) ? 'minor' : /^merge /i.test(subject) ? 'minor' : 'main');

function changelog(data) {
  const firstTag = data.groups.findIndex((g) => !g.unreleased);
  const sections = data.groups.map((g, gi) => {
    const i = gi - firstTag;
    const items = g.commits.map((c) => `<li class="cl-item ${kindOf(c.subject)}"><a class="cl-sha" href="${esc(data.links.commit(c.sha))}">${esc(c.short)}</a><span>${esc(c.subject)}</span></li>`).join('');
    const head = g.unreleased
      ? `<h2 id="unreleased">${esc(g.name)}</h2><p class="cl-meta">On <code>${esc(data.branch)}</code>, not in a release yet.</p>`
      : `<h2 id="${esc(g.name)}">${esc(g.name)}</h2><p class="cl-meta">${esc(ymd(g.date))}. <a href="${esc(data.links.tree(g.name))}">Browse this version</a>${i === 0 ? ` or <a href="/download">download it</a>` : ''}</p>`;
    return `<section class="cl-group">${head}<ul class="cl-list">${items}</ul>${g.more ? `<p class="cl-meta">And more: <a href="${esc(data.links.commits(g.sha))}">full history</a>.</p>` : ''}</section>`;
  }).join('');
  const body = `<section class="page-head"><h1>Changelog</h1><p>Every change to Teknik, grouped by release. Generated from the <a href="${esc(data.links.home())}">source code</a> history.</p></section>
<div class="prose changelog">${sections || '<p>No history yet.</p>'}</div>`;
  return page({ title: 'Changelog', body, path: '/changelog', active: '/changelog', description: 'What changed in each Teknik release.' });
}

/* ------------------------------ roadmap ------------------------------ */

// Parse docs/PLAN.md section 5: "### Phase N: Title (note) [STATUS ...]" headings and their "Done when" lines.
function parseRoadmap(md) {
  const start = md.search(/^## 5\. Roadmap/m);
  if (start < 0) return [];
  const rest = md.slice(start);
  const end = rest.slice(3).search(/^## /m);
  const section = end < 0 ? rest : rest.slice(0, end + 3);
  const phases = [];
  let cur = null;
  for (const line of section.split('\n')) {
    const h = line.match(/^### Phase (\d+):\s*(.+)$/);
    if (h) {
      let title = h[2].trim(); let note = '';
      const br = title.match(/\[([^\]]*)\]\s*$/); if (br) { note = br[1]; title = title.slice(0, br.index).trim(); }
      const pa = title.match(/\(([^)]*)\)\s*$/); let paren = ''; if (pa) { paren = pa[1]; title = title.slice(0, pa.index).trim(); }
      const t = `${note} ${paren}`.toLowerCase();
      const status = /^\s*done\b/.test(note.toLowerCase()) ? 'done'
        : /(in progress|approved|published|m\d\+?m?\d* done|done 20\d\d.*still)/.test(t) ? 'progress'
          : /later/.test(t) ? 'later' : 'planned';
      cur = { n: Number(h[1]), title, status, doneWhen: '', owner: /owner/i.test(title) };
      phases.push(cur);
      continue;
    }
    const dw = cur && line.match(/^\s*-\s*\*\*Done when:\*\*\s*(.+)$/);
    if (dw) cur.doneWhen = dw[1].replace(/`/g, '').trim();
  }
  // Phases about the owner's own machine are personal, not product roadmap.
  return phases.filter((p) => !p.owner).sort((a, b) => a.n - b.n);
}

function roadmap(phases, links) {
  const label = { done: 'Done', progress: 'In progress', planned: 'Planned', later: 'Later' };
  const order = ['progress', 'planned', 'later', 'done'];
  const counts = Object.fromEntries(order.map((k) => [k, phases.filter((p) => p.status === k).length]));
  const cards = phases.map((p) => `<li class="rm-item ${p.status}">
  <span class="rm-status ${p.status}">${label[p.status]}</span>
  <strong>${esc(p.title)}</strong>
  ${p.doneWhen ? `<p><span class="rm-dw">Done when:</span> ${esc(p.doneWhen)}</p>` : ''}
</li>`).join('');
  const body = `<section class="page-head"><h1>Roadmap</h1><p>Where Teknik is going, straight from the project plan. ${counts.done} done, ${counts.progress} in progress, ${counts.planned + counts.later} still to come.</p></section>
<ol class="roadmap">${cards || '<li>The roadmap is not available right now.</li>'}</ol>
<p class="rm-foot">Source: <a href="${esc(links.blob('main', 'docs/PLAN.md'))}">docs/PLAN.md</a>. Want something on it? See <a href="/plugins#submit">how to contribute</a>.</p>`;
  return page({ title: 'Roadmap', body, path: '/roadmap', active: '/roadmap', description: 'What is done, what is in progress and what comes next for Teknik.' });
}

/* ------------------------------ help: local AI ------------------------------ */

function helpLocalAi() {
  const body = `<article class="prose">
<h1>Use a model on your own computer</h1>
<p>Teknik on the web (<a href="https://chat.teknik.sh/">chat.teknik.sh</a>), Teknik for Chrome and Teknik Code can talk straight to an AI server running on your machine: Ollama, llama.cpp (llama-server or llama-swap) or LM Studio. Nothing goes through teknik.sh. Two things decide whether the browser is allowed to reach it: Chrome's local network prompt and the server's CORS setting.</p>

<h2 id="prompt">"Allow access to local network?"</h2>
<p>When a website (like chat.teknik.sh) asks for something on <code>localhost</code> or your home network, Chrome asks first: <em>chat.teknik.sh wants to look for and connect to any device on your local network</em> (wording varies by version).</p>
<ul>
<li>Choose <strong>Allow</strong>. Teknik only connects to the address you typed in its settings.</li>
<li>If you clicked Block, open the site's settings (the icon left of the address bar), set <strong>Local network access</strong> to Allow, and reload.</li>
<li>Edge, Brave and other Chromium browsers ask the same way. Firefox and Safari do not ask.</li>
<li>The desktop and Android apps never show this prompt.</li>
</ul>

<h2 id="cors">Let your AI server accept the browser</h2>
<p>Browsers also need the server to say a website may call it (CORS). If the app says it cannot reach your server but the server is running, this is almost always why.</p>

<h3 id="ollama">Ollama</h3>
<p>By default Ollama only accepts apps on your own machine (localhost, <code>app://</code>, <code>file://</code>, <code>tauri://</code>), not websites or browser extensions. Add the origins with the <code>OLLAMA_ORIGINS</code> setting:</p>
${codeBlock('OLLAMA_ORIGINS="https://chat.teknik.sh,chrome-extension://*" ollama serve', 'Linux or macOS, one-off')}
${codeBlock('sudo systemctl edit ollama\n# add these two lines, save, then: sudo systemctl restart ollama\n[Service]\nEnvironment="OLLAMA_ORIGINS=https://chat.teknik.sh,chrome-extension://*"', 'Linux, Ollama as a service')}
<p>On Windows and macOS set <code>OLLAMA_ORIGINS</code> as an environment variable, then quit and restart Ollama. Use your own Core's address instead of chat.teknik.sh if you self-host. The address in Teknik is <code>http://localhost:11434/v1</code>.</p>

<h3 id="llama-cpp">llama.cpp (llama-server)</h3>
<p>llama-server accepts any website by default. If you started it with <code>--cors-origins</code>, include <code>https://chat.teknik.sh</code>. Turning on its server tools or MCP options switches the default to localhost only, so add the origin then too. Address: <code>http://localhost:8080/v1</code>.</p>

<h3 id="llama-swap">llama-swap</h3>
<p>llama-swap allows any origin unless <code>security.cors.allowedOrigins</code> is set in its config; if it is, add <code>https://chat.teknik.sh</code>. To reach it from another device on your network, list that origin explicitly.</p>

<h3 id="lm-studio">LM Studio</h3>
<p>Open the Developer tab, start the server and turn on <strong>Enable CORS</strong> in its settings, or run:</p>
${codeBlock('lms server start --cors', 'LM Studio CLI')}
<p>Address: <code>http://localhost:1234/v1</code>.</p>

<h2 id="still">Still not working?</h2>
<ul>
<li>Open the address with <code>/models</code> at the end in a new tab (for example <code>http://localhost:11434/v1/models</code>). If that fails too, the server is not running or is on another port.</li>
<li>Use the same host name the server listens on: <code>localhost</code> and <code>127.0.0.1</code> are different origins to some servers.</li>
<li>A server on another computer needs to listen on the network (Ollama: <code>OLLAMA_HOST=0.0.0.0</code>) and the browser will show the local network prompt for it.</li>
<li>No local server? Pick a cloud provider (OpenAI, Anthropic, OpenRouter, Groq and others) with your own API key, or <a href="/tools/core">run Teknik Core for your computer</a>, which runs the models for you.</li>
</ul>
</article>`;
  return page({ title: 'Use a local model', body, path: '/help/local-ai', active: '/docs', description: 'Connect Teknik to Ollama, llama.cpp, llama-swap or LM Studio on your own computer: Chrome local network access and CORS setup.' });
}

/* ------------------------------ plugins ------------------------------ */

async function pluginsData(repo, links, base = 'plugins/examples') {
  const branch = await repo.defaultBranch();
  const sha = await repo.resolve(branch);
  let dirs = [];
  try { dirs = (await repo.tree(sha, base)).filter((e) => e.type === 'tree'); } catch { return { branch, plugins: [] }; }
  const plugins = [];
  for (const d of dirs) {
    const file = `${base}/${d.name}/teknik-plugin.json`;
    try {
      const b = await repo.blob(sha, file);
      if (!b.text) continue;
      const m = JSON.parse(b.text);
      const tools = Array.isArray(m.tools) ? m.tools : [];
      const kind = m.mcp ? 'MCP server' : tools.some((t) => t.endpoint) ? 'Own HTTP server' : tools.some((t) => t.request) ? 'No server needed' : 'Prompts only';
      plugins.push({
        dir: d.name, file, id: String(m.id || d.name), name: String(m.name || d.name), version: String(m.version || ''), description: String(m.description || ''), kind,
        tools: tools.map((t) => ({ name: String(t.name || ''), readOnly: !!t.read_only })), prompts: (Array.isArray(m.prompts) ? m.prompts : []).map((p) => String(p.title || p.name || '')),
      });
    } catch { /* skip broken manifests */ }
  }
  return { branch, plugins: plugins.sort((a, b) => a.name.localeCompare(b.name)), links };
}

function plugins(data, site = 'https://teknik.sh') {
  const cards = data.plugins.map((p) => {
    const raw = `${site}${data.links.raw(data.branch, p.file)}`;
    return `<div class="pl-card">
  <div class="pl-head"><strong>${esc(p.name)}</strong>${p.version ? `<span class="pl-ver">v${esc(p.version)}</span>` : ''}<span class="pl-kind">${esc(p.kind)}</span></div>
  <p>${esc(p.description)}</p>
  ${p.tools.length ? `<p class="pl-meta"><span>Tools:</span> ${p.tools.map((t) => `<code>${esc(t.name)}</code>${t.readOnly ? ' (read-only)' : ''}`).join(', ')}</p>` : ''}
  ${p.prompts.length ? `<p class="pl-meta"><span>Quick prompts:</span> ${p.prompts.map(esc).join(', ')}</p>` : ''}
  <div class="pl-install"><span>Install from this URL</span><code>${esc(raw)}</code></div>
  <div class="cta-row"><a class="btn" href="${esc(data.links.tree(data.branch, `plugins/examples/${p.dir}`))}">View source</a></div>
</div>`;
  }).join('');
  const body = `<section class="page-head"><h1>Plugins</h1><p>Add tools and quick prompts to Teknik without forking it. A plugin is one <code>teknik-plugin.json</code> file.</p></section>
<div class="pl-grid">${cards || '<p>No plugins listed yet.</p>'}</div>
<section class="prose" id="install">
<h2>Install a plugin</h2>
<ol>
<li>In the Teknik app (your own Core), open Settings, then Tools, then Plugins.</li>
<li>Paste the plugin's URL (like the ones above) or the path of a folder on your Core server, and install.</li>
<li>Every tool that acts outward still asks for your approval unless the plugin marks it read-only.</li>
</ol>
<h2 id="submit">Add yours to this list</h2>
<ol>
<li>Write a manifest by the format in <a href="${esc(data.links.blob(data.branch, 'docs/plugins.md'))}">docs/plugins.md</a> and test it on your own Core.</li>
<li>Open a pull request (the code is hosted on <a href="${GH}">GitHub</a>) that adds <code>plugins/community/&lt;your-plugin-id&gt;/teknik-plugin.json</code> and a short README (what it does, what it sends where, its license).</li>
<li>Plugins that call your own server must say so in the description. Plugins are MIT or another open-source license.</li>
</ol>
<p>Plugins can also bring an MCP server, so any MCP tool works the same way. See the <a href="/docs">docs</a> for the security rules.</p>
</section>`;
  return page({ title: 'Plugins', body, path: '/plugins', active: '/plugins', description: 'Teknik plugins: add tools and quick prompts to Teknik, and how to publish your own.' });
}

module.exports = { changelogData, changelog, parseRoadmap, roadmap, helpLocalAi, pluginsData, plugins };
