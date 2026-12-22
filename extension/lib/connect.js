// Shared "how do you want to use Teknik?" logic: the three first-run choices, checking a Teknik Core address, and
// the device link sign-in client (docs/contracts.md section 25). Used by the desktop start page
// (desktop/connect, copied next to it as connect-form.js), the Code view and the browser extension, and by Node.
// Plain script, no dependencies: in a page it sets window.TeknikConnect; in Node it is a CommonJS module.
// There is no built-in server address anywhere in here: every address comes from the user.
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TeknikConnect = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The three ways to use Teknik. Equal choices: none is a default, and pages must not preselect one.
  // `desktopOnly`: only a desktop build can run Teknik Core itself (not phones, not the browser extension).
  var CHOICES = [
    {
      id: 'chat',
      title: 'Just chat',
      blurb: 'Use an API key from any AI provider, or a model server already on this computer (Ollama, llama.cpp, LM Studio). Your chats stay on this device.',
    },
    {
      id: 'core',
      title: 'Connect to a Teknik Core',
      blurb: 'Your chats, memories, projects and tools live on a Teknik Core: one you run, or one someone gave you access to. Type its address.',
    },
    {
      id: 'here',
      title: 'Run Teknik Core on this computer',
      blurb: 'This computer keeps your chats and runs the models. Your phone and other devices can use it too.',
      desktopOnly: true,
    },
  ];

  function choices(opts) {
    var desktop = !!(opts && opts.desktop);
    return CHOICES.filter(function (c) { return desktop || !c.desktopOnly; });
  }

  // Plain http only inside the owner's own network (the same rule as packages/phone-link privateHost; a test keeps
  // them equal): localhost, 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10 (Tailscale and other
  // carrier-grade NAT), ::1, fc00::/7, fe80::/10, IPv4-mapped forms, *.local and *.ts.net.
  function v4(h) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (!m) return null;
    var n = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    for (var i = 0; i < 4; i++) if (n[i] > 255) return null;
    return n;
  }
  function isPrivateHost(host) {
    var h = String(host || '').toLowerCase().replace(/\.$/, '');
    if (h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') h = h.slice(1, -1);
    if (!h) return false;
    if (h === 'localhost' || /\.(localhost|local|ts\.net)$/.test(h)) return true;
    var n = v4(h);
    if (n) return n[0] === 127 || n[0] === 10 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168) || (n[0] === 169 && n[1] === 254) || (n[0] === 100 && n[1] >= 64 && n[1] <= 127);
    if (h.indexOf(':') < 0) return false;
    if (h === '::1') return true;
    var mp = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(h);
    if (mp) {
      if (mp[1]) return isPrivateHost(mp[1]);
      var hi = parseInt(mp[2], 16), lo = parseInt(mp[3], 16);
      return isPrivateHost((hi >> 8) + '.' + (hi & 255) + '.' + (lo >> 8) + '.' + (lo & 255));
    }
    var first = h.indexOf('::') === 0 ? 0 : parseInt(h.split(':')[0], 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }

  // Turns what the user typed into an origin. Returns null for an empty field, {error} for something unusable,
  // or {url}. Plain http is only accepted for addresses on the user's own network.
  function normalizeAddress(v) {
    v = String(v == null ? '' : v).trim();
    if (!v) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'https://' + v;
    var u;
    try { u = new URL(v); } catch (e) { return { error: 'That is not a valid address.' }; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'Use an address that starts with https://' };
    if (u.protocol === 'http:' && !isPrivateHost(u.hostname)) return { error: 'Use https, unless the Teknik Core is on your own network.' };
    return { url: u.origin };
  }

  function fail(code, message) { var e = new Error(message); e.code = code; return e; }

  // Asks <url>/health and resolves with its answer when it is a Teknik Core. Rejects with code
  // 'not_core' (something else answered) or 'unreachable'.
  function checkCore(url, opts) {
    opts = opts || {};
    var f = opts.fetch || (typeof fetch === 'function' ? fetch : null);
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, opts.timeoutMs || 6000) : null;
    var done = function () { if (timer) clearTimeout(timer); };
    return Promise.resolve()
      .then(function () { return f(url + '/health', { signal: ctrl ? ctrl.signal : undefined, cache: 'no-store' }); })
      .then(function (r) {
        return r.json().catch(function () { return null; });
      }, function () { throw fail('unreachable', 'unreachable'); })
      .then(function (j) {
        done();
        if (!j || j.service !== 'teknik-core') throw fail('not_core', 'not a Teknik Core');
        return j;
      }, function (e) { done(); throw e; });
  }

  function checkMessage(err, url) {
    if (err && err.code === 'not_core') return 'That address answered, but it is not a Teknik Core.';
    return 'Could not reach ' + url + '. Check the address and your connection.';
  }

  // ---------- device link (contracts section 25) ----------
  var DEFAULT_SCOPES = ['chat', 'conversations', 'files', 'tools'];

  function wait(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) return reject(fail('cancelled', 'cancelled'));
      var t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', function () { clearTimeout(t); reject(fail('cancelled', 'cancelled')); }, { once: true });
    });
  }

  function postJson(f, url, body, signal) {
    return f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: signal })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, ok: r.ok, json: j || {} }; });
      });
  }

  // Signs a program in by approval in Teknik. Starts a link, hands the code to onCode (show it, and offer
  // verify_url_complete), then polls until the owner approves or denies. Resolves with the token answer
  // ({api_key, key_id, name, scopes, core, user}). The caller keeps using `core` as typed, not the answer's.
  // Rejects with code: access_denied, expired_token, invalid_grant, rate_limited, not_supported, cancelled, failed.
  function deviceLink(opts) {
    var f = opts.fetch || fetch;
    var core = String(opts.core || '').replace(/\/+$/, '');
    if (!core) return Promise.reject(fail('failed', 'No Teknik Core address.'));
    var sleep = opts.sleep || function (ms) { return wait(ms, opts.signal); };
    var body = { name: opts.name, client: opts.client || 'other' };
    if (opts.host) body.host = opts.host;
    body.scopes = opts.scopes === undefined ? DEFAULT_SCOPES : opts.scopes;
    return postJson(f, core + '/api/device/start', body, opts.signal).then(function (start) {
      if (start.status === 404) throw fail('not_supported', 'This Teknik Core is too old for sign-in by approval. Update it, or use an API key.');
      if (!start.ok) {
        var err = start.json.error || {};
        throw fail(err.type || 'failed', err.message || ('The Teknik Core said ' + start.status + '.'));
      }
      var s = start.json;
      // approve_in_app: the Core runs in the Teknik app on this computer, which shows the request itself (no page to open).
      if (opts.onCode) opts.onCode({ user_code: s.user_code, verify_url: s.verify_url, verify_url_complete: s.verify_url_complete, expires_in: s.expires_in, approve_in_app: s.approve_in_app === true });
      var interval = Math.max(1, Number(s.interval) || 5) * 1000;
      var deadline = Date.now() + (Number(s.expires_in) || 600) * 1000 + interval;
      function poll() {
        if (Date.now() > deadline) return Promise.reject(fail('expired_token', 'The code expired.'));
        return sleep(interval).then(function () {
          return postJson(f, core + '/api/device/token', { device_code: s.device_code }, opts.signal);
        }).then(function (t) {
          if (t.ok && t.json.api_key) return t.json;
          var type = (t.json.error && t.json.error.type) || '';
          if (type === 'authorization_pending') return poll();
          if (type === 'slow_down') { interval += 5000; return poll(); }
          throw fail(type || 'failed', (t.json.error && t.json.error.message) || ('The Teknik Core said ' + t.status + '.'));
        });
      }
      return poll();
    });
  }

  function deviceLinkMessage(err) {
    switch (err && err.code) {
      case 'access_denied': return 'The sign-in was turned down in Teknik.';
      case 'expired_token': return 'The code expired before it was approved. Start again for a new one.';
      case 'rate_limited': return 'Too many tries. Wait a few minutes, then start again.';
      case 'not_supported': return err.message;
      case 'cancelled': return 'Sign-in stopped.';
      default: return (err && err.message) || 'Sign-in did not work.';
    }
  }

  return {
    CHOICES: CHOICES,
    DEFAULT_SCOPES: DEFAULT_SCOPES,
    choices: choices,
    isPrivateHost: isPrivateHost,
    normalizeAddress: normalizeAddress,
    checkCore: checkCore,
    checkMessage: checkMessage,
    deviceLink: deviceLink,
    deviceLinkMessage: deviceLinkMessage,
  };
});
