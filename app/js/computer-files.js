// A linked computer's folders (docs/contracts.md section 34): the page /computers/<name> (an old #/computers/<name>
// link lands here too). Browse the folders that computer allows, view and edit text files (saved only if nobody
// changed the file meanwhile), see git changes and diffs, and run a command after a confirm. Mobile first (390x844).
// Core mode, owner only. The sidebar lists the computers that can open folders, under "Your computers".
// "Start a coding session here" (section 36, WP-R6) starts OpenCode in the open folder on that computer and opens its
// live page (/live/<id>), when the computer turned sessions on.
import { api } from './api.js';
import { request } from './backend-core.js';
import { el, ICONS } from './render.js';
import { projectUrl } from './web-projects.js';
import { isCompact } from './mobile.js'; // WP-M1: read first on a phone
import { isThisComputer } from './this-computer.js';

const NAME = /^[\w.@-]{1,80}$/;
const enc = encodeURIComponent;
const qs = (o) => new URLSearchParams(o).toString();
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const STATUS_WORD = { M: 'Changed', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied', U: 'Conflict', T: 'Type changed', '?': 'New' };
const join = (a, b) => (a ? `${a}/${b}` : b);
const parent = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export function pathOf(name) { return `/computers/${enc(name)}`; }

export function createComputerFiles(ctx) {
  // ctx: { toast, thread, scroll, setTitle, setDrawer, navEl, onEnter() }
  let enabled = false;
  let view = null;
  let computers = [];

  function setEnabled(on) { enabled = !!on; if (!on) { leave(); computers = []; renderNav(); } }

  // The owner's computers from GET /api/computers (null for other users): the sidebar shows those with files.
  function setComputers(list) { computers = Array.isArray(list) ? list.filter((c) => c.online && c.files) : []; renderNav(); }

  function renderNav() {
    const nav = ctx.navEl;
    if (!nav) return;
    if (!enabled || !computers.length) { nav.hidden = true; nav.replaceChildren(); return; }
    const cur = view && view.name;
    nav.replaceChildren(el('div', { class: 'pc-nav-head', text: 'Your computers' }),
      ...computers.map((c) => {
        const a = el('a', { class: `pc-nav-link${c.name === cur ? ' active' : ''}`, href: pathOf(c.name) }, el('span', { html: ICONS.folder }), el('span', { class: 'pc-nav-name', text: c.name }), isThisComputer(c) ? el('span', { class: 'pc-nav-here', text: 'this computer' }) : null);
        a.addEventListener('click', (e) => { e.preventDefault(); open(pathOf(c.name)); });
        return a;
      }));
    nav.hidden = false;
  }

  function leave() {
    document.body.classList.remove('computer-view');
    if (view) { view.close(); view = null; }
    renderNav();
  }

  function open(where, { push = true } = {}) {
    if (!enabled) return false;
    const url = new URL(where, location.origin);
    const m = url.pathname.match(/^\/computers\/([^/]+)\/?$/);
    let name = null; try { name = m ? decodeURIComponent(m[1]) : null; } catch { /* bad escape */ }
    if (!name || !NAME.test(name)) return false;
    ctx.setDrawer(false);
    const target = pathOf(name) + url.search;
    if (push && location.pathname + location.search !== target) history.pushState({ computer: name }, '', target);
    if (view) { view.close(); view = null; }
    ctx.onEnter();
    document.body.classList.add('computer-view');
    view = page(name, url.searchParams.get('root'), url.searchParams.get('path') || '');
    renderNav();
    return true;
  }

  // ---------- one computer's page ----------
  function page(name, startRoot, startPath) {
    const base = `/api/computers/${enc(name)}`;
    let roots = []; let root = null; let dir = ''; let tab = 'files'; let closed = false;
    let file = null; // {path, text, sha256, dirty}

    const rootSel = el('select', { class: 'pc-root', 'aria-label': 'Folder on this computer' });
    const crumbs = el('nav', { class: 'pc-crumbs', 'aria-label': 'Where you are' });
    const tabs = el('div', { class: 'pc-tabs', role: 'tablist' });
    const body = el('div', { class: 'pc-body' });
    const head = el('div', { class: 'pc-head' },
      el('div', { class: 'pc-head-row' }, el('span', { class: 'pc-name', title: name }, el('span', { html: ICONS.terminal }), el('span', { text: name })), rootSel),
      crumbs, tabs);
    const root$ = el('div', { class: 'pc-page' }, head, body);
    ctx.thread.replaceChildren(root$);
    ctx.setTitle(`Files on ${name}`);
    const gone = new MutationObserver(() => { if (!root$.isConnected && view && view.name === name) leave(); });
    gone.observe(ctx.thread, { childList: true });

    const rootInfo = () => roots.find((r) => r.id === root) || null;
    const remember = () => { if (!closed && location.pathname === pathOf(name)) history.replaceState(history.state, '', `${pathOf(name)}?${qs({ root, path: dir })}`); };
    const busy = (text = 'Loading') => body.replaceChildren(el('p', { class: 'pc-muted', text: `${text}...` }));
    const problem = (e) => {
      const msg = e.type === 'not_supported' ? `${name} runs an older Teknik Core (or has computer tools off), so its folders cannot be opened from here. Update it from Settings, Computers.`
        : e.status === 404 && e.type === 'not_found' && !file ? `${name} is not connected right now.` : e.message;
      return el('div', { class: 'pc-problem', role: 'alert', text: msg });
    };

    function renderTabs() {
      const mk = (id, label) => {
        const b = el('button', { type: 'button', role: 'tab', class: 'pc-tab', 'aria-selected': String(tab === id), 'data-tab': id, text: label });
        b.addEventListener('click', () => { if (tab === id && !file) return; if (!confirmLeaveFile()) return; tab = id; file = null; render(); });
        return b;
      };
      tabs.replaceChildren(mk('files', 'Files'), mk('git', 'Changes'), mk('run', 'Run'));
    }

    function renderCrumbs() {
      const parts = dir ? dir.split('/') : [];
      const info = rootInfo();
      const go = (p) => { if (!confirmLeaveFile()) return; dir = p; file = null; if (tab !== 'files' && tab !== 'run') tab = 'files'; render(); };
      const items = [el('button', { type: 'button', class: 'pc-crumb', text: info ? info.label : (root || ''), onclick: () => go('') })];
      parts.forEach((part, i) => { items.push(el('span', { class: 'pc-sep', text: '/', 'aria-hidden': 'true' }), el('button', { type: 'button', class: 'pc-crumb', text: part, onclick: () => go(parts.slice(0, i + 1).join('/')) })); });
      if (file) items.push(el('span', { class: 'pc-sep', text: '/', 'aria-hidden': 'true' }), el('span', { class: 'pc-crumb current', text: file.path.split('/').pop() }));
      if (info && !info.write) items.push(el('span', { class: 'pc-ro', text: 'Read-only' }));
      crumbs.replaceChildren(...items);
    }

    function confirmLeaveFile() { return !(file && file.dirty) || window.confirm('Leave without saving your changes?'); }

    function render() {
      if (closed) return;
      renderTabs(); renderCrumbs(); remember();
      if (file) return renderEditor();
      if (tab === 'files') return loadList();
      if (tab === 'git') return loadGit();
      return renderRun();
    }

    // ----- files -----
    async function loadList() {
      busy();
      let r;
      try { r = await api.get(`${base}/files?${qs({ root, path: dir })}`); } catch (e) { if (!closed) body.replaceChildren(problem(e)); return; }
      if (closed || tab !== 'files' || file) return;
      const rows = r.entries.map((e) => {
        const b = el('button', { type: 'button', class: `pc-row${e.dir ? ' dir' : ''}`, 'data-name': e.name },
          el('span', { class: 'pc-icon', html: e.dir ? ICONS.folder : ICONS.file }),
          el('span', { class: 'pc-row-name', text: e.name }),
          el('span', { class: 'pc-row-meta', text: e.dir ? '' : fmtSize(e.size) }));
        b.addEventListener('click', () => (e.dir ? (dir = join(dir, e.name), render()) : openFile(join(dir, e.name))));
        return b;
      });
      const list = el('div', { class: 'pc-list', role: 'list' }, ...rows);
      if (dir) list.prepend(el('button', { type: 'button', class: 'pc-row up', onclick: () => { dir = parent(dir); render(); } }, el('span', { class: 'pc-icon', text: '..' }), el('span', { class: 'pc-row-name', text: 'Up one folder' })));
      const out = [list];
      if (!r.entries.length) out.push(el('p', { class: 'pc-muted', text: 'This folder is empty.' }));
      if (r.truncated) out.push(el('p', { class: 'pc-muted', text: 'Only the first 2000 entries are shown.' }));
      if (rootInfo() && rootInfo().write) out.push(newFileButton());
      out.push(...projectLink());
      out.push(...sessionBox());
      body.replaceChildren(...out);
    }

    // ----- WP-W1: this folder as a project in Code in the browser (/code/, section 42) -----
    // The desktop app opens folders on a linked computer its own way, so the link is for the browser only.
    function projectLink() {
      if (window.teknikNative) return [];
      const href = projectUrl({ kind: 'computer', computer: name, root, path: dir });
      return [el('a', { class: 'btn pc-open-project', href, text: 'Open as a project', title: 'Files, search, git, a terminal and the coding agent, in Code' })];
    }

    // ----- a coding session in this folder (section 36) -----
    function sessionBox() {
      const info = rootInfo();
      if (!info || !info.write) return [];
      const pc = computers.find((c) => c.name === name);
      if (!pc || !pc.sessions) {
        return [el('p', { class: 'pc-muted pc-session-off', text: `To start coding sessions here from the app, turn them on on ${name}: teknik-core settings set sessions on` })];
      }
      const where = `${info.label}${dir ? `/${dir}` : ''}`;
      const start = el('button', { type: 'button', class: 'btn btn-primary pc-session-start', text: 'Start a coding session here' });
      const box = el('div', { class: 'pc-confirm', hidden: true, role: 'alertdialog', 'aria-label': 'Start a coding session' });
      start.addEventListener('click', () => {
        const first = el('textarea', { class: 'pc-cmd', rows: '2', placeholder: 'First message (optional)', 'aria-label': 'First message (optional)' });
        const yes = el('button', { type: 'button', class: 'btn btn-primary', text: 'Start' });
        const no = el('button', { type: 'button', class: 'btn', text: 'Cancel' });
        const note = el('div', { 'aria-live': 'polite' });
        box.replaceChildren(el('p', {}, 'Start a coding session in ', el('code', { text: where }), ` on ${name}? OpenCode runs there with your AI and can change files in this folder. You watch and steer it here, and approve what it asks.`),
          first, el('div', { class: 'pc-actions' }, no, yes), note);
        box.hidden = false; start.disabled = true;
        no.addEventListener('click', () => { box.hidden = true; start.disabled = false; });
        yes.addEventListener('click', async () => {
          yes.disabled = true; no.disabled = true;
          note.replaceChildren(el('p', { class: 'pc-muted', text: `Starting on ${name}...` }));
          try {
            const r = await api.post(`/api/computers/${enc(name)}/sessions`, { root, path: dir, prompt: first.value.trim() || undefined, mode: 'full', confirm: true });
            ctx.toast(`Coding session started on ${name}`);
            history.pushState({ live: r.live_id }, '', `/live/${enc(r.live_id)}`);
            window.dispatchEvent(new PopStateEvent('popstate', { state: { live: r.live_id } }));
          } catch (e) {
            yes.disabled = false; no.disabled = false;
            note.replaceChildren(problem(e));
          }
        });
        first.focus();
      });
      return [el('div', { class: 'pc-session' }, start, box)];
    }

    function newFileButton() {
      const b = el('button', { type: 'button', class: 'btn btn-sm pc-new', text: 'New file' });
      b.addEventListener('click', () => {
        const n = (window.prompt('Name of the new file') || '').trim();
        if (!n) return;
        if (/[\\/]/.test(n) || n === '.' || n === '..') { ctx.toast('Use a name without slashes', 'error'); return; }
        file = { path: join(dir, n), text: '', sha256: null, dirty: false, create: true, readonly: false };
        render();
      });
      return b;
    }

    async function openFile(p) {
      busy('Opening');
      let r;
      try { r = await api.get(`${base}/file?${qs({ root, path: p })}`); } catch (e) { if (!closed) body.replaceChildren(problem(e)); return; }
      if (closed) return;
      file = { path: r.path, text: r.text, sha256: r.sha256, dirty: false, size: r.size, binary: r.binary, readonly: !(rootInfo() && rootInfo().write) };
      render();
    }

    function renderEditor() {
      const f = file;
      const close = el('button', { type: 'button', class: 'btn btn-sm', text: 'Close', onclick: () => { if (!confirmLeaveFile()) return; file = null; render(); } });
      if (f.text === null || f.text === undefined) {
        body.replaceChildren(el('div', { class: 'pc-file-bar' }, el('span', { class: 'pc-file-name', text: f.path }), close),
          el('p', { class: 'pc-muted', text: f.binary ? `This file is not text (${fmtSize(f.size)}), so it is not shown here.` : `This file is larger than 2 MB (${fmtSize(f.size)}), so it is not shown here.` }));
        return;
      }
      const area = el('textarea', { class: 'pc-editor', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-label': `Contents of ${f.path}` });
      area.value = f.text;
      area.readOnly = !!f.readonly;
      const save = el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: 'Save', disabled: !f.create });
      const note = el('div', { class: 'pc-note', 'aria-live': 'polite' });
      area.addEventListener('input', () => { f.dirty = area.value !== f.text || !!f.create; save.disabled = !f.dirty; });
      save.addEventListener('click', () => doSave(false));
      async function doSave(overwrite) {
        save.disabled = true; note.replaceChildren();
        const text = area.value;
        const b = { root, path: f.path, text, ...(f.create ? { create: true } : overwrite ? { confirm: true } : { base_sha256: f.sha256 }) };
        try {
          const r = await request('PUT', `${base}/file`, b);
          Object.assign(f, { text, sha256: r.sha256, dirty: false, create: false });
          ctx.toast(`Saved on ${name}`);
          note.replaceChildren(el('span', { class: 'pc-muted', text: 'Saved.' }));
        } catch (e) {
          save.disabled = false;
          if (e.type === 'changed') {
            const keep = el('button', { type: 'button', class: 'btn btn-sm btn-danger', text: 'Save mine anyway' });
            const theirs = el('button', { type: 'button', class: 'btn btn-sm', text: 'Load their version' });
            keep.addEventListener('click', () => { if (window.confirm(`Overwrite ${f.path} on ${name} with your version?`)) doSave(true); });
            theirs.addEventListener('click', () => { if (window.confirm('Drop your changes and load the file as it is now?')) { f.dirty = false; openFile(f.path); } });
            note.replaceChildren(el('div', { class: 'pc-conflict', role: 'alert' },
              el('p', { text: `${f.path} changed on ${name} since you opened it, so it was not saved.` }), el('div', { class: 'pc-actions' }, theirs, keep)));
          } else if (e.type === 'exists') note.replaceChildren(problem({ message: `${f.path} already exists. Open it from the list instead.` }));
          else note.replaceChildren(problem(e));
        }
      }
      // WP-M1: on a phone a file opens for reading (no keyboard popping up while scrolling); Edit makes it editable.
      let edit = null;
      if (!f.readonly && !f.create && isCompact()) {
        area.readOnly = true;
        edit = el('button', { type: 'button', class: 'btn btn-sm', text: 'Edit', onclick: () => { area.readOnly = false; edit.replaceWith(save); area.focus(); } });
      }
      const bar = el('div', { class: 'pc-file-bar' }, el('span', { class: 'pc-file-name', text: f.path, title: f.path }),
        el('div', { class: 'pc-actions' }, ...(f.readonly ? [el('span', { class: 'pc-ro', text: 'Read-only' })] : [edit || save]), close));
      body.replaceChildren(bar, note, area);
    }

    // ----- git -----
    async function loadGit() {
      busy();
      let r;
      try { r = await api.get(`${base}/git?${qs({ root, path: dir })}`); } catch (e) {
        if (closed) return;
        body.replaceChildren(e.type === 'not_a_repo' ? el('p', { class: 'pc-muted', text: 'This folder is not in a git repository.' }) : problem(e));
        return;
      }
      if (closed || tab !== 'git') return;
      const track = r.upstream ? ` tracking ${r.upstream}${r.ahead || r.behind ? `, ${r.ahead} ahead, ${r.behind} behind` : ''}` : '';
      const out = [el('div', { class: 'pc-branch' }, el('b', { text: r.branch || '(no branch)' }), el('span', { class: 'pc-muted', text: track }))];
      if (!r.files.length) out.push(el('p', { class: 'pc-muted', text: 'Nothing changed.' }));
      const list = el('div', { class: 'pc-list' });
      for (const f of r.files) {
        const staged = f.index !== '.' && f.index !== '?';
        const code = staged ? f.index : f.work;
        const row = el('button', { type: 'button', class: 'pc-row pc-change', 'aria-expanded': 'false' },
          el('span', { class: 'pc-badge', 'data-code': code, text: code === '?' ? 'N' : code, title: STATUS_WORD[code] || code }),
          el('span', { class: 'pc-row-name', text: f.path }),
          el('span', { class: 'pc-row-meta', text: staged ? 'staged' : (STATUS_WORD[code] || '') }));
        const diff = el('pre', { class: 'pc-diff', hidden: true });
        row.addEventListener('click', async () => {
          const show = diff.hidden;
          row.setAttribute('aria-expanded', String(show)); diff.hidden = !show;
          if (!show || diff.dataset.loaded) return;
          diff.textContent = 'Loading...';
          try {
            const d = await api.get(`${base}/git/diff?${qs({ root, path: dir, file: f.path, staged: staged ? '1' : '0' })}`);
            diff.dataset.loaded = '1';
            diff.replaceChildren(...diffLines(d.text || 'No differences to show.'), ...(d.truncated ? [el('span', { class: 'pc-muted', text: '\n[diff cut at 200 KB]' })] : []));
          } catch (e) { diff.textContent = e.message; }
        });
        list.append(row, diff);
      }
      out.push(list);
      body.replaceChildren(...out);
    }
    const diffLines = (text) => text.split('\n').map((l) => el('span', { class: l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : '', text: `${l}\n` }));

    // ----- run -----
    let lastCmd = '';
    function renderRun() {
      const info = rootInfo();
      const cmd = el('textarea', { class: 'pc-cmd', rows: '2', placeholder: 'npm test', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-label': 'Command' });
      cmd.value = lastCmd;
      const go = el('button', { type: 'submit', class: 'btn btn-primary', text: 'Run' });
      const confirmBox = el('div', { class: 'pc-confirm', hidden: true, role: 'alertdialog', 'aria-label': 'Confirm the command' });
      const out = el('div', { class: 'pc-run-out' });
      const form = el('form', { class: 'pc-run' },
        el('label', { class: 'pc-run-label' }, el('span', { text: 'Runs in ' }), el('code', { text: `${info ? info.label : root}/${dir}` }), el('span', { text: ` on ${name}` })),
        cmd, el('div', { class: 'pc-actions' }, go));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const command = cmd.value.trim();
        if (!command) return;
        lastCmd = cmd.value;
        const yes = el('button', { type: 'button', class: 'btn btn-primary', text: 'Run it' });
        const no = el('button', { type: 'button', class: 'btn', text: 'Cancel' });
        confirmBox.replaceChildren(el('p', {}, 'Run ', el('code', { text: command }), ` on ${name}? It runs with your access to this folder${info && info.write ? '' : ' (read-only, in the sandbox)'}.`), el('div', { class: 'pc-actions' }, no, yes));
        confirmBox.hidden = false; go.disabled = true;
        no.addEventListener('click', () => { confirmBox.hidden = true; go.disabled = false; });
        yes.addEventListener('click', async () => {
          confirmBox.hidden = true;
          out.replaceChildren(el('p', { class: 'pc-muted', text: 'Running...' }));
          try {
            const r = await api.post(`${base}/run`, { root, cwd: dir, command, confirm: true });
            out.replaceChildren(
              el('div', { class: 'pc-exit', 'data-ok': String(r.code === 0 && !r.timed_out), text: r.timed_out ? 'Stopped: it ran past the time limit' : `Exit code ${r.code}` }),
              el('pre', { class: 'pc-output', text: r.output || '(no output)' }),
              ...(r.truncated ? [el('p', { class: 'pc-muted', text: 'Output cut at 100 KB.' })] : []));
          } catch (err) { out.replaceChildren(problem(err)); }
          go.disabled = false;
        });
        yes.focus();
      });
      body.replaceChildren(form, confirmBox, out);
    }

    // ----- start -----
    rootSel.addEventListener('change', () => { if (!confirmLeaveFile()) { rootSel.value = root; return; } root = rootSel.value; dir = ''; file = null; render(); });
    (async () => {
      busy();
      try { roots = (await api.get(`${base}/roots`)).data || []; } catch (e) { if (!closed) { tabs.replaceChildren(); body.replaceChildren(problem(e)); } return; }
      if (closed) return;
      if (!roots.length) { body.replaceChildren(el('p', { class: 'pc-muted', text: 'This computer shares no folders.' })); return; }
      root = roots.some((r) => r.id === startRoot) ? startRoot : roots[0].id;
      dir = root === startRoot ? String(startPath || '').replace(/^\/+|\/+$/g, '') : '';
      rootSel.replaceChildren(...roots.map((r) => el('option', { value: r.id, text: `${r.label}${r.write ? '' : ' (read-only)'}` })));
      rootSel.value = root;
      render();
    })();

    return { name, close() { closed = true; gone.disconnect(); } };
  }

  return { setEnabled, setComputers, open, leave, renderNav };
}
