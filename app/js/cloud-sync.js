// Sync and backup for "your own AI" mode. The user picks where data goes; nothing is picked for them:
//  - a Teknik Cloud server (any address): live sync of chats, projects, memories and settings,
//  - a WebDAV folder (Nextcloud, a NAS, any WebDAV server): encrypted backups, no live sync,
//  - a file on this device: download a backup, restore from a file.
// Everything is encrypted in the browser with a passphrase before it leaves. None of these touch your AI.
// Provider API keys are synced only when "Sync API keys" is on (off by default).
import * as C from './cloud/index.js';
import { store } from './local/store.js';
import * as cfgs from './local/config.js';

const KEY = 'teknik.cloud.v1';
const DAV_KEY = 'teknik.webdav.v1';
const AUTO_MS = 5 * 60 * 1000;

export function loadCloud() {
  try { const v = JSON.parse(localStorage.getItem(KEY) || 'null'); if (v && typeof v === 'object') return v; } catch { /* blocked */ }
  return null;
}
export function saveCloud(v) {
  try { if (v) localStorage.setItem(KEY, JSON.stringify(v)); else localStorage.removeItem(KEY); } catch { throw new Error('This browser does not allow saving settings (private mode?).'); }
  return v;
}
function patchCloud(fn) { const c = loadCloud(); if (!c) return null; fn(c); return saveCloud(c); }

export function clientOf(c) { return new C.CloudClient(c.url, { token: c.token, device: deviceName() }); }
export function deviceName() {
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone' : /Mac OS/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'device';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser';
  return `Teknik on ${br}, ${os}`;
}

// Sign in (or create the account) and unlock with the passphrase. The key stays in this browser.
export async function connect({ url, username, password, passphrase, create, onProgress }) {
  if (!url || !/^https?:\/\//.test(String(url).trim())) throw new Error('Choose a Teknik Cloud server, or enter its address (https://...).');
  const r = await C.connect({ url: String(url).trim(), username, password, passphrase, create, device: deviceName(), extractable: true, onProgress });
  saveCloud({ url: r.client.base, username: r.account.username, token: r.client.token, key: await C.exportRawKey(r.key), auto: true, syncKeys: false, state: {}, last_sync_at: null, last_error: null });
  return r.account;
}

export async function disconnect({ signOut = true } = {}) {
  const c = loadCloud();
  stopAuto();
  if (c && signOut) { try { await clientOf(c).logout(); } catch { /* offline: forget anyway */ } }
  saveCloud(null);
}

/* ---------- what is synced ---------- */
async function memId(text) { return (await C.sha256Hex(`memory:${text}`)).slice(0, 32); }

export function makeAdapter({ syncKeys = false } = {}) {
  return {
    async list() {
      const out = [];
      for (const conv of await store.listConversations()) {
        const msgs = (await store.messages(conv.id)).map(({ id, conversation_id, ...m }) => m);
        out.push({ collection: 'conversations', id: conv.id, data: { ...conv, messages: msgs }, updated_at: conv.updated_at || conv.created_at });
      }
      for (const p of await store.listProjects()) out.push({ collection: 'projects', id: p.id, data: p, updated_at: p.updated_at || p.created_at });
      const seen = new Set();
      for (const m of await store.memories()) {
        if (seen.has(m.text)) continue; seen.add(m.text);
        out.push({ collection: 'memories', id: await memId(m.text), data: { text: m.text, created_at: m.created_at }, updated_at: m.created_at });
      }
      const cfg = cfgs.load();
      out.push({ collection: 'settings', id: 'app', data: { instructions: cfg.settings.instructions || '', default_model: cfg.settings.default_model || null, tools: cfg.settings.tools !== false } });
      out.push({ collection: 'settings', id: 'providers', data: {
        activeProvider: cfg.activeProvider || null,
        // The model list is refreshed by every status check, so it stays per browser.
        providers: cfg.providers.map((p) => { const { apiKey, models, ...rest } = p; return syncKeys ? { ...rest, apiKey: apiKey || '' } : rest; }),
      } });
      return out;
    },
    async apply(collection, id, data) {
      if (collection === 'conversations') {
        await store.deleteConversation(id);
        if (!data) return;
        const { messages = [], ...conv } = data;
        await store.putConversation({ ...conv, id });
        for (const m of messages) await store.addMessage({ ...m, conversation_id: id });
      } else if (collection === 'projects') {
        if (!data) await store.deleteProject(id); else await store.putProject({ ...data, id });
      } else if (collection === 'memories') {
        const all = await store.memories();
        const same = [];
        for (const m of all) if ((await memId(m.text)) === id) same.push(m);
        if (!data) { for (const m of same) await store.deleteMemory(m.id); return; }
        if (!same.length) await store.addMemory(data.text);
      } else if (collection === 'settings' && id === 'app' && data) {
        cfgs.update((c) => {
          // Keep this browser's default model when the synced one points at a provider with no key here.
          const usable = (ref) => { const p = ref && cfgs.providerById(c, cfgs.parseModelId(ref).providerId); return !!(p && p.apiKey); };
          const keepModel = c.settings.default_model && usable(c.settings.default_model) && !usable(data.default_model);
          c.settings = { ...c.settings, ...data, ...(keepModel ? { default_model: c.settings.default_model } : {}) };
        });
      } else if (collection === 'settings' && id === 'providers' && data) {
        cfgs.update((c) => {
          const mine = new Map(c.providers.map((p) => [p.id, p]));
          const remote = (data.providers || []).map((p) => {
            const here = mine.get(p.id);
            // Without key sync, keep the key this browser already has for that provider.
            const apiKey = 'apiKey' in p && p.apiKey ? p.apiKey : (here && here.apiKey) || '';
            return { ...p, apiKey, models: (here && here.models) || [] };
          });
          // A provider set up only in this browser is kept (it goes up on the next push), so a new device never
          // loses the AI it already works with. Removing a provider therefore happens per browser.
          const ids = new Set(remote.map((p) => p.id));
          c.providers = [...remote, ...c.providers.filter((p) => !ids.has(p.id))];
          const here = c.providers.find((p) => p.id === c.activeProvider);
          const there = c.providers.find((p) => p.id === data.activeProvider);
          if (there && (!here || (there.apiKey && !here.apiKey) || !here.apiKey === !there.apiKey)) c.activeProvider = there.id;
        });
      }
    },
  };
}

/* ---------- running a sync ---------- */
let running = null;
export async function syncNow() {
  if (running) return running;
  running = (async () => {
    const c = loadCloud();
    if (!c) throw new Error('Not connected to Teknik Cloud.');
    try {
      const key = await C.importRawKey(c.key);
      const { state, stats } = await C.sync({ client: clientOf(c), key, adapter: makeAdapter({ syncKeys: !!c.syncKeys }), state: c.state || {} });
      patchCloud((x) => { x.state = state; x.last_sync_at = new Date().toISOString(); x.last_error = null; });
      return stats;
    } catch (e) {
      patchCloud((x) => { x.last_error = e.message; });
      if (e.status === 401) patchCloud((x) => { x.auto = false; x.last_error = 'This device was signed out of Teknik Cloud. Sign in again.'; });
      throw e;
    }
  })().finally(() => { running = null; });
  return running;
}

let timer = null; let onSyncedCb = null;
export function startAuto({ onSynced } = {}) {
  if (onSynced) onSyncedCb = onSynced;
  stopAuto();
  const c = loadCloud();
  if (!c || !c.auto) return false;
  const run = () => syncNow().then((s) => { if (onSyncedCb && (s.pulled || s.deleted_here)) onSyncedCb(s); }).catch(() => { /* shown in Settings */ });
  run();
  timer = setInterval(run, AUTO_MS);
  return true;
}
export function stopAuto() { clearInterval(timer); timer = null; }
export function setAuto(on) { patchCloud((x) => { x.auto = !!on; }); if (on) startAuto(); else stopAuto(); }
export function setSyncKeys(on) {
  // Changing what is in the providers item: forget its sync state so it is pushed again in the new form.
  patchCloud((x) => { x.syncKeys = !!on; if (x.state && x.state.items && x.state.items['settings/providers']) x.state.items['settings/providers'].hash = 'changed'; });
}

/* ---------- WebDAV folder: encrypted backups of this browser ---------- */
// Stored in this browser: the folder address, username, (app) password and the backup key. The passphrase is not.
export function loadDav() {
  try { const v = JSON.parse(localStorage.getItem(DAV_KEY) || 'null'); if (v && typeof v === 'object') return v; } catch { /* blocked */ }
  return null;
}
function saveDav(v) {
  try { if (v) localStorage.setItem(DAV_KEY, JSON.stringify(v)); else localStorage.removeItem(DAV_KEY); } catch { throw new Error('This browser does not allow saving settings (private mode?).'); }
  return v;
}
const davOf = (d) => new C.WebDavTarget(d.url, { username: d.username, password: d.password });

export async function connectDav({ url, username, password, passphrase }) {
  if (!passphrase || passphrase.length < 8) throw new Error('Use a passphrase of at least 8 characters (longer is better).');
  const dav = new C.WebDavTarget(url, { username, password });
  const key = await C.unlockWebDav(dav, passphrase, { extractable: true });
  return saveDav({ url: dav.base, username, password, key: await C.exportRawKey(key), last_backup_at: null, last_error: null });
}
export function disconnectDav() { saveDav(null); }

export async function davBackupNow(exportAll) {
  const d = loadDav(); if (!d) throw new Error('No WebDAV folder is set up.');
  const key = await C.importRawKey(d.key);
  const bytes = new TextEncoder().encode(JSON.stringify(await exportAll()));
  try {
    const r = await davOf(d).uploadBackup(await C.encryptBlob(key, bytes, 'teknik-app-backup'), { kind: 'app', reason: 'manual' });
    saveDav({ ...d, last_backup_at: new Date().toISOString(), last_error: null });
    return r;
  } catch (e) { saveDav({ ...d, last_error: e.message }); throw e; }
}
export async function davList() {
  const d = loadDav(); if (!d) throw new Error('No WebDAV folder is set up.');
  const r = await davOf(d).listBackups();
  return { ...r, data: r.data.filter((b) => b.kind === 'app') };
}
export async function davRestore(id, importAll) {
  const d = loadDav(); if (!d) throw new Error('No WebDAV folder is set up.');
  const key = await C.importRawKey(d.key);
  const plain = await C.decryptBlob(key, await davOf(d).downloadBackup(id), 'teknik-app-backup');
  return importAll(JSON.parse(new TextDecoder().decode(plain)));
}
export async function davDelete(id) {
  const d = loadDav(); if (!d) throw new Error('No WebDAV folder is set up.');
  return davOf(d).deleteBackup(id);
}

/* ---------- a file on this device ---------- */
// Encrypted: a "TKP1" file (salt and rounds in its header, never the passphrase). Plain: the JSON export.
export async function backupFile(exportAll, { passphrase = '' } = {}) {
  const data = await exportAll();
  const day = new Date().toISOString().slice(0, 10);
  const json = new TextEncoder().encode(JSON.stringify(data, null, 1));
  if (!passphrase) return { blob: new Blob([json], { type: 'application/json' }), name: `teknik-backup-${day}.json`, count: data.conversations.length };
  if (passphrase.length < 8) throw new Error('Use a passphrase of at least 8 characters, or untick encryption.');
  const bytes = await C.encryptWithPassphrase(passphrase, json, 'teknik-app-backup');
  return { blob: new Blob([bytes], { type: 'application/octet-stream' }), name: `teknik-backup-${day}.tkbackup`, count: data.conversations.length };
}
export function fileIsEncrypted(bytes) { return C.isPassphraseFile(bytes); }
export async function restoreFile(bytes, importAll, { passphrase = '' } = {}) {
  const u = new Uint8Array(bytes);
  let text;
  if (C.isPassphraseFile(u)) {
    if (!passphrase) throw Object.assign(new Error('This file is encrypted. Enter its passphrase.'), { code: 'passphrase_required' });
    text = new TextDecoder().decode(await C.decryptWithPassphrase(passphrase, u, 'teknik-app-backup'));
  } else text = new TextDecoder().decode(u);
  let data; try { data = JSON.parse(text); } catch { throw new Error('That file is not a Teknik backup.'); }
  return importAll(data);
}
