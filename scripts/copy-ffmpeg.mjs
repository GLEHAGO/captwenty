import { cpSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const srcDir = resolve(rootDir, 'node_modules/@ffmpeg/core/dist/esm');
const destDir = resolve(rootDir, 'public/ffmpeg');

if (!existsSync(srcDir)) {
  console.error('[copy-ffmpeg] Missing @ffmpeg/core dist files at:', srcDir);
  process.exit(1);
}

mkdirSync(destDir, { recursive: true });
for (const file of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
  cpSync(resolve(srcDir, file), resolve(destDir, file));
}

console.log('[copy-ffmpeg] Copied FFmpeg core assets to public/ffmpeg/');
