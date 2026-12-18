// Serves app/ like a plain static host with no Teknik Core behind it (every unknown path gets index.html),
// so the app should start in "use your own AI" mode.   node app/dev/static-host.js [port]
const http = require('http');
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, '..');
const PORT = Number(process.argv[2] || process.env.PORT || 4477);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  let file = path.join(DIR, rel);
  if (!file.startsWith(DIR) || rel.startsWith('dev/') || !rel || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIR, 'index.html');
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`static host on http://127.0.0.1:${PORT}`));
