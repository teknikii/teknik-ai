// The Code view in a browser (WP-W1): served by Teknik Core at /code/, on the Core's own origin, with the person's
// sign-in cookie. There is no IPC and no desktop app here, so this module stands in for the parts of
// window.teknikNative the project page uses (open a chat, open another project, Computers and models) by plain
// navigation inside the Core's web app, and keeps the browser's recent projects.
//
// Security: every file, run, search, git and session call goes to the Core API of this origin with the signed-in
// session (adapter-web.js); the Core decides what the person may reach (owner only, nodes.forUser, the computer's own
// folder roots and its sessions switch). Nothing here can name another origin.
//
// Sign-in: the Code view's own code expects a Bearer key for "the Core" (core-link.js). In the browser the key is the
// session cookie, so the key it holds is the word SESSION_KEY, and sessionFetch() turns a same-origin request that
// carries it into a cookie request (credentials same-origin, no Authorization header, x-teknik-app for the CSRF
// check). The word is never sent anywhere: requests to other origins are left alone and keep no such header.
import { recentProjects, projectUrl } from '../../../app/js/web-projects.js';

export const SESSION_KEY = 'teknik-browser-session';

const sameOrigin = (url) => { try { return new URL(url, location.href).origin === location.origin; } catch { return false; } };

export function installSessionFetch(win = window) {
  if (win.__teknikSessionFetch) return;
  const orig = win.fetch.bind(win);
  win.__teknikSessionFetch = true;
  win.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : input && input.url;
    const h = new Headers((init && init.headers) || (typeof input === 'object' && input && input.headers) || undefined);
    const auth = h.get('authorization');
    if (auth && auth === `Bearer ${SESSION_KEY}`) {
      h.delete('authorization');
      if (!sameOrigin(url)) return Promise.reject(new TypeError('The browser session only works on this Teknik Core'));
      const method = String((init && init.method) || (typeof input === 'object' && input && input.method) || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') h.set('x-teknik-app', '1');
      return orig(input, { ...init, headers: h, credentials: 'same-origin' });
    }
    return orig(input, init);
  };
}

// JSON calls to this Core with the session cookie. Throws an Error with .status and .type (the API's error type).
export async function coreJson(method, path, body, { signal } = {}) {
  const headers = { accept: 'application/json' };
  if (method !== 'GET' && method !== 'HEAD') headers['x-teknik-app'] = '1';
  if (body !== undefined) headers['content-type'] = 'application/json';
  let r;
  try {
    r = await fetch(path, { method, headers, credentials: 'same-origin', signal, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw Object.assign(new Error('Teknik Core is not answering. Check your connection.'), { status: 0, type: 'offline' });
  }
  if (r.status === 204) return null;
  const text = await r.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch { j = null; }
  if (!r.ok) {
    const e = (j && j.error) || {};
    throw Object.assign(new Error(e.message || `Teknik Core answered ${r.status}`), { status: r.status, type: e.type || null, body: j });
  }
  return j;
}

/* ---------- the project page's way out: the web app on this Core ---------- */

// Stands in for window.teknikNative in project.js: what it needs, by navigation within this origin.
export function createWebHost({ leaveTo = (url) => location.assign(url) } = {}) {
  return {
    web: true,
    features: { coreHere: false },
    openChat: (id) => leaveTo(id && id !== 'new' ? `/c/${encodeURIComponent(id)}` : '/'),
    openComputer: () => leaveTo('/models'),
    openWaiting: () => leaveTo('/waiting'),
    get recentFolders() {
      return recentProjects().map((p) => (p.kind === 'browser' ? { name: p.name, where: 'browser' } : { name: p.name, where: 'computer', host: p.computer }));
    },
    openRecent: (i) => { const p = recentProjects()[i]; if (p) leaveTo(projectUrl(p)); },
    openProject: (p) => leaveTo(projectUrl(p)),
  };
}
