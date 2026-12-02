import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkDistCache, immutablePattern } from './check-dist-cache.mjs';

const HTACCESS = fs.readFileSync(path.join(process.cwd(), 'public/.htaccess'), 'utf8');

describe('check-dist-cache', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function dist(files: string[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-cache-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, '.htaccess'), HTACCESS);
    for (const rel of files) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), 'x');
    }
    return dir;
  }

  it('reads the pattern from the real .htaccess', () => {
    const pattern = immutablePattern(HTACCESS);
    expect(pattern.test('main-My0YeMGK.js')).toBe(true);
    expect(pattern.test('utf16-boot.js')).toBe(false);
  });

  it('passes a build whose hashed assets are the only matches', () => {
    const result = checkDistCache(
      dist(['index.html', 'assets/main-My0YeMGK.js', 'assets/index-LO9_ZiCF.css', 'wasm/media_engine.js', 'ffmpeg-core/ffmpeg-core.wasm']),
    );
    expect(result.problems).toEqual([]);
    expect(result.immutable).toBe(2);
  });

  it('allows the opt-in UTF-16 switcher and its copies to stay unhashed', () => {
    expect(checkDistCache(dist(['assets/main-My0YeMGK.js', 'assets/utf16-boot.js', 'assets/main-My0YeMGK.1ijs'])).problems).toEqual([]);
  });

  it('fails an unhashed script in assets/', () => {
    const { problems } = checkDistCache(dist(['assets/main-My0YeMGK.js', 'assets/helper.js']));
    expect(problems).toEqual([expect.stringContaining('assets/helper.js')]);
  });

  it('fails a hash of the wrong length (Vite config change) instead of caching it by luck', () => {
    const { problems } = checkDistCache(dist(['assets/main-My0YeMGK.js', 'assets/late-ABCDEFGHIJ.js']));
    expect(problems).toEqual([expect.stringContaining('assets/late-ABCDEFGHIJ.js')]);
  });

  it('fails a hash-looking file outside assets/', () => {
    const { problems } = checkDistCache(dist(['assets/main-My0YeMGK.js', 'worklets/processor-12345678.js']));
    expect(problems).toEqual([expect.stringContaining('worklets/processor-12345678.js')]);
  });

  it('fails when nothing matches (stale pattern)', () => {
    expect(checkDistCache(dist(['index.html'])).problems).toEqual([expect.stringContaining('stale')]);
  });
});
