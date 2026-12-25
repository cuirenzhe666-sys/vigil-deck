// Sync pure UMD shared modules into web/vendor so the browser frontend works
// with zero build step on any static host (file://, local server, GitHub Pages,
// or folder-isolated previews) without needing parent-directory traversal.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['state-machine.js', 'diff.js'];

fs.mkdirSync(path.join(ROOT, 'web', 'vendor'), { recursive: true });
for (const f of FILES) {
  const src = path.join(ROOT, 'src', 'shared', f);
  const dest = path.join(ROOT, 'web', 'vendor', f);
  fs.copyFileSync(src, dest);
  console.log(`Synced ${path.relative(ROOT, src)} -> ${path.relative(ROOT, dest)}`);
}
