// Copy browser libraries from node_modules into site/vendor so the site has no CDN dependency.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, SITE } from '../pipeline/lib/paths.js';

const dir = path.join(SITE, 'vendor');
fs.mkdirSync(dir, { recursive: true });
for (const f of ['maplibre-gl.js', 'maplibre-gl.css']) {
  fs.copyFileSync(path.join(ROOT, 'node_modules/maplibre-gl/dist', f), path.join(dir, f));
}
console.log('vendored maplibre-gl into site/vendor');
