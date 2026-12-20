'use strict';
// NDJSON JSON-RPC 2.0 over a pair of streams, for `teknik remote --stdio` (docs/contracts.md section 33).
// One message per line, at most 64 MB a line; a longer line is a protocol error that closes the connection.
// Requests run concurrently; each answer carries its request id. `$/cancel {id}` marks a running request cancelled
// (the handler decides what that means; `search` answers with the hits found so far).

const MAX_LINE = 64 * 1024 * 1024;

const ERR = { parse: -32700, invalidRequest: -32600, unknownMethod: -32601, badParams: -32602, failed: -32000 };

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const badParams = (msg) => new RpcError(ERR.badParams, msg);
// A Rust command error: -32000 with the exact Rust message.
const failed = (msg) => new RpcError(ERR.failed, msg);

// Checks params against a spec {name: 'string'|'boolean'|'uint'|'u32'|'string[]'|'any'|'?string'|'?any'}.
function checkParams(params, spec) {
  if (params === undefined || params === null) params = {};
  if (typeof params !== 'object' || Array.isArray(params)) throw badParams('params must be an object');
  for (const [name, type] of Object.entries(spec)) {
    const optional = type.startsWith('?');
    const t = optional ? type.slice(1) : type;
    const v = params[name];
    if (v === undefined || v === null) {
      if (optional) continue;
      throw badParams(`missing ${name}`);
    }
    const ok = t === 'any' ? true
      : t === 'string' ? typeof v === 'string'
        : t === 'boolean' ? typeof v === 'boolean'
          : t === 'uint' ? Number.isSafeInteger(v) && v >= 0
            : t === 'u32' ? Number.isInteger(v) && v >= 0 && v <= 0xffffffff
              : t === 'string[]' ? Array.isArray(v) && v.every((x) => typeof x === 'string')
                : false;
    if (!ok) throw badParams(`${name} must be ${t === 'uint' || t === 'u32' ? 'a whole number' : t === 'string[]' ? 'a list of strings' : `a ${t}`}`);
  }
  return params;
}

// Serves methods on input/output. methods: {name: async (params, req) => result}; req = {id, cancelled(), onCancel}.
// Returns {done: Promise<{reason}>, notify(method, params), close(reason)}.
function serve({ input, output, methods, log = () => {} }) {
  let closed = false;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const running = new Map(); // request id key -> {cancelled}
  const keyOf = (id) => `${typeof id}:${id}`;

  const send = (msg) => {
    if (closed && msg.method) return; // no notifications after close
    if (output.destroyed || output.writableEnded) return;
    try { output.write(`${JSON.stringify(msg)}\n`); } catch (e) { log(`write failed: ${e.message}`); }
  };
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
  const close = (reason) => {
    if (closed) return;
    closed = true;
    for (const r of running.values()) r.cancelled = true;
    input.removeListener('data', onData);
    input.removeListener('end', onEnd);
    input.removeListener('error', onError);
    if (typeof input.pause === 'function') input.pause();
    resolveDone({ reason });
  };

  async function handle(msg) {
    const isObj = msg && typeof msg === 'object' && !Array.isArray(msg);
    const hasId = isObj && Object.prototype.hasOwnProperty.call(msg, 'id');
    const id = hasId ? msg.id : null;
    if (!isObj || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string'
      || (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number')) {
      send({ jsonrpc: '2.0', id, error: { code: ERR.invalidRequest, message: 'invalid request' } });
      return;
    }
    if (msg.method === '$/cancel') {
      const p = msg.params || {};
      const r = running.get(keyOf(p.id));
      if (r) r.cancelled = true;
      if (hasId) send({ jsonrpc: '2.0', id, result: null });
      return;
    }
    const fn = Object.prototype.hasOwnProperty.call(methods, msg.method) ? methods[msg.method] : null;
    if (!fn) {
      if (hasId) send({ jsonrpc: '2.0', id, error: { code: ERR.unknownMethod, message: `unknown method ${msg.method}` } });
      return;
    }
    const state = { cancelled: false };
    const key = hasId ? keyOf(id) : null;
    if (key) running.set(key, state);
    const req = { id, cancelled: () => state.cancelled };
    try {
      const result = await fn(msg.params, req);
      if (hasId) send({ jsonrpc: '2.0', id, result: result === undefined ? null : result });
    } catch (e) {
      const code = e instanceof RpcError ? e.code : ERR.failed;
      const message = e instanceof RpcError ? e.message : String((e && e.message) || e);
      if (!(e instanceof RpcError)) log(`${msg.method}: ${e && e.stack}`);
      if (hasId) send({ jsonrpc: '2.0', id, error: { code, message } });
    } finally {
      if (key && running.get(key) === state) running.delete(key);
    }
  }

  const pending = new Set();
  const dispatch = (line) => {
    if (!line.length) return;
    let msg;
    try { msg = JSON.parse(line.toString('utf8')); } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: ERR.parse, message: 'parse error' } });
      return;
    }
    const p = handle(msg).catch((e) => log(`handler: ${e && e.stack}`));
    pending.add(p);
    p.finally(() => pending.delete(p));
  };

  let chunks = [];
  let size = 0;
  function onData(chunk) {
    if (closed) return;
    if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8');
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      if (nl < 0) break;
      const part = chunk.subarray(start, nl);
      if (size + part.length > MAX_LINE) { log('protocol error: a line is over 64 MB'); close('protocol'); return; }
      let line = chunks.length ? Buffer.concat([...chunks, part]) : part;
      chunks = []; size = 0;
      if (line.length && line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
      dispatch(line);
      if (closed) return;
      start = nl + 1;
    }
    const rest = chunk.subarray(start);
    if (rest.length) {
      size += rest.length;
      if (size > MAX_LINE) { log('protocol error: a line is over 64 MB'); close('protocol'); return; }
      chunks.push(Buffer.from(rest));
    }
  }
  function onEnd() {
    if (size) { dispatch(Buffer.concat(chunks)); chunks = []; size = 0; }
    close('eof');
  }
  function onError(e) { log(`stdin: ${e.message}`); close('eof'); }

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('error', onError);

  return { done, notify, close, pending, running };
}

module.exports = { serve, RpcError, ERR, badParams, failed, checkParams, MAX_LINE };
