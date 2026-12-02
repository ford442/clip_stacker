import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `public/.htaccess` is the one file that decides cross-origin isolation, the
 * CSP and what a returning user's browser may reuse, and Apache only tells you
 * it is wrong at request time. Everything here is static: the parts that need a
 * real Apache (header duplication against the host's own config, compression
 * order) are in scripts/check-htaccess-apache.mjs.
 */

const ROOT = process.cwd();
const HTACCESS = readFileSync(join(ROOT, 'public/.htaccess'), 'utf8');

interface Line {
  /** Open section names, outermost first, e.g. ['IfModule mod_headers.c', 'Files drive-auth.html']. */
  scope: string[];
  name: string;
  args: string;
}

/** Directives and section markers with the sections that enclose them. */
function parse(text: string): Line[] {
  const out: Line[] = [];
  const stack: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const close = /^<\/(\w+)>$/.exec(line);
    if (close) {
      stack.pop();
      continue;
    }
    const open = /^<(\w+)\s+(.*)>$/.exec(line);
    if (open) {
      out.push({ scope: [...stack], name: `<${open[1]}>`, args: open[2]!.replace(/^"|"$/g, '') });
      stack.push(`${open[1]} ${open[2]!.replace(/^"|"$/g, '')}`);
      continue;
    }
    const [name = '', ...rest] = line.split(/\s+/);
    out.push({ scope: [...stack], name, args: rest.join(' ') });
  }
  return out;
}

const LINES = parse(HTACCESS);
const directives = LINES.filter((l) => !l.name.startsWith('<'));

describe('public/.htaccess: what the host lets us use', () => {
  // The staging host is known to honour `Header` and `AddCharset`
  // (AllowOverride FileInfo). A directive from another class (DirectoryIndex,
  // Options, ExpiresActive/ExpiresByType) answers EVERY request in the
  // directory with a 500 where that class is not allowed. A local Apache
  // reproduced it: `DirectoryIndex not allowed here`.
  const FILE_INFO = new Set([
    'Header',
    'RewriteEngine',
    'RewriteRule',
    'AddCharset',
    'AddOutputFilterByType',
    'SetEnvIfNoCase',
  ]);

  it('uses only FileInfo-class directives', () => {
    const outsideClass = directives.filter((d) => !FILE_INFO.has(d.name)).map((d) => d.name);
    expect(outsideClass).toEqual([]);
  });

  it('guards every module-specific directive with its <IfModule>', () => {
    const needs: Record<string, string> = {
      Header: 'IfModule mod_headers.c',
      RewriteEngine: 'IfModule mod_rewrite.c',
      RewriteRule: 'IfModule mod_rewrite.c',
      AddOutputFilterByType: 'IfModule mod_filter.c',
      SetEnvIfNoCase: 'IfModule mod_setenvif.c',
    };
    for (const d of directives) {
      const guard = needs[d.name];
      if (guard) expect(d.scope, `${d.name} ${d.args}`).toContain(guard);
    }
    for (const d of directives.filter((l) => l.name === 'AddOutputFilterByType')) {
      const filter = d.args.split(/\s+/)[0]!;
      const module = filter === 'BROTLI_COMPRESS' ? 'mod_brotli.c' : 'mod_deflate.c';
      expect(d.scope, `${filter} needs ${module}`).toContain(`IfModule ${module}`);
    }
  });

  it('only withholds gzip from Brotli clients where Brotli exists', () => {
    const noGzip = directives.find((d) => d.name === 'SetEnvIfNoCase');
    expect(noGzip?.args).toContain('no-gzip');
    expect(noGzip?.scope).toContain('IfModule mod_brotli.c');
  });

  it('never compresses a HEAD response (HTTP/2 DATA on a bodiless reply)', () => {
    const head = directives.find(
      (d) => d.name === 'SetEnvIfNoCase' && d.args.startsWith('Request_Method'),
    );
    expect(head?.args).toBe('Request_Method "^HEAD$" no-gzip no-brotli');
    expect(head?.scope).toContain('IfModule mod_setenvif.c');
    expect(head?.scope).not.toContain('IfModule mod_brotli.c');
  });

  it('maps the bare directory to index.html', () => {
    const rule = directives.find((d) => d.name === 'RewriteRule');
    expect(rule?.args).toBe('^$ index.html [L]');
  });
});

describe('public/.htaccess: headers are sent once', () => {
  // The host adds its own COOP to every site, and `Header always` writes a
  // different table from `Header`, so a lone `always set` produced two COOP
  // headers on staging. "same-origin, same-origin" is not a valid value:
  // browsers ignore it and crossOriginIsolated was false.
  const ONCE = ['Cross-Origin-Opener-Policy', 'Cross-Origin-Embedder-Policy', 'Content-Security-Policy'];

  it.each(ONCE)('%s: clears both header tables, then sets it exactly once', (name) => {
    const top = directives.filter(
      (d) => d.name === 'Header' && d.args.includes(name) && !d.scope.some((s) => s.startsWith('Files ')),
    );
    // Compare the verb and header name; the value (a long CSP) is csp.test.ts's.
    expect(top.map((d) => d.args.replace(/\s+".*$/, ''))).toEqual([
      `unset ${name}`,
      `always unset ${name}`,
      `always set ${name}`,
    ]);
  });

  it('the sign-in document drops COEP and swaps COOP the same way', () => {
    const scoped = directives.filter((d) => d.name === 'Header' && d.scope.includes('Files drive-auth.html'));
    expect(scoped.map((d) => d.args)).toEqual([
      'unset Cross-Origin-Opener-Policy',
      'always unset Cross-Origin-Opener-Policy',
      'always set Cross-Origin-Opener-Policy "unsafe-none"',
      'unset Cross-Origin-Embedder-Policy',
      'always unset Cross-Origin-Embedder-Policy',
    ]);
  });
});

describe('public/.htaccess: cache policy', () => {
  const sections = LINES.filter((l) => l.name === '<FilesMatch>');
  // `(?!)` never matches, so a missing section fails the policy assertions
  // below instead of throwing while the suite is being collected.
  const revalidate = new RegExp(sections[0]?.args ?? '(?!)');
  const immutable = new RegExp(sections[1]?.args ?? '(?!)');

  /** What a response for this file name gets: the later matching section wins. */
  function policy(file: string): 'immutable' | 'revalidate' | 'host default' {
    if (immutable.test(file)) return 'immutable';
    if (revalidate.test(file)) return 'revalidate';
    return 'host default';
  }

  it('never uses `Header always` for Cache-Control (mod_expires would add a second one)', () => {
    const cache = directives.filter((d) => d.name === 'Header' && /Cache-Control|Expires/.test(d.args));
    expect(cache.length).toBeGreaterThan(0);
    for (const d of cache) expect(d.args, d.args).not.toMatch(/^always\b/);
  });

  it('revalidates before the hashed rule and overrides it after', () => {
    expect(sections).toHaveLength(2);
    const cc = (i: number) =>
      directives.find(
        (d) => d.name === 'Header' && d.args.startsWith('set Cache-Control') && d.scope.includes(`FilesMatch ${sections[i]?.args}`),
      )?.args;
    expect(cc(0)).toBe('set Cache-Control "no-cache"');
    expect(cc(1)).toBe('set Cache-Control "public, max-age=31536000, immutable"');
  });

  it.each([
    // Vite output (real names from a build).
    ['main-My0YeMGK.js', 'immutable'],
    ['fxGraph-70-1o78h.js', 'immutable'],
    ['index-LO9_ZiCF.css', 'immutable'],
    ['main-CPywTXuu.css', 'immutable'],
    // Entries and anything served from a stable URL must revalidate.
    ['index.html', 'revalidate'],
    ['drive-auth.html', 'revalidate'],
    ['utf16-boot.js', 'revalidate'],
    ['media_engine.js', 'revalidate'],
    ['media_engine.wasm', 'revalidate'],
    ['media_engine_fx.wasm', 'revalidate'],
    ['video_stabilize.wasm', 'revalidate'],
    ['audio_analysis.js', 'revalidate'],
    ['audio-fx-processor.js', 'revalidate'],
    ['ffmpeg-core.js', 'revalidate'],
    ['ffmpeg-core.wasm', 'revalidate'],
    ['ffmpeg-core.worker.js', 'revalidate'],
    // Pinned binaries keep the host default (compressed, 2 days).
    ['Roboto-Regular.ttf', 'host default'],
    ['DejaVuSansMono.ttf', 'host default'],
    ['demo-clip-a.mp4', 'host default'],
  ] as const)('%s → %s', (file, expected) => {
    expect(policy(file)).toBe(expected);
  });

  it('no file in public/ can be mistaken for a content-hashed asset', () => {
    // A future `foo-12345678.js` dropped into public/ would be cached for a year
    // under a URL that never changes. scripts/check-dist-cache.mjs repeats this
    // against the real dist/ on every build.
    const hashedLooking: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) walk(abs);
        else if (immutable.test(name)) hashedLooking.push(relative(join(ROOT, 'public'), abs));
      }
    };
    walk(join(ROOT, 'public'));
    expect(hashedLooking).toEqual([]);
  });
});
