// Tiny static server for site/. Listens on all interfaces so a phone on the same Wi-Fi can reach it,
// but note phones only allow location on https or localhost; use a tunnel for phone testing:
//   npx cloudflared tunnel --url http://localhost:5173
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { SITE } from '../pipeline/lib/paths.js';
import './vendor.js';

const PORT = Number(process.env.PORT || 5173);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

http.createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = path.normalize(path.join(SITE, url));
  if (!file.startsWith(SITE)) return res.writeHead(403).end();
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  fs.readFile(file, (err, body) => {
    if (err) return res.writeHead(404).end('not found');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(body);
  });
}).listen(PORT, () => console.log(`http://localhost:${PORT}  (add ?sim to click the map to set your location)`));
