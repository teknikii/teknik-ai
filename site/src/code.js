'use strict';
// GitHub-style code browser over local bare mirrors.
const path = require('path');
const { page, esc, ICONS } = require('./layout');
const { cleanPath, GitError } = require('./git');

const HL_CSS = '<link rel="stylesheet" href="/static/vendor/hl-dark.css" media="(prefers-color-scheme: dark)"><link rel="stylesheet" href="/static/vendor/hl-light.css" media="(prefers-color-scheme: light)">';
const fmtDate = (d) => d.toISOString().slice(0, 10);
function ago(d) {
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 90) return 'just now';
  const units = [[60, 'minute'], [3600, 'hour'], [86400, 'day'], [2592000, 'month'], [31536000, 'year']];
  for (let i = units.length - 1; i >= 0; i--) {
    const n = Math.floor(s / units[i][0]);
    if (n >= 1) return `${n} ${units[i][1]}${n > 1 ? 's' : ''} ago`;
  }
  return 'just now';
}
const fmtSize = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

const LANG = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'typescript', jsx: 'javascript', json: 'json',
  sh: 'bash', bash: 'bash', py: 'python', rs: 'rust', go: 'go', md: 'markdown', css: 'css', html: 'xml', xml: 'xml', svg: 'xml',
  yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', sql: 'sql', c: 'c', h: 'c', cpp: 'cpp', java: 'java', kt: 'kotlin',
  swift: 'swift', rb: 'ruby', php: 'php', lua: 'lua', diff: 'diff', service: 'ini', conf: 'nginx', dockerfile: 'dockerfile',
};
function langOf(name) {
  const base = name.toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  return LANG[path.extname(base).slice(1)] || '';
}
const isMarkdown = (name) => /\.(md|markdown)$/i.test(name);
const IMAGE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon' };

function licenseOf(text) {
  if (!text) return null;
  const head = text.slice(0, 600);
  if (/MIT License/i.test(head) || /Permission is hereby granted, free of charge/.test(text)) return 'MIT';
  if (/Apache License/i.test(head)) return 'Apache-2.0';
  if (/GNU AFFERO/i.test(head)) return 'AGPL-3.0';
  if (/GNU GENERAL PUBLIC LICENSE/i.test(head)) return 'GPL';
  if (/BSD/i.test(head)) return 'BSD';
  return 'License';
}

// ---------- shared pieces ----------
function repoHeader(repo, active, refName) {
  const tabs = [
    ['code', 'Code', `/code/${repo.name}/tree/${enc(refName)}`, ICONS.file],
    ['commits', 'Commits', `/code/${repo.name}/commits/${enc(refName)}`, ICONS.commit],
  ];
  const title = repo.title || repo.name;
  return `<div class="repo-head">
  <div class="repo-title">${ICONS.folder}<a href="/code">code</a><span class="sep">/</span><a href="/code/${repo.name}"><strong>${esc(title)}</strong></a><span class="badge">${repo.meta.project ? 'Project' : 'Public'}</span></div>
</div>
${repo.meta.description ? `<p class="repo-desc">${esc(repo.meta.description)}</p>` : ''}
${projectChips(repo)}
<nav class="repo-tabs">${tabs.map(([k, l, href, icon]) => `<a href="${href}"${k === active ? ' aria-current="page"' : ''}>${icon}<span>${l}</span></a>`).join('')}</nav>`;
}

// "Uses" and "Used by" rows for projects (links between projects instead of duplicated code).
function projectChips(repo) {
  if (!repo.meta.project) return '';
  const chip = (slug) => `<a class="chip" href="/code/${esc(slug)}">${esc(repo.ctx.title(slug))}</a>`;
  const uses = repo.uses.filter((u) => repo.ctx.bySlug.has(u));
  const usedBy = repo.usedBy();
  if (!uses.length && !usedBy.length) return '';
  return `<div class="proj-links">${uses.length ? `<div class="proj-row"><span>Uses</span>${uses.map(chip).join('')}</div>` : ''}${usedBy.length ? `<div class="proj-row"><span>Used by</span>${usedBy.map(chip).join('')}</div>` : ''}</div>`;
}

// GitHub is only the backend: a small secondary link at the bottom of code pages.
function ghFoot(repo, ref) {
  const url = repo.githubUrl ? repo.githubUrl(ref) : (repo.meta.github ? `https://github.com/${repo.meta.github}` : null);
  return url ? `<p class="gh-foot"><a href="${esc(url)}" rel="noopener">${ICONS.github}<span>View on GitHub</span></a></p>` : '';
}

function breadcrumbs(repo, refName, p, leafIsFile) {
  const parts = p ? p.split('/') : [];
  let acc = '';
  const links = [`<a href="/code/${repo.name}/tree/${enc(refName)}">${esc(repo.title || repo.name)}</a>`];
  parts.forEach((seg, i) => {
    acc = acc ? `${acc}/${seg}` : seg;
    const last = i === parts.length - 1;
    links.push(last ? `<strong>${esc(seg)}</strong>` : `<a href="/code/${repo.name}/tree/${enc(refName)}/${enc(acc)}">${esc(seg)}</a>`);
  });
  return `<nav class="path-crumbs" aria-label="Path">${links.join('<span class="sep">/</span>')}${leafIsFile ? '' : ''}</nav>`;
}

function refPicker(repo, refs, refName, kind, p) {
  const opts = (list, label) => list.length ? `<optgroup label="${label}">${list.map((r) => `<option value="${esc(r.name)}"${r.name === refName ? ' selected' : ''}>${esc(r.name)}</option>`).join('')}</optgroup>` : '';
  const isKnown = refs.branches.some((b) => b.name === refName) || refs.tags.some((t) => t.name === refName);
  const extra = isKnown ? '' : `<option value="${esc(refName)}" selected>${esc(refName.length === 40 ? refName.slice(0, 7) : refName)}</option>`;
  return `<label class="ref-picker">${ICONS.branch}<select data-ref-nav="/code/${repo.name}/${kind}/" data-ref-path="${esc(p ? enc(p) : '')}" aria-label="Branch or tag">${extra}${opts(refs.branches, 'Branches')}${opts(refs.tags, 'Tags')}</select></label>`;
}

function commitLine(repo, c) {
  return `<div class="last-commit"><a class="c-msg" href="/code/${repo.name}/commit/${c.sha}">${esc(c.subject)}</a><span class="c-meta"><span>${esc(c.author)}</span><a class="mono" href="/code/${repo.name}/commit/${c.sha}">${c.short}</a><time datetime="${c.date.toISOString()}" title="${c.date.toISOString()}">${ago(c.date)}</time></span></div>`;
}

function treeTable(repo, refName, p, entries) {
  const rows = [];
  if (p) {
    const up = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    rows.push(`<a class="tree-row up" href="/code/${repo.name}/tree/${enc(refName)}${up ? '/' + enc(up) : ''}"><span class="ic">${ICONS.folder}</span><span class="nm">..</span><span class="sz"></span></a>`);
  }
  for (const e of entries) {
    const full = p ? `${p}/${e.name}` : e.name;
    if (e.type === 'shared') {
      const sh = e.shared;
      rows.push(`<a class="tree-row shared${e.dir ? ' dir' : ''}" href="${esc(sh.href)}" title="${esc(sh.note || `Shared: the original lives in ${sh.projectName}`)}"><span class="ic">${ICONS.link || ICONS.folder}</span><span class="nm">${esc(e.name)}${e.dir ? '/' : ''} <span class="shared-tag">shared: ${esc(sh.projectName)}</span></span><span class="sz"></span></a>`);
      continue;
    }
    if (e.type === 'commit') {
      rows.push(`<div class="tree-row"><span class="ic">${ICONS.folder}</span><span class="nm">${esc(e.name)} <span class="muted">@ ${e.oid.slice(0, 7)}</span></span><span class="sz">submodule</span></div>`);
      continue;
    }
    const kind = e.type === 'tree' ? 'tree' : 'blob';
    rows.push(`<a class="tree-row${e.type === 'tree' ? ' dir' : ''}" href="/code/${repo.name}/${kind}/${enc(refName)}/${enc(full)}"><span class="ic">${e.type === 'tree' ? ICONS.folder : ICONS.file}</span><span class="nm">${esc(e.name)}</span><span class="sz">${e.type === 'blob' ? fmtSize(e.size) : ''}</span></a>`);
  }
  return `<div class="tree">${rows.join('')}</div>`;
}

function markdownBox(repo, refName, sha, dir, text, title) {
  // Rendered in the browser with marked + DOMPurify; the raw text is the no-JS fallback.
  return `<section class="readme">
  <div class="readme-head">${ICONS.file}<span>${esc(title)}</span></div>
  <div class="markdown" data-md data-repo="${esc(repo.name)}" data-ref="${esc(refName)}" data-sha="${sha}" data-dir="${esc(dir)}"><textarea hidden>${esc(text)}</textarea><pre class="md-fallback">${esc(text)}</pre></div>
</section>`;
}

// ---------- pages ----------
async function repoList(repos) {
  const cards = [];
  for (const repo of repos.values()) {
    let last = null; let lic = null;
    try {
      const head = await repo.resolve(await repo.defaultBranch());
      last = await repo.lastCommit(head, '');
      const entries = await repo.tree(head, '');
      const licEntry = entries.find((e) => /^licen[cs]e(\.md|\.txt)?$/i.test(e.name));
      if (licEntry) lic = licenseOf((await repo.blob(head, licEntry.name)).text);
    } catch { /* empty mirror */ }
    cards.push(`<a class="repo-card" href="/code/${repo.name}">
  <div class="repo-card-top">${ICONS.folder}<strong>${esc(repo.name)}</strong><span class="badge">Public</span></div>
  <p>${esc(repo.meta.description || '')}</p>
  <div class="repo-card-meta">${lic ? `<span>${esc(lic)}</span>` : ''}${last ? `<span>Updated ${ago(last.date)}</span>` : ''}</div>
</a>`);
  }
  const body = `<section class="page-head"><h1>Code</h1><p>Browse the source of every Teknik project, with full history. All MIT licensed.</p></section>
<div class="repo-grid">${cards.join('') || '<p class="muted">No repositories yet.</p>'}</div>`;
  return page({ title: 'Code', body, path: '/code', active: '/code', wide: true, description: 'Browse the Teknik source code.' });
}

// /code when projects.json is set: one card per project, "All code" at the bottom, then any other repos.
async function projectList(projects, otherRepos) {
  let head = null;
  try { head = await projects.repo.resolve(await projects.repo.defaultBranch()); } catch { /* empty mirror */ }
  const cards = [];
  for (const p of projects.list) {
    let last = null; let count = 0;
    if (head) { try { last = await p.lastCommit(head, ''); count = await p.countCommits(head); } catch { /* no files yet */ } }
    cards.push(`<a class="repo-card proj-card" href="/code/${p.name}">
  <div class="repo-card-top">${ICONS.folder}<strong>${esc(p.title)}</strong></div>
  <p>${esc(p.meta.description)}</p>
  <div class="proj-roots">${p.roots.map((r) => `<code>${esc(r)}</code>`).join('')}</div>
  <div class="repo-card-meta">${count ? `<span>${count} commits</span>` : ''}${last ? `<span>Updated ${ago(last.date)}</span>` : ''}${p.uses.length ? `<span>Uses ${p.uses.map((u) => esc(projects.title(u))).join(', ')}</span>` : ''}</div>
</a>`);
  }
  const others = [];
  for (const repo of otherRepos) others.push(`<a class="repo-card" href="/code/${repo.name}"><div class="repo-card-top">${ICONS.folder}<strong>${esc(repo.name)}</strong></div><p>${esc(repo.meta.description || '')}</p></a>`);
  const body = `<section class="page-head"><h1>Code</h1><p>Every part of Teknik, browsable here with full history. One open-source codebase, MIT licensed, split into projects so you can read each one on its own. Shared code is linked, never copied.</p></section>
<div class="repo-grid">${cards.join('')}</div>
<section class="all-code">
  <a class="repo-card all-card" href="/code/all">
    <div class="repo-card-top">${ICONS.folder}<strong>All code</strong></div>
    <p>The whole repository in one tree, exactly as it is in git. Download it as one ZIP or browse every commit.</p>
  </a>
</section>
${others.length ? `<h2 class="dl-h2">Other repositories</h2><div class="repo-grid">${others.join('')}</div>` : ''}`;
  return page({ title: 'Code', body, path: '/code', active: '/code', wide: true, description: 'Browse the Teknik source code, project by project.' });
}

async function treePage(repo, refName, rawPath) {
  const p = cleanPath(rawPath);
  const sha = await repo.resolve(refName);
  const type = await repo.objectType(sha, p);
  if (type === 'blob') return { redirect: `/code/${repo.name}/blob/${enc(refName)}/${enc(p)}` };
  if (type !== 'tree') throw new GitError('not a folder');
  const [entries, last, refs] = await Promise.all([repo.tree(sha, p), repo.lastCommit(sha, p), repo.refs()]);
  const readmeEntry = entries.find((e) => e.type === 'blob' && /^readme(\.md|\.markdown|\.txt)?$/i.test(e.name));
  let readme = '';
  if (readmeEntry) {
    const full = p ? `${p}/${readmeEntry.name}` : readmeEntry.name;
    const b = await repo.blob(sha, full);
    if (b.text != null) readme = isMarkdown(readmeEntry.name) ? markdownBox(repo, refName, sha, p, b.text, readmeEntry.name) : `<section class="readme"><div class="readme-head">${ICONS.file}<span>${esc(readmeEntry.name)}</span></div><pre class="plain">${esc(b.text)}</pre></section>`;
  }
  if (!readme && !p && repo.readmeInfo) {
    const info = repo.readmeInfo();
    if (info) {
      const b = await (repo.repo || repo).blob(sha, info.real).catch(() => null);
      if (b && b.text != null) readme = markdownBox(repo, refName, sha, '', b.text, info.title).replace('<span>' + esc(info.title) + '</span>', `<a href="${esc(info.href)}">${esc(info.real)}</a>`);
    }
  }
  let side = '';
  if (!p) {
    const licEntry = entries.find((e) => e.type === 'blob' && /^licen[cs]e(\.md|\.txt)?$/i.test(e.name));
    const lic = licEntry ? licenseOf((await repo.blob(sha, licEntry.name)).text) : null;
    const count = await repo.countCommits(sha);
    // Projects are folders of one repo, so they offer a ZIP of just their files instead of a clone URL.
    const cloneUrl = repo.meta.github && !repo.meta.project ? `https://github.com/${repo.meta.github}.git` : '';
    side = `<aside class="repo-side">
  <h2>About</h2>
  <p>${esc(repo.meta.description || '')}</p>
  ${repo.meta.project ? `<p class="side-item">${ICONS.folder}<span>${repo.roots.map((r) => `<code>${esc(r)}</code>`).join(' ')}</span></p>` : ''}
  ${lic ? `<p class="side-item">${ICONS.file}<a href="/code/${repo.name}/blob/${enc(refName)}/${enc(licEntry.name)}">${esc(lic)} license</a></p>` : ''}
  <p class="side-item">${ICONS.commit}<a href="/code/${repo.name}/commits/${enc(refName)}">${count} commits</a></p>
  <p class="side-item">${ICONS.branch}<span>${refs.branches.length} branch${refs.branches.length === 1 ? '' : 'es'}, ${refs.tags.length} tag${refs.tags.length === 1 ? '' : 's'}</span></p>
  ${cloneUrl ? `<div class="clone"><label>Clone</label><div class="clone-row"><input readonly value="${esc(cloneUrl)}" aria-label="Clone URL"><button class="copy icon" type="button" data-copy="${esc(cloneUrl)}" aria-label="Copy clone URL">${ICONS.copy}</button></div></div>` : ''}
  <a class="btn primary block" href="/code/${repo.name}/archive/${enc(refName)}.zip">${ICONS.download}<span>Download ZIP</span></a>
</aside>`;
  }
  const body = `${repoHeader(repo, 'code', refName)}
<div class="${p ? 'repo-single' : 'repo-layout'}">
  <div class="repo-main">
    <div class="toolbar">${refPicker(repo, refs, refName, 'tree', p)}${p ? breadcrumbs(repo, refName, p) : ''}${!p ? `<a class="btn small ghost hide-phone" href="/code/${repo.name}/archive/${enc(refName)}.zip">${ICONS.download}<span>ZIP</span></a>` : ''}</div>
    <div class="box">
      ${last ? commitLine(repo, last) : ''}
      ${treeTable(repo, refName, p, entries)}
    </div>
    ${readme}
  </div>
  ${side}
</div>
${ghFoot(repo, refName)}`;
  const title = p ? `${p} at ${refName} - ${repo.title || repo.name}` : (repo.title || repo.name);
  return { html: page({ title, body, path: `/code/${repo.name}${p ? `/tree/${refName}/${p}` : ''}`, active: '/code', wide: true, description: repo.meta.description || `${repo.name} source code`, extraHead: HL_CSS, scripts: ['/static/vendor/highlight.js', '/static/vendor/marked.js', '/static/vendor/purify.js', '/static/code.js'] }), immutable: refName === sha };
}

async function blobPage(repo, refName, rawPath) {
  const p = cleanPath(rawPath);
  if (!p) return { redirect: `/code/${repo.name}/tree/${enc(refName)}` };
  const sha = await repo.resolve(refName);
  const type = await repo.objectType(sha, p);
  if (type === 'tree') return { redirect: `/code/${repo.name}/tree/${enc(refName)}/${enc(p)}` };
  if (type !== 'blob') throw new GitError('not a file');
  const [b, last, refs] = await Promise.all([repo.blob(sha, p), repo.lastCommit(sha, p), repo.refs()]);
  const name = p.split('/').pop();
  const rawUrl = `/code/${repo.name}/raw/${sha}/${enc(p)}`;
  const ext = path.extname(name).slice(1).toLowerCase();
  let content;
  if (b.tooBig) content = `<div class="empty-file">This file is ${fmtSize(b.size)}, too big to show here. <a href="${rawUrl}">Download it</a>.</div>`;
  else if (IMAGE[ext]) content = `<div class="image-file"><img src="${rawUrl}" alt="${esc(name)}"></div>`;
  else if (b.binary) content = `<div class="empty-file">Binary file, ${fmtSize(b.size)}. <a href="${rawUrl}">Download it</a>.</div>`;
  else if (isMarkdown(name)) content = `<div class="md-file" data-view="rendered">${markdownBox(repo, refName, sha, p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '', b.text, name).replace('<section class="readme">', '<section class="readme flat">')}</div>`;
  else {
    const text = b.text.endsWith('\n') ? b.text.slice(0, -1) : b.text;
    const n = text === '' ? 0 : text.split('\n').length;
    const lang = langOf(name);
    const nums = Array.from({ length: n }, (_, i) => `<a id="L${i + 1}" href="#L${i + 1}">${i + 1}</a>`).join('');
    content = n === 0 ? '<div class="empty-file">This file is empty.</div>'
      : `<div class="code-view"><div class="gutter" aria-hidden="true">${nums}</div><pre><code${lang ? ` class="language-${lang}"` : ''} data-hl>${esc(text)}</code></pre></div>`;
  }
  const lines = b.text != null ? (b.text.endsWith('\n') ? b.text.split('\n').length - 1 : b.text.split('\n').length) : 0;
  const body = `${repoHeader(repo, 'code', refName)}
<div class="toolbar">${refPicker(repo, refs, refName, 'blob', p)}${breadcrumbs(repo, refName, p, true)}</div>
<div class="box file-box">
  ${last ? commitLine(repo, last) : ''}
  <div class="file-head"><span class="muted">${b.text != null ? `${lines} lines, ` : ''}${fmtSize(b.size)}</span>
    <span class="file-actions">${b.text != null ? `<button class="btn small ghost copy" type="button" data-copy-from="code" aria-label="Copy file">${ICONS.copy}<span>Copy</span></button>` : ''}<a class="btn small ghost" href="${rawUrl}">Raw</a><a class="btn small ghost" href="/code/${repo.name}/commits/${enc(refName)}?path=${encodeURIComponent(p)}">History</a></span></div>
  ${content}
</div>
${ghFoot(repo, refName)}`;
  return { html: page({ title: `${p} - ${repo.title || repo.name}`, body, path: `/code/${repo.name}/blob/${refName}/${p}`, active: '/code', wide: true, extraHead: HL_CSS, scripts: ['/static/vendor/highlight.js', '/static/vendor/marked.js', '/static/vendor/purify.js', '/static/code.js'] }), immutable: refName === sha };
}

async function commitsPage(repo, refName, pageNum, rawPath) {
  const p = cleanPath(rawPath || '');
  const sha = await repo.resolve(refName);
  const per = 30;
  const pg = Math.min(Math.max(parseInt(pageNum, 10) || 1, 1), 10000);
  const [{ commits, more }, refs] = await Promise.all([repo.commits(sha, { skip: (pg - 1) * per, limit: per, p }), repo.refs()]);
  const groups = new Map();
  for (const c of commits) { const d = fmtDate(c.date); if (!groups.has(d)) groups.set(d, []); groups.get(d).push(c); }
  const list = [...groups].map(([d, cs]) => `<h3 class="day">${ICONS.commit}<span>Commits on ${d}</span></h3><div class="box">${cs.map((c) => `<div class="commit-row">
  <div class="cr-main"><a class="c-msg" href="/code/${repo.name}/commit/${c.sha}">${esc(c.subject)}</a><span class="c-meta"><span>${esc(c.author)}</span><time datetime="${c.date.toISOString()}">${ago(c.date)}</time></span></div>
  <div class="cr-actions"><a class="mono sha" href="/code/${repo.name}/commit/${c.sha}">${c.short}</a><button class="copy icon" type="button" data-copy="${c.sha}" aria-label="Copy full SHA">${ICONS.copy}</button><a class="btn small ghost" href="/code/${repo.name}/tree/${c.sha}" aria-label="Browse files at this commit">Browse</a></div>
</div>`).join('')}</div>`).join('');
  const q = p ? `&path=${encodeURIComponent(p)}` : '';
  const pager = `<div class="pager">${pg > 1 ? `<a class="btn small" href="?page=${pg - 1}${q}">Newer</a>` : '<span class="btn small disabled">Newer</span>'}${more ? `<a class="btn small" href="?page=${pg + 1}${q}">Older</a>` : '<span class="btn small disabled">Older</span>'}</div>`;
  const body = `${repoHeader(repo, 'commits', refName)}
<div class="toolbar">${refPicker(repo, refs, refName, 'commits', '')}${p ? `<span class="muted">History for <a href="/code/${repo.name}/blob/${enc(refName)}/${enc(p)}">${esc(p)}</a></span>` : ''}</div>
${list || '<p class="muted">No commits.</p>'}
${pager}
${ghFoot(repo, refName)}`;
  return { html: page({ title: `Commits - ${repo.title || repo.name}`, body, path: `/code/${repo.name}/commits/${refName}`, active: '/code', wide: true, scripts: ['/static/code.js'] }) };
}

async function commitPage(repo, ref) {
  const sha = await repo.resolve(ref);
  const c = await repo.commit(sha);
  const add = c.files.reduce((a, f) => a + f.add, 0);
  const del = c.files.reduce((a, f) => a + f.del, 0);
  const fileBlocks = c.files.map((f, i) => {
    const name = f.status === 'renamed' ? `${f.from} to ${f.to}` : (f.status === 'deleted' ? f.from : f.to);
    let rows = '';
    if (f.binary) rows = '<div class="diff-empty">Binary file changed.</div>';
    else if (!f.hunks.length) rows = '<div class="diff-empty">No content changes.</div>';
    else {
      rows = '<table class="diff"><tbody>' + f.hunks.map((h) => {
        let o = h.oldStart; let n = h.newStart;
        const hr = `<tr class="hunk"><td class="ln"></td><td class="ln"></td><td class="tx">${esc(h.header)}</td></tr>`;
        return hr + h.lines.map((l) => {
          if (l.t === 'meta') return `<tr class="meta"><td class="ln"></td><td class="ln"></td><td class="tx">${esc(l.s)}</td></tr>`;
          const ol = l.t === 'add' ? '' : o++;
          const nl = l.t === 'del' ? '' : n++;
          const sign = l.t === 'add' ? '+' : l.t === 'del' ? '-' : ' ';
          return `<tr class="${l.t}"><td class="ln">${ol}</td><td class="ln">${nl}</td><td class="tx"><span class="sg">${sign}</span>${esc(l.s)}</td></tr>`;
        }).join('');
      }).join('') + '</tbody></table>';
    }
    const viewLink = f.status !== 'deleted' ? `<a class="btn small ghost" href="/code/${repo.name}/blob/${sha}/${enc(f.to)}">View file</a>` : '';
    return `<details class="diff-file" open id="diff-${i}"><summary><span class="st st-${f.status}">${f.status}</span><span class="fname mono">${esc(name)}</span><span class="counts"><span class="a">+${f.add}</span><span class="d">-${f.del}</span></span>${viewLink}</summary><div class="diff-scroll">${rows}</div></details>`;
  }).join('');
  const parents = c.parents.map((pp) => `<a class="mono" href="/code/${repo.name}/commit/${pp}">${pp.slice(0, 7)}</a>`).join(' + ');
  const body = `${repoHeader(repo, 'commits', sha)}
<section class="commit-head box">
  <h1>${esc(c.subject)}</h1>
  ${c.body ? `<pre class="commit-body">${esc(c.body)}</pre>` : ''}
  <div class="commit-meta"><span><strong>${esc(c.author)}</strong> committed <time datetime="${c.date.toISOString()}">${ago(c.date)}</time></span>
  <span class="mono">commit ${sha.slice(0, 12)}</span>${parents ? `<span>parent ${parents}</span>` : ''}
  <a class="btn small ghost" href="/code/${repo.name}/tree/${sha}">Browse files</a></div>
</section>
<p class="diff-summary">${c.files.length} file${c.files.length === 1 ? '' : 's'} changed${repo.meta.project ? ` in ${esc(repo.title)}` : ''}, <span class="a">${add} additions</span>, <span class="d">${del} deletions</span></p>
${c.otherCount ? `<p class="also-changed">Also changed ${c.otherCount} file${c.otherCount === 1 ? '' : 's'} in other projects: ${c.others.map((o) => `<a href="/code/${esc(o.slug)}/commit/${sha}">${esc(o.name)} (${o.count})</a>`).join(', ')}.</p>` : ''}
${c.tooBig ? '<div class="empty-file">This commit is too large to show here.</div>' : fileBlocks}
${ghFoot(repo, sha)}`;
  return { html: page({ title: `${c.subject} - ${repo.title || repo.name}`, body, path: `/code/${repo.name}/commit/${sha}`, active: '/code', wide: true, scripts: ['/static/code.js'] }), immutable: true };
}

module.exports = { repoList, projectList, treePage, blobPage, commitsPage, commitPage, IMAGE, langOf };
