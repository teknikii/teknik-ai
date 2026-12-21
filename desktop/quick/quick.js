// Quick ask (desktop app, the `quick` window; docs/contracts.md section 37). The question goes to the main window's
// chat (a Teknik Core or the owner's own AI, whichever the main window uses); the answer comes back as
// `teknik-quick` events. Rust grants this window only os_quick_send, os_quick_continue and os_quick_hide.
(function () {
  'use strict';

  // tokens.css: the OS font and sizes (this window has no teknikNative to say which OS it is on).
  if (typeof document !== 'undefined' && typeof navigator !== 'undefined') {
    var ua = String(navigator.userAgent || '');
    var os = /Windows/.test(ua) ? 'windows' : /Mac OS X|Macintosh/.test(ua) ? 'macos' : /Linux|X11/.test(ua) ? 'linux' : '';
    if (os) document.documentElement.setAttribute('data-os', os);
  }

  // How long to wait for the main window's chat to take the question before saying why nothing happens.
  var TAKE_TIMEOUT = 6000;

  // The window's state, kept apart from the page so tests can drive it.
  function createQuick(io) {
    var s = { id: null, state: 'idle', text: '', conv: null, timer: null };

    function render() { io.render({ state: s.state, text: s.text, hasConv: !!s.conv }); }

    function ask(question) {
      var q = String(question || '').trim();
      if (!q || s.state === 'sending') return Promise.resolve(false);
      s.state = 'sending'; s.text = ''; s.conv = null; s.id = null;
      render();
      return io.invoke('os_quick_send', { text: q }).then(function (id) {
        s.id = id;
        io.clearTimer(s.timer);
        s.timer = io.setTimer(function () {
          if (s.id === id && s.state === 'sending') { s.state = 'not-taken'; render(); }
        }, TAKE_TIMEOUT);
        return true;
      }, function (e) {
        s.state = 'error'; s.text = String((e && e.message) || e || 'Something went wrong.');
        render();
        return false;
      });
    }

    // A `teknik-quick` event: {id, state: started|answering|done|error, conv, text}.
    function onReport(p) {
      if (!p || p.id !== s.id) return;
      if (p.conv) s.conv = p.conv;
      if (p.state === 'started') { s.state = 'answering'; }
      else if (p.state === 'answering') { s.state = 'answering'; if (typeof p.text === 'string') s.text = p.text; }
      else if (p.state === 'done') { s.state = 'done'; if (typeof p.text === 'string' && p.text) s.text = p.text; }
      else if (p.state === 'error') { s.state = 'error'; s.text = p.text || 'Teknik could not answer.'; }
      else return;
      io.clearTimer(s.timer);
      render();
    }

    function reset() { io.clearTimer(s.timer); s.id = null; s.state = 'idle'; s.text = ''; s.conv = null; render(); }

    return { ask: ask, onReport: onReport, reset: reset, get state() { return s.state; }, get conv() { return s.conv; } };
  }

  var STATUS = {
    idle: 'Enter to ask, Shift+Enter for a new line, Esc to close',
    sending: 'Asking...',
    answering: 'Answering...',
    done: 'Done',
    error: 'Something went wrong',
    'not-taken': 'Teknik has not picked this up',
  };
  var NOT_TAKEN = 'Open Teknik and choose how it answers (a Teknik Core or your own AI), then ask again. Continue in Teknik opens it.';

  if (typeof module !== 'undefined' && module.exports) { module.exports = { createQuick: createQuick, STATUS: STATUS, TAKE_TIMEOUT: TAKE_TIMEOUT }; return; }

  var T = window.__TAURI__;
  var $ = function (id) { return document.getElementById(id); };
  var q = $('q'); var send = $('send'); var answer = $('answer'); var status = $('status'); var cont = $('continue');

  var quick = createQuick({
    invoke: function (cmd, args) { return T.core.invoke(cmd, args); },
    setTimer: function (fn, ms) { return setTimeout(fn, ms); },
    clearTimer: function (t) { if (t) clearTimeout(t); },
    render: function (v) {
      status.textContent = STATUS[v.state] || '';
      var text = v.state === 'not-taken' ? NOT_TAKEN : v.text;
      answer.hidden = !text;
      answer.textContent = text || '';
      answer.classList.toggle('error', v.state === 'error' || v.state === 'not-taken');
      cont.hidden = !(v.hasConv || v.state === 'not-taken' || v.state === 'done' || v.state === 'answering');
      send.disabled = v.state === 'sending' || !q.value.trim();
    },
  });

  function autosize() { q.style.height = 'auto'; q.style.height = Math.min(q.scrollHeight, 120) + 'px'; }
  function hide() { T.core.invoke('os_quick_hide'); }

  q.addEventListener('input', function () { autosize(); send.disabled = quick.state === 'sending' || !q.value.trim(); });
  q.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('ask').requestSubmit(); }
  });
  $('ask').addEventListener('submit', function (e) {
    e.preventDefault();
    quick.ask(q.value).then(function (ok) { if (ok) { q.value = ''; autosize(); } });
  });
  cont.addEventListener('click', function () { T.core.invoke('os_quick_continue'); quick.reset(); });
  $('close').addEventListener('click', hide);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); hide(); } });

  T.event.listen('teknik-quick', function (ev) { quick.onReport(ev.payload); });
  // Shown again by the shortcut: ready for a new question unless one is still being answered.
  T.event.listen('teknik-quick-shown', function () {
    if (quick.state !== 'sending' && quick.state !== 'answering') quick.reset();
    q.focus();
  });
  window.addEventListener('focus', function () { q.focus(); });
  q.focus();
})();
