#!/usr/bin/env node
'use strict';
// Unit Converter plugin endpoint. Teknik Core POSTs {tool, arguments, settings} and reads {result} or {error}.
//   node server.js            (listens on 127.0.0.1:3450, or PORT)
const http = require('http');

const FACTORS = {
  length: { m: 1, km: 1000, cm: 0.01, mm: 0.001, mi: 1609.344, yd: 0.9144, ft: 0.3048, in: 0.0254 },
  mass: { kg: 1, g: 0.001, mg: 1e-6, lb: 0.45359237, oz: 0.028349523125 },
  volume: { l: 1, ml: 0.001, gal: 3.785411784, qt: 0.946352946, pt: 0.473176473, cup: 0.2365882365, floz: 0.0295735295625 },
  speed: { ms: 1, kmh: 1 / 3.6, mph: 0.44704, knot: 0.514444444 },
  data: { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 },
};
const TEMP = ['c', 'f', 'k'];

function convert(value, from, to) {
  const f = String(from).toLowerCase().replace(/[^a-z]/g, ''); const t = String(to).toLowerCase().replace(/[^a-z]/g, '');
  if (TEMP.includes(f) && TEMP.includes(t)) {
    const c = f === 'c' ? value : f === 'f' ? (value - 32) * 5 / 9 : value - 273.15;
    return { out: t === 'c' ? c : t === 'f' ? c * 9 / 5 + 32 : c + 273.15, formula: `${f.toUpperCase()} to ${t.toUpperCase()}` };
  }
  for (const [kind, table] of Object.entries(FACTORS)) {
    if (f in table && t in table) return { out: value * table[f] / table[t], formula: `${value} ${f} x ${table[f]} / ${table[t]} (${kind})` };
  }
  throw new Error(`cannot convert ${from} to ${to}`);
}

function handle(body) {
  if (body.tool !== 'convert') throw new Error(`unknown tool ${body.tool}`);
  const a = body.arguments || {};
  const value = Number(a.value);
  if (!Number.isFinite(value)) throw new Error('value must be a number');
  const { out, formula } = convert(value, a.from, a.to);
  const decimals = Math.min(Math.max(Number((body.settings || {}).decimals ?? 4), 0), 12);
  return `${value} ${a.from} = ${Number(out.toFixed(decimals))} ${a.to}  (${formula})`;
}

const server = http.createServer((req, res) => {
  if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
  let raw = '';
  req.on('data', (c) => { raw += c; if (raw.length > 65536) req.destroy(); });
  req.on('end', () => {
    let out;
    try { out = { result: handle(JSON.parse(raw || '{}')) }; } catch (e) { out = { error: e.message }; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

if (require.main === module) server.listen(Number(process.env.PORT || 3450), process.env.HOST || '127.0.0.1', () => console.log(`unit-converter plugin on ${server.address().port}`));
module.exports = { server, convert, handle };
