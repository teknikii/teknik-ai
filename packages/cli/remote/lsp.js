'use strict';
// Language servers for `teknik remote --stdio`: the same behaviour as desktop/src-tauri/src/code/lsp.rs. The helper
// adds the Content-Length framing on the way in, strips it on the way out, and reports each message body
// (`lsp.message {id, message}`) and the end of the server's output (`lsp.exit {id}`) as notifications.
const { spawn } = require('child_process');
const { failed } = require('./rpc');
const { ioMessage } = require('./fs');

class Lsps {
  constructor(notify, { log = () => {} } = {}) {
    this.notify = notify;
    this.log = log;
    this.next = 0;
    this.map = new Map(); // id -> {child, stdin}
  }

  start(command, args, cwd) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(command, args, { cwd: cwd || undefined, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      } catch (e) {
        reject(failed(`could not start ${command}: ${ioMessage(e)}`));
        return;
      }
      child.once('error', (e) => reject(failed(`could not start ${command}: ${ioMessage(e)}`)));
      child.once('spawn', () => {
        child.removeAllListeners('error');
        child.on('error', (e) => this.log(`language server ${command}: ${e.message}`));
        child.stdin.on('error', () => { /* reported to lsp.send as a broken pipe */ });
        this.next += 1;
        const id = this.next;
        this.map.set(id, { child, stdin: child.stdin });
        this.read(id, child.stdout);
        resolve(id);
      });
    });
  }

  // Reads Content-Length frames as lsp.rs does: header lines up to a blank one; a frame without a length is skipped.
  read(id, stdout) {
    let buf = Buffer.alloc(0);
    let need = null; // body length once the headers are read
    let len = null;
    let ended = false;
    const exit = () => { if (ended) return; ended = true; this.notify('lsp.exit', { id }); };
    stdout.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (need === null) {
          const nl = buf.indexOf(10);
          if (nl < 0) return;
          const line = buf.subarray(0, nl + 1).toString('utf8').replace(/\s+$/u, '');
          buf = buf.subarray(nl + 1);
          if (line === '') {
            if (len === null) continue; // no Content-Length: read the next headers
            need = len; len = null;
            continue;
          }
          if (line.startsWith('Content-Length:')) {
            const v = line.slice('Content-Length:'.length).trim();
            len = /^\+?\d+$/.test(v) ? Number(v) : null;
          }
          continue;
        }
        if (buf.length < need) return;
        const body = buf.subarray(0, need);
        buf = buf.subarray(need);
        need = null;
        this.notify('lsp.message', { id, message: body.toString('utf8') });
      }
    });
    stdout.on('end', exit);
    stdout.on('error', exit);
    stdout.on('close', exit);
  }

  send(id, message) {
    const p = this.map.get(id);
    if (!p) throw failed('language server is not running');
    if (p.stdin.destroyed || !p.stdin.writable) throw failed(ioMessage({ code: 'EPIPE' }));
    const frame = `Content-Length: ${Buffer.byteLength(message, 'utf8')}\r\n\r\n${message}`;
    return new Promise((resolve, reject) => {
      p.stdin.write(frame, 'utf8', (e) => (e ? reject(failed(ioMessage(e))) : resolve(null)));
    });
  }

  stop(id) {
    const p = this.map.get(id);
    if (p) {
      this.map.delete(id);
      try { p.child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    return null;
  }

  // Stops every server; resolves once they have exited (at most `waitMs`).
  stopAll(waitMs = 2000) {
    const waits = [];
    for (const [id, p] of this.map) {
      this.map.delete(id);
      if (p.child.exitCode === null && p.child.signalCode === null) {
        waits.push(new Promise((r) => p.child.once('exit', r)));
        try { p.child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
    if (!waits.length) return Promise.resolve();
    return Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, waitMs).unref())]);
  }
}

module.exports = { Lsps };
