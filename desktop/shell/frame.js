// The window frame for the app's bundled pages other than the chat app (which has its own, app/js/shell.js): the
// start page (connect.html), This computer (computer/) and the Code view (code/). docs/contracts.md section 39.
// The page marks its title bar with [data-teknik-titlebar] (and [data-teknik-drag] where pressing moves the window).
// In the main window (window.teknikNative v2, desktop) this adds what the frame needs:
// - <html data-os data-frame data-theme>, read by tokens.css;
// - Windows and Linux ('custom' frame): the app menu button first and the window controls last in the title bar;
// - pressing an empty part of the title bar moves the window, a double press maximizes, a lone Alt opens the menu.
// Window actions only navigate to internal addresses (teknikNative.window); nothing here uses IPC.
// Elsewhere (a browser, a Code window of its own) it does nothing but follow the system's light or dark setting.
(function () {
  'use strict';
  if (window.__teknikFrame) return;
  window.__teknikFrame = true;
  var root = document.documentElement;
  var script = document.currentScript;
  var DESKTOP = ['windows', 'macos', 'linux'];
  function native() {
    var n = window.teknikNative;
    return n && n.apiVersion >= 2 && DESKTOP.indexOf(n.platform) >= 0 && typeof n.window === 'function' ? n : null;
  }
  function frame() { var n = native(); return n && typeof n.frame === 'string' ? n.frame : null; }

  // Light or dark: the page's own choice (data-theme set by the page, e.g. the Code view's setting) wins; else the
  // OS reading from the app (data-os-theme), else the browser's media query. tokens.css does the rest.
  function applyTheme() {
    if (root.hasAttribute('data-theme-own')) return;
    var os = root.getAttribute('data-os-theme');
    if (os === 'light' || os === 'dark') root.setAttribute('data-theme', os);
    else root.removeAttribute('data-theme');
  }

  var SVG = {
    menu: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/></svg>',
    min: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1 5h8"/></svg>',
    max: '<svg viewBox="0 0 10 10" aria-hidden="true"><rect x="1" y="1" width="8" height="8"/></svg>',
    close: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1 1l8 8M9 1L1 9"/></svg>',
  };
  function button(cls, label, svg, action) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.title = label; b.setAttribute('aria-label', label); b.innerHTML = svg;
    if (action) b.setAttribute('data-window', action);
    return b;
  }

  function decorate() {
    var n = native();
    var f = frame();
    if (n) root.setAttribute('data-os', n.platform); else root.removeAttribute('data-os');
    if (f) root.setAttribute('data-frame', f); else root.removeAttribute('data-frame');
    var bar = document.querySelector('[data-teknik-titlebar]');
    if (!bar) return;
    var custom = !!n && f === 'custom';
    var menu = bar.querySelector('.tk-appmenu');
    var wc = bar.querySelector('.tk-wc');
    if (custom && !menu) {
      menu = button('tk-appmenu', 'Menu', SVG.menu, null);
      menu.addEventListener('click', function () {
        var r = menu.getBoundingClientRect();
        var nn = native(); if (nn) nn.window('menu', Math.round(r.left), Math.round(r.bottom + 2));
      });
      bar.insertBefore(menu, bar.firstChild);
    }
    if (custom && !wc) {
      wc = document.createElement('div');
      wc.className = 'tk-wc';
      wc.append(button('tk-wc-min', 'Minimize', SVG.min, 'minimize'), button('tk-wc-max', 'Maximize', SVG.max, 'maximize'), button('tk-wc-close', 'Close', SVG.close, 'close'));
      bar.append(wc);
    }
    if (menu) menu.hidden = !custom;
    if (wc) wc.hidden = !custom;
  }

  function interactive(t) {
    return !!(t && t.closest && t.closest('button, a, input, select, textarea, label, [role="menu"], [contenteditable], .no-drag'));
  }

  // The stylesheet next to this script (shell/frame.css).
  if (script && script.src && !document.querySelector('link[data-tk-frame]')) {
    var css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = script.src.replace(/frame\.js(\?.*)?$/, 'frame.css'); css.setAttribute('data-tk-frame', '');
    document.head.append(css);
  }

  document.addEventListener('mousedown', function (e) {
    var n = native();
    if (!n || e.button !== 0 || frame() === 'native') return;
    var bar = e.target.closest && e.target.closest('[data-teknik-drag]');
    if (!bar || interactive(e.target)) return;
    e.preventDefault();
    n.window(e.detail >= 2 ? 'maximize' : 'drag');
  });
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-teknik-titlebar] [data-window]');
    var n = native();
    if (b && n) n.window(b.getAttribute('data-window'));
  });
  var altAlone = false;
  window.addEventListener('keydown', function (e) { altAlone = e.key === 'Alt' && !e.ctrlKey && !e.shiftKey && !e.metaKey; }, true);
  window.addEventListener('mousedown', function () { altAlone = false; }, true);
  window.addEventListener('keyup', function (e) {
    if (e.key !== 'Alt' || !altAlone) return;
    altAlone = false;
    var m = document.querySelector('[data-teknik-titlebar] .tk-appmenu');
    if (m && !m.hidden) m.click();
  }, true);

  window.addEventListener('teknik-native-change', decorate);
  window.addEventListener('teknik-native-theme', applyTheme);
  if (window.matchMedia) {
    var mq = matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) mq.addEventListener('change', applyTheme);
  }
  applyTheme();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decorate); else decorate();
})();
