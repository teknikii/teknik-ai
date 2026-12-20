'use strict';
// node/engine/tty.js (the plain prompts used by `teknik-core` commands): under a real pty with stdin a pipe,
// as in `curl ... | bash`. The old version (file stream + readline, cooked mode) could swallow Enter.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runPty } = require('./tui-pty-helpers');

const TTY = process.env.TEKNIK_TTY_MODULE || path.join(__dirname, '..', 'node', 'engine', 'tty.js'); // override: prove the test fails on the old file

test('ask() reads keys from /dev/tty in raw mode: Enter answers, Backspace edits, empty Enter is an empty answer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-tty-'));
  const prog = `const t = require(${JSON.stringify(TTY)});
    (async () => { const a = await t.ask('First? '); const b = await t.ask('Second? '); t.close();
      console.log('ANSWERS=' + JSON.stringify([a, b, process.stdin.isTTY || false])); })();`;
  const p = runPty([process.execPath, '-e', prog], { dir });
  try {
    const until = async (re) => { const t0 = Date.now(); while (!re.test(p.output)) { if (Date.now() - t0 > 10000) throw new Error(`no ${re} in ${JSON.stringify(p.output)}`); await new Promise((r) => setTimeout(r, 30)); } };
    await until(/First\? /);
    await p.press('h', 'e', 'l', 'x', 'backspace', 'l', 'o', 'enter');
    await until(/Second\? /);
    await p.press('enter');
    await until(/ANSWERS=/);
    const m = p.output.match(/ANSWERS=(\[.*\])/);
    assert.deepEqual(JSON.parse(m[1]), ['hello', '', false], 'stdin was a pipe, answers came from the terminal');
    assert.match(p.output, /hel/, 'typed text is echoed');
    assert.equal(await Promise.race([p.exited, new Promise((r) => setTimeout(() => r('hung'), 5000))]), 0);
  } finally { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ask() gives the terminal back in cooked mode after close()', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-tty-'));
  const prog = `const t = require(${JSON.stringify(TTY)});
    (async () => { await t.ask('Q? '); t.close(); console.log('STTY=' + require('child_process').execSync('stty -a < /dev/tty').toString().includes(' icanon ')); })();`;
  const p = runPty([process.execPath, '-e', prog], { dir });
  try {
    const t0 = Date.now(); while (!/Q\? /.test(p.output)) { if (Date.now() - t0 > 10000) throw new Error(p.output); await new Promise((r) => setTimeout(r, 30)); }
    await p.press('enter');
    await Promise.race([p.exited, new Promise((r) => setTimeout(r, 5000))]);
    assert.match(p.output, /STTY=true/, 'canonical mode is back on');
  } finally { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('regression: after close(), the next ask() still gets its Enter and the process exits (the old stream left a read hanging)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-tty-'));
  const prog = `const t = require(${JSON.stringify(TTY)});
    (async () => { const a = await t.ask('First? '); t.close(); const b = await t.ask('Again? '); t.close(); console.log('GOT=' + JSON.stringify([a, b])); })();`;
  const p = runPty([process.execPath, '-e', prog], { dir });
  try {
    const until = async (re) => { const t0 = Date.now(); while (!re.test(p.output)) { if (Date.now() - t0 > 10000) throw new Error(`no ${re} in ${JSON.stringify(p.output)}`); await new Promise((r) => setTimeout(r, 30)); } };
    await until(/First\? /); await p.press('a', 'enter');
    await until(/Again\? /); await p.press('b', 'enter');
    await until(/GOT=/);
    assert.deepEqual(JSON.parse(p.output.match(/GOT=(\[.*\])/)[1]), ['a', 'b']);
    const code = await Promise.race([p.exited, new Promise((r) => setTimeout(() => r('hung'), 5000))]);
    assert.equal(code, 0, 'the process exits on its own');
  } finally { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
});
