# Delivery: what the browser receives

`public/.htaccess` is copied to `dist/` and uploaded by `deploy.py`. It decides
three things no other test sees: whether the page is **cross-origin isolated**
(SharedArrayBuffer, multi-threaded FFmpeg), what a returning visitor's browser
may **reuse without asking**, and whether the big files are **compressed**. It is
also the only part of the app whose behaviour depends on a server we do not run,
so each rule below says what it fixes and how it is guarded.

The staging host is `https://test.1ink.us/clip-stacker/` (Apache). Its own
configuration adds headers and a directory index that the repository cannot see;
`scripts/check-htaccess-apache.mjs` models what it was observed to send.

## What was wrong, and the rule that fixes it

| Symptom on the host | Cause | Rule in `.htaccess` |
| --- | --- | --- |
| `crossOriginIsolated === false`, `SharedArrayBuffer` undefined, FFmpeg / multi-threaded paths silently off | The host sends `Cross-Origin-Opener-Policy` for every site, and `Header always set` writes a **different table** from plain `Header`, so the response carried the header twice. `same-origin, same-origin` is an invalid structured header, so browsers ignore it. | `Header unset` and `Header always unset` the policy, then `Header always set` it once. Same for COEP and the CSP. |
| Two `Cache-Control` headers on every response | `mod_expires` (host: 10 min HTML, 2 days everything else) adds its own `max-age` when `Cache-Control` was set with `always`. | Plain `Header set Cache-Control` (not `always`), `Header unset Expires`. mod_expires leaves a response that already has the header alone. |
| Unhashed entry files (`utf16-boot.js`, wasm glue, the worklet, the FFmpeg cores) cached for two days next to a new build | Host default expiry. A stale copy of one of these beside a new build is a crash, not a cosmetic bug. | `no-cache` (revalidate, 304 when unchanged) for `html`, `js`, `mjs`, `wasm`. Not `no-store`: that would also keep the page out of the back/forward cache. |
| Hashed assets cached only for the host default (2 days), not marked `immutable` | Same default. | `public, max-age=31536000, immutable` for `<name>-<8 chars>.(js|css)`. Declared after the `no-cache` rule so it wins for those files. |
| Fonts sent raw and no Brotli anywhere | The host runs DEFLATE for text and wasm only (not fonts), and its filter sits **ahead** of ours, so a client that accepts both still got gzip. | `AddOutputFilterByType` BROTLI then DEFLATE; `SetEnvIfNoCase Accept-Encoding "\bbr\b" no-gzip` inside the `mod_brotli` guard, so a host without Brotli never withholds compression. |
| `HEAD` of a compressed file fails in Chrome with `ERR_CONTENT_DECODING_FAILED` (curl over HTTP/2: `PROTOCOL_ERROR`); the FFmpeg core probe broke the live smoke | Over HTTP/2 the host's DEFLATE / Brotli filter still emits the encoder's header bytes as DATA on a bodiless `HEAD` reply. | `SetEnvIfNoCase Request_Method "^HEAD$" no-gzip no-brotli`: a `HEAD` is answered unencoded (same `Content-Type`, which is all the probe reads). The Apache rig asserts it. |
| `/` served an old UTF-16 document while `/index.html` was current | A stale file (an `index.html.utf16` copy or a type map) listed ahead of `index.html` in the host's `DirectoryIndex`. | `RewriteRule ^$ index.html [L]`. `DirectoryIndex` would be the obvious fix but belongs to another override class (below). |
| CSS decoded as mojibake when the page was UTF-16 | A linked stylesheet takes the encoding of the page that links it. | `AddCharset UTF-8 .css` |
| `GET /favicon.ico` 404 on every load | No icon declared. | `index.html` links `favicon.svg` (and the live smoke no longer tolerates a 404). |

Deploy side: `deploy.py` used to skip any file whose remote size matched, which
is wrong for the unhashed entry files (a rebuilt `utf16-boot.js` swaps a
fixed-width hash and keeps its size). It now size-skips only content-hashed
assets and the pinned third-party binaries (FFmpeg cores, fonts, demo media);
everything else is uploaded every time (`ALWAYS_UPLOAD_PATHS`,
`is_size_skippable`, covered by `test_deploy.py`).

## The one constraint: `FileInfo` directives only

Staging allows `AllowOverride FileInfo`. A directive from another class
(`DirectoryIndex`, `Options`, `ExpiresActive`, `ExpiresByType`) answers every
request in the directory with a 500. So the file uses only `Header`,
`<FilesMatch>`, `<Files>`, `mod_rewrite`, `AddCharset` and
`AddOutputFilterByType`, and every module-specific block is wrapped in
`<IfModule>` so a host without the module degrades instead of failing.
`src/utils/htaccess.test.ts` enforces the allow-list.

## Guards, from cheapest to most real

1. **Static** (`src/utils/htaccess.test.ts`, unit suite): the directive
   allow-list, every module-specific block inside its `<IfModule>`, each policy
   header unset in both tables before it is set, the sign-in document's
   exemption, `Cache-Control` never set with `always`, the hashed rule declared
   after the revalidate rule, and that no file in `public/` can be mistaken for a
   hashed asset. `src/utils/csp.test.ts` checks the CSP copy against
   `src/utils/csp.ts`.
2. **Build gate** (`scripts/check-dist-cache.mjs`, run by `npm run build`): the
   immutable pattern matches exactly the files Vite emitted under `assets/` and
   nothing else (a hashed-looking name outside `assets/` would be cached for a
   year). Its output ends the build log: `ok  cache rules: … hashed assets immutable …`.
3. **Real Apache** (`scripts/check-htaccess-apache.mjs`, CI job *Delivery rules*):
   starts `apache2` on a loopback port with a configuration that models the
   host (mod_expires defaults, its own COOP/CORP/CORS headers, DEFLATE for text
   and wasm, a decoy UTF-16 index ahead of `index.html`, `AllowOverride
   FileInfo` only) and requests the site as a browser would: exactly one COOP /
   COEP / CSP, `/` returns the new `index.html`, one `Cache-Control` per
   response with the intended value, Brotli and gzip negotiated, the sign-in
   page exempt from COEP. It skips with exit 0 where there is no Apache, and
   fails under `--require` (CI).
   ```bash
   node scripts/check-htaccess-apache.mjs
   ```
4. **Live smoke** (`e2e/live.spec.ts`, run by `deploy.yml` after a deploy): the
   published site in a real browser with zero console errors, failed requests or
   CSP violations. It also fails when `/` and `/index.html` differ.
   ```bash
   LIVE_URL=https://test.1ink.us/clip-stacker/ npm run e2e:live
   ```

## After a redeploy

```bash
curl -sI https://test.1ink.us/clip-stacker/ | grep -iE '^(cross-origin|cache-control|content-encoding|content-type)'
curl -s  https://test.1ink.us/clip-stacker/ | grep -o 'clip-stacker-commit" content="[^"]*'
```

Expect one `Cross-Origin-Opener-Policy: same-origin`, one
`Cross-Origin-Embedder-Policy: require-corp`, `Cache-Control: no-cache` on the
HTML, and the commit meta equal to the commit that was deployed. In the console
`crossOriginIsolated` must be `true`. A directory URL that serves an older commit
than `/index.html` is the stale-index problem: remove the extra index on the host
(`index.html.utf16`, a type map, MultiViews). `deploy.py` never deletes remote
files, so that clean-up is manual.

## Rollback

Rolling back a whole release (not just this file) is in `docs/release.md`.


Every directive is `FileInfo` class and wrapped in `<IfModule>` where it needs a
module, so a 500 is not expected. If the host does answer with one, bisect by
removing blocks one at a time and re-uploading: the `<IfModule mod_rewrite.c>`
block first (it is the only rule that changes which file answers a URL), then
the compression block. The previous file (`git show 357542a^:public/.htaccess`)
is the last one known to load on that host; restoring it also restores the
duplicate `Cross-Origin-Opener-Policy`, so `crossOriginIsolated` goes back to
`false`.

## What could not be verified from here

- The host's real `AllowOverride` and `Options`. The Apache rig assumes
  `FileInfo` only, the strictest setting consistent with what was observed.
- The new CI job's `apt-get install apache2` and `unittest` steps (the script
  itself passes locally against Debian's Apache 2.4).
- Brotli on the real host: `mod_brotli` may not be loaded there; the guards make
  that a no-op rather than a failure.
