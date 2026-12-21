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
export const VERSION = '1.1.0';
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

// Collections other programs write into the same account; sync() never touches them unless the adapter lists them.
export const RESERVED = ['computers'];
export async function sync({ client, key, adapter, state, now = () => Date.now(), maxBatch = 100 }) {
  state = state && typeof state === 'object' ? state : {};
  state.cursor = state.cursor || 0;
  state.items = state.items || {};
  const stats = { pulled: 0, pushed: 0, deleted_here: 0, deleted_there: 0, conflicts: 0 };
  // Collections this sync owns. Others in the account (the `computers` directory that Teknik Core writes for phone
  // linking, contracts section 46) are left alone: never applied, never deleted.
  const owns = Array.isArray(adapter.collections) ? (c) => adapter.collections.includes(c) : (c) => !RESERVED.includes(c);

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
    if (!owns(remote.collection)) return;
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
      if (local.has(k) || st.deleted || !owns(k.slice(0, k.indexOf('/')))) continue;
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

/* ---------- backup files protected by a passphrase ---------- */
// A backup you keep yourself (a download, or a file in any folder): "TKP1" | salt[16] | iterations (uint32, big
// endian) | encryptBlob(key, bytes, aad). Everything needed to decrypt it, except the passphrase, is in the file.
const FILE_MAGIC = [0x54, 0x4b, 0x50, 0x31]; // "TKP1"
export function isPassphraseFile(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return u.length > 24 && FILE_MAGIC.every((b, i) => u[i] === b);
}
export async function encryptWithPassphrase(passphrase, bytes, aad = 'backup', { iterations = MIN_ITERATIONS } = {}) {
  const salt = rand(16);
  const key = await deriveKey(passphrase, { alg: 'pbkdf2-sha256', iterations, salt: b64(salt) });
  const blob = await encryptBlob(key, bytes, aad);
  const out = new Uint8Array(4 + 16 + 4 + blob.length);
  out.set(FILE_MAGIC, 0); out.set(salt, 4);
  new DataView(out.buffer).setUint32(20, iterations);
  out.set(blob, 24);
  return out;
}
export async function decryptWithPassphrase(passphrase, bytes, aad = 'backup') {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isPassphraseFile(u)) throw new Error('This is not an encrypted Teknik backup file.');
  const iterations = new DataView(u.buffer, u.byteOffset, u.byteLength).getUint32(20);
  const key = await deriveKey(passphrase, { alg: 'pbkdf2-sha256', iterations, salt: b64(u.subarray(4, 20)) });
  try { return await decryptBlob(key, u.subarray(24), aad); }
  catch (e) { throw Object.assign(new Error('Could not open the file: wrong passphrase, or the file was changed.'), { code: e.code || 'decrypt_failed' }); }
}

/* ---------- WebDAV folder as a backup target ---------- */
// Encrypted backups in a WebDAV folder you choose (Nextcloud, ownCloud, a Synology or QNAP NAS, any WebDAV server).
// The folder holds teknik-key.json ({format, kdf, key_check}: the salt and a check value, no key) and one
// encrypted file per backup: teknik-<kind>-<YYYYMMDDTHHMMSSZ>-<reason>-<random>.tkc. Backups only, no live sync.
// In a browser the WebDAV server must allow CORS from the app's address; Teknik Core calls it from the server.
const DAV_NAME_RE = /^teknik-([a-z]+)-(\d{8}T\d{6}Z)-([a-z]+)-([a-z0-9]{6})\.tkc$/;
const DAV_KEY_FILE = 'teknik-key.json';
export class WebDavTarget {
  constructor(folderUrl, { username = '', password = '', fetch: f = null, keep = 7 } = {}) {
    const u = String(folderUrl || '').trim();
    if (!/^https?:\/\/[^\s/]+/i.test(u)) throw new Error('The WebDAV folder address starts with https:// (or http:// on your own network).');
    this.base = u.replace(/\/*$/, '/');
    this.auth = username || password ? `Basic ${b64(enc.encode(`${username}:${password}`))}` : null;
    this.keep = keep;
    this.fetch = f || ((...a) => globalThis.fetch(...a));
  }
  async req(method, name, { body, headers = {}, ok = [] } = {}) {
    const h = { ...headers };
    if (this.auth) h.authorization = this.auth;
    let r;
    try { r = await this.fetch(this.base + (name ? encodeURIComponent(name) : ''), { method, headers: h, body }); }
    catch (e) { throw new CloudError(`Could not reach the WebDAV folder at ${this.base} (${e.message}). In a browser, the server must also allow this page's address (CORS).`, 0, 'network'); }
    if (r.ok || ok.includes(r.status)) return r;
    if (r.status === 401 || r.status === 403) throw new CloudError(`The WebDAV server refused the username or password (HTTP ${r.status}).`, r.status, 'unauthorized');
    throw new CloudError(`The WebDAV server answered HTTP ${r.status} for ${method} ${name || 'the folder'}.`, r.status, 'webdav');
  }
  // Creates the folder if it is not there (its parent must exist).
  async ensureFolder() {
    const r = await this.req('PROPFIND', '', { headers: { depth: '0' }, ok: [404] });
    if (r.status !== 404) return false;
    await this.req('MKCOL', '', { ok: [405] });
    return true;
  }
  async readKeyFile() {
    const r = await this.req('GET', DAV_KEY_FILE, { ok: [404] });
    if (r.status === 404) return null;
    try { return JSON.parse(await r.text()); } catch { throw new Error(`${DAV_KEY_FILE} in that folder is not readable.`); }
  }
  writeKeyFile(obj) {
    return this.req('PUT', DAV_KEY_FILE, { body: JSON.stringify(obj, null, 2), headers: { 'content-type': 'application/json' } });
  }
  async listBackups() {
    const r = await this.req('PROPFIND', '', { headers: { depth: '1', 'content-type': 'application/xml' }, body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><getcontentlength/></prop></propfind>' });
    const xml = await r.text();
    const data = [];
    for (const part of xml.split(/<(?:[A-Za-z0-9_-]+:)?response[\s>]/).slice(1)) {
      const href = (part.match(/<(?:[A-Za-z0-9_-]+:)?href>([^<]+)<\//) || [])[1];
      if (!href) continue;
      let name; try { name = decodeURIComponent(href.replace(/\/+$/, '').split('/').pop()); } catch { continue; }
      const m = name.match(DAV_NAME_RE);
      if (!m) continue;
      const size = Number((part.match(/<(?:[A-Za-z0-9_-]+:)?getcontentlength>(\d+)<\//) || [])[1] || 0);
      const t = m[2];
      const created = `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}Z`;
      data.push({ id: name, name: `${m[3]} ${created.slice(0, 16).replace('T', ' ')}`, kind: m[1], size, created_at: created });
    }
    data.sort((a, b) => (a.id < b.id ? 1 : -1));
    return { data, keep: this.keep };
  }
  async uploadBackup(bytes, { kind = 'core', reason = 'manual' } = {}) {
    const now = new Date();
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const id = `teknik-${String(kind).replace(/[^a-z]/g, '') || 'core'}-${stamp}-${String(reason).replace(/[^a-z]/g, '') || 'manual'}-${hex(rand(3))}.tkc`;
    await this.req('PUT', id, { body: bytes, headers: { 'content-type': 'application/octet-stream' } });
    // Keep the newest `keep` backups of this kind; older ones are deleted.
    const removed = [];
    const all = (await this.listBackups()).data.filter((b) => b.kind === kind);
    for (const old of all.slice(this.keep)) { await this.deleteBackup(old.id).catch(() => {}); removed.push(old.id); }
    return { id, name: `${reason} ${now.toISOString().slice(0, 16).replace('T', ' ')}`, kind, size: bytes.length, created_at: now.toISOString(), removed };
  }
  async downloadBackup(id) {
    if (!DAV_NAME_RE.test(String(id))) throw new CloudError('No such backup.', 404, 'not_found');
    const r = await this.req('GET', id);
    return new Uint8Array(await r.arrayBuffer());
  }
  async deleteBackup(id) {
    if (!DAV_NAME_RE.test(String(id))) throw new CloudError('No such backup.', 404, 'not_found');
    await this.req('DELETE', id, { ok: [404] });
    return { deleted: true };
  }
}

// Unlock a WebDAV folder with the passphrase: the first device makes the salt and the key check (teknik-key.json);
// later devices must give the same passphrase. Returns the AES key.
export async function unlockWebDav(dav, passphrase, { extractable = false, iterations = MIN_ITERATIONS } = {}) {
  await dav.ensureFolder();
  const kf = await dav.readKeyFile();
  if (kf) {
    if (!kf || kf.format !== 'teknik-backup-key' || !kf.kdf) throw new Error('teknik-key.json in that folder is not a Teknik key file.');
    const key = await deriveKey(passphrase, kf.kdf, { extractable });
    if (!(await verifyKeyCheck(key, kf.key_check))) throw Object.assign(new Error('That passphrase does not match the one used for this folder.'), { code: 'wrong_passphrase' });
    return key;
  }
  const kdf = { alg: 'pbkdf2-sha256', iterations, salt: b64(rand(16)) };
  const key = await deriveKey(passphrase, kdf, { extractable });
  await dav.writeKeyFile({ format: 'teknik-backup-key', version: 1, kdf, key_check: await makeKeyCheck(key) });
  return key;
}
