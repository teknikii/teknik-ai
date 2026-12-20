// @teknik/cloud-client: the ONE Teknik Cloud client, shared by Teknik (the app, own-AI mode) and Teknik Core.
// No dependencies. Runs in browsers and Node 18+ (WebCrypto, fetch). bin/sync-providers.sh copies it into
// app/js/cloud/ (test/cloud-client.test.js fails if the copy drifts).
//
// Teknik Cloud is end-to-end encrypted: the server only ever sees ciphertext.
//   - A sync passphrase (never sent anywhere) + the account's random salt -> PBKDF2-SHA256 (>= 600,000 rounds)
//     -> one AES-256-GCM key.
//   - Each synced item is encrypted on its own, with a fresh 12-byte IV and "<collection>/<id>" as additional
//     data, so the server cannot swap items between slots.
//   - A "key check" (a known string encrypted with the key) is stored on the server, so a wrong passphrase is
//     caught before anything is decrypted or overwritten.
//   - Lose the passphrase and the data cannot be read by anyone, including Teknik.
export const VERSION = '1.0.0';
export const MIN_ITERATIONS = 600000;
const KEY_CHECK_TEXT = 'teknik-cloud-key-check-v1';
const ITEM_V = 1;
const BLOB_MAGIC = [0x54, 0x4b, 0x43, 0x31]; // "TKC1"

// Browsers have globalThis.crypto; some Node 18 runs only expose it as node:crypto's webcrypto.
const WC = (globalThis.crypto && globalThis.crypto.subtle) ? globalThis.crypto
  : (typeof process !== 'undefined' && process.versions && process.versions.node ? (await import('node:crypto')).webcrypto : null);
const subtle = () => {
  if (!WC || !WC.subtle) throw new Error('This browser has no WebCrypto (Teknik Cloud needs https or localhost).');
  return WC.subtle;
};
const rand = (n) => WC.getRandomValues(new Uint8Array(n));
const enc = new TextEncoder();
const dec = new TextDecoder();

/* ---------- base64 (browser + Node, no Buffer) ---------- */
export function b64(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
export function unb64(str) {
  const bin = atob(String(str || ''));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');

/* ---------- keys ---------- */
// kdf = {alg:'pbkdf2-sha256', iterations, salt(base64)} as the server returns it for the account.
export async function deriveKey(passphrase, kdf, { extractable = false, allowWeak = false } = {}) {
  if (!passphrase || typeof passphrase !== 'string') throw new Error('Enter your sync passphrase.');
  if (!kdf || kdf.alg !== 'pbkdf2-sha256' || !kdf.salt) throw new Error('Unknown key settings from the server.');
  const iterations = Number(kdf.iterations) || 0;
  if (iterations < MIN_ITERATIONS && !allowWeak) throw new Error(`Refusing weak key settings (${iterations} rounds; at least ${MIN_ITERATIONS} needed).`);
  const base = await subtle().importKey('raw', enc.encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(kdf.salt), iterations }, base, 256);
  return importRawKey(new Uint8Array(bits), { extractable });
}
export async function importRawKey(raw, { extractable = false } = {}) {
  const bytes = typeof raw === 'string' ? unb64(raw) : raw;
  if (bytes.length !== 32) throw new Error('A Teknik Cloud key is 32 bytes.');
  return subtle().importKey('raw', bytes, { name: 'AES-GCM' }, extractable, ['encrypt', 'decrypt']);
}
export async function exportRawKey(key) { return b64(new Uint8Array(await subtle().exportKey('raw', key))); }

async function seal(key, plainBytes, aad) {
  const iv = rand(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, plainBytes));
  const out = new Uint8Array(1 + 12 + ct.length);
  out[0] = ITEM_V; out.set(iv, 1); out.set(ct, 13);
  return out;
}
async function open(key, sealed, aad) {
  if (!sealed || sealed.length < 29 || sealed[0] !== ITEM_V) throw new Error('Unknown encrypted data format.');
  try {
    return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: sealed.subarray(1, 13), additionalData: enc.encode(aad) }, key, sealed.subarray(13)));
  } catch {
    throw Object.assign(new Error('Could not decrypt: wrong sync passphrase, or the data was changed.'), { code: 'decrypt_failed' });
  }
}

// One synced item. payload is any JSON value. Returns base64 ciphertext.
export async function encryptItem(key, collection, id, payload) {
  return b64(await seal(key, enc.encode(JSON.stringify(payload)), `${collection}/${id}`));
}
export async function decryptItem(key, collection, id, ciphertext) {
  return JSON.parse(dec.decode(await open(key, unb64(ciphertext), `${collection}/${id}`)));
}

// Large blobs (backups): "TKC1" + sealed bytes. aad defaults to "backup".
export async function encryptBlob(key, bytes, aad = 'backup') {
  const sealed = await seal(key, bytes, aad);
  const out = new Uint8Array(4 + sealed.length);
  out.set(BLOB_MAGIC, 0); out.set(sealed, 4);
  return out;
}
export async function decryptBlob(key, bytes, aad = 'backup') {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u.length < 4 || BLOB_MAGIC.some((b, i) => u[i] !== b)) throw new Error('This is not a Teknik Cloud backup.');
  return open(key, u.subarray(4), aad);
}

export async function makeKeyCheck(key) { return encryptItem(key, 'meta', 'key-check', KEY_CHECK_TEXT); }
export async function verifyKeyCheck(key, keyCheck) {
  try { return (await decryptItem(key, 'meta', 'key-check', keyCheck)) === KEY_CHECK_TEXT; } catch { return false; }
}

/* ---------- hashing ---------- */
export function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
}
export async function sha256Hex(data) {
  return hex(await subtle().digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
}

/* ---------- proof of work (sign-up) ---------- */
function leadingZeroBits(buf) {
  const u = new Uint8Array(buf); let n = 0;
  for (const b of u) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; }
  return n;
}
// Finds a solution s so that SHA-256("<challenge>:<s>") starts with `bits` zero bits.
export async function solvePow(challenge, bits, { signal, onProgress } = {}) {
  for (let i = 0; ; i++) {
    if (signal && signal.aborted) throw new Error('cancelled');
    const s = i.toString(36);
    if (leadingZeroBits(await subtle().digest('SHA-256', enc.encode(`${challenge}:${s}`))) >= bits) return s;
    if (onProgress && i % 4096 === 0) onProgress(i);
  }
}
export { leadingZeroBits };

/* ---------- HTTP client ---------- */
export class CloudError extends Error {
  constructor(message, status, type, body) { super(message); this.status = status; this.type = type; this.body = body; }
}

export class CloudClient {
  constructor(baseUrl, { token = null, fetch: f = null, device = null } = {}) {
    this.base = String(baseUrl || '').replace(/\/+$/, '');
    this.token = token;
    this.device = device;
    this.fetch = f || ((...a) => globalThis.fetch(...a));
  }
  async req(method, path, body, { raw = false, headers = {}, okStatuses = [] } = {}) {
    const h = { ...headers };
    if (this.token) h.authorization = `Bearer ${this.token}`;
    let payload = body;
    if (body !== undefined && !(body instanceof Uint8Array) && !(typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer)) {
      h['content-type'] = 'application/json'; payload = JSON.stringify(body);
    }
    let r;
    try { r = await this.fetch(this.base + path, { method, headers: h, body: payload }); }
    catch (e) { throw new CloudError(`Could not reach Teknik Cloud at ${this.base} (${e.message})`, 0, 'network'); }
    if (raw && r.ok) return r;
    const text = await r.text();
    let j = null; try { j = text ? JSON.parse(text) : null; } catch { j = null; }
    if (!r.ok && !okStatuses.includes(r.status)) {
      const err = (j && j.error) || {};
      throw new CloudError(err.message || `Teknik Cloud answered ${r.status}`, r.status, err.type || 'error', j);
    }
    return okStatuses.length ? { status: r.status, body: j } : j;
  }
  info() { return this.req('GET', '/v1/info'); }
  async signup(username, password, { onProgress, signal } = {}) {
    const ch = await this.req('POST', '/v1/signup/challenge', {});
    const solution = await solvePow(ch.challenge, ch.difficulty, { onProgress, signal });
    const r = await this.req('POST', '/v1/signup', { username, password, challenge: ch.challenge, solution, device_name: this.device });
    this.token = r.token; return r;
  }
  async login(username, password) {
    const r = await this.req('POST', '/v1/login', { username, password, device_name: this.device });
    this.token = r.token; return r;
  }
  async logout() { try { await this.req('POST', '/v1/logout', {}); } finally { this.token = null; } }
  account() { return this.req('GET', '/v1/account'); }
  setKeyCheck(keyCheck, { replace = false } = {}) { return this.req('PUT', '/v1/account/key-check', { key_check: keyCheck, replace }); }
  changePassword(oldPassword, newPassword) { return this.req('POST', '/v1/account/password', { old_password: oldPassword, new_password: newPassword }); }
  deleteAccount(password) { return this.req('DELETE', '/v1/account', { password }); }
  devices() { return this.req('GET', '/v1/devices'); }
  revokeDevice(id) { return this.req('DELETE', `/v1/devices/${encodeURIComponent(id)}`); }
  usage() { return this.req('GET', '/v1/usage'); }
  changes(since = 0, limit = 500) { return this.req('GET', `/v1/changes?since=${encodeURIComponent(since)}&limit=${limit}`); }
  putItems(items) { return this.req('PUT', '/v1/items', { items }, { okStatuses: [200, 409] }); }
  listBackups() { return this.req('GET', '/v1/backups'); }
  uploadBackup(bytes, { name = 'backup', kind = 'core' } = {}) {
    return this.req('POST', `/v1/backups?name=${encodeURIComponent(name)}&kind=${encodeURIComponent(kind)}`, bytes, { headers: { 'content-type': 'application/octet-stream' } });
  }
  async downloadBackup(id) {
    const r = await this.req('GET', `/v1/backups/${encodeURIComponent(id)}`, undefined, { raw: true });
    return new Uint8Array(await r.arrayBuffer());
  }
  deleteBackup(id) { return this.req('DELETE', `/v1/backups/${encodeURIComponent(id)}`); }
}

// Sign in (or create the account), then unlock with the sync passphrase. The first device to unlock sets the
// key check; later devices must give the same passphrase or get a clear error. Returns {client, key, account}.
export async function connect({ url, username, password, passphrase, create = false, device = null, fetch: f = null, onProgress, extractable = false, allowWeak = false }) {
  const client = new CloudClient(url, { fetch: f, device });
  const r = create ? await client.signup(username, password, { onProgress }) : await client.login(username, password);
  const account = r.account || await client.account();
  let key;
  try { key = await unlock(client, account, passphrase, { extractable, allowWeak }); }
  catch (e) { await client.logout().catch(() => {}); throw e; }
  return { client, key, account: await client.account() };
}
export async function unlock(client, account, passphrase, { extractable = false, allowWeak = false } = {}) {
  const key = await deriveKey(passphrase, account.kdf, { extractable, allowWeak });
  if (account.key_check) {
    if (!(await verifyKeyCheck(key, account.key_check))) throw Object.assign(new Error('That sync passphrase does not match the one this account uses.'), { code: 'wrong_passphrase' });
  } else {
    await client.setKeyCheck(await makeKeyCheck(key));
  }
  return key;
}

/* ---------- sync engine ---------- */
// Two-way sync of whole items with an end-to-end encrypted server.
// adapter (what the app/Core provides):
//   async list() -> [{collection, id, data, updated_at?}]   every local item right now (any JSON-able data)
//   async apply(collection, id, data | null)                write a remote item locally (null = delete it)
// state (persisted by the caller between runs): {cursor, items: {"coll/id": {rev, hash, deleted?}}}
// Rules: an item changed only on one side flows to the other; changed on both -> last writer wins by the
// client timestamp inside the encrypted payload (updated_at). Deletes are tombstones. Stale writes come back
// as 409 with the server's copy, which is merged the same way and retried.
const slot = (c, id) => `${c}/${id}`;
const tsOf = (v) => { const t = typeof v === 'number' ? v : Date.parse(v || ''); return Number.isFinite(t) ? t : 0; };

export async function sync({ client, key, adapter, state, now = () => Date.now(), maxBatch = 100 }) {
  state = state && typeof state === 'object' ? state : {};
  state.cursor = state.cursor || 0;
  state.items = state.items || {};
  const stats = { pulled: 0, pushed: 0, deleted_here: 0, deleted_there: 0, conflicts: 0 };

  const localList = await adapter.list();
  const local = new Map();
  for (const it of localList) local.set(slot(it.collection, it.id), { ...it, hash: await sha256Hex(stableJson(it.data)) });

  // Remote payload wins over a local copy? (only consulted when both sides changed)
  const localTs = (l, st) => (l.updated_at != null ? tsOf(l.updated_at) : (st ? now() : 0));
  async function takeRemote(k, collection, id, payload, rev) {
    if (payload.deleted) {
      if (local.has(k)) { await adapter.apply(collection, id, null); stats.deleted_here++; local.delete(k); }
      state.items[k] = { rev, hash: null, deleted: true };
    } else {
      await adapter.apply(collection, id, payload.data);
      const hash = await sha256Hex(stableJson(payload.data));
      local.set(k, { collection, id, data: payload.data, updated_at: payload.updated_at, hash });
      state.items[k] = { rev, hash };
      stats.pulled++;
    }
  }
  async function merge(remote) {
    const k = slot(remote.collection, remote.id);
    const payload = await decryptItem(key, remote.collection, remote.id, remote.ciphertext);
    const st = state.items[k];
    if (st && st.rev === remote.rev) return; // our own write coming back
    const l = local.get(k);
    const localChanged = l ? (!st || l.hash !== st.hash) : !!(st && !st.deleted); // deleted here since last sync
    if (!localChanged) {
      if (!l && payload.deleted) { state.items[k] = { rev: remote.rev, hash: null, deleted: true }; return; }
      return takeRemote(k, remote.collection, remote.id, payload, remote.rev);
    }
    stats.conflicts++;
    const lt = l ? localTs(l, st) : (st && st.deleted_at) || now();
    if (tsOf(payload.updated_at) >= lt) return takeRemote(k, remote.collection, remote.id, payload, remote.rev);
    // Local wins: remember the server's rev so the push below is not stale; keep the old hash so it is pushed.
    state.items[k] = { ...(st || { hash: null }), rev: remote.rev };
  }

  // 1. Pull everything new since the cursor.
  for (;;) {
    const page = await client.changes(state.cursor);
    for (const r of page.items || []) await merge(r);
    state.cursor = page.cursor;
    if (!page.more) break;
  }

  // 2. Push local changes and deletes, retrying conflicts a few times.
  for (let round = 0; round < 4; round++) {
    const out = [];
    for (const [k, l] of local) {
      const st = state.items[k];
      if (st && st.hash === l.hash && !st.deleted) continue;
      out.push({ k, collection: l.collection, id: l.id, base_rev: st ? st.rev : 0, payload: { data: l.data, updated_at: l.updated_at != null ? new Date(tsOf(l.updated_at) || now()).toISOString() : new Date(now()).toISOString() }, hash: l.hash });
    }
    for (const [k, st] of Object.entries(state.items)) {
      if (local.has(k) || st.deleted) continue;
      const i = k.indexOf('/');
      out.push({ k, collection: k.slice(0, i), id: k.slice(i + 1), base_rev: st.rev, payload: { deleted: true, updated_at: new Date(now()).toISOString() }, hash: null, deleted: true });
    }
    if (!out.length) break;
    let conflicted = false;
    for (let i = 0; i < out.length; i += maxBatch) {
      const batch = out.slice(i, i + maxBatch);
      const items = [];
      for (const o of batch) items.push({ collection: o.collection, id: o.id, base_rev: o.base_rev, deleted: !!o.deleted, ciphertext: await encryptItem(key, o.collection, o.id, o.payload) });
      const r = await client.putItems(items);
      const res = (r.body && r.body.results) || [];
      for (const x of res) {
        const o = batch.find((b) => b.collection === x.collection && b.id === x.id);
        if (!o) continue;
        state.items[o.k] = o.deleted ? { rev: x.rev, hash: null, deleted: true } : { rev: x.rev, hash: o.hash };
        if (o.deleted) stats.deleted_there++; else stats.pushed++;
      }
      for (const c of (r.body && r.body.conflicts) || []) { conflicted = true; if (c.current) await merge(c.current); }
    }
    if (!conflicted) break;
  }
  return { state, stats };
}
