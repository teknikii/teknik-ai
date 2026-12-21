// The one API the UI talks to. It forwards to the active backend: a Teknik Core (HTTP) or
// local mode (in this browser, talking straight to the user's own AI provider).
import * as core from './backend-core.js';
import * as local from './backend-local.js';

export { ApiError, setUnauthorizedHandler, detect, coreFetch, setTransport, linked } from './backend-core.js';

const MODE_KEY = 'teknik.mode';
let active = core.backend;

export function setBackend(kind) { active = kind === 'local' ? local.backend : core.backend; }
export function backendKind() { return active.kind; }
export function savedMode() { try { return localStorage.getItem(MODE_KEY); } catch { return null; } }
export function saveMode(kind) { try { if (kind) localStorage.setItem(MODE_KEY, kind); else localStorage.removeItem(MODE_KEY); } catch { /* ignore */ } }

const request = (method, path, body, opts) => active.request(method, path, body, opts);

export const api = {
  get: (p, o) => request('GET', p, undefined, o),
  post: (p, b, o) => request('POST', p, b ?? {}, o),
  patch: (p, b, o) => request('PATCH', p, b ?? {}, o),
  put: (p, b, o) => request('PUT', p, b ?? {}, o),
  del: (p, o) => request('DELETE', p, undefined, o),

  me: () => request('GET', '/api/me', undefined, { allow401: true }),
  login: (password) => request('POST', '/api/auth/login', { password }, { allow401: true }),
  logout: () => request('POST', '/api/auth/logout', {}),
  status: () => request('GET', '/api/status'),
  uploadFile: (file) => active.uploadFile(file),
};

export function streamMessage(convId, body, opts) { return active.streamMessage(convId, body, opts); }

export const localData = { exportAll: local.exportAll, importAll: local.importAll, forgetProbe: local.forgetProbe };
