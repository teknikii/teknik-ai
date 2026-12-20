// Native start page: remembers the Teknik Core address and opens that core's web app. No address is filled in:
// the user types their own Core, or one someone gave them access to.
(function () {
  'use strict';
  var KEY = 'teknik.coreUrl';
  var form = document.getElementById('form');
  var input = document.getElementById('url');
  var btn = document.getElementById('go');
  var msg = document.getElementById('msg');

  function saved() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function save(v) { try { localStorage.setItem(KEY, v); } catch (e) { /* storage off */ } }
  function say(text, bad) { msg.textContent = text; msg.className = bad ? 'msg bad' : 'msg'; }

  function normalize(v) {
    v = String(v || '').trim();
    if (!v) return null;
    if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
    try {
      var u = new URL(v);
      if (u.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) && !/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(u.hostname) && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(u.hostname)) {
        return { error: 'Use https, unless the core is on your own network.' };
      }
      return { url: u.origin };
    } catch (e) { return { error: 'That is not a valid address.' }; }
  }

  function check(url) {
    var ctrl = new AbortController();
    var t = setTimeout(function () { ctrl.abort(); }, 6000);
    return fetch(url + '/health', { signal: ctrl.signal, cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) { clearTimeout(t); if (!j || j.service !== 'teknik-core') throw new Error('not a Teknik Core'); return j; })
      .catch(function (e) { clearTimeout(t); throw e; });
  }

  function open(url) {
    btn.disabled = true;
    say('Connecting to ' + url + '...');
    check(url).then(function () {
      save(url);
      window.location.replace(url + '/');
    }).catch(function (e) {
      btn.disabled = false;
      say(e && e.message === 'not a Teknik Core' ? 'That address answered, but it is not a Teknik Core.' : 'Could not reach ' + url + '. Check the address and your connection.', true);
    });
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var n = normalize(input.value);
    if (!n) return;
    if (n.error) { say(n.error, true); return; }
    open(n.url);
  });

  // "Your own AI": the bundled app runs in local mode (no core), talking straight to the provider.
  document.getElementById('local').addEventListener('click', function () {
    save('local');
    window.location.replace('index.html');
  });

  var changing = /[?&]change=1/.test(location.search);
  var last = saved();
  if (last === 'local' && !changing) { window.location.replace('index.html'); return; }
  input.value = (last && last !== 'local') ? last : '';
  if (last && last !== 'local' && !changing) open(last);
  else input.focus();
})();
