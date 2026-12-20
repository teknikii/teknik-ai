#!/usr/bin/env node
'use strict';
// A stand-in language server for test/teknik-remote-stdio.test.js. Reads Content-Length frames on stdin and answers
// each body with a frame holding {"echo": <body>}. Before the first answer it writes a header block with no
// Content-Length (a real server never does; lsp.rs skips it, so must the helper) and splits frames across writes.
// argv[2], when given, is a file it writes its pid to. A body of "bye" makes it exit. It ignores stdin closing (so a
// test can tell the helper killed it) but gives up by itself after 20 seconds, so a failing test never hangs.
const fs = require('fs');

if (process.argv[2]) fs.writeFileSync(process.argv[2], String(process.pid));
let buf = Buffer.alloc(0);
let first = true;
const frame = (s) => Buffer.from(`Content-Length: ${Buffer.byteLength(s)}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n${s}`);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const m = /Content-Length: (\d+)/i.exec(buf.subarray(0, end).toString());
    const n = m ? Number(m[1]) : 0;
    if (buf.length < end + 4 + n) return;
    const body = buf.subarray(end + 4, end + 4 + n).toString();
    buf = buf.subarray(end + 4 + n);
    if (body === 'bye') process.exit(0);
    if (first) { process.stdout.write('X-Nothing: 1\r\n\r\n'); first = false; }
    const out = frame(JSON.stringify({ echo: body }));
    const cut = Math.floor(out.length / 2);
    process.stdout.write(out.subarray(0, cut));
    setTimeout(() => process.stdout.write(out.subarray(cut)), 5);
  }
});
setTimeout(() => process.exit(0), 20000);
