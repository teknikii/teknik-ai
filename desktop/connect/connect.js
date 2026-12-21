// Native start page (first run and Teknik menu > Change server): three equal choices, none preselected.
//   Just chat ........................ the bundled app in own-AI mode (index.html asks for the provider)
//   Connect to a Teknik Core ......... any address the user types, checked at /health, then that Core's web app
//   Run Teknik Core on this computer . hands over to Rust through the internal address __native/core-here
// The address check and the choice texts come from packages/connect (copied here as connect-form.js).
// No address is filled in for the user, and nothing here points at a hosted service.
(function () {
  'use strict';
  var TC = window.TeknikConnect;
  var KEY = 'teknik.coreUrl'; // a Core address, 'local' (just chat) or 'here' (Teknik Core on this computer)
  var $ = function (id) { return document.getElementById(id); };
  var input = $('url');
  var btn = $('go');
  var msg = $('msg');
  var native = window.teknikNative;
  var canRunHere = !!(native && native.features && native.features.coreHere);

  function saved() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function save(v) { try { localStorage.setItem(KEY, v); } catch (e) { /* storage off */ } }
  function say(text, bad) { msg.textContent = text; msg.className = bad ? 'msg bad' : 'msg'; }
  // Internal addresses next to this page (<local>__native/...). Rust cancels the navigation and acts itself.
  function nativeGo(path) { window.location.href = '__native/' + path; }

  var params = new URLSearchParams(location.search);
  var changing = params.get('change') === '1';
  var last = saved();
  var current = last === 'local' ? 'chat' : last === 'here' ? 'here' : last ? 'core' : null;

  // Choice texts from the shared list.
  TC.CHOICES.forEach(function (c) {
    var b = $('choice-' + c.id);
    if (b) b.querySelector('.blurb').textContent = c.blurb;
  });

  var buttons = Array.prototype.slice.call(document.querySelectorAll('.choice'));
  function pick(id) {
    buttons.forEach(function (b) {
      var on = b.getAttribute('data-choice') === id;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      $('panel-' + b.getAttribute('data-choice')).hidden = !on;
    });
    $('here-still').hidden = !(current === 'here' && id && id !== 'here');
    if (id === 'core') input.focus();
  }
  buttons.forEach(function (b) { b.addEventListener('click', function () { pick(b.getAttribute('data-choice')); }); });

  $('here-ok').hidden = !canRunHere;
  $('here-no').hidden = canRunHere;

  // ---- Just chat ----
  $('local').addEventListener('click', function () {
    save('local');
    window.location.replace('index.html');
  });

  // ---- Connect to a Teknik Core ----
  function open(url) {
    btn.disabled = true;
    say('Connecting to ' + url + '...');
    TC.checkCore(url).then(function () {
      save(url);
      window.location.replace(url + '/');
    }).catch(function (e) {
      btn.disabled = false;
      say(TC.checkMessage(e, url), true);
    });
  }
  $('panel-core').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var n = TC.normalizeAddress(input.value);
    if (!n) return;
    if (n.error) { say(n.error, true); return; }
    open(n.url);
  });

  // ---- Run Teknik Core on this computer ----
  function runHere(use) {
    if (!canRunHere) return;
    // Lending the GPU to a Teknik Core keeps the chat on that Core: its address stays the one this app opens.
    if (use !== 'attach' || current !== 'core') save('here');
    $('here-msg').textContent = 'Getting Teknik Core ready...';
    nativeGo('core-here?use=' + use);
  }
  $('here-local').addEventListener('click', function () { runHere('local'); });
  $('here-attach').addEventListener('click', function () { runHere('attach'); });
  $('open-computer').addEventListener('click', function (ev) { ev.preventDefault(); nativeGo('computer#settings'); });

  // ---- start ----
  if (!changing) {
    if (last === 'local') { window.location.replace('index.html'); return; }
    if (last === 'here') { nativeGo('core-here?open=1'); return; }
  }
  input.value = current === 'core' ? last : '';
  if (current === 'core' && !changing) { pick('core'); open(last); return; }

  if (changing) {
    $('lead').textContent = 'Pick how this app should work from now on.';
    if (current) {
      var now = document.createElement('span');
      now.className = 'now'; now.textContent = 'Current';
      $('choice-' + current).querySelector('strong').appendChild(now);
      $('keep').hidden = false;
      $('keep-link').addEventListener('click', function (ev) { ev.preventDefault(); window.location.replace('connect.html'); });
    }
    // Signed in to a Teknik Core: lending this computer's GPU to it is the likely reason to be here, so it comes
    // first and names that Core (the pairing form is filled in with its address).
    if (current === 'core') {
      var host = last; try { host = new URL(last).host; } catch (e) { /* keep the address */ }
      $('here-attach').textContent = "Use this computer's GPU for " + host;
      $('here-attach').className = 'go';
      $('here-local').className = 'go secondary';
      $('here-local').textContent = 'Set up a separate Teknik Core here';
      $('here-ok').insertBefore($('here-attach'), $('here-local'));
    }
    // Opened on purpose for one choice (Teknik menu > This computer... while it is off).
    var asked = params.get('choice');
    if (asked === 'chat' || asked === 'core' || asked === 'here') pick(asked);
  }
})();
