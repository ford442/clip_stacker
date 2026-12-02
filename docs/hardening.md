# Performance and edge-case hardening

Numbers and behaviour for release step 4/5. Every figure here was measured on the
build in `dist/` of the commit under test, in a sandbox with **no GPU**
(Chromium 1243, WebGPU on SwiftShader) unless it says otherwise. The baseline is
the issue-1 commit `7c60216`, built and measured the same way on the same
machine, so the *difference* is meaningful even where the absolute value is not.
What this environment cannot measure is listed at the end rather than guessed.

## 1. Bundle and assets

`node scripts/dist-stats.mjs dist` (gzip / brotli are what an Apache with
`mod_deflate` / `mod_brotli` sends; the module entry is what `index.html` loads,
*eager* adds every `modulepreload`):

| | issue-1 baseline | this change | Δ |
| --- | ---: | ---: | ---: |
| Entry chunk, raw | 593.5 kB | 594.7 kB | +1.2 kB |
| Entry chunk, gzip / brotli | 182.5 / 163.5 kB | 183.0 / 163.9 kB | +0.5 / +0.4 kB |
| Eager (entry + preloads), raw | 877.5 kB | 880.0 kB | +2.5 kB |
| Eager, gzip / brotli | 288.0 / 264.2 kB | 289.1 / 265.2 kB | +1.1 / +1.0 kB |
| App JS, raw (files) | 2399.0 kB (93) | 2404.8 kB (98) | +5.8 kB (+5 lazy chunks) |
| CSS, raw | 80.7 kB | 81.1 kB | +0.4 kB |
| WASM (4 modules) gzip | 97.6 kB | 97.6 kB | 0 |
| FFmpeg cores gzip | 20 634.6 kB | 20 634.6 kB | 0 |
| Total `dist/` gzip / brotli | 23 036.7 / 18 970.4 kB | 23 044.3 / 18 977.6 kB | +7.6 / +7.2 kB |

The entry is **5.3 kB under its 600 kB budget** (`scripts/check-bundle-size.mjs`,
part of `npm run build`). The entry's growth is the oversized-media refusal and
the whole-file limit (the render-refusal path runs in the entry); the debug-report
additions, the storage estimate and the decoder fallback log are separate lazy
chunks (`debugReport-*`, `storageEstimate-*`, `decoderFallbackLog-*`). The
favicon is an asset, not script.

Delivery of those assets (`public/.htaccess`, `docs/delivery.md`): hashed assets
under `assets/` are `public, max-age=31536000, immutable`; `index.html`,
`drive-auth.html`, `utf16-boot.js`, `wasm/`, the AudioWorklet and the FFmpeg cores
are `no-cache` (revalidate); `.wasm`, text and fonts are compressed (Brotli first,
then gzip). `npm run build` ends with `ok  cache rules: 100 hashed assets
immutable, 25 other files revalidate or keep the host default`.

### Lighthouse (desktop preset), local `vite preview`

Median of 3 runs each, performance category, same server and browser for both:

| | issue-1 baseline | this change |
| --- | ---: | ---: |
| Performance score | 95 | 96 |
| FCP | 1.04 s | 1.01 s |
| LCP | 1.22 s | 1.21 s |
| Total blocking time | 0 ms | 0 ms |
| CLS | 0.001 | 0.001 |
| Requests / transfer | 43 / 864 kB | 44 / 868 kB |

This is the app served locally, not the staging host: it says nothing about
network or TLS, only that the JavaScript did not get worse. The extra request is
`favicon.svg` (previously a 404 on `/favicon.ico`). **Re-run against staging**
after the deploy for the number the issue asks for:

```bash
npx lighthouse https://test.1ink.us/clip-stacker/ --preset=desktop --only-categories=performance
```

## 2. Scrubbing on the decoder path

Drag the timeline ruler back and forth for 10 s with a `longtask` observer
(76 distinct playhead positions; the preview served 660 frame requests, 495 from
its RAM cache and 165 rendered):

- Long tasks over 50 ms on the main thread: **0**.
- `previewMetrics`: `elementSourcedLayers` **0** at every sample,
  `decoderSourcedLayers` 1, `droppedFrames` 0.

(`decoderCount` stayed 0 in this run, so the live cursor count is not asserted
here; the cap of 8 is `DecoderCursorPool`'s and is covered by
`decoderCursorPool.test.ts`.)

## 3. Memory

Reduced here to what a CPU-only run can show. Script: scrub 1.5 s then run the
real Render action (640x360, two demo clips), 20 times, forcing GC before every
sample; live blob URLs and `Worker` instances are counted by wrapping
`URL.createObjectURL` / `revokeObjectURL` / `Worker`:

| | start | cycle 1 | cycle 10 | cycle 20 |
| --- | ---: | ---: | ---: | ---: |
| JS heap after GC | 8.6 MB | 10.8 MB | 11.9 MB | 12.0 MB |
| Live blob URLs | 2 | 3 | 3 | 3 |
| Workers | 2 | 2 | 2 | 2 |
| Render output | | 339 829 B | 339 829 B | 339 829 B |

The heap rises for the first ten cycles (caches filling, JIT) and is flat from
cycle 11 to 20; URLs and workers never move; the output is identical every time;
no console or page errors.

Playback soak (same two-clip project, looping real-time playback through the
preview for 10 minutes, GC and counters sampled every 30 s):

| | start | 5 min | 9.5 min |
| --- | ---: | ---: | ---: |
| JS heap after GC | 9.1 MB | 9.1 MB | 9.2 MB |
| Live blob URLs / Workers | 2 / 2 | 2 / 2 | 2 / 2 |
| `droppedFrames` / `elementSourcedLayers` | 0 / 0 | 0 / 0 | 0 / 0 |
| Long tasks over 50 ms (cumulative) | 1 | 1 | 1 |

The one long task is the initial page load and project build, before playback
started. Heap range over the run: 9.1–9.5 MB; no console or page errors.
(`playedFrames` is per play run, so it resets at each loop restart.)

## 4. Frame rate and the RAM preview

- `e2e/renderCache.spec.ts` *RAM preview: Render In→Out makes an NLM denoise +
  bloom stack play without dropped frames* **passes** here (and on the baseline):
  a range rendered into the RAM cache plays with `droppedFrames === 0`.
- Frame time is a GPU measurement, and SwiftShader is a CPU rasteriser: its
  frame times say nothing about a real GPU, so **"≥ 30 fps at 1080p" is not
  claimed**. Measure it on real hardware with the GPU profiler:
  open the app with `?gpu_profile`, load a 1080p multi-layer project, play, and
  read `previewMetrics.snapshot()` (`avgFrameMs`, `droppedFrames`, `tickGaps`,
  `gpuPassMs`) from Copy Debug or the overlay under the Effects Stack.

## 5. Edge cases

Each row is either pinned by a test or says it was checked by hand. "Never
crashes" is the rule: the failure is a message, a fallback or a refusal.

| Scenario | What happens | Pinned by |
| --- | --- | --- |
| **Source over 2 GiB** | Imports, previews and renders its picture (video streams). An audible render is refused in ~25 ms naming the clip, the size and the fix; a muted lane, volume 0, a still or a no-audio source renders. FFmpeg paths throw `FileTooLargeError` before reading. A project save that cannot embed it says so. | `wholeFileLimit.test.ts`, `inputFile.test.ts` (also: only `inputFile.ts` may call `fetchFile`), `oversizedMedia.test.ts`, `decodeAudio.test.ts`, `project.serializeProjectWithMedia.test.ts`, `e2e/edgeCases.spec.ts` (2.5 GiB sparse file) |
| **Silent / muted clip in the FFmpeg audio mux** | Becomes `anullsrc` of its duration; its file never enters the 32-bit VFS. (This also fixed lane mute being ignored by the mux.) | `muxAudioGraph.test.ts` |
| **Unsupported codec / container** | The layer is marked undecodable and falls back to the `<video>` element for the session; the reason is logged once and listed under *Decoder fallbacks* in Copy Debug. No WebCodecs encoder for the settings → FFmpeg (`NoSupportedEncoderError`). | `decoderCursorPool.test.ts`, `decoderFallbackLog.test.ts`, `debugReport.test.ts`, `encoderPath.test.ts` |
| **Zero-length, garbage, text or header-only file** | Import reports "No media files could be imported", 0 clips, no crash screen; demo clips load afterwards. | `e2e/edgeCases.spec.ts` |
| **Offline media** (file missing on load) | Loads as an offline clip with a slate, keeps its id and settings, plays no audio; Render refuses while it is audible. | `offlineClips.test.ts`, `e2e/interchange.spec.ts` |
| **Browser storage full** | `safeSet` reports `quota`, never throws. Autosave retries without embedded media; if even that does not fit it keeps the editor intact, does not mark the state saved, and writes on the next edit once there is room. Copy Debug shows origin usage / quota. | `useAutoSave.test.tsx` (mutation-checked), `storageKeys.test.ts`, `storageEstimate.test.ts` |
| **Render cache over budget / disk full** | LRU eviction down to the budget (pinned entries kept); a segment bigger than the budget is never stored; a refused write evicts and retries once, then is a miss. A failing cache write never fails the export. | `renderCache.test.ts`, `segmentedExport.test.ts` |
| **WebGPU device loss** | Recreated after 250 ms → 500 ms → 1 s → 2 s → 4 s; gives up after 5 attempts with "WebGPU device lost repeatedly…"; a device that lived ≥ 30 s resets the count. The worker forwards loss / recovery to main and Copy Debug. | `gpuDevice.test.ts`, `previewWorkerRuntime.device.test.ts` |
| **Worker crash** | Pending calls reject with `WorkerCrashedError`; by default the client ends and the caller falls back in-realm (export premix, time stretch, analysis); `restart: 'on-crash'` clients respawn. A worker that dies mid-export fails the stream and export falls back. Copy Debug lists recent crashes. | `workerRpc.test.ts`, `audioRenderClient.test.ts`, `debugReport.test.ts` |
| **Tab backgrounded mid-render** | Timers are throttled to ~1 Hz, but the encode loop waits on the codec's dequeue events, not a timer, so backpressure keeps its pace; a stalled codec rejects instead of hanging. Copy Debug records page visibility. A real hidden-tab render was **not** run here. | `codecQueue.test.ts` (throttled-timer cases) |
| **Network loss during an FFmpeg core fetch** | Self-hosted core first, then each CDN as a js+wasm pair; with none complete the last error is shown with **Retry FFmpeg load** (`ffmpegFailed`). | `coreSources.test.ts`, `ffmpegWorkerHandler.test.ts` |
| **Network loss during RIFE (Hugging Face)** | Transient downloads retry; a rejected upload, an error event or an empty file reference fails with a message and no unhandled promise. | `huggingface.test.ts`, `morphTransition.test.ts` |
| **Network loss during Drive import** | A failed GIS / Picker load is forgotten so the next click retries; a closed popup is not an error. The token is never stored. | `googleDrive.test.ts`, `driveAuth.test.ts` |
| **A lazy panel fails to load** | Only that panel shows a reload prompt; the app stays up. Every `lazyNamed` panel must sit inside a `LazyBoundary` (checked against the source). | `LazyBoundary.test.tsx`, `lazyPanels.test.ts` (mutation-checked) |
| **Render crash in the tree** | `RootErrorBoundary`: Reload, recover from autosave, Copy Debug, Try again. Copy Debug works from the boundary (storage quota included). | `RootErrorBoundary.test.tsx`, `e2e/smoke.spec.ts` |

### Copy Debug captures

Environment (browser, GPU, `crossOriginIsolated`, **online, page visibility, JS
heap**), status, render plan and encoder path, render cache, **browser storage
usage / quota / persistence**, export settings, clips, the last FFmpeg command,
`filter_complex` and logs, GPU / WebGPU errors, worker crashes (labelled) and
**decoder → `<video>` fallbacks**.

## What was not verified here

- **GPU numbers**: 1080p frame rate, GPU memory plateau and Lighthouse on the
  staging host need real hardware / the deployed site.
- **GPU e2e on this sandbox's Chromium**: `goldens cut`, and three tests in
  `e2e/renderCache.spec.ts` (smart render copy, title-edit re-encode, cache
  survives reload) fail here with the *same* values on the issue-1 commit, so they
  are the environment (SwiftShader on Chromium 1243, where the repo pins 1248),
  not this change. CI's browser must confirm them.
- A real **hidden-tab render**, the new CI **Delivery rules** job's `apt-get` step,
  and the real host's `AllowOverride` (see `docs/delivery.md`).
- `?no_render_cache` (the legacy per-clip GPU export) draws black under
  SwiftShader even for the unmodified demo clips; it needs a real-GPU check.
