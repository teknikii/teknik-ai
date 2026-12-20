// Teknik Core sign-in for the Code view: the device link (contracts section 25) and the stored credentials.
//
// The Code view is not on the Core's origin and has no cookie, so it needs a key. It asks the Core for a short code,
// the owner approves it in Teknik (Settings, API keys, or the page at verify_url_complete), and the Code view then
// collects an ordinary scoped tk_ key. The desktop app keeps the key in its credentials file (Rust commands
// code_credentials_get/set/clear); in a plain browser (tests, demos) it lives in memory only. Never in localStorage.
// Nothing here has a default server: the address is always the one the user typed.

export const LINK_SCOPES = ['chat', 'conversations', 'files', 'tools'];
export const LINK_CLIENT = 'code';

export const normCore = (u) => String(u || '').trim().replace(/\/+$/, '');
export const validCore = (u) => /^https?:\/\/[^\s/]+/i.test(normCore(u));

// What the key is called in Settings, API keys.
export function linkName(host) {
  const h = String(host || '').replace(/[^\w.\- ]/g, '').trim().slice(0, 40);
  return h ? `Teknik Code view (${h})` : 'Teknik Code view';
}

// The signed-in Core for this window: {core, api_key, key_id, name, user} or null. Loaded once at start.
const state = { creds: null, loaded: false, status: null };
export const session = {
  get creds() { return state.creds; },
  get loaded() { return state.loaded; },
  // The key, only when it belongs to the address in the settings (the user may have typed a new one).
  keyFor(coreUrl) { return state.creds && normCore(state.creds.core) === normCore(coreUrl) ? state.creds.api_key : null; },
};

function memoryStore() {
  let saved = null;
  return { get: async () => saved, set: async (c) => { saved = { ...c }; }, clear: async () => { saved = null; } };
}
const fallback = memoryStore();
const storeOf = (adapter) => (adapter && adapter.credentials) || fallback;

export async function loadCredentials(adapter) {
  try { state.creds = (await storeOf(adapter).get()) || null; } catch { state.creds = null; }
  state.loaded = true; state.status = null;
  return state.creds;
}
export async function saveCredentials(adapter, creds) {
  const c = { core: normCore(creds.core), api_key: creds.api_key, key_id: creds.key_id || null, name: creds.name || null, user: creds.user || null };
  await storeOf(adapter).set(c);
  state.creds = c; state.loaded = true; state.status = null;
  return c;
}
export async function clearCredentials(adapter) {
  await storeOf(adapter).clear();
  state.creds = null; state.status = null;
}

async function readError(r) {
  const j = await r.json().catch(() => ({}));
  const e = (j && j.error) || {};
  return Object.assign(new Error(e.message || `the Core answered ${r.status}`), { status: r.status, type: e.type || null, retryAfter: e.retry_after || null });
}

// POST /api/device/start. Old Cores without the device link answer 404: type 'not_supported'.
export async function startLink({ core, host, fetchImpl = fetch, signal } = {}) {
  if (!validCore(core)) throw Object.assign(new Error('Enter the address of your Teknik Core first, starting with http:// or https://'), { type: 'invalid_core' });
  let r;
  try {
    r = await fetchImpl(`${normCore(core)}/api/device/start`, { method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: linkName(host), client: LINK_CLIENT, host: host ? String(host).slice(0, 120) : undefined, scopes: LINK_SCOPES }) });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw Object.assign(new Error(`Could not reach ${normCore(core)}. Check the address and that the Core is running.`), { type: 'unreachable' });
  }
  if (r.status === 404) throw Object.assign(new Error('This Teknik Core is older and cannot link devices. Update it, or paste an API key instead.'), { type: 'not_supported' });
  if (!r.ok) throw await readError(r);
  return r.json();
}

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
});

// Polls POST /api/device/token until a key arrives or a final answer. Returns the token answer
// {api_key, key_id, name, scopes, core, user}. Throws with .type access_denied | expired_token | invalid_grant | rate_limited.
export async function pollLink({ core, start, fetchImpl = fetch, signal, sleep = wait, onWait = () => {} } = {}) {
  let interval = Math.max(1, Number(start.interval) || 5);
  const deadline = Date.now() + (Number(start.expires_in) || 600) * 1000;
  for (;;) {
    await sleep(interval * 1000, signal);
    if (Date.now() > deadline) throw Object.assign(new Error('The code expired. Start again.'), { type: 'expired_token' });
    let r;
    try {
      r = await fetchImpl(`${normCore(core)}/api/device/token`, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: start.device_code }) });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      onWait('offline'); continue; // a network blip: keep trying until the code expires
    }
    if (r.ok) return r.json();
    const e = await readError(r);
    if (e.type === 'authorization_pending') { onWait('pending'); continue; }
    if (e.type === 'slow_down') { interval += 5; onWait('slow_down'); continue; }
    if (e.type === 'access_denied') e.message = 'The request was denied in Teknik.';
    else if (e.type === 'expired_token') e.message = 'The code expired. Start again.';
    throw e;
  }
}

// Start, wait for approval, then store the key. Returns the saved credentials.
export async function signIn({ adapter, core, host, fetchImpl = fetch, signal, sleep, onCode = () => {}, onWait } = {}) {
  const start = await startLink({ core, host, fetchImpl, signal });
  onCode(start);
  const tok = await pollLink({ core, start, fetchImpl, signal, sleep, onWait });
  // Keep using the address the user has; tok.core may be a public name this computer cannot reach.
  return saveCredentials(adapter, { core, api_key: tok.api_key, key_id: tok.key_id, name: tok.name, user: tok.user && tok.user.name });
}

// GET /api/status features, cached per key. null when the Core cannot be asked (older, offline): callers degrade.
export async function coreFeatures({ core, key, fetchImpl = fetch } = {}) {
  const k = `${normCore(core)} ${key}`;
  if (state.status && state.status.k === k) return state.status.features;
  let features = null;
  try {
    const r = await fetchImpl(`${normCore(core)}/api/status`, { headers: { authorization: `Bearer ${key}` } });
    if (r.ok) { const j = await r.json(); features = j && typeof j.features === 'object' && j.features ? j.features : {}; }
  } catch { features = null; }
  state.status = { k, features };
  return features;
}

export function _reset() { state.creds = null; state.loaded = false; state.status = null; }
