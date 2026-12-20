'use strict';
// Own-AI sync and backup for the `teknik` command, the terminal side of the app's Settings > Sync and backup
// (docs/contracts.md section 24). Nothing is preselected and there is no built-in address:
//   - a Teknik Cloud server at any address: live, end-to-end encrypted sync with packages/cloud-client's sync(),
//     the same items as the app (conversations, projects, memories, settings/app, settings/providers),
//   - a WebDAV folder: encrypted backups (no live sync),
//   - a Teknik Core: push this computer's own-AI history into a Core you sign in to later (teknik sync core).
// Where things are kept:
//   cli.json          "sync": {cloud:{url, username, last_sync_at, last_error}, webdav:{url, username, last_backup_at, last_error}}
//   credentials.json  "sync": {cloud:{token, key}, webdav:{password, key}}   (600; key = the raw AES key, never the passphrase)
//   <data>/local/sync-state.json   {cloud:{cursor, items}, core:{"<core url>":{"<conversation id>":"<updated_at>"}}}
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { CliError, EXIT } = require('../errors');
const { writeAtomic } = require('../config');

const ROOT = path.join(__dirname, '..');
let cloudMod = null;
async function loadCloudClient() {
  if (cloudMod) return cloudMod;
  const file = [path.join(ROOT, '..', 'cloud-client', 'index.js'), path.join(ROOT, 'vendor', 'cloud-client', 'index.js')].find((f) => fs.existsSync(f));
  if (!file) throw new CliError('Sync is missing from this install of teknik (cloud-client). Reinstall it, or run it from a Teknik checkout.');
  cloudMod = await import(pathToFileURL(file).href);
  return cloudMod;
}

const deviceName = () => `teknik CLI (${os.hostname()})`;

// ---- where the settings live ----
function syncConf(config) { const c = config.load(); c.cli.sync = c.cli.sync || {}; c.creds.sync = c.creds.sync || {}; return { pub: c.cli.sync, sec: c.creds.sync }; }
function saveConf(config) { config.save({ compat: false }); }

function statePath(store) { return path.join(store.dir, 'sync-state.json'); }
function readState(store) {
  try { const s = JSON.parse(fs.readFileSync(statePath(store), 'utf8')); return s && typeof s === 'object' ? s : {}; } catch { return {}; }
}
function writeState(store, s) { writeAtomic(statePath(store), JSON.stringify(s) + '\n', 0o600); }

// ---- Teknik Cloud ----
async function linkCloud({ config, url, username, password, passphrase, create = false, onProgress }) {
  const C = await loadCloudClient();
  const r = await C.connect({ url, username, password, passphrase, create, device: deviceName(), extractable: true, onProgress });
  const { pub, sec } = syncConf(config);
  pub.cloud = { url: r.client.base, username: r.account.username, last_sync_at: null, last_error: null };
  sec.cloud = { token: r.client.token, key: await C.exportRawKey(r.key) };
  saveConf(config);
  return { url: r.client.base, username: r.account.username, usage: r.account.usage || null };
}

async function unlinkCloud({ config, store, signOut = true }) {
  const { pub, sec } = syncConf(config);
  if (!pub.cloud) return { unlinked: false };
  if (signOut && sec.cloud && sec.cloud.token) {
    const C = await loadCloudClient();
    try { await new C.CloudClient(pub.cloud.url, { token: sec.cloud.token, device: deviceName() }).logout(); } catch { /* offline: forget anyway */ }
  }
  delete pub.cloud; delete sec.cloud;
  saveConf(config);
  const st = readState(store); delete st.cloud; writeState(store, st);
  return { unlinked: true };
}

// The provider list item: the terminal's providers are its profiles, so the synced item is kept as it came and sent
// back unchanged (the app on other devices keeps using it). Deleting it here never happens by accident.
function providersHandler(store) {
  return {
    get: () => { const f = store.readSettingsFile(); return f.providers_item || null; },
    set: (data) => store.updateSettingsFile((f) => { if (data) f.providers_item = data; else delete f.providers_item; }),
  };
}

async function syncCloud({ config, local }) {
  const { pub, sec } = syncConf(config);
  if (!pub.cloud || !sec.cloud || !sec.cloud.key) throw new CliError('No Teknik Cloud server is linked. Run `teknik sync link --cloud <address>` first.', { type: 'not_linked', exit: EXIT.setup });
  const C = await loadCloudClient();
  const store = local.store;
  const st = readState(store);
  const adapter = local.core.makeSyncAdapter({ store, config: local.cfg, sha256Hex: C.sha256Hex, providers: providersHandler(store) });
  try {
    const key = await C.importRawKey(sec.cloud.key);
    const client = new C.CloudClient(pub.cloud.url, { token: sec.cloud.token, device: deviceName() });
    const { state, stats } = await C.sync({ client, key, adapter, state: st.cloud || {} });
    st.cloud = state; writeState(store, st);
    pub.cloud.last_sync_at = new Date().toISOString(); pub.cloud.last_error = null; saveConf(config);
    return stats;
  } catch (e) {
    pub.cloud.last_error = e.status === 401 ? 'This computer was signed out of Teknik Cloud. Run `teknik sync link --cloud` again.' : e.message;
    saveConf(config);
    if (e.status === 401) throw new CliError(pub.cloud.last_error, { type: 'refused', exit: EXIT.refused, status: 401 });
    throw e;
  }
}

// ---- WebDAV folder ----
async function linkWebDav({ config, url, username, password, passphrase }) {
  if (!passphrase || passphrase.length < 8) throw new CliError('Use a passphrase of at least 8 characters (longer is better).', { type: 'usage_error', exit: EXIT.usage });
  const C = await loadCloudClient();
  const dav = new C.WebDavTarget(url, { username, password });
  const key = await C.unlockWebDav(dav, passphrase, { extractable: true });
  const { pub, sec } = syncConf(config);
  pub.webdav = { url: dav.base, username: username || '', last_backup_at: null, last_error: null };
  sec.webdav = { password: password || '', key: await C.exportRawKey(key) };
  saveConf(config);
  return { url: dav.base, username: username || '' };
}

function unlinkWebDav({ config }) {
  const { pub, sec } = syncConf(config);
  if (!pub.webdav) return { unlinked: false };
  delete pub.webdav; delete sec.webdav; saveConf(config);
  return { unlinked: true };
}

async function davOf(config) {
  const { pub, sec } = syncConf(config);
  if (!pub.webdav || !sec.webdav) throw new CliError('No WebDAV folder is linked. Run `teknik sync link --webdav <address>` first.', { type: 'not_linked', exit: EXIT.setup });
  const C = await loadCloudClient();
  return { C, pub, sec, dav: new C.WebDavTarget(pub.webdav.url, { username: pub.webdav.username, password: sec.webdav.password }), key: await C.importRawKey(sec.webdav.key) };
}

async function webdavBackup({ config, local, reason = 'manual' }) {
  const { C, pub, dav, key } = await davOf(config);
  const bytes = new TextEncoder().encode(JSON.stringify(await local.exportAll()));
  try {
    const r = await dav.uploadBackup(await C.encryptBlob(key, bytes, 'teknik-app-backup'), { kind: 'app', reason });
    pub.webdav.last_backup_at = new Date().toISOString(); pub.webdav.last_error = null; saveConf(config);
    return r;
  } catch (e) { pub.webdav.last_error = e.message; saveConf(config); throw e; }
}

async function webdavList({ config }) {
  const { dav } = await davOf(config);
  const r = await dav.listBackups();
  return { ...r, data: (r.data || []).filter((b) => b.kind === 'app') };
}

async function webdavRestore({ config, local, id }) {
  const { C, dav, key } = await davOf(config);
  const plain = await C.decryptBlob(key, await dav.downloadBackup(id), 'teknik-app-backup');
  return local.importAll(JSON.parse(new TextDecoder().decode(plain)));
}

// ---- push into a Teknik Core ----
// Every own-AI conversation goes to the Core as a terminal conversation (external id "teknik-local:<id>", each message
// "teknik-local:<message id>"), so pushing again only updates; memories the Core does not have are added, and the
// instructions fill the Core's only when it has none. Conversations not changed since the last push are skipped
// (--all sends everything again).
const EXT_PREFIX = 'teknik-local:';
const BATCH = 200;

function forCore(m) {
  const out = { external_id: `${EXT_PREFIX}${m.id}`, role: m.role, content: m.content };
  for (const k of ['reasoning', 'tool_calls', 'tool_call_id', 'name', 'ok', 'model', 'usage']) if (m[k] !== undefined && m[k] !== null) out[k] = m[k];
  return out;
}

async function pushToCore({ local, core, all = false, onProgress = () => {} }) {
  const store = local.store;
  const st = readState(store);
  st.core = st.core || {};
  const seen = st.core[core.base] = st.core[core.base] || {};
  const counts = { conversations: 0, skipped: 0, messages: 0, memories: 0, instructions: false };
  const convs = await store.listConversations();
  for (const c of convs) {
    const stamp = c.updated_at || c.created_at || '';
    if (!all && seen[c.id] && seen[c.id] === stamp) { counts.skipped++; continue; }
    const msgs = (await store.messages(c.id)).filter((m) => ['user', 'assistant', 'tool'].includes(m.role) && !(m.role === 'tool' && !m.tool_call_id));
    const model = String(local.core.parseModelId(c.model || '').model || 'local').slice(0, 100);
    const conv = await core.request('PUT', `/api/conversations/external/${encodeURIComponent(EXT_PREFIX + c.id)}`, { title: c.title || undefined, model });
    for (let i = 0; i < msgs.length; i += BATCH) {
      const batch = msgs.slice(i, i + BATCH).map(forCore);
      await core.request('POST', `/api/conversations/${encodeURIComponent(conv.id)}/import`, { messages: batch });
      counts.messages += batch.length;
    }
    seen[c.id] = stamp;
    writeState(store, st);
    counts.conversations++;
    onProgress(counts);
  }
  const theirs = await core.request('GET', '/api/memories');
  const have = new Set(((theirs && theirs.data) || []).map((m) => m.text));
  for (const m of await store.memories()) {
    if (!m.text || have.has(m.text)) continue;
    await core.request('POST', '/api/memories', { text: m.text });
    have.add(m.text); counts.memories++;
  }
  const mine = store.settings().instructions || '';
  if (mine) {
    const s = await core.request('GET', '/api/settings');
    if (!(s && s.instructions)) { await core.request('PATCH', '/api/settings', { instructions: mine }); counts.instructions = true; }
  }
  return counts;
}

function status({ config, store }) {
  const { pub } = syncConf(config);
  const st = readState(store);
  return {
    cloud: pub.cloud ? { ...pub.cloud, items: Object.keys((st.cloud && st.cloud.items) || {}).length } : null,
    webdav: pub.webdav || null,
    core: Object.entries(st.core || {}).map(([url, convs]) => ({ url, conversations: Object.keys(convs).length })),
    store: store.dir,
  };
}

module.exports = { loadCloudClient, linkCloud, unlinkCloud, syncCloud, linkWebDav, unlinkWebDav, webdavBackup, webdavList, webdavRestore, pushToCore, status, readState, deviceName, EXT_PREFIX, providersHandler };
