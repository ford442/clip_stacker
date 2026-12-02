#!/usr/bin/env node
/**
 * Runs `public/.htaccess` through a real Apache and checks what a browser would
 * see. The static checks in src/utils/htaccess.test.ts cannot catch the bugs
 * this one exists for: they only show up when the host's own configuration is
 * in play (a duplicate Cross-Origin-Opener-Policy that silently turned
 * cross-origin isolation off, a second Cache-Control from mod_expires, a stale
 * UTF-16 index winning the directory URL).
 *
 * The host is modelled on what test.1ink.us was observed to send: mod_expires
 * (10 min HTML / 2 day default), its own COOP / CORP / CORS headers, gzip for
 * text and wasm but not fonts, a stale UTF-16 index listed ahead of index.html,
 * and `AllowOverride FileInfo` only, so a directive from another override
 * class fails here with a 500 instead of on the real site.
 *
 * Needs a Debian-style apache2 (`/usr/sbin/apache2`, modules in
 * /usr/lib/apache2/modules). Skips with exit 0 when there is none, unless
 * `--require` (CI passes it).
 *
 *   node scripts/check-htaccess-apache.mjs [--require]
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULES = ['mpm_event', 'authz_core', 'mime', 'dir', 'alias', 'headers', 'expires', 'deflate', 'brotli', 'filter', 'rewrite', 'setenvif'];

function findApache() {
  for (const candidate of ['/usr/sbin/apache2', '/usr/local/sbin/apache2']) {
    if (fs.existsSync(candidate) && MODULES.every((m) => fs.existsSync(`/usr/lib/apache2/modules/mod_${m}.so`))) return candidate;
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

/** A small site laid out like dist/, plus the decoy index the host lists first. */
function writeSite(root) {
  const site = path.join(root, 'www', 'clip-stacker');
  const put = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(site, rel)), { recursive: true });
    fs.writeFileSync(path.join(site, rel), content);
  };
  const text = (n) => `/* ${'compressible '.repeat(n)} */\n`;
  put('.htaccess', fs.readFileSync(path.join(REPO, 'public/.htaccess')));
  put('index.html', `<!doctype html><meta charset="UTF-8"><title>current build</title>${text(300)}`);
  put('drive-auth.html', '<!doctype html><title>sign in</title>');
  put('assets/main-AbCd1234.js', text(4000));
  put('assets/main-EfGh5678.css', text(2000));
  put('assets/utf16-boot.js', text(100));
  put('wasm/media_engine.js', text(500));
  put('wasm/media_engine.wasm', Buffer.alloc(60_000, 7));
  put('fonts/Roboto-Regular.ttf', Buffer.alloc(80_000, 3));
  put('demo/demo-clip-a.mp4', Buffer.alloc(10_000, 1));
  // What the live host served at /: a UTF-16 document from an old build.
  put('index.utf16.html', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<!doctype html><title>STALE</title>', 'utf16le')]));
}

function writeConfig(root, port) {
  // Apache only drops privileges when started as root (a container); as a
  // normal user (CI) it ignores these.
  const identity = process.getuid?.() === 0 ? 'User www-data\nGroup www-data\n' : '';
  const mods = MODULES.map((m) => `LoadModule ${m}_module /usr/lib/apache2/modules/mod_${m}.so`).join('\n');
  const conf = path.join(root, 'apache2.conf');
  fs.writeFileSync(
    conf,
    `${identity}ServerName localhost
Listen 127.0.0.1:${port}
PidFile ${root}/apache.pid
Mutex file:${root}
DefaultRuntimeDir ${root}
ErrorLog ${root}/error.log
LogLevel warn
${mods}
TypesConfig /etc/mime.types
AddType application/wasm .wasm
DocumentRoot ${root}/www
<Directory />
  AllowOverride None
  Require all denied
</Directory>
<Directory ${root}/www>
  Options Indexes FollowSymLinks
  AllowOverride FileInfo
  Require all granted
  DirectoryIndex index.utf16.html index.html
</Directory>
# --- the host's own configuration, as observed on test.1ink.us ---
ExpiresActive On
ExpiresDefault "access plus 2 days"
ExpiresByType text/html "access plus 10 minutes"
AddOutputFilterByType DEFLATE text/html text/css application/javascript application/x-javascript text/javascript application/wasm application/json
AddCharset utf-16 .utf16
Header set Cross-Origin-Opener-Policy "same-origin"
Header set Access-Control-Allow-Origin "*"
Header set Cross-Origin-Resource-Policy "cross-origin"
`,
  );
  return conf;
}

function request(port, urlPath, acceptEncoding = 'identity', method = 'GET') {
  return new Promise((resolve, reject) => {
    http
      .request({ method, host: '127.0.0.1', port, path: `/clip-stacker${urlPath}`, headers: { 'Accept-Encoding': acceptEncoding } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const encoding = res.headers['content-encoding'] ?? 'identity';
          const body = method === 'HEAD' ? raw : encoding === 'br' ? zlib.brotliDecompressSync(raw) : encoding === 'gzip' ? zlib.gunzipSync(raw) : raw;
          // rawHeaders keeps duplicates, which a header map would hide.
          const all = (name) => res.rawHeaders.flatMap((h, i) => (i % 2 === 0 && h.toLowerCase() === name ? [res.rawHeaders[i + 1]] : []));
          resolve({ status: res.statusCode, encoding, wire: raw.length, body, all, header: (n) => all(n.toLowerCase())[0] });
        });
      })
      .on('error', reject)
      .end();
  });
}

async function waitForServer(port) {
  for (let i = 0; i < 50; i++) {
    try {
      await request(port, '/index.html');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('apache did not start');
}

export async function run(apache) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'htaccess-apache-'));
  const port = await freePort();
  // mkdtemp is 0700; a root-started Apache serves as www-data and must reach the files.
  fs.chmodSync(root, 0o755);
  writeSite(root);
  const conf = writeConfig(root, port);
  const syntax = spawnSync(apache, ['-f', conf, '-t'], { encoding: 'utf8' });
  if (syntax.status !== 0) throw new Error(`apache config: ${syntax.stderr}`);
  const server = spawn(apache, ['-f', conf, '-X'], { stdio: 'ignore' });
  const failures = [];
  const check = (ok, what) => {
    if (!ok) failures.push(what);
  };
  try {
    await waitForServer(port);
    const get = (p, ae) => request(port, p, ae);

    // A 500 anywhere means a directive outside the FileInfo class.
    const index = await get('/index.html');
    check(index.status === 200, `/index.html answered ${index.status} (a directive the host may not allow?)`);

    // The bare directory serves index.html, not the host's stale UTF-16 index.
    const dir = await get('/');
    check(dir.status === 200 && dir.body.equals(index.body), '/ does not serve index.html (stale directory index)');
    check(!/utf-?16/i.test(dir.header('content-type') ?? ''), `/ is served as ${dir.header('content-type')}`);
    check(dir.header('cache-control') === 'no-cache', `/ cache-control: ${dir.all('cache-control')}`);

    // Every isolation / CSP header exactly once, on documents, assets and errors.
    for (const p of ['/', '/index.html', '/assets/main-AbCd1234.js', '/wasm/media_engine.wasm', '/missing.js']) {
      const r = await get(p);
      for (const h of ['cross-origin-opener-policy', 'cross-origin-embedder-policy', 'content-security-policy']) {
        check(r.all(h).length === 1, `${p}: ${h} sent ${r.all(h).length}x (${r.all(h).join(' | ').slice(0, 60)})`);
      }
      check(r.header('cross-origin-opener-policy') === 'same-origin', `${p}: COOP ${r.header('cross-origin-opener-policy')}`);
    }
    const auth = await get('/drive-auth.html');
    check(auth.all('cross-origin-opener-policy').join() === 'unsafe-none', `drive-auth COOP: ${auth.all('cross-origin-opener-policy')}`);
    check(auth.all('cross-origin-embedder-policy').length === 0, 'drive-auth must not send COEP');

    // Cache policy: one Cache-Control, no Expires to contradict it.
    const policy = {
      '/index.html': 'no-cache',
      '/drive-auth.html': 'no-cache',
      '/assets/utf16-boot.js': 'no-cache',
      '/wasm/media_engine.js': 'no-cache',
      '/wasm/media_engine.wasm': 'no-cache',
      '/assets/main-AbCd1234.js': 'public, max-age=31536000, immutable',
      '/assets/main-EfGh5678.css': 'public, max-age=31536000, immutable',
    };
    for (const [p, expected] of Object.entries(policy)) {
      const r = await get(p);
      check(r.all('cache-control').join(' | ') === expected, `${p}: cache-control ${r.all('cache-control').join(' | ')} (want ${expected})`);
      check(r.all('expires').length === 0, `${p}: Expires still sent`);
    }
    const font = await get('/fonts/Roboto-Regular.ttf');
    check(font.all('cache-control').length === 1, `font: ${font.all('cache-control').length} cache-control headers`);

    // Compression: Brotli for clients that take it, gzip otherwise, bytes intact,
    // fonts included, and never encoded twice.
    for (const p of ['/assets/main-AbCd1234.js', '/assets/main-EfGh5678.css', '/wasm/media_engine.wasm', '/fonts/Roboto-Regular.ttf', '/index.html']) {
      const plain = await get(p, 'identity');
      for (const [ae, want] of [['br, gzip', 'br'], ['gzip', 'gzip']]) {
        const r = await get(p, ae);
        check(r.encoding === want, `${p} with "${ae}": served ${r.encoding}, want ${want}`);
        check(r.body.equals(plain.body), `${p} with "${ae}": decoded bytes differ`);
        if (p !== '/index.html') check(r.wire < plain.wire / 2, `${p} with "${ae}": ${r.wire} of ${plain.wire} bytes`);
      }
    }
    // A HEAD is never compressed: over HTTP/2 the host's DEFLATE sends a gzip
    // header as DATA on the bodiless reply and Chrome fails the request
    // (ERR_CONTENT_DECODING_FAILED on the FFmpeg core probe).
    for (const p of ['/assets/main-AbCd1234.js', '/wasm/media_engine.wasm']) {
      const head = await request(port, p, 'gzip, deflate, br, zstd', 'HEAD');
      check(head.status === 200 && head.encoding === 'identity', `HEAD ${p}: ${head.status} ${head.encoding} (must not be encoded)`);
    }
    const media = await get('/demo/demo-clip-a.mp4', 'br, gzip');
    check(media.status === 200 && media.encoding === 'identity', `video: ${media.status} ${media.encoding} (not worth compressing)`);
  } finally {
    server.kill('SIGTERM');
    fs.rmSync(root, { recursive: true, force: true });
  }
  return failures;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const apache = findApache();
  if (!apache) {
    const message = 'apache2 with the modules this check needs was not found';
    if (process.argv.includes('--require')) {
      console.error(`FAIL  ${message}`);
      process.exit(1);
    }
    console.log(`skip  ${message}; install apache2 to run it`);
    process.exit(0);
  }
  const failures = await run(apache);
  if (failures.length) {
    for (const f of failures) console.error(`FAIL  ${f}`);
    process.exit(1);
  }
  console.log('ok  public/.htaccess behaves on Apache: one COOP/COEP/CSP, directory serves index.html, cache + compression rules hold');
}
