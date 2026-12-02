#!/usr/bin/env node
/**
 * Post-build: tie the immutable-cache rule in `dist/.htaccess` to what Vite
 * actually emitted.
 *
 * `.htaccess` caches files named `<name>-<8 char hash>.(js|css)` for a year.
 * That is only safe when the name changes with the content, so this fails the
 * build when
 *   - a script or stylesheet in `assets/` does not match (it would be served
 *     with the host's default caching, and an unhashed one is a stale-entry
 *     risk), or
 *   - a file outside `assets/` matches (a year-long cache on a URL that never
 *     changes).
 * `assets/utf16-boot.js` (the opt-in UTF-16 switcher) is the one deliberate
 * unhashed script and `.1ijs` its opt-in copies; both revalidate.
 *
 * Runs before utf16-dual-encode.mjs, which adds those files.
 *
 * Usage (after vite build):
 *   node scripts/check-dist-cache.mjs [distDir]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Unhashed scripts that are meant to live in assets/ and revalidate. */
export const UNHASHED_ASSETS = new Set(['utf16-boot.js']);

/** The `<FilesMatch>` pattern that gets `immutable`, from an .htaccess text. */
export function immutablePattern(htaccess) {
  for (const m of htaccess.matchAll(/<FilesMatch\s+"([^"]+)">([\s\S]*?)<\/FilesMatch>/g)) {
    if (/immutable/.test(m[2])) return new RegExp(m[1]);
  }
  throw new Error('no <FilesMatch> with an immutable Cache-Control in .htaccess');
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

export function checkDistCache(distDir) {
  const pattern = immutablePattern(fs.readFileSync(path.join(distDir, '.htaccess'), 'utf8'));
  const problems = [];
  let immutable = 0;
  let other = 0;
  for (const rel of listFiles(distDir)) {
    const name = path.posix.basename(rel);
    const inAssets = rel.startsWith('assets/');
    const matches = pattern.test(name);
    if (matches && !inAssets) {
      problems.push(`${rel}: matches the immutable pattern but is not Vite output (cached for a year at a fixed URL)`);
    } else if (!matches && inAssets && /\.(js|css)$/.test(name) && !UNHASHED_ASSETS.has(name)) {
      problems.push(`${rel}: in assets/ but does not match the immutable pattern (unhashed, or a different hash length)`);
    }
    if (matches && inAssets) immutable += 1;
    else other += 1;
  }
  if (immutable === 0) problems.push('no hashed asset matched: the immutable pattern is stale');
  return { immutable, other, problems };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const distDir = path.resolve(process.argv[2] ?? 'dist');
  const { immutable, other, problems } = checkDistCache(distDir);
  if (problems.length) {
    for (const p of problems) console.error(`FAIL  ${p}`);
    console.error('dist/.htaccess cache rules do not match the build output.');
    process.exit(1);
  }
  console.log(`ok  cache rules: ${immutable} hashed assets immutable, ${other} other files revalidate or keep the host default`);
}
