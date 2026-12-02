import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const INDEX_HTML = readFileSync(join(ROOT, 'index.html'), 'utf8');

describe('index.html', () => {
  it('declares an icon that ships, so no load requests /favicon.ico (a 404 in every console)', () => {
    const icon = /<link[^>]*rel="icon"[^>]*href="([^"]+)"/.exec(INDEX_HTML);
    expect(icon, 'index.html needs <link rel="icon">').not.toBeNull();
    const href = icon![1]!;
    expect(href).not.toMatch(/^(\/|https?:)/); // relative: the app deploys under a sub-path
    expect(existsSync(join(ROOT, 'public', href))).toBe(true);
  });
});
