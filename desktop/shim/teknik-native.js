// Injected by the Teknik native app into every page it shows (the bundled start page and the
// Teknik Core's own web app). It only marks the environment; it grants no native powers.
// The web app can detect it with: if (window.teknikNative) { ... }
(function () {
  'use strict';
  if (window.teknikNative) return;
  var ua = navigator.userAgent || '';
  var platform = /Android/i.test(ua) ? 'android' : /Mac OS X/i.test(ua) ? 'macos' : /Windows/i.test(ua) ? 'windows' : 'linux';
  var localBase = (platform === 'windows' || platform === 'android') ? 'http://tauri.localhost/' : 'tauri://localhost/';
  Object.defineProperty(window, 'teknikNative', {
    value: Object.freeze({
      app: 'teknik',
      version: '0.2.0',
      platform: platform,
      // Go back to the start page to pick another Teknik Core (works on phones, where there is no menu).
      changeServer: function () { window.location.href = localBase + 'connect.html?change=1'; },
    }),
    enumerable: false,
  });
  // Keyboard shortcut on desktop: Ctrl/Cmd + Shift + S opens the server picker.
  window.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'S' || e.key === 's')) { e.preventDefault(); window.teknikNative.changeServer(); }
  }, true);
})();
