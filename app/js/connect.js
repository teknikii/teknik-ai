// Where this app's AI comes from, remembered between starts (RD2; replaces desktop/connect). One value in
// localStorage 'teknik.coreUrl': a Teknik Core address, 'local' (your own AI: providers in this app) or 'here'
// (Teknik Core on this computer, desktop only). The address checks come from packages/connect, loaded as a plain
// script (/connect-form.js: copied into the desktop bundle by copy-app.mjs, served by Core from packages/connect).
// No address is ever filled in for the user, and nothing here points at a hosted service.

import { privateHost } from './phone-link.js';

export const KEY = 'teknik.coreUrl';
export function savedChoice() { try { return localStorage.getItem(KEY); } catch { return null; } }
export function saveChoice(v) { try { if (v == null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, v); } catch { /* storage off */ } }
/** 'chat' (own AI), 'here', 'core' or null for what is saved. */
export function currentChoice() { const v = savedChoice(); return v === 'local' ? 'chat' : v === 'here' ? 'here' : v && v.startsWith('link:') ? 'link' : v ? 'core' : null; }

/** The desktop app's bundled page (not a Teknik Core's web app, not a browser): first run and This computer live here. */
export function isBundled(coreServesThis) {
  const n = window.teknikNative;
  return !!(n && n.apiVersion >= 2 && !coreServesThis);
}
/** Internal addresses of the desktop app (<local>/__native/...): Rust cancels the navigation and acts itself. */
export function nativeGo(path) { window.location.href = `/__native/${path}`; }

let loading = null;
/** packages/connect in the page (window.TeknikConnect), or a small stand-in where the file is not there. */
export function loadConnect() {
  if (window.TeknikConnect) return Promise.resolve(window.TeknikConnect);
  if (!loading) {
    loading = new Promise(async (resolve) => {
      // A plain static host answers every path with index.html: only load it when it really is a script.
      const ok = await fetch('/connect-form.js', { method: 'HEAD' }).then((r) => r.ok && /javascript/.test(r.headers.get('content-type') || '')).catch(() => false);
      if (!ok) { resolve(fallback()); return; }
      const s = document.createElement('script');
      s.src = '/connect-form.js';
      s.onload = () => resolve(window.TeknikConnect || fallback());
      s.onerror = () => resolve(fallback());
      document.head.append(s);
    });
  }
  return loading;
}
// A static host without Teknik Core: https addresses only, checked by asking the Core's /health.
function fallback() {
  return {
    normalizeAddress(v) {
      v = String(v || '').trim(); if (!v) return null;
      if (!/^[a-z]+:\/\//i.test(v)) v = `https://${v}`;
      let u; try { u = new URL(v); } catch { return { error: 'That is not a valid address.' }; }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'Use an https:// address.' };
      if (u.protocol === 'http:' && !privateHost(u.hostname)) return { error: 'Use https, unless the Teknik Core is on your own network.' };
      return { url: u.origin };
    },
    async checkCore(url) { const r = await fetch(`${url}/health`).catch(() => null); const j = r && await r.json().catch(() => null); if (!j || j.service !== 'teknik-core') { const e = new Error('not_core'); e.code = j ? 'not_core' : 'unreachable'; throw e; } return j; },
    checkMessage(e, url) { return e && e.code === 'not_core' ? `${url} answers, but it is not a Teknik Core.` : `Could not reach ${url}. Check the address and that it is running.`; },
  };
}

/**
 * Connect this app to a Teknik Core at a typed address: check it answers as one, remember it, open its web app.
 * say(text, bad) reports progress. Resolves false when the address was not usable.
 */
export async function connectCore(address, say = () => {}) {
  const TC = await loadConnect();
  const n = TC.normalizeAddress(address);
  if (!n) { say('Type the address of your Teknik Core.', true); return false; }
  if (n.error) { say(n.error, true); return false; }
  say(`Connecting to ${n.url}...`);
  try { await TC.checkCore(n.url); } catch (e) { say(TC.checkMessage(e, n.url), true); return false; }
  saveChoice(n.url);
  window.location.replace(`${n.url}/`);
  return true;
}
