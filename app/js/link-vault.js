// Where a linked phone keeps the private half of its link key (contracts section 46.8).
//  - Android: encrypted with a key that lives in the Android Keystore (MainActivity.kt, the `vault` message on the
//    `teknikAndroid` channel). The page stores only the public half.
//  - iPhone and iPad: the iOS Keychain (desktop/src-tauri/src/vault.rs, the vault_* commands).
//  - Anywhere else (a desktop app or a browser linked like a phone, tests): no secure storage here, so the key stays
//    in the app's own storage, as before. kind() says which, and Settings shows it.
const TIMEOUT_MS = 8000;
let seq = 0;
const waiting = new Map();
let listening = false;

function android() {
  const n = window.teknikNative; const b = window.teknikAndroid;
  return n && n.platform === 'android' && b && typeof b.postMessage === 'function' ? b : null;
}
function ios() {
  const n = window.teknikNative; const t = window.__TAURI__;
  return n && n.platform === 'ios' && t && t.core && typeof t.core.invoke === 'function' ? t.core : null;
}
/** 'keystore' (Android), 'keychain' (iOS) or 'app' (no secure storage on this device). */
export function kind() { return android() ? 'keystore' : ios() ? 'keychain' : 'app'; }

function listen(b) {
  if (listening) return;
  listening = true;
  const on = (e) => {
    let m; try { m = JSON.parse(String(e.data)); } catch { return; }
    const v = m && m.vault; if (!v || !waiting.has(v.id)) return;
    const w = waiting.get(v.id); waiting.delete(v.id); clearTimeout(w.t);
    if (v.ok) w.resolve(v.value == null ? null : String(v.value)); else w.reject(new Error(`The phone's secure storage refused (${v.error || 'error'}).`));
  };
  if (typeof b.addEventListener === 'function') b.addEventListener('message', on);
  else { const prev = b.onmessage; b.onmessage = (e) => { if (prev) prev(e); on(e); }; }
}
function askAndroid(b, op, name, value) {
  listen(b);
  const id = `v${Date.now().toString(36)}${(++seq).toString(36)}`;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { waiting.delete(id); reject(new Error('The phone\'s secure storage did not answer.')); }, TIMEOUT_MS);
    waiting.set(id, { resolve, reject, t });
    b.postMessage(JSON.stringify({ vault: { id, op, name, ...(value != null ? { value } : {}) } }));
  });
}

/** Keep `value` under `name`. Throws when there is no secure storage. */
export async function put(name, value) {
  const a = android(); if (a) { await askAndroid(a, 'put', name, value); return; }
  const i = ios(); if (i) { await i.invoke('vault_put', { name, value }); return; }
  throw new Error('No secure storage on this device.');
}
/** The value under `name`, or null. */
export async function get(name) {
  const a = android(); if (a) return askAndroid(a, 'get', name);
  const i = ios(); if (i) { const v = await i.invoke('vault_get', { name }); return v == null ? null : String(v); }
  throw new Error('No secure storage on this device.');
}
export async function remove(name) {
  const a = android(); if (a) { await askAndroid(a, 'delete', name); return; }
  const i = ios(); if (i) await i.invoke('vault_delete', { name });
}
