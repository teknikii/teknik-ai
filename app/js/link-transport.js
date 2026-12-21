// The phone's side of the phone link (contracts section 46): the linked computer it remembers, one open connection
// to it, and a fetch() that goes through that connection. The computer's own address is tried first, the relay
// second, every time it connects. The record holds this phone's public key and the computer's; it never holds an API
// key or a password. The private half of the phone's key is kept in the phone's secure storage (link-vault.js:
// Android Keystore, iOS Keychain) and read only to connect; where there is none it stays in the record.
import * as PL from './phone-link.js';
import * as vault from './link-vault.js';

const KEY = 'teknik.phoneLink.v1'; // {computers: {<device_id>: record}}
const CHOICE = 'link:';

function load() { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { return {}; } }
function store(v) { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch { /* storage off */ } }
export function records() { return Object.values(load().computers || {}); }
export function record(id) { return (load().computers || {})[id] || null; }
const vaultName = (id) => `phone-link-${String(id).replace(/[^A-Za-z0-9._-]/g, '')}`.slice(0, 80);
/** What is stored: the record without the private key when that is in secure storage. */
function stored(rec) {
  if (!rec || !rec.key || !rec.key.vault) return rec;
  const { jwk, ...key } = rec.key; // eslint-disable-line no-unused-vars
  return { ...rec, key };
}
export function saveRecord(rec) { const v = load(); v.computers = { ...(v.computers || {}), [rec.device_id]: stored(rec) }; store(v); }
export function forget(id) {
  const rec = record(id);
  const v = load(); if (v.computers) delete v.computers[id]; store(v);
  if (current && current.record.device_id === id) { current.close(); current = null; }
  if (rec && rec.key && rec.key.vault) vault.remove(vaultName(id)).catch(() => {});
}
/** Where this phone's link keys are kept: 'keystore', 'keychain' or 'app'. */
export const keyStorage = () => vault.kind();
/**
 * Move a record's private key into the phone's secure storage (after linking, and once for records made before).
 * Read back before the copy in the app's storage is dropped. Without secure storage nothing changes.
 */
export async function secureRecord(rec) {
  if (!rec || !rec.key || !rec.key.jwk || rec.key.vault || vault.kind() === 'app') return rec;
  const name = vaultName(rec.device_id);
  const text = JSON.stringify(rec.key.jwk);
  await vault.put(name, text);
  if ((await vault.get(name)) !== text) throw new Error('The phone\'s secure storage did not keep the key.');
  const out = { ...rec, key: { ...rec.key, vault: true } };
  saveRecord(out);
  if (active && active.device_id === rec.device_id) active = out;
  return out;
}
/** The record with its private key, read from secure storage when it is kept there (in memory only). */
async function withKey(rec) {
  if (!rec.key || !rec.key.vault || rec.key.jwk) return rec;
  let text = null;
  try { text = await vault.get(vaultName(rec.device_id)); } catch (e) { throw Object.assign(new Error(e.message), { code: 'key_unavailable' }); }
  if (!text) throw Object.assign(new Error('This phone\'s link key is gone (a new phone, or the app was reinstalled). Link it again.'), { code: 'key_missing' });
  return { ...rec, key: { ...rec.key, jwk: JSON.parse(text) } };
}
/** 'teknik.coreUrl' value for a linked computer, and back. */
export const choiceFor = (id) => `${CHOICE}${id}`;
export const idOfChoice = (v) => (typeof v === 'string' && v.startsWith(CHOICE) ? v.slice(CHOICE.length) : null);

let active = null; // the record in use
let current = null; // an open Connection
let opening = null;
const listeners = new Set();
/** onState({state: 'connecting'|'connected'|'offline', via, name, error}) */
export function onState(fn) { listeners.add(fn); return () => listeners.delete(fn); }
let state = { state: 'offline' };
function emit(s) { state = s; for (const fn of listeners) try { fn(s); } catch { /* ignore */ } }
export const linkState = () => state;

export function use(rec) { active = rec; if (current && current.record.device_id !== rec.device_id) { current.close(); current = null; } }
export function adopt(conn) { active = conn.record; current = conn; watch(conn); }
function watch(conn) {
  emit({ state: 'connected', via: conn.via, name: conn.record.name });
  conn.onClose = (e) => { if (current === conn) current = null; emit({ state: 'offline', name: conn.record.name, error: e && e.code }); };
}

/** The open connection, connecting when needed (own address first, then the relay). */
export function ensure() {
  if (current && !current.closed) return Promise.resolve(current);
  if (!active) return Promise.reject(new Error('This app is not linked to a computer.'));
  if (!opening) {
    emit({ state: 'connecting', name: active.name });
    opening = withKey(active).then((r) => PL.connect(r)).then((c) => { current = c; saveRecord(c.record); watch(c); return c; })
      .catch((e) => { emit({ state: 'offline', name: active.name, error: e.code || e.message }); throw e; })
      .finally(() => { opening = null; });
  }
  return opening;
}

/** fetch() through the link. A dropped connection is opened again once for the next request. */
export async function linkFetch(path, init = {}) {
  const c = await ensure();
  try { return await c.fetch(path, init); } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    if (!c.closed) throw e;
    const again = await ensure();
    return again.fetch(path, init);
  }
}

export { PL };
