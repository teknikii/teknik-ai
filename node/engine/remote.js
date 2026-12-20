'use strict';
// Reaching a Teknik Core from a phone when you are not at home, without a server and without a relay run by
// Teknik: Tailscale (free private network between your own devices, works through home routers) is detected
// and the address to use is shown. The other option stays: pair this computer with a Teknik Core on a server.
// Teknik never changes Tailscale settings itself; it shows the one command to run (`tailscale serve`).
// Used by the desktop app (GET /remote) and the headless Core (`remote.status` op). Never throws.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const run = (cmd, args, timeout = 5000) => new Promise((resolve) => {
  try { execFile(cmd, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, out) => resolve(err && !out ? null : out || null)); } catch { resolve(null); }
});

// Where the Tailscale command line lives: on PATH, or inside the macOS app / the Windows install folder.
function tailscaleBins(platform = process.platform, env = process.env) {
  const onPath = String(env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, platform === 'win32' ? 'tailscale.exe' : 'tailscale'));
  const extra = platform === 'darwin' ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
    : platform === 'win32' ? [path.join(env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')] : ['/usr/bin/tailscale', '/usr/sbin/tailscale'];
  return [...onPath, ...extra];
}

// -> {installed, running, state, ip, dnsName, hostName, tailnet, serving:[{url, target}]}
async function tailscaleStatus({ runCmd = run, exists = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }, platform = process.platform, env = process.env } = {}) {
  const bin = tailscaleBins(platform, env).find(exists);
  const out = { installed: !!bin, running: false, state: null, ip: null, dnsName: null, hostName: null, tailnet: null, serving: [] };
  if (!bin) return out;
  const raw = await runCmd(bin, ['status', '--json']);
  let j = null; try { j = raw ? JSON.parse(raw) : null; } catch { j = null; }
  if (!j) return out;
  const self = j.Self || {};
  out.state = j.BackendState || null;
  out.running = j.BackendState === 'Running';
  out.ip = (self.TailscaleIPs || []).find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x)) || (self.TailscaleIPs || [])[0] || null;
  out.dnsName = self.DNSName ? String(self.DNSName).replace(/\.$/, '') : null;
  out.hostName = self.HostName || null;
  out.tailnet = (j.CurrentTailnet && j.CurrentTailnet.Name) || null;
  if (out.running) {
    // What `tailscale serve` already publishes (HTTPS on the tailnet name -> a local port).
    const sraw = await runCmd(bin, ['serve', 'status', '--json']);
    let sj = null; try { sj = sraw ? JSON.parse(sraw) : null; } catch { sj = null; }
    for (const [host, cfg] of Object.entries((sj && sj.Web) || {})) {
      for (const [mount, h] of Object.entries((cfg && cfg.Handlers) || {})) if (h && h.Proxy) out.serving.push({ url: `https://${host.replace(/:443$/, '')}${mount === '/' ? '' : mount}`, target: h.Proxy });
    }
  }
  return out;
}

// What to show for a Core listening on `port`. lan: whether it accepts connections from other devices.
// -> {tailscale, port, lan, url, https, serveCommand, steps:[...], ready}
function plan(ts, { port, lan }) {
  const served = (ts.serving || []).find((s) => new RegExp(`(127\\.0\\.0\\.1|localhost):${port}(/|$)`).test(s.target));
  const host = ts.dnsName || ts.ip;
  const url = served ? served.url : ts.running && lan && host ? `http://${host}:${port}` : null;
  const serveCommand = `tailscale serve --bg ${port}`;
  const steps = [];
  if (!ts.installed) steps.push('Install Tailscale on this computer and on your phone (tailscale.com, free for personal use), and sign in to the same account on both.');
  else if (!ts.running) steps.push('Open Tailscale on this computer and sign in (it is installed but not connected).');
  if (ts.installed && !served) steps.push(`For an https address (needed to install Teknik as an app on the phone), run once on this computer: ${serveCommand}`);
  if (ts.installed && !served && !lan) steps.push('Or turn on "Allow devices on my network" to use the plain address.');
  steps.push('On your phone, open the address in the browser and sign in with your Teknik password.');
  return { tailscale: ts, port, lan: !!lan, url, https: !!served, serveCommand, steps, ready: !!url };
}

module.exports = { tailscaleStatus, tailscaleBins, plan };
