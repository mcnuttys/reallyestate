import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DATA = path.join(ROOT, 'data');
export const SITE = path.join(ROOT, 'site');
fs.mkdirSync(DATA, { recursive: true });

export function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

export function writeJSON(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj));
  console.log(`wrote ${path.relative(ROOT, file)}`);
}
