// Plain http from the phone apps (Android, iPhone): only inside the owner's own network (docs/contracts.md 47.6).
// Android's network security config cannot list address ranges, so it allows plain http and this page enforces the
// rule for every request it makes: fetch, EventSource, WebSocket and the addresses it opens. https is always fine;
// http and ws only to a private host (phone-link.js privateHost: this device, home and office networks, link-local,
// carrier-grade NAT and Tailscale, *.local). Desktop apps and browsers are left alone.
import { plainOk } from './phone-link.js';

const onPhoneApp = () => { const n = typeof window !== 'undefined' ? window.teknikNative : null; return !!(n && (n.platform === 'android' || n.platform === 'ios')); };
const absolute = (u) => { try { return new URL(String(u && u.url ? u.url : u), location.href).href; } catch { return ''; } };
/** May the phone app use this address? Relative addresses are on the page's own origin, which is fine. */
export function allowed(url) {
  const a = absolute(url);
  if (!a) return false;
  if (!/^(http|ws)s?:/i.test(a)) return true; // data:, blob: and the like never leave the phone
  if (new URL(a).origin === location.origin) return true;
  return plainOk(a);
}
const refuse = (url) => Object.assign(new TypeError(`Plain http only goes to your own network. Use https for ${absolute(url)}`), { code: 'not_private' });

let installed = false;
/** Install the guard once (phone apps only). Returns true when it is on. */
export function guardPlainHttp(w = window) {
  if (installed || !onPhoneApp()) return installed;
  installed = true;
  const f = w.fetch && w.fetch.bind(w);
  if (f) w.fetch = (input, init) => (allowed(input) ? f(input, init) : Promise.reject(refuse(input)));
  for (const name of ['EventSource', 'WebSocket']) {
    const C = w[name];
    if (typeof C !== 'function') continue;
    const Guarded = function (url, ...rest) { if (!allowed(url)) throw refuse(url); return new C(url, ...rest); };
    Guarded.prototype = C.prototype;
    for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) if (k in C) Guarded[k] = C[k];
    w[name] = Guarded;
  }
  return true;
}
