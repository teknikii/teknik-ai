'use strict';
// Teknik Core desktop app only: the app opens its own Core in a window already signed in.
// Active only when TEKNIK_DESKTOP_SECRET is set (the desktop runtime sets it; servers never do).
//   GET /api/auth/desktop?t=<expires>.<hmac>   loopback only, single use, 60 s -> session cookie, redirect to /
const crypto = require('crypto');
const auth = require('../auth');
const { error } = require('../http');

const used = new Set();
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function sign(secret, exp) { return crypto.createHmac('sha256', secret).update(`desktop-login:${exp}`).digest('base64url'); }
function makeToken(secret, ttlMs = 60000) { const exp = Date.now() + ttlMs; return `${exp}.${sign(secret, exp)}`; }

function register(router) {
  const secret = process.env.TEKNIK_DESKTOP_SECRET;
  if (!secret) return;
  router.add('GET', '/api/auth/desktop', async (req, res, params, url) => {
    if (!LOOPBACK.has(req.socket.remoteAddress) || req.headers['x-forwarded-for']) return error(res, 403, 'only from this computer', 'forbidden');
    const t = String(url.searchParams.get('t') || '');
    const [exp, mac] = t.split('.');
    const want = exp ? sign(secret, exp) : '';
    const ok = mac && want.length === mac.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac)) && Number(exp) > Date.now() && !used.has(t);
    if (!ok) return error(res, 401, 'this sign-in link expired; open Teknik again from the tray', 'unauthorized');
    used.add(t);
    const user = await auth.ensureUser('owner');
    const s = await auth.createSession(user.id, req.headers['user-agent']);
    res.writeHead(302, { 'set-cookie': `tk_session=${s.secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${s.maxAge}`, location: '/' });
    res.end();
  }, { public: true });
}

module.exports = { register, makeToken };
