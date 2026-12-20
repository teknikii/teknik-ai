'use strict';
// Reaching a Teknik Core from a phone when you are away from home. Any of these works, and none is required:
//  - a VPN you already use (Tailscale, WireGuard, ZeroTier): Tailscale is detected and its address shown,
//  - a tunnel (Cloudflare Tunnel or similar) to this computer's port,
//  - your own reverse proxy with HTTPS,
//  - pairing this computer with a Teknik Core on a server.
// The user can type the address they set up ("Your address"); the app then shows and uses that address.
// Teknik never changes VPN or Tailscale settings itself; for Tailscale it shows the one command to run.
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

// Clean up an address the user typed: http(s) only, no trailing slash. '' when empty or not a web address.
function cleanUrl(v) {
  const t = String(v || '').trim().replace(/\/+$/, '');
  if (!t) return '';
  try { const u = new URL(t); return /^https?:$/.test(u.protocol) && u.hostname ? t : ''; } catch { return ''; }
}

// The ways to reach a Core from outside the home network, as equal choices. Tailscale's line reflects what was
// detected on this computer; the rest are generic.
function options(ts, port) {
  return [
    { id: 'vpn', title: 'A VPN you already use', detail: `Tailscale, WireGuard, ZeroTier or another VPN: connect the phone to it and open this computer's VPN address on port ${port}.${ts.installed ? ` Tailscale is ${ts.running ? `connected here as ${ts.dnsName || ts.ip}` : 'installed here but not connected'}.` : ''}` },
    { id: 'tunnel', title: 'A tunnel', detail: `Cloudflare Tunnel or a similar service: point it at http://127.0.0.1:${port} and use the address it gives you.` },
    { id: 'proxy', title: 'Your own reverse proxy', detail: `nginx, Caddy or another web server with HTTPS that forwards to this computer on port ${port}.` },
    { id: 'server', title: 'A Teknik Core on a server', detail: 'Run Teknik Core on a server you control and pair this computer with it. The server is always reachable and this computer lends it the GPU.' },
  ];
}

// What to show for a Core listening on `port`. lan: whether it accepts connections from other devices.
// publicUrl: the address the user typed (wins over anything detected).
// -> {tailscale, port, lan, url, https, serveCommand, steps:[...], options:[...], publicUrl, ready}
function plan(ts, { port, lan, publicUrl } = {}) {
  const served = (ts.serving || []).find((s) => new RegExp(`(127\\.0\\.0\\.1|localhost):${port}(/|$)`).test(s.target));
  const host = ts.dnsName || ts.ip;
  const own = cleanUrl(publicUrl);
  const detected = served ? served.url : ts.running && lan && host ? `http://${host}:${port}` : null;
  const url = own || detected;
  const serveCommand = `tailscale serve --bg ${port}`;
  // Steps for Tailscale only, shown when it is on this computer (it is one option among several).
  const steps = [];
  if (ts.installed && !ts.running) steps.push('Tailscale: open it on this computer and sign in (it is installed but not connected).');
  if (ts.installed && !served) steps.push(`Tailscale: for an https address (needed to install Teknik as an app on the phone), run once on this computer: ${serveCommand}`);
  if (ts.installed && !served && !lan) steps.push('Tailscale: or turn on "Allow devices on my network" to use the plain address.');
  if (url) steps.push('On your phone, open the address in the browser and sign in with your Teknik password.');
  return { tailscale: ts, port, lan: !!lan, url, https: own ? own.startsWith('https:') : !!served, serveCommand, steps, options: options(ts, port), publicUrl: own || null, ready: !!url };
}

module.exports = { tailscaleStatus, tailscaleBins, plan, options, cleanUrl };
