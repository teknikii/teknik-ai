// The Android smoke test's look inside the page (android-smoke.sh, scenario core-ready): reads the app's WebView
// through DevTools (the smoke build turns WebView debugging on, CoreBridge.kt; release builds never do) and writes
// what it found as JSON: the page's address and whether Teknik Core signs it in (GET /api/me answers 200). While the
// page is still the app's own (http://tauri.localhost), also how far it got opening Teknik Core (its steps, the
// same as the "page: ..." lines in the log) and whether it can reach the runtime's control address at all (no token:
// any HTTP answer, 401 included, means the WebView may talk to it; a network error means it may not).
//   node --experimental-websocket android-smoke-page.mjs <devtools http address, e.g. http://127.0.0.1:9333> [control]
// android-smoke.sh first forwards that port to the app's DevTools socket (adb forward ... localabstract:...).
const base = process.argv[2] || 'http://127.0.0.1:9333';
const controlArg = /^http:\/\/127\.0\.0\.1:\d+$/.test(process.argv[3] || '') ? process.argv[3] : null;

export function pickPage(list) {
  const pages = (Array.isArray(list) ? list : []).filter((p) => p && p.type === 'page' && p.webSocketDebuggerUrl);
  return pages.find((p) => /^http:\/\/127\.0\.0\.1:\d+\//.test(p.url)) || pages[0] || null;
}

function evaluate(wsUrl, expression, ms = 20000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') { reject(new Error('this Node has no WebSocket (run it with --experimental-websocket)')); return; }
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch { /* gone */ } reject(new Error('DevTools did not answer')); }, ms);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id !== 1) return;
      clearTimeout(timer); try { ws.close(); } catch { /* gone */ }
      if (m.error || (m.result && m.result.exceptionDetails)) reject(new Error(JSON.stringify(m.error || m.result.exceptionDetails).slice(0, 300)));
      else resolve(m.result.result.value);
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('DevTools connection failed')); };
  });
}

// What the page says about itself: its address, and the status of /api/me on its own server (no body, no cookies).
export const PROBE = `(async () => { let me = 0; try { me = (await fetch('/api/me', { credentials: 'same-origin' })).status; } catch { me = -1; }
  return { url: location.origin + location.pathname, me, title: document.title }; })()`;

// On the app's own page: its steps, and one plain request to the control address (\`reach\`: the HTTP status, or the
// network error the WebView gave). The address comes from this script's own argument, checked above.
export const appProbe = (control) => `(async () => { const steps = Array.isArray(window.__teknikCoreSteps) ? window.__teknikCoreSteps.slice(-20) : null;
  let reach = null; if (${JSON.stringify(control)}) { try { reach = (await fetch(${JSON.stringify(control)} + '/state')).status; } catch (e) { reach = String(e && e.message || e); } }
  return { steps, reach, channel: !!(window.teknikCore), caps: window.teknikAndroidCore || null }; })()`;

async function main() {
  const out = { ok: false };
  try {
    const list = await (await fetch(`${base}/json`)).json();
    out.pages = list.filter((p) => p.type === 'page').map((p) => String(p.url).replace(/[?#].*$/, ''));
    const page = pickPage(list);
    if (!page) throw new Error('no page in the WebView');
    Object.assign(out, await evaluate(page.webSocketDebuggerUrl, PROBE));
    out.ok = /^http:\/\/127\.0\.0\.1:\d+\/$/.test(out.url) && out.me === 200;
    if (!out.ok && /^https?:\/\/tauri\.localhost\//.test(out.url)) {
      try { out.app = await evaluate(page.webSocketDebuggerUrl, appProbe(controlArg)); } catch (e) { out.app = { error: String(e && e.message || e) }; }
    }
  } catch (e) { out.error = String(e && e.message || e); }
  console.log(JSON.stringify(out));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
