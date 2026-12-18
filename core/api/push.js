'use strict';
// Web Push subscriptions (Phase 11). Contract: docs/contracts.md section 15.
const push = require('../push');
const db = require('../db');
const { json, error, readJson } = require('../http');

function register(router) {
  router.add('GET', '/api/push/key', async (req, res) => json(res, 200, { public_key: push.publicKey() }));

  router.add('GET', '/api/push/subscriptions', async (req, res) => {
    const r = await db.query('SELECT id, endpoint, user_agent, created_at, last_ok_at FROM push_subscriptions WHERE user_id = $1 ORDER BY id', [req.user.userId]);
    json(res, 200, { data: r.rows.map((s) => ({ id: Number(s.id), service: new URL(s.endpoint).hostname, user_agent: s.user_agent, created_at: s.created_at, last_ok_at: s.last_ok_at })) });
  });

  router.add('POST', '/api/push/subscribe', async (req, res) => {
    const b = await readJson(req);
    await push.subscribe(req.user.userId, b, req.headers['user-agent']);
    json(res, 201, { subscribed: true });
  });

  router.add('POST', '/api/push/unsubscribe', async (req, res) => {
    const b = await readJson(req);
    json(res, 200, { unsubscribed: await push.unsubscribe(req.user.userId, b.endpoint) });
  });

  router.add('POST', '/api/push/test', async (req, res) => {
    const r = await push.notify(req.user.userId, { title: 'Teknik', body: 'Notifications work on this device.', url: '/', tag: 'test' });
    if (!r.devices) return error(res, 400, 'no device has notifications turned on yet', 'invalid_request');
    json(res, 200, r);
  });
}

module.exports = { register };
