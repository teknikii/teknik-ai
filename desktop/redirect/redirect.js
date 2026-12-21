// Old addresses of the desktop app's own pages (RD2). The start page (connect.html) and This computer
// (computer/index.html) are now parts of the one app (index.html): the first-run sheet, Settings > Data and backups,
// and This computer in Computers and models. Old links, bookmarks in other programs and an older tray land here and
// go on to the same place in the app.
(function () {
  'use strict';
  var SECTIONS = ['home', 'models', 'context', 'extras', 'folders', 'connections', 'memory', 'health', 'logs', 'settings'];
  var inComputer = /\/computer\/(index\.html)?$/.test(location.pathname);
  var base = inComputer ? '../index.html' : 'index.html';
  var to = base;
  if (inComputer) {
    var s = decodeURIComponent((location.hash || '').slice(1));
    to = base + '#/models/this/' + (SECTIONS.indexOf(s) >= 0 ? s : 'home');
  } else {
    var q = new URLSearchParams(location.search);
    if (q.get('change') === '1') to = base + (q.get('choice') === 'here' ? '#/models/this/home' : '#/setup/change');
  }
  location.replace(to);
})();
