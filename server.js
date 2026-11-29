#!/usr/bin/env node
// Zero-dependency static server for TruthLens.
// Usage: node server.js [port]   → open the printed URL on your computer or phone (same Wi-Fi).
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = __dirname;
const PORT = Number(process.argv[2] || process.env.PORT || 8080);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.md': 'text/markdown; charset=utf-8',
};
const PUBLIC = new Set(['index.html', 'manifest.webmanifest', 'sw.js']);
const PUBLIC_DIRS = ['css/', 'js/', 'icons/'];

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  if (p === '' ) p = 'index.html';
  if (req.method === 'POST' && p === 'share-target') { res.writeHead(303, { Location: './' }); return res.end(); }
  const allowed = PUBLIC.has(p) || PUBLIC_DIRS.some(d => p.startsWith(d));
  const file = path.normalize(path.join(ROOT, p));
  if (!allowed || !file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found');
  }
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  TruthLens is running:\n`);
  console.log(`  ➜ This computer:  http://localhost:${PORT}/`);
  for (const ifs of Object.values(os.networkInterfaces())) {
    for (const i of ifs || []) if (i.family === 'IPv4' && !i.internal) console.log(`  ➜ Phone / LAN:    http://${i.address}:${PORT}/`);
  }
  console.log(`\n  (Install as an app & phone "Share to TruthLens" need HTTPS — use the GitHub Pages URL for that.)\n`);
});
