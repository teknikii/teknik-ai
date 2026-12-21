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
  function go(path) { window.location.href = localBase + path; }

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
    }),
    enumerable: false,
  });

  // The app pushes fresh data here. A page calling it itself only changes what it shows to itself.
  Object.defineProperty(window, '__teknikNativeSync', {
    value: function (data) {
      if (!data || typeof data !== 'object') return;
      features = readFeatures(data.features);
      recentFolders = readRecent(data.recentFolders);
      codeCore = readCore(data.codeCore);
      try { window.dispatchEvent(new Event('teknik-native-change')); } catch (e) { /* old engine */ }
    },
    enumerable: false,
  });

  // Keyboard shortcut on desktop: Ctrl/Cmd + Shift + S opens the server picker.
  window.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'S' || e.key === 's')) { e.preventDefault(); window.teknikNative.changeServer(); }
  }, true);
})();
