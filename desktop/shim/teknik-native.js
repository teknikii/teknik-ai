// Injected by the Teknik native app into every page it shows (the bundled pages and a Teknik Core's own web app on
// a remote origin). It grants no native powers and never touches the IPC bridge. Its actions work by navigating to
// fixed internal addresses (<local>__native/...), which the app catches, cancels and handles itself; the page gets
// nothing back. Pages only ever see folder names, never full paths. Contract: docs/contracts.md section 28.
// The web app can detect it with: if (window.teknikNative && window.teknikNative.apiVersion >= 2) { ... }
(function () {
  'use strict';
  if (window.teknikNative) return;
  // The app replaces the placeholder below with {version, features, recentFolders}. Left as null (a browser test,
  // an older build) every feature reads as off.
  var INIT = /*TEKNIK_NATIVE_INIT*/null;
  var SECTIONS = ['home', 'models', 'context', 'extras', 'connections', 'memory', 'health', 'logs', 'settings'];
  var ua = navigator.userAgent || '';
  var platform = /Android/i.test(ua) ? 'android' : /Mac OS X/i.test(ua) ? 'macos' : /Windows/i.test(ua) ? 'windows' : 'linux';
  var localBase = (platform === 'windows' || platform === 'android') ? 'http://tauri.localhost/' : 'tauri://localhost/';

  function readFeatures(f) {
    f = f && typeof f === 'object' ? f : {};
    return Object.freeze({ code: f.code === true, coreHere: f.coreHere === true, coreHereOn: f.coreHereOn === true });
  }
  function readRecent(list) {
    var out = [];
    if (Array.isArray(list)) {
      for (var i = 0; i < list.length && out.length < 10; i++) {
        var r = list[i];
        if (!r || typeof r.name !== 'string') continue;
        out.push(Object.freeze({ name: r.name, opened_at: typeof r.opened_at === 'string' ? r.opened_at : '' }));
      }
    }
    return Object.freeze(out);
  }

  // Desktop settings and what this system can do (section 37). null on Android, in a browser test or an older build.
  function readOs(o) {
    if (!o || typeof o !== 'object') return null;
    var can = o.can && typeof o.can === 'object' ? o.can : {};
    return Object.freeze({
      notifications: o.notifications === true,
      badge: o.badge === true,
      quickAsk: typeof o.quickAsk === 'string' ? o.quickAsk : '',
      quickAskError: typeof o.quickAskError === 'string' ? o.quickAskError : null,
      openWith: o.openWith === true,
      can: Object.freeze({ notifications: can.notifications === true, badge: can.badge === true, quickAsk: can.quickAsk === true, openWith: can.openWith === true, jumpList: can.jumpList === true }),
    });
  }

  function readCore(c) { return typeof c === 'string' && /^https?:\/\/[^\s/]+$/.test(c) ? c : null; }
  var version = INIT && typeof INIT.version === 'string' ? INIT.version : '0.0.0';
  var features = readFeatures(INIT && INIT.features);
  var recentFolders = readRecent(INIT && INIT.recentFolders);
  var codeCore = readCore(INIT && INIT.codeCore);
  // A device code the chat page approved for the Code view (tkd_...), passed along once with openCode/openRecent.
  function linkPart(opts) {
    var l = opts && typeof opts.link === 'string' && /^tkd_[A-Za-z0-9_-]{1,116}$/.test(opts.link) ? opts.link : null;
    return l ? '&link=' + encodeURIComponent(l) : '';
  }
  var os = readOs(INIT && INIT.os);
  // Items the app hands to the page (a clicked notification, a file to attach, a Quick ask question), by number.
  var pending = [];

  function go(path) { window.location.href = localBase + path; }
  // The native OS addresses (notifications, badge, acks) can come in bursts. They are visited one at a time: a
  // second navigation started at once would cancel the first.
  var queue = [];
  var busy = false;
  function pump() {
    if (busy || !queue.length) return;
    var path = queue.shift();
    if (typeof setTimeout !== 'function') { go(path); pump(); return; }
    busy = true;
    go(path);
    setTimeout(function () { busy = false; pump(); }, 60);
  }
  function send(path) { queue.push(path); pump(); }
  function qs(obj) {
    var parts = [];
    for (var k in obj) if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] != null && obj[k] !== '') parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(obj[k])));
    return parts.join('&');
  }
  var KINDS = ['approval', 'reply', 'session', 'download'];
  var SET_KEYS = ['notifications', 'badge', 'quickAsk', 'openWith'];
  var REPORTS = ['started', 'answering', 'done', 'error'];

  Object.defineProperty(window, 'teknikNative', {
    value: Object.freeze({
      app: 'teknik',
      apiVersion: 2,
      version: version,
      platform: platform,
      // Read through getters: the app refreshes them when the page loads and when the window gets focus.
      get features() { return features; },
      get recentFolders() { return recentFolders; },
      // The Teknik Core (origin only) the Code view is signed in to, or null.
      get codeCore() { return codeCore; },
      // Go back to the start page to pick another Teknik Core (works on phones, where there is no menu).
      changeServer: function () { go('connect.html?change=1'); },
      // Code view: the folder picker opens (starting in `folder` when given). Nothing opens without the user choosing.
      // The folder opens in this window, in place of the chat. opts.link: a Code sign-in this page approved.
      openCode: function (folder, opts) {
        var q = typeof folder === 'string' && folder ? '?folder=' + encodeURIComponent(folder) : '?';
        go('__native/code' + (q + linkPart(opts)).replace(/^\?&/, '?').replace(/^\?$/, ''));
      },
      // One of recentFolders, by index, in this window; opts.newWindow: in a window of its own.
      openRecent: function (index, opts) {
        var i = Number(index);
        if (Number.isInteger(i) && i >= 0) go('__native/code?recent=' + i + (opts && opts.newWindow ? '&window=new' : '') + linkPart(opts));
      },
      // Back to the chat this window showed last (from the Code view or This computer). conversation: an id.
      openChat: function (conversation) {
        if (conversation === 'new') { go('__native/chat?new=1'); return; }
        var c = typeof conversation === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(conversation) ? conversation : null;
        go('__native/chat' + (c ? '?c=' + c : ''));
      },
      // "This computer" (Teknik Core running here), or the choice to run it here when it is off.
      openComputer: function (section) {
        go('__native/computer#' + (SECTIONS.indexOf(section) >= 0 ? section : 'home'));
      },
      // ---- Native OS features (desktop, section 37). Each does nothing when `os` is null. ----
      get os() { return os; },
      // Settings > Desktop. Turning on the shortcut or "Open in Teknik" shows a native question first.
      setOs: function (key, value) {
        if (!os || SET_KEYS.indexOf(key) < 0) return;
        var v = key === 'quickAsk' ? String(value == null ? '' : value).slice(0, 64) : (value ? '1' : '0');
        var o = {}; o[key] = v;
        send('__native/os/set?' + (key === 'quickAsk' && !v ? 'quickAsk=' : qs(o)));
      },
      // A system notification (shown only when the owner turned them on and the window is in the background).
      // target: 'new' | 'crew' | 'c/<id>' | 'live/<id>' | 'computer/<section>'.
      notify: function (kind, body, target) {
        if (!os || KINDS.indexOf(kind) < 0) return;
        send('__native/os/notify?' + qs({ kind: kind, body: String(body || '').slice(0, 300), target: target }));
      },
      // The number of waiting approvals on the app icon.
      setBadge: function (count) {
        var n = Math.max(0, Math.min(999999, Math.floor(Number(count) || 0)));
        if (os) send('__native/os/badge?count=' + n);
      },
      // Progress of a Quick ask question the page took (state: started|answering|done|error).
      quickReport: function (id, state, conv, text) {
        if (!os || REPORTS.indexOf(state) < 0 || typeof id !== 'string') return;
        send('__native/os/quick?' + qs({ id: id, state: state, conv: conv, text: typeof text === 'string' ? text.slice(0, 12000) : '' }));
      },
      // Items waiting for the page: [{seq, kind: 'open'|'attach'|'quick', payload}]. Call ack(seq) once handled.
      takePending: function () { return pending.slice(); },
      ack: function (seq) {
        var n = Number(seq);
        if (!Number.isInteger(n) || n < 0) return;
        pending = pending.filter(function (p) { return p.seq !== n; });
        if (os) send('__native/os/ack?seq=' + n);
      },
    }),
    enumerable: false,
  });

  // The app pushes fresh data here. A page calling it itself only changes what it shows to itself.
  Object.defineProperty(window, '__teknikNativeSync', {
    value: function (data) {
      if (!data || typeof data !== 'object') return;
      features = readFeatures(data.features);
      recentFolders = readRecent(data.recentFolders);
      if ('os' in data) os = readOs(data.os);
      codeCore = readCore(data.codeCore);
      try { window.dispatchEvent(new Event('teknik-native-change')); } catch (e) { /* old engine */ }
    },
    enumerable: false,
  });

  // The app hands items to the page here (see takePending). The page is told with `teknik-native-pending`.
  Object.defineProperty(window, '__teknikNativeDeliver', {
    value: function (list) {
      if (!Array.isArray(list)) return;
      var added = false;
      list.forEach(function (it) {
        if (!it || typeof it.seq !== 'number' || ['open', 'attach', 'quick'].indexOf(it.kind) < 0) return;
        if (pending.some(function (p) { return p.seq === it.seq; })) return;
        pending.push(Object.freeze({ seq: it.seq, kind: it.kind, payload: it.payload || {} }));
        added = true;
      });
      if (added) { try { window.dispatchEvent(new Event('teknik-native-pending')); } catch (e) { /* old engine */ } }
    },
    enumerable: false,
  });

  // Keyboard shortcut on desktop: Ctrl/Cmd + Shift + S opens the server picker.
  window.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'S' || e.key === 's')) { e.preventDefault(); window.teknikNative.changeServer(); }
  }, true);
})();
