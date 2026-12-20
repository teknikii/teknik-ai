'use strict';
// Opens an address in the user's browser, only when they asked (--open). Returns false when there is no way to.
const { spawn } = require('child_process');

function openUrl(url, { platform = process.platform, spawnFn = spawn } = {}) {
  if (!/^https?:\/\//i.test(String(url))) return false;
  const [cmd, args] = platform === 'darwin' ? ['open', [url]]
    : platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]]
      : ['xdg-open', [url]];
  try {
    const child = spawnFn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

module.exports = { openUrl };
