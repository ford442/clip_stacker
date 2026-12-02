#!/usr/bin/env node
/**
 * Size report for a built `dist/`: the numbers the release issues compare
 * (entry chunk, JS / CSS / wasm / FFmpeg cores, total), raw and compressed.
 *
 * Gzip and Brotli are what an Apache host with mod_deflate / mod_brotli sends,
 * so the compressed columns are the bytes a first visit transfers. The entry
 * is the module script `index.html` loads (`check-bundle-size.mjs` enforces
 * its budget); `eager` is that script plus every `modulepreload` link, i.e.
 * what must arrive before first paint.
 *
 * Usage (after `npm run build`):
 *   node scripts/dist-stats.mjs [distDir] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

/** Category of a file under dist, by path. First match wins. */
export function categorize(rel) {
  if (rel.startsWith('ffmpeg-core-mt/') || rel.startsWith('ffmpeg-core/')) {
    return rel.endsWith('.wasm') ? 'ffmpeg-core wasm' : 'ffmpeg-core js';
  }
  if (rel.endsWith('.wasm')) return 'wasm';
  if (rel.startsWith('assets/') && rel.endsWith('.js')) return 'app js';
  if (rel.endsWith('.css')) return 'css';
  if (rel.startsWith('fonts/')) return 'fonts';
  if (rel.startsWith('demo/')) return 'demo media';
  return 'other';
}

/** `src` / `href` of the module entry script and every modulepreload link. */
export function eagerPaths(html) {
  const paths = [];
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/g) ?? []) {
    const isEntry = /<script\b/.test(tag) && /type=["']module["']/.test(tag);
    const isPreload = /<link\b/.test(tag) && /rel=["']modulepreload["']/.test(tag);
    if (!isEntry && !isPreload) continue;
    const ref = /(?:src|href)=["']([^"']+)["']/.exec(tag);
    if (ref) paths.push(ref[1].replace(/^\.\//, ''));
  }
  return paths;
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(abs, base));
    else out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out.sort();
}

/** Compressed sizes are only meaningful for text-like / wasm payloads. */
const COMPRESSIBLE = /\.(js|mjs|css|html|json|wasm|svg|ttf|txt|map)$/;

function sizesOf(buf, rel) {
  const raw = buf.length;
  if (!COMPRESSIBLE.test(rel)) return { raw, gzip: raw, brotli: raw };
  return {
    raw,
    gzip: zlib.gzipSync(buf, { level: 9 }).length,
    brotli: zlib.brotliCompressSync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 },
    }).length,
  };
}

export function distStats(distDir) {
  const files = listFiles(distDir);
  const byFile = new Map();
  for (const rel of files) {
    byFile.set(rel, sizesOf(fs.readFileSync(path.join(distDir, rel)), rel));
  }
  const categories = {};
  const total = { files: 0, raw: 0, gzip: 0, brotli: 0 };
  for (const [rel, s] of byFile) {
    const cat = (categories[categorize(rel)] ??= { files: 0, raw: 0, gzip: 0, brotli: 0 });
    for (const t of [cat, total]) {
      t.files += 1;
      t.raw += s.raw;
      t.gzip += s.gzip;
      t.brotli += s.brotli;
    }
  }
  const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const eagerFiles = eagerPaths(html).filter((p) => byFile.has(p));
  const eager = { files: eagerFiles.length, raw: 0, gzip: 0, brotli: 0 };
  for (const p of eagerFiles) {
    const s = byFile.get(p);
    eager.raw += s.raw;
    eager.gzip += s.gzip;
    eager.brotli += s.brotli;
  }
  const entry = eagerFiles[0] ? { file: eagerFiles[0], ...byFile.get(eagerFiles[0]) } : null;
  const largest = [...byFile]
    .filter(([rel]) => rel.startsWith('assets/') && rel.endsWith('.js'))
    .sort((a, b) => b[1].raw - a[1].raw)
    .slice(0, 8)
    .map(([file, s]) => ({ file, ...s }));
  return { entry, eager, total, categories, largest };
}

const kb = (n) => `${(n / 1000).toFixed(1)} kB`;

export function formatStats(stats) {
  const lines = [];
  const row = (label, t) =>
    lines.push(
      `${label.padEnd(20)} ${String(t.files ?? '').padStart(5)}  ${kb(t.raw).padStart(11)}  ${kb(t.gzip).padStart(11)}  ${kb(t.brotli).padStart(11)}`,
    );
  lines.push(`${'category'.padEnd(20)} ${'files'.padStart(5)}  ${'raw'.padStart(11)}  ${'gzip'.padStart(11)}  ${'brotli'.padStart(11)}`);
  if (stats.entry) row(`entry ${path.basename(stats.entry.file)}`.slice(0, 20), { ...stats.entry, files: 1 });
  row('eager (entry+preload)', stats.eager);
  for (const [name, t] of Object.entries(stats.categories).sort()) row(name, t);
  row('TOTAL dist', stats.total);
  return lines.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const distDir = path.resolve(args.find((a) => !a.startsWith('--')) ?? 'dist');
  const stats = distStats(distDir);
  console.log(args.includes('--json') ? JSON.stringify(stats, null, 2) : formatStats(stats));
}
