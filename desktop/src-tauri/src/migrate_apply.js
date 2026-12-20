// Teknik's one-time import of the old Teknik Code app's browser-side settings (src/migrate.rs).
// Rust runs `(<this function>)(<payload>)` once in the main window after a bundled page (connect.html or
// index.html) finished loading. The bundled chat app and the Code view share that origin, so one write covers
// both. Nothing happens on any other origin, and the payload is read only after that check.
// payload: { code_settings: {...} | null, own_ai: {providers:[...], activeProvider, settings} | null }
// Rules: the Code view settings are written only when Teknik has none; the own-AI providers only when the chat
// app has no provider yet. Returns true when it ran on the bundled origin.
// No trailing semicolon: Rust wraps this expression in parentheses.
(function (payload) {
  var loc = window.location;
  var local = (loc.protocol === 'tauri:' && loc.hostname === 'localhost') || loc.hostname === 'tauri.localhost';
  if (!local) return false;
  var ls = window.localStorage;
  var d = payload || {};
  var changed = false;
  try {
    if (d.code_settings && typeof d.code_settings === 'object' && ls.getItem('teknik.code.settings') === null) {
      ls.setItem('teknik.code.settings', JSON.stringify(d.code_settings));
    }
    if (d.own_ai && Array.isArray(d.own_ai.providers) && d.own_ai.providers.length) {
      var cur = null;
      try { cur = JSON.parse(ls.getItem('teknik.local.v1') || 'null'); } catch (e) { cur = null; }
      if (!cur || typeof cur !== 'object' || !Array.isArray(cur.providers) || !cur.providers.length) {
        ls.setItem('teknik.local.v1', JSON.stringify(d.own_ai));
        changed = true;
      }
    }
  } catch (e) { /* storage off: nothing to do */ }
  // The chat app read its (empty) provider list before this ran.
  if (changed && /\/index\.html$/.test(loc.pathname)) loc.reload();
  return true;
})
