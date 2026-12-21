// The Teknik sidebar on the bundled pages that open in the main window in place of the chat: the Code view
// (code/index.html) and This computer (computer/index.html). One window (WP-U1): the same brand, New chat, Code
// projects, This computer and chats as the chat app's own sidebar, so moving between them feels like one app.
// It only shows where window.teknikNative v2 is (the main window). Every move goes through the shim's internal
// addresses (__native/...): Rust swaps the page and keeps the chat page to come back to.
// Pages can hook in through window.TeknikRail: beforeLeave (return false to stay, e.g. unsaved files), setChats.
(function () {
  'use strict';
  var n = window.teknikNative;
  if (!n || !(n.apiVersion >= 2) || document.getElementById('tk-rail')) return;
  var params = new URLSearchParams(location.search);
  var here = /\/computer\//.test(location.pathname) ? 'computer' : 'code';
  var remote = params.get('remote');

  var SVG = {
    chat: '<path d="M5 18.5V7a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H8.5z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    code: '<rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M7.5 9.5l3 2.5-3 2.5M12.5 15h4"/>',
    folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
    computer: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    open: '<path d="M12 5v14M5 12h14"/>',
  };
  function icon(name) {
    var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.innerHTML = SVG[name];
    return s;
  }
  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'text') e.textContent = v; else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) { if (c) e.append(c); });
    return e;
  }

  var api = window.TeknikRail = window.TeknikRail || {};
  // Pages load this file only in the main window (window.teknikNative v2), see loadShell in code/src/main.js and
  // computer/ui.js; a page may have set its hooks and chats before it arrived.
  // Leaving the page (unsaved files): the page may say no.
  function leave(fn) {
    Promise.resolve(typeof api.beforeLeave === 'function' ? api.beforeLeave() : true).then(function (ok) { if (ok !== false) fn(); });
  }
  var chats = Array.isArray(api.chats) ? api.chats.slice(0, 40) : null; // [{id, title}]
  api.setChats = function (list) { api.chats = list; chats = Array.isArray(list) ? list.slice(0, 40) : null; render(); };

  var menu = null;
  function closeMenu() { if (menu) { menu.remove(); menu = null; } }
  document.addEventListener('click', closeMenu);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeMenu(); });
  function projectMenu(ev, i) {
    ev.preventDefault(); closeMenu();
    menu = el('div', { class: 'tk-menu', role: 'menu' }, [
      el('button', { type: 'button', role: 'menuitem', text: 'Open', onclick: function () { closeMenu(); leave(function () { n.openRecent(i); }); } }),
      el('button', { type: 'button', role: 'menuitem', text: 'Open in new window', onclick: function () { closeMenu(); n.openRecent(i, { newWindow: true }); } }),
    ]);
    document.body.append(menu);
    menu.style.left = Math.min(ev.clientX, innerWidth - 200) + 'px';
    menu.style.top = Math.min(ev.clientY, innerHeight - 90) + 'px';
  }

  var rail = el('aside', { id: 'tk-rail', class: 'tk-rail', 'aria-label': 'Teknik' });
  function item(opts) {
    var b = el('button', { type: 'button', class: 'tk-item' + (opts.sub ? ' tk-sub' : ''), title: opts.title || opts.text, 'aria-current': opts.current ? 'page' : null, onclick: opts.onclick, oncontextmenu: opts.oncontextmenu },
      [icon(opts.icon), el('span', { class: 'tk-label', text: opts.text })]);
    return b;
  }
  function render() {
    var f = n.features || {};
    var kids = [
      el('div', { class: 'tk-head', 'data-teknik-drag': true }, [el('button', { type: 'button', class: 'tk-brand', title: 'Back to your conversations', onclick: function () { leave(function () { n.openChat(); }); } },
        [el('span', { class: 'tk-logo', 'aria-hidden': 'true' }), el('span', { class: 'tk-label', text: 'Teknik' })])]),
      el('button', { type: 'button', class: 'tk-new', onclick: function () { leave(function () { n.openChat('new'); }); } }, [icon('plus'), el('span', { class: 'tk-label', text: 'New conversation' })]),
    ];
    var nav = el('nav', { class: 'tk-nav', 'aria-label': 'Places' });
    if (f.code) {
      nav.append(item({ icon: 'code', text: 'Code', title: 'Open a folder in Code', current: here === 'code' && !params.get('folder'), onclick: function () { leave(function () { n.openCode(); }); } }));
      (n.recentFolders || []).slice(0, 6).forEach(function (r, i) {
        // Rust puts the folder this page shows first in the list.
        var current = here === 'code' && !remote && i === 0 && !!params.get('folder');
        nav.append(item({ icon: 'folder', text: r.name, sub: true, title: 'Open ' + r.name + ' (right-click for a new window)', current: current,
          onclick: function () { if (!current) leave(function () { n.openRecent(i); }); }, oncontextmenu: function (ev) { projectMenu(ev, i); } }));
      });
      if (remote) nav.append(item({ icon: 'folder', text: (params.get('folder') || '~').split('/').filter(Boolean).pop() + ' on ' + remote.replace(/^.*@/, ''), sub: true, current: true }));
    }
    if (f.coreHere) nav.append(item({ icon: 'computer', text: 'This computer', current: here === 'computer', onclick: function () { if (here !== 'computer') leave(function () { n.openComputer('home'); }); } }));
    kids.push(nav);
    var list = el('nav', { class: 'tk-chats', 'aria-label': 'Conversations' }, [el('div', { class: 'tk-group', text: 'Conversations' })]);
    if (chats && chats.length) {
      chats.forEach(function (c) {
        list.append(el('button', { type: 'button', class: 'tk-chat', title: c.title || 'New conversation', text: c.title || 'New conversation', onclick: function () { leave(function () { n.openChat(String(c.id)); }); } }));
      });
    } else {
      list.append(el('button', { type: 'button', class: 'tk-chat tk-muted', text: 'Back to your conversations', onclick: function () { leave(function () { n.openChat(); }); } }));
    }
    kids.push(list);
    rail.replaceChildren.apply(rail, kids);
  }
  render();
  document.body.classList.add('tk-has-rail');
  document.body.prepend(rail);
  window.addEventListener('teknik-native-change', render);

  // Own-AI chats live in this origin's IndexedDB (the chat app's store, app/js/local/store.js): list them read-only.
  if (params.get('ai') === 'own' || (here === 'computer' && !params.get('ai'))) {
    try {
      var req = indexedDB.open('teknik-local');
      // Never create the store here (the chat app makes it, with its own version): no store yet means no chats.
      req.onupgradeneeded = function () { req.transaction.abort(); };
      req.onsuccess = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('conversations')) { db.close(); return; }
        var g = db.transaction(['conversations'], 'readonly').objectStore('conversations').getAll();
        g.onsuccess = function () {
          var rows = (g.result || []).filter(function (c) { return !c.project_id; })
            .sort(function (a, b) { return String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')); });
          if (rows.length) api.setChats(rows.map(function (c) { return { id: c.id, title: c.title }; }));
          db.close();
        };
      };
    } catch (e) { /* no storage */ }
  }
})();
