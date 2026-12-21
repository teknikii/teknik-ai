// How the Code view starts in a browser (WP-W1, /code/ on a Teknik Core). The address says which project:
//   /code/?computer=<name>&root=<root id>&path=<folder in that root>   a folder on one of your linked computers
//   /code/?local=<id>                                                   a folder picked in this browser before
//   /code/                                                              no project yet: the welcome screen offers both
// Only the Core decides what can be opened: GET /api/computers lists the signed-in person's own computers (owner
// only), and every later call is checked again there. A computer that is not yours, not connected, or that does not
// share that root gets the same answer as one that does not exist.
import { coreJson, installSessionFetch, installLinkFetch, createWebHost, linkLeaveTo } from './web-host.js';
import { recentProjects, rememberProject, loadFolderHandle, canPickFolders } from '../../../app/js/web-projects.js';
import { createComputerAdapter, createBrowserAdapter, createIdleAdapter } from './adapter-web.js';
import { setWebHost } from './project.js';

const NAME = /^[\w.@-]{1,80}$/;
const ROOT = /^[\w-]{1,40}$/;
const okPath = (p) => typeof p === 'string' && p.length <= 1024 && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.split('/').includes('..') && !/[\u0000-\u001f]/.test(p);

// The computers the signed-in person can open folders on: [{name, roots, sessions, files, online}], or a reason.
export async function myComputers() {
  try {
    const r = await coreJson('GET', '/api/computers');
    return { list: ((r && r.data) || []).filter((c) => c.online && c.files) };
  } catch (e) {
    if (e.status === 403) return { list: [], reason: 'Only the owner of this Teknik Core can open folders on its computers.' };
    return { list: [], reason: e.message };
  }
}

// -> {adapter, project?, problem?, signedOut?, permission?: {handle, entry}, computers}
export async function startWeb(params, { link = false } = {}) {
  if (link) {
    // A phone linked to a computer: the Core is reached through the link (app/js/link-transport.js).
    if (!installLinkFetch()) return { adapter: createIdleAdapter(), computers: { list: [] }, problem: 'This phone is not linked to a computer. Open Teknik and link it first.' };
    setWebHost(createWebHost({ leaveTo: linkLeaveTo }));
  } else {
    installSessionFetch();
    setWebHost(createWebHost());
  }
  try { await coreJson('GET', '/api/me'); } catch (e) {
    if (e.status === 401) return { adapter: createIdleAdapter(), signedOut: true, computers: { list: [] } };
  }
  const computers = await myComputers();
  const name = params.get('computer');
  const local = params.get('local');
  if (name !== null) {
    const root = params.get('root') || 'workspace';
    const path = (params.get('path') || '').replace(/\/+$/, '');
    const nope = { adapter: createIdleAdapter(), computers, problem: `${NAME.test(name) ? name : 'That computer'} is not one of your connected computers, or it does not share that folder.` };
    if (!NAME.test(name) || !ROOT.test(root) || !okPath(path)) return nope;
    const c = computers.list.find((x) => x.name === name);
    const r = c && (c.roots || []).find((x) => x.id === root);
    if (!c || !r) return computers.reason ? { ...nope, problem: computers.reason } : nope;
    const adapter = createComputerAdapter({ computer: name, root, path, info: c });
    adapter.displayName = path ? path.split('/').pop() : r.label;
    adapter.readOnly = r.write === false;
    const project = rememberProject({ kind: 'computer', computer: name, root, path, name: adapter.displayName })[0];
    return { adapter, project, computers };
  }
  if (local !== null) {
    if (!canPickFolders()) return { adapter: createIdleAdapter(), computers, problem: 'This browser cannot open folders on this computer. Chrome, Edge and other Chromium browsers can; or open the folder from a linked computer.' };
    const entry = recentProjects().find((p) => p.kind === 'browser' && p.id === local);
    let handle = null;
    try { handle = entry ? await loadFolderHandle(local) : null; } catch { handle = null; }
    if (!handle) return { adapter: createIdleAdapter(), computers, problem: 'Teknik no longer has that folder in this browser. Choose it again.' };
    let state = 'prompt';
    try { state = await handle.queryPermission({ mode: 'readwrite' }); } catch { state = 'prompt'; }
    if (state !== 'granted') return { adapter: createIdleAdapter(), computers, permission: { handle, entry } };
    const adapter = createBrowserAdapter({ handle });
    adapter.displayName = handle.name;
    const project = rememberProject({ kind: 'browser', id: local, name: handle.name })[0];
    return { adapter, project, computers };
  }
  return { adapter: createIdleAdapter(), computers };
}
