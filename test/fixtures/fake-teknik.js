#!/usr/bin/env node
'use strict';
// A fake `teknik` command for the computer-session tests (docs/contracts.md section 36). It answers what
// node/engine/sessions.js runs:
//   teknik code --headless --probe                 {"teknik":"9.9.9","opencode":"2.6.4"} (FAKE_TEKNIK_NO_OPENCODE=1: null)
//   teknik code --headless --share=full <folder>   behaves like the real one, by the mode in $FAKE_TEKNIK_CTL (a file):
//     share  (default) shares with the Core in TEKNIK_CORE with TEKNIK_API_KEY like the plugin (POST /api/live, the
//            /host stream, a status event every second), sends TEKNIK_SESSION_PROMPT as an app message, prints
//            {"live_id"} and runs until SIGTERM, a `stop` command or the live session ending
//     print  prints {"live_id":"L-<pid>"} without any Core and waits for SIGTERM
//     fail   writes "OpenCode is not installed" to stderr and exits 3
//     hang   prints nothing and waits
//     exit   prints {"live_id"} like print, then exits 7 after 300 ms
//     share-exit  shares like share, then exits 7 after 500 ms
// Every run appends {argv, cwd, env (TEKNIK_* only), mode, signal?} as a JSON line to $FAKE_TEKNIK_LOG.
const fs = require('fs');
const argv = process.argv.slice(2);
const log = (o) => { if (process.env.FAKE_TEKNIK_LOG) fs.appendFileSync(process.env.FAKE_TEKNIK_LOG, `${JSON.stringify({ pid: process.pid, ...o })}\n`); };

if (argv.includes('--probe')) {
  process.stdout.write(`${JSON.stringify({ teknik: '9.9.9', opencode: process.env.FAKE_TEKNIK_NO_OPENCODE ? null : '2.6.4' })}\n`);
  process.exit(0);
}
let mode = 'share';
try { mode = fs.readFileSync(process.env.FAKE_TEKNIK_CTL, 'utf8').trim() || 'share'; } catch { /* default */ }
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(TEKNIK_|OPENCODE_)/.test(k)));
log({ argv, cwd: process.cwd(), env, mode });
const wait = () => setInterval(() => {}, 1 << 30);
process.on('SIGTERM', () => { log({ signal: 'SIGTERM' }); process.exit(0); });

if (mode === 'fail') { process.stderr.write('OpenCode is not installed on this computer.\n'); process.exit(3); }
if (mode === 'hang') wait();
else if (mode === 'print' || mode === 'exit') {
  process.stdout.write(`${JSON.stringify({ live_id: `L-${process.pid}` })}\n`);
  if (mode === 'exit') setTimeout(() => process.exit(7), 300); else wait();
} else {
  const core = process.env.TEKNIK_CORE; const key = process.env.TEKNIK_API_KEY;
  const h = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const folder = argv[argv.length - 1];
  (async () => {
    const r = await fetch(`${core}/api/live`, { method: 'POST', headers: h, body: JSON.stringify({ kind: 'code', mode: 'full', title: 'OpenCode', folder, agent: { name: 'opencode', version: '2.6.4' } }) });
    if (r.status !== 201) { process.stderr.write(`could not share: HTTP ${r.status} ${await r.text()}\n`); process.exit(4); }
    const { id } = await r.json();
    const post = (events) => fetch(`${core}/api/live/${id}/events`, { method: 'POST', headers: h, body: JSON.stringify({ events }) }).catch(() => {});
    await post([{ type: 'hello', agent: 'opencode', version: '2.6.4', folder }, { type: 'status', state: 'idle' }]);
    // The host stream: commands from the app. `stop` ends this run like the real headless one.
    fetch(`${core}/api/live/${id}/host`, { headers: { authorization: `Bearer ${key}` } }).then(async (res) => {
      if (!res.ok || !res.body) return;
      let buf = '';
      for await (const c of res.body) {
        buf += Buffer.from(c).toString('utf8');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
          let cmd = null; try { cmd = JSON.parse(data); } catch { continue; }
          log({ command: cmd });
          if (cmd.type === 'message') post([{ type: 'user_message', text: cmd.text, from: 'app' }]);
          if (cmd.type === 'stop') { log({ stopped: true }); process.exit(0); }
        }
      }
      log({ host_closed: true }); process.exit(0);
    }).catch(() => { log({ host_closed: true }); process.exit(0); });
    setInterval(() => post([{ type: 'status', state: 'idle' }]), 1000);
    process.stdout.write(`${JSON.stringify({ live_id: id })}\n`);
    if (mode === 'share-exit') setTimeout(() => process.exit(7), 500);
    if (process.env.TEKNIK_SESSION_PROMPT) {
      await fetch(`${core}/api/live/${id}/input`, { method: 'POST', headers: h, body: JSON.stringify({ type: 'message', text: process.env.TEKNIK_SESSION_PROMPT }) });
    }
  })().catch((e) => { process.stderr.write(`fake teknik: ${e.message}\n`); process.exit(5); });
}
