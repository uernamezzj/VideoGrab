#!/usr/bin/env node
/* 从官方 CDN 拉取单线程 @ffmpeg/core UMD 文件到 lib/ffmpeg/（零 npm 依赖，Node 18+ 直接运行） */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, '../lib/ffmpeg');
fs.mkdirSync(outDir, { recursive: true });

const FILES = [
  {
    name: 'core.js',
    urls: [
      'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.js',
      'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.js',
    ],
  },
  {
    name: 'core.wasm',
    urls: [
      'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.wasm',
      'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.wasm',
    ],
  },
];

for (const f of FILES) {
  const dst = path.join(outDir, f.name);
  let ok = false;
  for (const url of f.urls) {
    try {
      console.log(`Downloading ${f.name} from ${url} ...`);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(dst, buf);
      console.log(`Saved ${dst} (${(buf.length / 1024 / 1024).toFixed(2)} MB)`);
      ok = true;
      break;
    } catch (e) {
      console.warn(`Failed (${url}): ${e.message}`);
    }
  }
  if (!ok) {
    console.error(`Unable to download ${f.name}`);
    process.exit(1);
  }
}
console.log('Done! FFmpeg WASM core is ready.');
