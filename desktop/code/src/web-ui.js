// The browser's parts of the Code view (WP-W1): the welcome screen and the Open a project sheet with the places a
// browser has (a linked computer; a folder on this computer where the browser can open one; SSH is the desktop
// app's), the waiting count on the app icon and an opt-in notification when a question waits, and the narrow layout's
// sidebar button. The rest of the page is the same as in the desktop app.
import { el, icon, toast } from './ui.js';
import { openProjectSheet } from '../../../app/js/open-project.js';
import { recentProjects, projectUrl, chooseBrowserFolder, canPickFolders, forgetProject } from '../../../app/js/web-projects.js';
import { webNotify, setWebBadge } from '../../../app/js/web-os.js';
import { setupMobile, isCompact } from '../../../app/js/mobile.js'; // WP-M1: window size classes and the hinge
import { coreJson } from './web-host.js';

const $ = (id) => document.getElementById(id);
const go = (url) => location.assign(url);

export const SSH_NOTE = 'Over SSH needs the Teknik desktop app: a browser cannot open SSH connections. You can still reach that server from here if it runs Teknik Core on the computer and is linked to this Core: it then shows under On a linked computer.';

// A computer's folders, one level at a time, to pick the project folder. -> {root, path} or null.
export function folderPicker({ computer }) {
  return new Promise((resolve) => {
    const c = computer; let root = (c.roots[0] || {}).id; let dir = '';
    const list = el('div', { class: 'op-list wf-list' });
    const crumbs = el('div', { class: 'wf-crumbs' });
    const rootSel = el('select', { class: 'op-input wf-root', 'aria-label': `Folder on ${c.name}` }, ...c.roots.map((r) => el('option', { value: r.id, text: r.label + (r.write ? '' : ' (read-only)') })));
    const close = (v) => { scrim.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); } };
    const openBtn = el('button', { type: 'button', class: 'btn primary op-go wf-open', text: 'Open this folder', onclick: () => close({ root, path: dir }) });
    async function render() {
      const label = (c.roots.find((r) => r.id === root) || {}).label || root;
      crumbs.replaceChildren(el('button', { type: 'button', class: 'op-link', text: label, onclick: () => { dir = ''; render(); } }),
        ...dir.split('/').filter(Boolean).flatMap((seg, i, all) => [el('span', { text: ' / ' }), el('button', { type: 'button', class: 'op-link', text: seg, onclick: () => { dir = all.slice(0, i + 1).join('/'); render(); } })]));
      list.replaceChildren(el('p', { class: 'op-empty', text: 'Loading...' }));
      try {
        const r = await coreJson('GET', `/api/computers/${encodeURIComponent(c.name)}/files?${new URLSearchParams({ root, path: dir })}`);
        const dirs = (r.entries || []).filter((e) => e.dir && !e.name.startsWith('.'));
        list.replaceChildren(...(dirs.length ? dirs.map((d) => el('button', { type: 'button', class: 'op-row', 'data-dir': d.name, onclick: () => { dir = dir ? `${dir}/${d.name}` : d.name; render(); } },
          el('span', { class: 'op-row-name', text: d.name }), el('span', { class: 'op-row-where', text: 'Open folder' })))
          : [el('p', { class: 'op-empty', text: 'No folders in here. Open this one, or go back up.' })]));
      } catch (e) { list.replaceChildren(el('p', { class: 'op-error', role: 'alert', text: e.message })); }
    }
    rootSel.addEventListener('change', () => { root = rootSel.value; dir = ''; render(); });
    const sheet = el('div', { class: 'op-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wf-title' },
      el('h2', { id: 'wf-title', text: `A folder on ${c.name}` }),
      el('p', { class: 'op-sub', text: 'Pick the project\'s folder. Only folders this computer shares are here; it decides which.' }),
      c.roots.length > 1 ? rootSel : null, crumbs, list,
      el('div', { class: 'op-foot' }, el('p', { class: 'op-note', text: 'Files, git and commands run on that computer.' }),
        el('button', { type: 'button', class: 'btn op-cancel', text: 'Cancel', onclick: () => close(null) }), openBtn));
    const scrim = el('div', { class: 'op-scrim', onmousedown: (e) => { if (e.target === scrim) close(null); } }, sheet);
    document.addEventListener('keydown', onKey, true);
    document.body.append(scrim);
    render();
    openBtn.focus();
  });
}

// Open a project in a browser. computers: the signed-in person's computers that share folders.
export function webProjectSheet({ start = 'linked', computers, reason, leave = (fn) => fn() }) {
  const open = (p) => leave(() => go(projectUrl(p)));
  const pickOn = async (c) => {
    const at = await folderPicker({ computer: c });
    if (at) open({ kind: 'computer', computer: c.name, root: at.root, path: at.path });
  };
  return openProjectSheet({
    start: start === 'local' && !canPickFolders() ? 'linked' : start,
    local: {
      recent: recentProjects().filter((p) => p.kind === 'browser').map((p) => ({ name: p.name, where: 'this browser', open: () => open(p) })),
      choose: async () => {
        if (!canPickFolders()) { toast('This browser cannot open folders on this computer. Chrome, Edge and other Chromium browsers can.', 'bad'); return; }
        try { const p = await chooseBrowserFolder(); if (p) open(p); } catch (e) { toast(e.message || String(e), 'bad'); }
      },
      unavailable: canPickFolders() ? null : 'This browser cannot open folders on this computer (Chrome, Edge and other Chromium browsers can). Open the folder from a linked computer instead, or use the Teknik desktop app.',
      note: 'The browser asks which folder, and asks again after you close it. Files stay on this computer. A browser cannot run commands or git here.',
    },
    linked: { computers: computers.map((c) => ({ name: c.name, detail: c.sessions ? 'Files, terminal and the coding agent' : 'Files and terminal' })), browse: (name) => pickOn(computers.find((c) => c.name === name)),
      empty: reason || 'No linked computer shares folders right now. Link one in Computers and models, and let it share a folder (teknik-core settings folders add <path> on that computer).' },
    ssh: { unavailable: SSH_NOTE },
    notes: null,
  });
}

// The welcome screen before a project: recent projects in this browser, the places, and why one did not open.
export function webWelcome({ start }) {
  $('welcome-open').textContent = 'Open a project';
  $('welcome-remote').hidden = true;
  const recent = $('welcome-recent');
  const list = recentProjects();
  recent.replaceChildren(...list.map((p) => el('div', { class: 'recent-row' },
    el('a', { class: 'recent', href: projectUrl(p), title: p.kind === 'browser' ? `${p.name} in this browser` : `${p.name} on ${p.computer}` },
      icon(p.kind === 'browser' ? 'folder' : 'globe'), el('span', { text: p.name }), el('small', { text: p.kind === 'browser' ? 'This browser' : `${p.computer}, ${p.root}${p.path ? `/${p.path}` : ''}` })),
    el('button', { type: 'button', class: 'icon-btn ghost small recent-x', title: 'Take off the list', 'aria-label': `Take ${p.name} off the list`, onclick: (e) => { forgetProject(p); e.currentTarget.parentElement.remove(); } }, icon('x')))));
  const note = $('welcome-note');
  if (start.signedOut) {
    note.replaceChildren('Sign in to Teknik first, then come back here. ', el('a', { href: '/', text: 'Sign in' }));
    $('welcome-open').hidden = true;
  } else if (start.permission) {
    const { handle } = start.permission;
    const allow = el('button', { type: 'button', class: 'btn primary', id: 'web-allow', text: `Open ${handle.name} again` });
    allow.addEventListener('click', async () => {
      try { const s = await handle.requestPermission({ mode: 'readwrite' }); if (s === 'granted') location.reload(); else toast('The browser did not allow it', 'bad'); } catch (e) { toast(e.message || String(e), 'bad'); }
    });
    note.replaceChildren(el('p', { text: `The browser asks before Teknik opens ${handle.name} again.` }), allow);
  } else if (start.problem) {
    note.replaceChildren(el('span', { class: 'web-problem', role: 'alert', text: start.problem }));
  } else {
    note.textContent = 'In this browser: folders on your linked computers, and folders on this computer where the browser can open them.';
  }
}

// The waiting count on the installed app's icon, and a notification for a new question while the page is in the
// background (only after the person turned notifications on in Settings, Notifications).
export function createWaitingWatch() {
  const seen = new Set();
  let first = true;
  return (count, agentItems, coreItems) => {
    setWebBadge(count);
    const items = [...(agentItems || []).map((p) => ({ id: `agent:${p.id}`, text: p.question })), ...(coreItems || []).map((a) => ({ id: a.id, text: a.tool ? `Allow ${a.tool}?` : 'A step is waiting for you' }))];
    const fresh = items.filter((x) => !seen.has(x.id));
    for (const x of items) seen.add(x.id);
    if (first) { first = false; if (!agentItems || !agentItems.length) return; }
    for (const x of fresh.slice(0, 3)) webNotify('approval', x.text, location.pathname + location.search);
  };
}

// The sidebar as a drawer when the window is narrow (one pane): a button in the title bar, Esc and the scrim close it.
export function sidebarDrawer() {
  // The app's window size classes and hinge (WP-M1): <html data-size> and <html data-fold>, used by fold.css.
  setupMobile();
  const btn = $('btn-side');
  if (!btn) return;
  btn.append(icon('split'));
  const set = (on) => { document.body.classList.toggle('side-open', on); btn.setAttribute('aria-expanded', String(on)); };
  btn.addEventListener('click', () => set(!document.body.classList.contains('side-open')));
  $('side-scrim').addEventListener('click', () => set(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('side-open')) set(false); });
  // Picking a file or a conversation in the drawer closes it.
  $('psidebar').addEventListener('click', (e) => { if (e.target.closest('.tree-row:not([data-dir="1"]), .ps-conv, .sr-hit') && isCompact()) set(false); });
  // Wider than compact (unfolded, a bigger window): the drawer is the sidebar again.
  window.addEventListener('resize', () => { if (!isCompact() && document.body.classList.contains('side-open')) set(false); });
}
