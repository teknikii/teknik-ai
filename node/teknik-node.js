#!/usr/bin/env node
'use strict';
// teknik-node: runs on the home PC. Dials OUT to Teknik Core over a WebSocket and
// answers requests using the local model server (llama-swap). No open ports needed.
//
// Config: ~/.config/teknik/node.json  {"core":"https://ai.teknik.sh","token":"tn_...","backend":"http://127.0.0.1:8080","name":"home-pc"}
// or env TEKNIK_CORE / TEKNIK_NODE_TOKEN / TEKNIK_BACKEND / TEKNIK_NODE_NAME.
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const VERSION = '0.1.0';
const cfgFile = process.env.TEKNIK_NODE_CONFIG || path.join(os.homedir(), '.config', 'teknik', 'node.json');
const fileCfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
const cfg = {
  core: (process.env.TEKNIK_CORE || fileCfg.core || 'https://ai.teknik.sh').replace(/\/$/, ''),
  token: process.env.TEKNIK_NODE_TOKEN || fileCfg.token,
  backend: (process.env.TEKNIK_BACKEND || fileCfg.backend || 'http://127.0.0.1:8080').replace(/\/$/, ''),
  name: process.env.TEKNIK_NODE_NAME || fileCfg.name || os.hostname(),
};
if (!cfg.token) { console.error(`No node token. Put it in ${cfgFile} or TEKNIK_NODE_TOKEN.`); process.exit(1); }

// Only these paths may be called on the local backend.
const ALLOWED = [/^\/v1\/chat\/completions$/, /^\/v1\/completions$/, /^\/v1\/embeddings$/, /^\/v1\/models$/];

const log = (...a) => console.log(new Date().toISOString(), ...a);
let ws = null; let backoff = 1000; let modelTimer = null;
const active = new Map(); // id -> AbortController

async function localModels() {
  try {
    const r = await fetch(`${cfg.backend}/v1/models`, { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    return (j.data || []).map((m) => m.id);
  } catch { return []; }
}

function send(msg) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }

async function handleReq(msg) {
  const { id } = msg;
  if (!ALLOWED.some((re) => re.test(msg.path))) { send({ t: 'error', id, message: `path not allowed: ${msg.path}` }); return; }
  const ac = new AbortController();
  active.set(id, ac);
  try {
    const r = await fetch(cfg.backend + msg.path, {
      method: msg.method, signal: ac.signal,
      headers: { 'content-type': 'application/json' },
      body: msg.body ? Buffer.from(msg.body, 'base64') : undefined,
    });
    send({ t: 'head', id, status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
    for await (const chunk of r.body) {
      if (ac.signal.aborted) break;
      send({ t: 'chunk', id, data: Buffer.from(chunk).toString('base64') });
    }
    send({ t: 'end', id });
  } catch (e) {
    if (!ac.signal.aborted) send({ t: 'error', id, message: `local model server: ${e.cause ? e.cause.message || e.cause.code : e.message}` });
  } finally {
    active.delete(id);
  }
}

function connect() {
  const url = cfg.core.replace(/^http/, 'ws') + '/node/connect';
  ws = new WebSocket(url, { headers: { authorization: `Bearer ${cfg.token}` }, maxPayload: 64 * 1024 * 1024 });
  ws.on('open', async () => {
    backoff = 1000;
    const models = await localModels();
    log(`connected to ${cfg.core} as "${cfg.name}", models: ${models.join(', ') || '(none yet: is llama-swap running?)'}`);
    send({ t: 'hello', name: cfg.name, version: VERSION, models });
    clearInterval(modelTimer);
    modelTimer = setInterval(async () => send({ t: 'models', models: await localModels() }), 30000);
  });
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.t === 'req') handleReq(msg);
    else if (msg.t === 'cancel') { const ac = active.get(msg.id); if (ac) ac.abort(); }
  });
  ws.on('unexpected-response', (req, res) => {
    log(`core refused the connection: HTTP ${res.statusCode}${res.statusCode === 401 ? ' (bad or revoked node token)' : ''}`);
  });
  ws.on('close', (code) => {
    clearInterval(modelTimer);
    for (const ac of active.values()) ac.abort();
    active.clear();
    log(`disconnected (${code}), retrying in ${Math.round(backoff / 1000)}s`);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 60000);
  });
  ws.on('error', (e) => log('socket error:', e.message));
}

connect();
process.on('SIGTERM', () => { if (ws) ws.close(1000); process.exit(0); });
