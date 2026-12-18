'use strict';
// OpenAI-compatible endpoints. Any tool that speaks the OpenAI API (OpenCode, Aider,
// Page Assist, scripts) can point at https://ai.teknik.sh/v1 with a tk_ key.
const upstream = require('../upstream');
const { json, error, readJson, clientGone } = require('../http');

async function pipe(res, up) {
  const headers = { 'x-teknik-via': up.via, 'x-teknik-model': up.target };
  const ct = up.headers['content-type'];
  if (ct) headers['content-type'] = ct;
  if (ct && ct.includes('event-stream')) { headers['cache-control'] = 'no-cache, no-transform'; headers['x-accel-buffering'] = 'no'; }
  res.writeHead(up.status, headers);
  try {
    for await (const chunk of up.body) res.write(chunk);
  } catch (e) {
    if (!res.writableEnded && ct && ct.includes('event-stream')) {
      res.write(`data: ${JSON.stringify({ error: { message: e.message, type: 'upstream_error' } })}\n\n`);
    }
  }
  res.end();
}

function passthrough(path) {
  return async (req, res) => {
    const body = await readJson(req);
    const signal = clientGone(req, res);
    let up;
    try { up = await upstream.send(path, body, signal, { userId: req.user.userId }); } catch (e) {
      if (e.status === 499) return;
      return error(res, e.status || 502, e.message, e.type || 'upstream_error');
    }
    await pipe(res, up);
  };
}

function register(router) {
  router.add('GET', '/v1/models', async (req, res) => json(res, 200, { object: 'list', data: await upstream.listModels(req.user.userId) }));
  router.add('POST', '/v1/chat/completions', passthrough('/v1/chat/completions'));
  router.add('POST', '/v1/completions', passthrough('/v1/completions'));
  router.add('POST', '/v1/embeddings', passthrough('/v1/embeddings'));
}

module.exports = { register };
