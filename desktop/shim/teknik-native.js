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
  // iOS before macOS: an iPhone says "like Mac OS X", and an iPad's WebView may say Macintosh but has touch points.
  var ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1);
  var platform = /Android/i.test(ua) ? 'android' : ios ? 'ios' : /Mac OS X/i.test(ua) ? 'macos' : /Windows/i.test(ua) ? 'windows' : 'linux';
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
        // RD3: one Projects list, folders on this computer and over SSH. A folder over SSH adds where: 'ssh' and the
        // server's host name (no user, no path).
        var item = { name: r.name, opened_at: typeof r.opened_at === 'string' ? r.opened_at : '' };
        if (r.where === 'ssh') { item.where = 'ssh'; item.host = typeof r.host === 'string' && /^[\w.:\[\]-]{1,255}$/.test(r.host) ? r.host : null; }
        out.push(Object.freeze(item));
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
  // RD1: the window frame the app gave the main window: 'custom' (Windows, Linux: the page draws the title bar and
  // its controls), 'overlay' (macOS: traffic lights over the page), 'native' (a system title bar), or null.
  function readFrame(f) { return f === 'custom' || f === 'overlay' || f === 'native' ? f : null; }
  var frame = readFrame(INIT && INIT.frame);
  // RD2: "Check for updates automatically" (Settings > General), or null without the app's data (Android, a test).
  function readAuto(a) { return a === true || a === false ? a : null; }
  var autoUpdates = readAuto(INIT && INIT.autoUpdates);
  var WINDOW = ['minimize', 'maximize', 'close', 'drag', 'menu', 'fullscreen', 'zoomIn', 'zoomOut', 'zoomReset'];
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
      // RD1: how the window is framed (see readFrame); pages without their own title bar get a system one back.
      get frame() { return frame; },
      // RD1: window actions for the page's own title bar and menu button. Navigation only, like everything here.
      // 'menu' opens the app menu at (x, y) in page pixels (Windows and Linux).
      window: function (action, x, y) {
        if (WINDOW.indexOf(action) < 0 || !frame) return;
        var q = 'do=' + action;
        if (action === 'menu') q += '&x=' + Math.max(0, Math.min(100000, Math.round(Number(x) || 0))) + '&y=' + Math.max(0, Math.min(100000, Math.round(Number(y) || 0)));
        // Moving the window must start while the button is still down: no queue.
        if (action === 'drag' || action === 'menu') go('__native/window?' + q); else send('__native/window?' + q);
      },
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
      // RD3: a folder as a project in this window, the Code view's editor beside its conversation.
      //   {folder, remote?, file?, line?}: a project the person already has (Rust's own list) opens at once, at that
      //     file (a path inside the folder, no ".."); any other folder opens the folder picker there (or, over SSH,
      //     the Open a project sheet filled in). Nothing opens without the person's choice.
      //   {recent: i, file?, line?}: one of recentFolders at that file.
      //   {ssh: true} or {remote, folder, ask: true}: the Open a project sheet on its SSH tab (WP-U4's password,
      //     fingerprint and key dialogs run there).
      openProject: function (opts) {
        opts = opts && typeof opts === 'object' ? opts : {};
        var file = typeof opts.file === 'string' && opts.file.length <= 1024 && !/(^|[\\/])\.\.([\\/]|$)/.test(opts.file) && !/^([\\/]|[A-Za-z]:)/.test(opts.file) ? opts.file : null;
        var line = Number.isInteger(opts.line) && opts.line > 0 ? opts.line : null;
        var str = function (v, max) { return typeof v === 'string' && v && v.length <= max ? v : null; };
        var p = { file: file, line: line };
        if (opts.ssh === true || opts.ask === true) {
          go('__native/code?' + qs({ sheet: 'ssh', target: str(opts.remote, 255), folder: str(opts.folder, 1024) }) + linkPart(opts));
        } else if (Number.isInteger(opts.recent) && opts.recent >= 0) {
          p.recent = opts.recent;
          go('__native/code?' + qs(p) + linkPart(opts));
        } else if (str(opts.folder, 1024)) {
          p.open = opts.folder; p.remote = str(opts.remote, 255);
          go('__native/code?' + qs(p) + linkPart(opts));
        }
      },
      // Back to the chat this window showed last (from the Code view or This computer). conversation: an id.
      openChat: function (conversation) {
        if (conversation === 'new') { go('__native/chat?new=1'); return; }
        var c = typeof conversation === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(conversation) ? conversation : null;
        go('__native/chat' + (c ? '?c=' + c : ''));
      },
      // This computer (Teknik Core running here) in the app's Computers and models; it offers to turn it on when off.
      openComputer: function (section) {
        go('__native/computer#' + (SECTIONS.indexOf(section) >= 0 ? section : 'home'));
      },
      // RD2: updates, from Settings > General (the only place besides the app menu). Each does nothing when
      // autoUpdates is null. Checking always asks before anything is downloaded or installed.
      get autoUpdates() { return autoUpdates; },
      checkUpdates: function () { if (autoUpdates !== null) send('__native/updates?check=1'); },
      setAutoUpdates: function (on) { if (autoUpdates !== null) send('__native/updates?auto=' + (on ? '1' : '0')); },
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
      if ('frame' in data) frame = readFrame(data.frame);
      if ('autoUpdates' in data) autoUpdates = readAuto(data.autoUpdates);
      try { window.dispatchEvent(new Event('teknik-native-change')); } catch (e) { /* old engine */ }
    },
    enumerable: false,
  });

  // RD1: the OS look (src-tauri/src/os_theme.rs), pushed to the app's own bundled pages only. Written to <html> as
  // data-os-theme (light|dark), data-accent="system" with --os-accent and --os-on-accent, --os-font (Linux),
  // data-vibrancy (mica|sidebar), data-reduce-motion and data-contrast. tokens.css reads them; the page hears
  // `teknik-native-theme`.
  var HEX = /^#[0-9a-fA-F]{6}$/;
  Object.defineProperty(window, '__teknikNativeTheme', {
    value: function (t) {
      if (!t || typeof t !== 'object' || typeof document === 'undefined' || !document.documentElement) return;
      var r = document.documentElement;
      var set = function (k, v) { if (v === null || v === undefined) r.removeAttribute(k); else r.setAttribute(k, v); };
      set('data-os-theme', t.dark === true ? 'dark' : t.dark === false ? 'light' : null);
      var accent = typeof t.accent === 'string' && HEX.test(t.accent) ? t.accent : null;
      set('data-accent', accent ? 'system' : null);
      if (accent) { r.style.setProperty('--os-accent', accent); r.style.setProperty('--os-on-accent', HEX.test(t.onAccent || '') ? t.onAccent : '#ffffff'); }
      else { r.style.removeProperty('--os-accent'); r.style.removeProperty('--os-on-accent'); }
      var font = typeof t.font === 'string' && /^[\w .-]{1,64}$/.test(t.font) ? t.font : null;
      if (font) r.style.setProperty('--os-font', '"' + font + '"'); else r.style.removeProperty('--os-font');
      set('data-vibrancy', t.vibrancy === 'mica' || t.vibrancy === 'sidebar' ? t.vibrancy : null);
      set('data-reduce-motion', t.reduceMotion === true ? '' : null);
      set('data-contrast', t.highContrast === true ? 'more' : null);
      try { window.dispatchEvent(new Event('teknik-native-theme')); } catch (e) { /* old engine */ }
    },
    enumerable: false,
  });

  // RD1: the app menu (and anything else in Rust) asks the page to run a command from its registry
  // (app/js/commands.js). A page that does not handle it gets these few by navigation.
  var FALLBACK = {
    'conversation.new': function () { window.teknikNative.openChat('new'); },
    'project.openFolder': function () { window.teknikNative.openCode(); },
    'view.computers': function () { window.teknikNative.openComputer('home'); },
    'app.thisComputer': function () { window.teknikNative.openComputer('home'); },
    'server.change': function () { window.teknikNative.changeServer(); },
    'settings.open': function () { window.teknikNative.openChat(); },
  };
  Object.defineProperty(window, '__teknikNativeCommand', {
    value: function (id) {
      if (typeof id !== 'string' || !/^[a-zA-Z][\w.-]{0,63}$/.test(id)) return;
      var handled = false;
      try {
        var ev = new CustomEvent('teknik-command', { detail: { id: id }, cancelable: true });
        handled = !window.dispatchEvent(ev);
      } catch (e) { /* old engine */ }
      if (!handled && FALLBACK[id]) FALLBACK[id]();
    },
    enumerable: false,
  });

  // RD1: a page without its own title bar (an older Teknik Core's app, a page of another site) gets the system one
  // back while it shows; a page with one ([data-teknik-titlebar]) gets the app's frame again.
  function checkFrame() {
    if (!frame || typeof document === 'undefined' || !document.querySelector) return;
    var own = !!document.querySelector('[data-teknik-titlebar]');
    if (!own && frame !== 'native') send('__native/window?do=frame&native=1');
    else if (own && frame === 'native') send('__native/window?do=frame&native=0');
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    var later = function () { if (typeof setTimeout === 'function') setTimeout(checkFrame, 400); };
    if (document.readyState === 'complete') later(); else window.addEventListener('load', later);
  }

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
