'use strict';
// Phone link API (contracts section 46). Everything that lets a new phone in (an offer, Allow, the relay) needs a
// browser session, like approving a device link: a key can never let in a phone that then holds a full key.
const phoneLink = require('../phone-link');
const audit = require('../audit');
const { json, error, readJson } = require('../http');

function sessionOnly(req, res) {
  if (req.user && req.user.via === 'session') return true;
  error(res, 403, 'link phones from the Teknik app, signed in with your password', 'session_required');
  return false;
}
const wrap = (fn) => async (req, res, p, url) => {
  try { await fn(req, res, p, url); } catch (e) { error(res, e.status || 500, e.status ? e.message : 'internal error', e.type); }
};

function register(router) {
  router.add('GET', '/api/phone-link', wrap(async (req, res) => json(res, 200, await phoneLink.status(req.user.userId))));

  router.add('POST', '/api/phone-link/offers', wrap(async (req, res) => {
    if (!sessionOnly(req, res)) return;
    const o = await phoneLink.createOffer(req.user.userId);
    audit.event(req, 'phone.offer', `offer:${o.id}`, { direct: o.direct.length, relay: !!o.relay });
    json(res, 201, o);
  }));
  router.add('GET', '/api/phone-link/offers/:id', wrap(async (req, res, p) => {
    const o = phoneLink.offerStatus(req.user.userId, p.id);
    if (!o) return error(res, 404, 'no such code', 'not_found');
    json(res, 200, o);
  }));
  router.add('DELETE', '/api/phone-link/offers/:id', wrap(async (req, res, p) => { phoneLink.cancelOffer(req.user.userId, p.id); json(res, 200, { deleted: true }); }));

  router.add('POST', '/api/phone-link/asks/:id/allow', wrap(async (req, res, p) => {
    if (!sessionOnly(req, res)) return;
    json(res, 200, await phoneLink.decideAsk(req.user.userId, p.id, true));
  }));
  router.add('POST', '/api/phone-link/asks/:id/deny', wrap(async (req, res, p) => {
    if (!sessionOnly(req, res)) return;
    json(res, 200, await phoneLink.decideAsk(req.user.userId, p.id, false));
  }));

  router.add('DELETE', '/api/phone-link/devices/:id', wrap(async (req, res, p) => {
    if (!(await phoneLink.unlink(req.user.userId, p.id))) return error(res, 404, 'no such phone', 'not_found');
    json(res, 200, { unlinked: true });
  }));

  router.add('PUT', '/api/phone-link/relay', wrap(async (req, res) => {
    if (!sessionOnly(req, res)) return;
    const b = await readJson(req);
    const relay = await phoneLink.setRelay(b.url || null);
    audit.event(req, 'phone.relay', relay ? relay.url : 'none');
    json(res, 200, { relay });
  }));
}

module.exports = { register };
