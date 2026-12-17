# Repository Guidelines

## Project Structure & Module Organization

This is a React 18 + TypeScript Vite app for browser-based clip editing and MP4 rendering with FFmpeg WebAssembly. Source lives in `src/`, split by domain:

- `types/` — shared TypeScript types.
- Domain modules (pure TS, no React / Zustand):
  - `timeline/` — tracks, edit modes, snapping, keyframes, transitions, time remap.
  - `export/` — encoder routing, WebCodecs / canvas / MediaRecorder encoders, mux, audio premix glue.
  - `finishing/` — finishing passes and their CPU references, colour management, presets.
  - `captions/` — subtitle parse / serialize, auto-caption providers.
  - `project/` — serialize / load, autosave, remote storage. `project/index.ts` is the barrel.
  - `composition/` — the preview composition plan, layout, keys, text.
  - `media/` — decoding, cursors, proxies, stabilization.
  - `interchange/` — OTIO / FCPXML / EDL import and export, timecode, media relinking (see *Timeline interchange*).
  - `automation/` — the parameter registry, curve model v2 and recording (see *Automation*).
  - `audio/`, `remote/`, `webgpu/`, `wasm/`, `ffmpeg/`, `gpu-chores/` — as named.
  - `workers/` — the typed worker RPC and every `new Worker` (see *Worker RPC*).
  - `utils/` — the few cross-cutting helpers left (CSP, storage keys, workspace layout, math).
- `store/` — Zustand stores. `index.ts` re-exports them.
- `actions/` + `playback/` — store-bound actions with no React.
- `hooks/` + `context/` — React hooks.
- `components/` — the UI.
- `app/` — composition-root helpers (caption-provider bootstrap, the `?test_harness` API).
- `main.tsx` / `App.tsx` — the entry points.

**Layering** is enforced by `eslint-plugin-boundaries` (`eslint.config.js`):

- Imports flow types → domain → store → actions → hooks → components → app.
- Domain modules and `types/` never import React or Zustand. `webgpu/` and `wasm/` are domain, so they never reach `store/` or `components/`. Workers live in domain dirs, so they never import React; `new Worker(` is a lint error outside `src/workers/`.
- A domain module that needs live store state reads it through a registry the store fills in, e.g. `export/exportSources.ts`, which `editorStore` / `settingsStore` register into.
- Test files are exempt.

Tests are colocated with source as `*.test.ts` or `*.test.tsx`. Browser end-to-end tests live in `e2e/` (Playwright). Static deployment assets live in `public/`; built output goes to `dist/` and should be treated as generated. `docs/history/` holds superseded design notes, kept for context only. `huggingface/RIFE/` is the one HuggingFace Space the app calls (`npm run deploy:rife-space`); `spaces/` parks Spaces it does not call — ESLint-ignored, never deployed (`spaces/README.md`). `.gitattributes` keeps media / wasm binary and WGSL LF. TypeScript targets ES2022 (every browser with WebGPU + WebCodecs runs it), so class fields use define semantics.

Shared state worth knowing:

- `store/renderJobStore.ts` — render-job state: status, progress, output URL, encoder path, render plan, FFmpeg loading / failed, RIFE / intercut busy flags. `settingsStore` keeps only settings.
- `store/selectors.ts` — `selectTimelineClips`, the single memoized "clips as the tracks lay them out" selector. Use it (or `useEditorTimelineClips`) instead of calling `getEffectiveTimelineClips` per render.
- `App.tsx` hands `AppShell` ten domain bundles (history, project, render, clips, preview, inspector, timeline, captions, text overlays) kept stable with `useStableObject`. Add a prop to the bundle it belongs to, not to `AppShell` directly.

## Build, Test, and Development Commands

- `npm install` (or `npm ci` for a clean/CI install): install dependencies for local development.
- `npm run dev`: start the Vite dev server with the headers needed for FFmpeg WASM.
- `npm run typecheck`: run `tsc --noEmit`, matching CI behavior. Run this after any TypeScript change.
- `npm run typecheck:strict`: the strictness ratchets in `scripts/strict-ratchet.json` (`scripts/check-strict.mjs`). Each runs its tsconfig, fails on any error under its `strictDirs`, and may not exceed its `baseline` elsewhere; test files count like any other file.
  - `strict` (`tsconfig.strict.json`: `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`) covers all of `src/` with a zero baseline. Give fixed-length data a tuple type (`Vec2` / `Vec3` / `Vec4` / `Rgba` / `Mat2x3` in `types/tuples.ts`) rather than reaching for `!`.
  - `index-signature-access` (`tsconfig.strict-next.json` adds `noPropertyAccessFromIndexSignature`) is the next one: read index-signature keys as `obj['key']`. After a cleanup, `-- --update` lowers its baseline; add a directory to its `strictDirs` once it is clean.
- `npm run lint`: ESLint (`eslint.config.js`: typescript-eslint, react-hooks, boundaries). Must report 0 problems: `--max-warnings 0`, and `no-explicit-any` and every react-hooks rule are errors (sync props to state during render or derive them; read refs in effects and handlers, not in render). The one disable is `react-hooks/incompatible-library` on `useVirtualizer` in `Timeline.tsx`.
  - Unused imports / variables and floating promises are errors.
  - So is any import that breaks the layering above.
  - Non-test `src/` files over 700 lines are an error (`max-lines`): split the module rather than raising the limit.
- `npm run knip`: dead-code check with an empty baseline. Unused files, exports, types and dependencies fail CI. Delete them, or mark a deliberate extension point `@public` in its JSDoc. `knip.json` lists the entry points Vite cannot see (workers, the AudioWorklet, scripts, e2e).
- `npm run check:cycles`: madge import-cycle check over `src/` (type-only imports count). Must report 0 cycles — import `getClipDuration` from `timeline/clipTiming` and `DEFAULT_CANVAS_*` from `utils/canvasDefaults`, not the `project` barrel (`src/project/index.ts`).
- `npm test -- --run`: run the Vitest suite once, matching CI behavior.
- `npm run test:coverage`: run tests with coverage reporting (CI runs it with `-- --run`). `vitest.config.ts` sets per-directory floors for the domain dirs (timeline, finishing, captions, project, composition, store, audio, media, export, workers, interchange); raise them as coverage grows, never lower one to land a change.
- `npm run cs -- <render|import|export|stems|mcp> …`: the headless CLI and MCP server over the built app (`scripts/cs/`, `docs/project-api.md`); needs `npm run build` first.
- `npm run e2e`: the Playwright render regression harness (see *Render regression harness* below). It builds nothing itself, so run `npm run build` first; it serves `dist/` with `npm run preview`. `npm run e2e:update-goldens` rewrites `e2e/goldens/`.
- `npm run build`: produce the production build in `dist/`. It ends with `scripts/check-bundle-size.mjs` (the entry chunk budget, 600 kB) and `scripts/check-dist-cache.mjs` (the `.htaccess` immutable-cache pattern matches exactly the hashed files under `assets/`).
- `node scripts/dist-stats.mjs [dist] [--json]`: raw / gzip / brotli sizes per category (entry, eager, app js, wasm, FFmpeg cores, fonts) — what the release issues compare.
- `node scripts/check-htaccess-apache.mjs [--require]`: `public/.htaccess` on a real Apache modelled on the staging host (one COOP / COEP / CSP, the directory serves `index.html`, one `Cache-Control`, Brotli / gzip). Skips without Apache; CI's *Delivery rules* job passes `--require`. `docs/delivery.md` has the rules and the evidence.
- `npm run preview`: serve the built app locally for verification.
- `npm run deploy`: build, then upload `dist/` using `deploy.py`.
- `npm run sync:ffmpeg-core`: copy `@ffmpeg/core` / `@ffmpeg/core-mt` ESM dist into `public/ffmpeg-core{,-mt}/` (the self-hosted cores; CDNs are fallbacks). `ffmpeg/coreSources.ts` HEAD-probes them and passes them to the worker by URL (CDN copies as blob URLs), always js + wasm (+ pthread worker) from one source; `ffmpeg.worker.ts` drives the Emscripten core itself (`FfmpegCoreHost`, no `@ffmpeg/ffmpeg` worker inside it). Bytes passed to `writeFile` are transferred (detached) — copy anything you keep. `-- --check` exits non-zero if `public/` or `FFMPEG_CORE_VERSION` in `src/ffmpeg/ffmpegCommon.ts` drifts from `node_modules`.
- `npm run build:wasm`: rebuild **all** native WASM modules (audio analysis, video stabilize, media engine incl. time stretch, and its glue-free bus-FX build `media_engine_fx.wasm`) via the shared CMake toolchain into `public/wasm/`. Requires Emscripten (`emcmake` / `emcc`); use the SDK pinned in `native/emsdk-version` to reproduce the committed bytes.
- `npm run build:wasm:debug`: same, with `-O0 -g`, `ASSERTIONS=1`, `--profiling-funcs` (DWARF), written to `native/build-debug/wasm/` (never over `public/wasm`). The dev/preview servers serve it at `/wasm-debug/`; open the app with `?wasm_debug`.
- `npm run test:native`: build every native DSP module (audio analysis, video stabilize, media engine incl. time stretch) with the host compiler under `-Werror` and run ctest (ASan + UBSan + float-cast-overflow). No Emscripten needed. `npm run test:native:pr` runs the `pr` label only (what PR CI runs; the `nightly` label holds the long battery). `npm run fuzz:native` runs the libFuzzer targets (clang): `fx_fuzz` (bus rows), `mix_fuzz` (`mix_timeline_audio_range` bounds checks + chunk invariance), `stab_fuzz` (stabilizer API); `FUZZ_TARGETS` picks some, `FUZZ_SECONDS` / `FUZZ_SECONDS_<FX|MIX|STAB>` set the budget.
- `bash scripts/clang-tidy-native.sh`: clang-tidy (`native/.clang-tidy`: bugprone-*, performance-*, narrowing conversions, container-size-empty, warnings as errors) over the native modules' own sources from the host build's `compile_commands.json` (no third_party, no tests). The `native-host` CI job runs it; it must exit 0.
- `npm run gen:true-peak-taps`: regenerate `native/media_engine/src/fx/true_peak_taps.inc` (the limiter's 4x oversampling taps, generated from the resampler's sinc table so they cannot drift).
- `npm run build:audio-analysis` / `build:video-stabilize` / `build:media-engine`: rebuild one module. `npm run build:whisper`: the opt-in auto-caption module (not committed).

## Coding Style & Naming Conventions

Use TypeScript with strict checking. Follow the existing style: two-space indentation, single quotes, semicolons, named exports for reusable components/functions, and `PascalCase` for React components such as `ClipLibrary.tsx`. Utilities should use descriptive `camelCase` names, for example `calculateRenderPlan` or `serializeProjectWithMedia`. Prefer the `@/` alias for imports from `src` when it improves readability. Keep comments focused on non-obvious behavior, especially around FFmpeg, memory cleanup, and browser media APIs.

## Testing Guidelines

Vitest runs in the `happy-dom` environment and includes `src/**/*.test.ts` and `src/**/*.test.tsx`. Add tests beside the module being changed, using names like `textOverlay.test.ts`, `project.roundtrip.test.ts` or `ffmpegService.load.test.ts` (a large module's tests split by concern as `<module>.<concern>.test.ts`). Cover render-plan decisions, project serialization, transition logic, and failure paths when editing shared utilities. Hook tests use `hooks/renderHook.test.helpers.tsx` (the repo has no testing-library). happy-dom enforces no CSP and decodes no media; anything that depends on either belongs in `e2e/`.

Before submitting, run:

- `npm run typecheck`
- `npm run typecheck:strict`
- `npm run lint`
- `npm run check:cycles`
- `npm run knip`
- `npm test -- --run`
- `npm run build`

Also run `npm run e2e` when you touch the compositor, finishing, export, captions or titles.

## Commit & Pull Request Guidelines

Recent history uses short imperative commits, sometimes with conventional prefixes, for example `fix: harden Extract Audio...` or `Chore: improve FFmpeg robustness...`. Keep commits focused and explain user-visible behavior changes. Pull requests should include a concise summary, test results, linked issues when applicable, and screenshots or recordings for UI changes. Note any changes affecting deployment headers, remote storage endpoints, FFmpeg loading, or generated media behavior.

## Security & Configuration Tips

Do not commit secrets, storage auth tokens, or private endpoint credentials. Preserve COOP/COEP headers in Vite and Apache configuration because SharedArrayBuffer and FFmpeg WASM depend on them.

## Cursor Cloud specific instructions

Single-service product: a React + TypeScript Vite frontend (no backend to run; `contabo_storage_manager/` is an optional external storage backend, not started here). Standard commands live in `package.json` / README (`npm test -- --run`, `npm run build`, `npm run dev`, `npm run preview`).

Non-obvious caveats:

- `npm ci` works against the committed `package-lock.json`. If you add/remove/upgrade a dependency, run `npm install` and commit the updated `package-lock.json` in the same change so `npm ci` stays in sync — it previously drifted (missing optional `@esbuild/*` platform packages) and broke CI.
- `npm run dev` does not render in a CSP-enforcing browser as-is. Vite writes a `Content-Security-Policy` meta tag into `index.html` (generated from `src/utils/csp.ts` by `cspMetaPlugin` — the one place to edit the policy; `public/.htaccess` repeats it and `csp.test.ts` checks the copy) with `script-src 'self' 'wasm-unsafe-eval'` (no `'unsafe-inline'`), which blocks Vite's injected inline React-refresh/HMR preamble script and leaves a blank page with `@vitejs/plugin-react can't detect preamble` console errors. To run/verify the app in the browser, use the production build instead: `npm run build` then `npm run preview` (serves on `http://localhost:4173/`, no inline scripts, CSP-clean). Do not relax the CSP just to make dev mode load unless that is the actual task.
- FFmpeg WASM needs cross-origin isolation; both the dev and preview servers already set the required COOP/COEP headers, so use those servers rather than a generic static server.

## Worker RPC (`src/workers/`)

Every dedicated worker (export premix, time stretch, audio analysis,
gpu-chores, preview, Whisper, FFmpeg) talks through one typed RPC,
`src/workers/workerRpc.ts` (domain layer).

- **Protocol** is a plain type map next to the worker, shared by both sides:
  `{ name: { req; res } }` is a call, `{ name: { notify } }` a main → worker
  message, `{ name: { event } }` a worker → main message. Declare it as a
  `type` alias, not an interface.
- **Main:** `createWorkerClient<P>(factory, { name, restart?, timeoutMs?, onCrash? })`
  → `call(name, req, { transfer, signal, timeoutMs })`, `notify`, `on(event)`,
  `start()` (false when the factory throws), `available` / `failure`,
  `terminate()`. Ids, pending calls and crash handling live there, nowhere
  else. Abort and timeout reject the call and send the worker a cancel.
- **Worker:** `exposeWorker<P>(handlers | (port) => handlers)`; the table is
  checked against `P`. Handlers return a value or `withTransfer(value, list)`,
  sync or async; get `ctx.signal` (aborted on cancel); thrown errors reject
  the call with their message and name (`AbortError` comes back as a
  `DOMException`). `port.emit` posts events. Outside a worker (a test
  importing the module) it does nothing; tests pass `{ scope }`.
- **Stream channel:** notifications and events are how the non
  request/response protocols move data: the premix's `need-pcm` →
  `pcm-begin` / `pcm-part` / `pcm-end`, and the preview's `need-frames` →
  `frames-ready`. Payloads keep their shapes; only the plumbing is shared.
- **Crashes:** a worker `error` / `messageerror`, `terminate()` or a factory
  that throws rejects every pending call with `WorkerCrashedError`
  (`workerName`, `reason`). By default a crash ends the client (callers fall
  back in-realm); `restart: 'on-crash'` spawns a fresh worker on the next
  call. Copy Debug labels the error and lists recent crashes
  (`getWorkerCrashLog`).
- **Factories:** Vite bundles a worker only from a literal
  `new Worker(new URL('…', import.meta.url))`, so all of them are in
  `src/workers/workerFactories.ts`; ESLint (`no-restricted-syntax`) forbids
  `new Worker(` anywhere else in `src/` (tests aside).
- **Tests:** `src/workers/inProcessWorker.test.helpers.ts` joins a client and
  `exposeWorker` in-process through `structuredClone` with transfer (so
  transferred buffers detach), with `crash()` / `messageError()`.

## Workspace layout (resizable zones)

Library | Preview | Inspector and the timeline are Cubase-style zones the user
resizes; the layout is per-browser view state (localStorage
`clip_stacker.workspaceLayout.v1`), never part of a project or undo history.

- `src/utils/workspaceLayout.ts` — the pure model: limits, `clampSideWidth`,
  `resizeSideByDrag`, `resizeVerticalSplit` (the upper zone and timeline trade
  height so the divider follows the pointer), splitter keys, sanitize / load /
  save, `workspaceShellAttributes`.
- `src/store/layoutStore.ts` — Zustand store; writes are debounced (and
  flushed on `pagehide`).
- `src/hooks/useWorkspaceLayoutVars.ts` — mirrors the store onto `.app-shell`
  as `--ws-*` CSS variables and `data-*` attributes **from a subscription,
  not React state**, so a drag never re-renders the panels or the preview.
  Keep it that way.
- `src/components/Splitter.tsx` (generic ARIA separator: drag, arrows,
  Home/End, Enter = collapse, double-click = reset) and
  `WorkspaceChrome.tsx` (column splitters, timeline divider, collapsed rails,
  header controls: panel toggles, S/M/L density, full width, reset).
- `src/styles/layout.css` — the five-track grid. Side columns are also capped
  at 38% of the grid in CSS so a stored width cannot squeeze the preview when
  the window shrinks. On desktop the upper zone always has a bounded height
  (window-fitted default, or the divider's value) and side panels scroll
  inside it; below 1101px the panels stack as before and collapse / fixed
  heights do not apply.
- Density is a set of `--ws-*` tokens under `.app-shell[data-density]`; size
  new toolbar controls with them rather than hard-coded rem values.
- The preview canvas is capped by width
  (`min(100%, --ws-preview-max-h × --preview-aspect)`) so it keeps its aspect
  ratio and never widens the page (#305).

## Render regression harness (`e2e/`, `?test_harness`)

Playwright runs against `npm run preview`, on Chromium with WebGPU on SwiftShader, so CI needs no GPU.

**Flags.** Only ANGLE-on-Vulkan accepts frame uploads: `--use-vulkan=swiftshader --use-angle=vulkan --disable-vulkan-surface`. With `--use-angle=swiftshader`, every `importExternalTexture` / `copyExternalImageToTexture` is invalid and frames render black.

**Harness API.** `?test_harness` installs `window.clipStacker.test` (`src/app/testHarness/harness.ts`). It is a separate chunk that `main.tsx` imports only under the parameter, so normal loads never contain it.

- `buildProject(spec)` builds fixtures from the demo clips (`app/testHarness/fixtureBuilder.ts`, which unit tests reuse with stand-in media). `loadProject(json)` loads a saved project.
- `project` is `window.clipStacker.project` (synchronous here): state, ops, interchange, stems and render go through the supported API.
- `renderPreviewFrame(t)` draws through the timeline compositor fed by WebCodecs cursors, the preview worker's happy path. The `<video>` fallback renders black under SwiftShader.
- `renderPqFrame(t)` returns the PQ readback an HDR10 export encodes; `hdr10FrameStats(t)` packs that frame exactly as export does (`captureHdr10Frame`) and returns its luma statistics (format, bit depth, distinct / min / max Y codes, colour tags).
- `decodeFrameStats(blob, t)` is the same statistics for a decoded file frame; `renderP3Chart(outputColor)` feeds a Display P3 test chart (`colorProbes.ts`) through the compositor and reads it back in P3.
- `exportProject()` runs the real Render action (`project.render`, bound by `App` through `actions/renderBinding.ts`) and forces a re-encode by default.
- `decodeFrame(blob, t)` decodes one frame of a file.
- `compare` returns PSNR + SSIM (`imageMetrics.ts`).
- `crash()` makes `App` throw, for `RootErrorBoundary`.
- `listShaders()` returns every WGSL module as its pass assembles it (`webgpu/shaderCatalog.ts`).

Under `?test_harness` the timeline export (`encodeTimelineComposite`) also copies its frame 0 and throws when it is black although the plan draws a visible clip.

**Goldens** (`e2e/goldens.spec.ts`, cases in `e2e/fixtures.ts`). Each case renders at 320x180 and asserts:

- preview ≈ decoded export: PSNR ≥ 24, SSIM ≥ 0.95. Agreeing renders land at 25–41 dB because H.264 softens test-pattern edges; a missing layer or pass drops SSIM far lower.
- preview ≈ committed golden PNG: ≥ 38 dB. Reruns are bit-identical.

Sample times sit on the 30 fps export grid. A new finishing case needs settings strong enough that the pass missing falls ≤ 30 dB against the golden; edge-aware sharpen on a clean test pattern does not.

HDR10 compares the PQ readback, not the preview: the preview is the SDR monitor view. The export may refuse where no 10-bit encoder exists, as in CI's Chromium.

**Colour** (`e2e/color.spec.ts`): an HDR10 ramp (a custom transition drawing `uv.x^2.6`, +3 EV, 1280x720) must pack to I420P10 / BT.2020 PQ / limited range with > 600 distinct Y codes (it lands 638; an 8-bit path caps at ~250), and the file keeps them where a 10-bit encoder exists; the P3 chart keeps the P3 primaries where Rec.709 clips them; frame 0 is not black for a Display P3 export (per-clip and timeline compositor) or an HDR10 PQ readback.

**Shaders** (`e2e/shaders.spec.ts`): every assembled shader (each file in `src/webgpu/shaders/`, its scene-linear and shader-f16 variants, every registered transition through the template) compiles on the device with no error or warning.

**Smoke flows** (`e2e/smoke.spec.ts`) go through the real UI: load demo clips → split → ripple delete → undo → render; crash → reload → recovery offer.

**Render cache** (`e2e/renderCache.spec.ts`): smart render copies a cut-only project but a GOP-straddling cut (demo A + B also checks the avc3 in-band path), a title edit re-encodes only its frames, cached and uncached exports have equal `mp4Digest`s, the cache survives a reload, and a Render In→Out'd NLM + bloom range plays with 0 dropped frames.

**Interchange** (`e2e/interchange.spec.ts`): every golden fixture round-trips through OTIO and FCPXML byte-identically through the app's import; a clip whose media is missing imports offline, survives save / load and blocks Render; stems give one BWF per lane plus the master. CI also runs `cs render` on `e2e/fixtures/cs-smoke.project.json`.

**Smoke flows** also cover *recover session restores the embedded clips*: embedded media comes back from its `data:` URL through `project/dataUrl.ts` (decoded locally — the production `connect-src` blocks `fetch('data:…')`, and happy-dom enforces no CSP, so `dataUrl.test.ts` makes `fetch` throw instead).

**Known bugs** are pinned with `test.fail`, so they flip to an unexpected pass when fixed. None are pinned today.

## Timeline interchange, offline clips, stems and the project API

Docs: `docs/interchange.md` (formats, the mapping table, relinking, stems,
the manual NLE checks still to record) and `docs/project-api.md` (API, ops,
`cs`, MCP).

- **`src/interchange/`** (domain, pure): `toInterchange.ts` / `fromInterchange.ts`
  map the saved `Project` JSON to the neutral frame-based timeline
  (`model.ts`) and back; `otio.ts`, `fcpxml.ts` / `fcpxmlRead.ts`, `edl.ts`
  only spell it. **A mapping change goes in `mapping.ts`'s table and the two
  mapping modules**, never in one format; `docs/interchange.md`'s table is
  generated from it (`UPDATE_INTERCHANGE_DOC=1`). `fast-xml-parser` is imported
  only by `xml.ts` (lint rule). Main-lane positions come from
  `buildClipTimelineSegments`, never stored start times; transitions are centred
  on the edit; titles span the programme (they are not time-gated).
- **Byte-identical round trips**: everything without a home rides in the
  `clip_stacker` metadata namespace with sorted keys, and the importer uses it
  only while it agrees with the file to a frame. Project settings in metadata
  are written in their loaded form (`resolveFinishingFromProject`, …) — a field
  a load normalizes must be normalized on export too, or the app round trip
  drifts. `otio.test.ts` / `fcpxml.test.ts` (unit) and `e2e/interchange.spec.ts`
  (the real app) check every `e2e/fixtures.ts` project; add a fixture there and
  it is covered.
- **Offline clips** (`Clip.offline`, `project/offlineClips.ts`): missing media
  loads offline when the caller asks (`applyProjectData(…, { missingMedia: 'offline' })`
  — file / remote load, autosave recovery and imports do), keeps its id and
  settings, draws a slate (`media/offlineSlate.ts`, in `resolveLayerFrame` and the
  worker's `PreviewDecoderSource`), plays no audio (`audio/schedule.ts`), and
  Render refuses while one is on an unmuted lane (`offlineExportRefusal`, also a
  remote-concat blocker). `applyProjectData`'s `resolveMedia` gives each saved clip
  its own loaded clip with its saved id (what imports use). New background
  jobs that read `clip.file` must skip offline clips.
- **Project timecode** (`Project.timecodeStart` / `timecodeRate`, omitted at the
  01:00:00:00 / 30 default) lives in `settingsStore.timecode` and the snapshot.
- **Stems** (`export/exportStems.ts`): one pass of `openMixStream` with the bus
  graph tapping each lane (`planBusGraph(…, { tapTrackIds, tapDirect })`), BWF
  writer (`export/container/wavWriter.ts`, `bext` `TimeReference` = timecode start),
  zip (`export/container/zipBundle.ts`, the only `fflate` import). No
  OfflineAudioContext fallback.
- **API**: `window.clipStacker.project` is a startup stub (`actions/projectApiInstall.ts`)
  that loads `actions/projectApi.ts` on first call; keep heavy imports out of the
  stub and of `components/interchange/FileMenu.tsx` (the entry chunk budget).
  `ProjectOp`s (`actions/projectOps/`) are one declarative spec → JSON Schema
  (`docs/project-ops.schema.json`, `UPDATE_PROJECT_OPS_SCHEMA=1`) → validator, and
  each op is an existing pure edit applied to a draft and committed with
  `editorStore.commitProjectEdit` (one undo step, all or nothing). The harness's
  `test.project` is the same API; App binds Render through `actions/renderBinding.ts`.
- **`cs` / MCP** (`scripts/cs/`): Vite preview in-process, Playwright Chromium
  with the e2e flags, `--media` served same-origin at `/__cs_media/` as the API's
  `mediaRoot`, downloads for outputs. `CS_CHROMIUM` (also honoured by
  `playwright.config.ts`) points both at a local browser.

## Demo clips, Export-tab sections, encoder badge

- **Demo clips** — `public/demo/demo-clip-{a,b}.mp4` (generated 640x360 H.264/AAC test media, ~300 KB total) and `src/media/demoClips.ts`. The toolbar's **Load demo clips** fetches them (resolved against `document.baseURI`, so a sub-path deploy works) and feeds them through `handleAddClips`, so they behave like uploads.
- **Collapsible Inspector sections** — `InspectorSection` (`components/inspector/`) is a `<details>` whose open state is remembered per browser by `utils/sectionState.ts` (`clip_stacker.inspectorSections.v1`, view state — never in a project or undo history). New Export-tab groups should use it with a stable `export.*` id; sections that are long or advanced default closed.
- **Encoder badge** — `describeEncoderBadge` (`export/encoderPathLabel.ts`) derives the toolbar badge from probed `BrowserCapabilities` (`⚡ HW H.264` only with a hardware encoder, else `WebCodecs (SW)` / `🖥 CPU`) and flags WebGPU separately.

## Effects Stack (finishing audition)

`EffectsStack` (`components/EffectsStack.tsx`) sits under the preview canvas: a chip per finishing pass (noise → primary → curves → secondary → LUT → sharpen → CA → bloom → grain), **Bypass all**, and a *Details* list with a 0–1 amount slider, **Before** and **Edit** per pass. The model is `finishing/finishingStack.ts` (pure).

- Chip / checkbox / amount edits are real `settingsStore.finishing` edits — the same `FinishingSettings` the detailed Export-tab panels edit (the LUT's amount is its `intensity`). Detailed panels and export are unchanged.
- **Bypass all** and **Before** are preview-only view state (`uiStore.finishingView`, never serialized or exported). `Preview.tsx` feeds the compositor `applyFinishingPreviewView(finishing, view)` (`undefined` for a full bypass, the same object when nothing is hidden); export reads the store's `finishing` directly. The stack says so while a view is active.
- **Edit** opens the Inspector's Export tab and reveals the *Finishing* section (`uiStore.requestInspectorTab` + `revealSection` in `utils/sectionState.ts`, which also covers the lazily mounted tab). The stack's details-open state is remembered in `clip_stacker.inspectorSections.v1`.
- Not built: a draggable before/after split, and whole-chain presets.

## Finishing presets (named stacks, AI-agent JSON)

Format, built-ins and the agent API are documented in
`docs/finishing-presets.md`; the JSON Schema is
`docs/finishing-preset.schema.json`.

- `src/finishing/finishingPresets.ts` — pure: the preset document
  (`schema`/`version`/`name`/`apply`/`finishing`), strict, all-or-nothing
  validation (path-specific errors, unknown keys rejected) and the generated
  JSON Schema, both driven by one declarative field spec per pass
  (`FINISHING_PASS_SPECS` in `finishingPresetSpecs.ts`, re-exported),
  `apply: "replace"` (omitted passes off) vs `"merge"` (deep-merge onto the
  current stack), built-ins (`BUILT_IN_FINISHING_PRESETS`).
  **Adding a finishing pass or field means adding it to the spec** — the
  coverage test fails otherwise — and regenerating the schema file.
- `src/store/finishingPresetStore.ts` — user presets in localStorage
  (`clip_stacker.finishingPresets.v1`; quota errors are returned, never
  thrown), list / save / rename / delete, built-in shadowing by name, and the
  one apply path (`applyFinishingPresetDocument` / `applyFinishingPresetInput`).
- Undo: `editorStore.applyFinishing` is one labelled history step
  ("Apply preset …"). Finishing is part of the undoable project (see *Undo
  history*), so a slider drag is a step too — one per drag.
- `src/actions/finishingPresetApi.ts` — `window.clipStacker.finishing.*` and the
  `clip-stacker:apply-finishing-preset` event (installed in `main.tsx`);
  same-page only, no cross-origin `postMessage`.
- UI: `FinishingPresetsPanel` (top of Export → Finishing) and the Effects
  Stack's *Preset…* picker.

## Curves & levels (finishing, after primary, before secondary)

`CurvesGpuPass` (`src/webgpu/curvesPass.ts` + `shaders/curves.wgsl`) is the
`curves` slot of `FinishingSettings`. Order: noise → primary → **curves** →
secondary → LUT → sharpen → CA → bloom → grain. Primary color is untouched.

- Model (`src/finishing/curves.ts`): per channel, levels (input black / white,
  gamma, output black / white) → master curve → that channel's curve, then
  mixed with the source by `amount`. Curves are ≤ 16 knots, monotone cubic
  (Fritsch–Carlson): through every knot, flat outside the end knots, and no
  overshoot or ringing between knots. Slopes are computed on the CPU; the
  shader evaluates the Hermite segments from a uniform array of knots, so
  there is no LUT texture and no quantization. `curvesPixel` is the CPU
  reference the WGSL mirrors; identity channels pack as count 0.
- Managed colour runs the scene-linear variant, which grades in an extended
  sRGB encoding and decodes back: a knot at 0.5 means mid-grey in both modes,
  and values above 1 continue with slope 1 instead of clipping.
- Serialized as plain knots + levels; `normalizeCurvesPass` sorts, clamps,
  merges near-duplicate knots and keeps ≥ 2 of them. Projects saved before
  it existed load it disabled.
- UI: `CurvesPanel` (Export tab → Finishing; channel tabs, an SVG editor —
  click adds, drag moves between neighbours, double-click / Delete removes,
  arrows nudge — presets, levels sliders) and the Effects Stack's *Curves*
  chip. The pure edit helpers (`insertCurvePoint`, `moveCurvePoint`,
  `removeCurvePoint`) are unit tested; the tab's "edited" dot always reserves
  its space so the first edit never re-flows the editor mid-drag.
- **WebGPU only.** FFmpeg skips it and `RenderPlan.ffmpegFinishingGaps` lists
  "Curves & levels" (FFmpeg's `curves` / `colorlevels` could give
  best-effort parity later); Canvas2D does not apply finishing.

## Shader uniform contracts (one spec per struct)

A uniform struct is declared once, in `src/webgpu/uniformSpecs.ts`, as a
`defineUniformLayout(structName, fields)` spec (`src/webgpu/uniformLayout.ts`;
field types `f32` / `u32` / `vec2` / `vec3` / `vec4`, `vec4` arrays via
`count`, `_`-prefixed fields are padding). The spec gives:

- `wgsl` — the struct text. A shader carries the line `// @uniforms <StructName>`
  where it goes; the pass builds its code with `spliceUniformStructs(raw, spec)`
  (throws unless the line is there exactly once), so `?raw` imports stay.
- `pack(values, out?, offset?)` — a packer typed from the spec (`vec2` → `Vec2`
  etc.; padding packs 0, `u32` bit-exact).
- `byteSize` / `floats` / `offsets` — WGSL alignment (vec2 8, vec3 / vec4 /
  arrays 16, size rounded to 16). Slots a CPU reference reads
  (`SHARPEN_MODE_SLOT`, `NR_QUALITY_SLOT`) or a pass pokes per draw (grain's
  `blurAxis`) are `offsets.<field>`, never literals.

Ported: grain, sharpen, denoise, curves, bloom, chromatic aberration, the
overlay key block and the preview layer uniforms (`PREVIEW_LAYER_UNIFORMS`).
The finishing modules keep the maths (clamps, defaults) and fill
`SPEC.pack({...})`. The packed bytes are unchanged (a fuzzing parity test
against the hand-written packers ran before they were deleted), which keeps
the classic / standard modes byte-identical. `uniformLayout.test.ts` is the
table test: each spec's size, the slots other code relies on, and that every
assembled shader that binds it contains its struct. Append fields; do not
reorder. Every assembled shader is listed in `webgpu/shaderCatalog.ts` and
compiled by `e2e/shaders.spec.ts`; a new shader file or variant goes there.

## Noise reduction quality tiers (first finishing pass)

`NoiseReductionGpuPass` (`src/webgpu/noiseReductionPass.ts` +
`shaders/denoise.wgsl`) runs first in the finishing chain (noise → primary →
curves → secondary → LUT → sharpen → CA → bloom → grain). The spatial stage
has three tiers, picked by `NoiseReductionSettings.quality` (the `quality`
field of `NOISE_REDUCTION_UNIFORMS`, see *Shader uniform contracts*). Temporal blending and its motion gate are the
same in every tier, and still reset on seek (`resetTemporal`).

- **`standard`** (omitted = standard) — the original 5×5 luma bilateral. Its
  output is byte-identical to before the tiers existed (including its lossy
  YUV round trip); keep it that way so old projects look the same.
- **`high`** — a guided bilateral: range weights compare taps with a 3×3
  sigma-filtered guide through a Tukey edge stop (exactly zero weight across
  strong edges), over 1.5× the radius capped at 4.5 px, sampled densely (a
  strided kernel leaves a 2-px checkerboard). ≤ 69 + 9 fetches.
- **`nlm`** — non-local means: 3×3 luma patches over a (2S+1)² window
  (S = round(radius), 1…3) read from one cached block, ≤ 81 + 48 fetches.
  Strongest; recommend Draft NR (radius ≤ 2) while scrubbing.
- Both new tiers filter RGB with luma-guided weights (so chroma is cleaned
  without bleeding across edges) and read exact texels with `textureLoad`;
  with **Luma only** they add just the luma change, keeping source chroma
  exactly.
- `src/finishing/denoiseReference.ts` is the CPU reference driven by the packed
  uniforms; `denoiseReference.test.ts` measures noise / edge / thin-line /
  chroma error per tier on a seeded plate and pins the shader constants.
  FFmpeg (`hqdn3d`) and Canvas2D are unaffected.

## Sharpen modes (after LUT, before CA)

`SharpenGpuPass` (`src/webgpu/sharpenPass.ts` + `shaders/sharpen.wgsl`) has
three modes, picked by `SharpenSettings.mode` (the `mode` field of
`SHARPEN_UNIFORMS`, see *Shader uniform contracts*). Amount, radius, threshold and midtone detail mean the same
in all of them.

- **`classic`** (omitted = classic) — the original unsharp mask. Its output
  is byte-identical to before the modes existed (hard threshold, lossy YUV
  round trip included); keep it that way so old projects look the same.
- **`edge`** — detail is split in two. *Texture* detail comes from a
  range-weighted blur (σ_r `SHARPEN_EDGE_SIGMA` = 0.08 luma), so strong
  edges stay in its base. *Edge* detail (the rest of the classic detail)
  steepens transitions but is clamped to the source [min, max] inside the
  kernel window, so edges get as crisp as classic without halos or
  ringing. Texture detail is not clamped (a texture peak is its own local
  max — clamping it caps texture gain). Soft threshold
  `smoothstep(thr, 2·thr)`; the luma change is added to RGB, so chroma is
  exact.
- **`multiscale`** — `edge` plus a medium band (fine blur − a 2.5× wider
  blur, 7×7 window) for micro-contrast; midtone detail drives the medium
  band instead of the fine one, so it lifts local contrast without boosting
  noise.
- `src/finishing/sharpenReference.ts` is the CPU reference driven by the packed
  uniforms; `sharpenReference.test.ts` measures halo energy, edge rise
  width, texture gain and noise gain per mode and pins the shader constants.
  FFmpeg (`unsharp`) and Canvas2D are unaffected.

## Chromatic aberration (finishing, after sharpen, before bloom)

`ChromaticAberrationGpuPass` (`src/webgpu/chromaticAberrationPass.ts` +
`shaders/chromaticAberration.wgsl`) is the `chromaticAberration` slot of
`FinishingSettings`. Order: noise → primary → curves → secondary → LUT →
sharpen → **CA** → bloom → grain (grain stays last); in managed colour it runs in the working
space before the output transform (`COLOR_MANAGED_PASS_ORDER`).

- Model (`src/finishing/chromaticAberration.ts`): red is sampled at uv − o and
  blue at uv + o, o(uv) = radialK · (uv − 0.5) + a directional offset.
  `radial` blends lateral lens CA (zero at the centre) with a uniform shift
  along `angle`; `amount` is the fringe width (≤ 0.8 % of frame height).
  Offsets are fractions of the frame height, so the preview canvas and a
  larger export show the same fringe.
- `spectral` (default on) spreads each channel over 7 taps with per-channel
  weights that sum to 1 — a soft fringe, and flat areas stay untouched.
- The sampler is `mirror-repeat`: edge taps land outside the frame, and
  clamp-to-edge would smear the border pixel into a coloured stripe.
- `chromaticAberrationPixel` is the CPU reference the WGSL mirrors.
- **WebGPU only.** FFmpeg has no radial per-channel scale, so the FFmpeg path
  skips it and `RenderPlan.ffmpegFinishingGaps` lists "Chromatic
  aberration"; Canvas2D does not apply finishing. It is part of
  `isFinishingActive`, so every finishing-aware gate (remote concat, canvas
  demotion) already accounts for it. Projects saved before it existed load it
  disabled.

## Bloom & glow (finishing, after CA, before grain)

`BloomGpuPass` (`src/webgpu/bloomPass.ts` + `shaders/bloom.wgsl`) is the
`bloom` slot of `FinishingSettings`: noise → primary → curves → secondary →
LUT → sharpen → CA → **bloom** → grain. It is independent of the grain pass's
own halation / bloom, which are unchanged (a chain test compares grain output
byte-for-byte against `main`).

- Pipeline (`src/finishing/bloom.ts`): prefilter (13-tap downsample to half res
  with Karis-weighted groups so a hot pixel cannot flicker the glow, then a
  soft-knee threshold) → 13-tap downsample pyramid in `rgba16float` → 9-tap
  tent upsample added back up (the up pipeline blends one + one; the deepest
  level gets a fractional weight so the radius is continuous) → composite.
- Radius is a fraction of frame height; `planBloom` picks the level count
  per resolution (half res = one level fewer), so preview and export glow
  alike. The glow is normalized by the level count, so a flat field blooms
  to itself. The level chain is allocated once per frame size
  (`bloomLevelChain`) and a plan uses a prefix — a radius drag never
  reallocates.
- Composite: tinted glow × gain (amount × `BLOOM_GAIN`) — `screen` on the
  8-bit chain, plain add in the managed working space (before the output
  transform). `lightWrap` mode blurs the whole frame (no threshold) and pulls
  that light over pixels darker than their surround — soft edges where a
  subject meets a bright background.
- `bloomImage` is the CPU reference the WGSL mirrors (`bloom.test.ts`).
- **WebGPU only.** FFmpeg skips it and `RenderPlan.ffmpegFinishingGaps` lists
  "Bloom & glow"; Canvas2D does not apply finishing.

## Film grain (final finishing pass)

`GrainGpuPass` (`src/webgpu/grainPass.ts` + `shaders/grain.wgsl`) is always the
last finishing pass (after sharpen, and after the output transform in managed
colour), so nothing later softens it. `GrainSettings.quality` picks the model:

- **`classic`** (omitted = classic) — the original float-hash grain on square
  cells. Its output is byte-identical to before the film mode existed; keep it
  that way so old projects render unchanged.
- **`film`** — `src/finishing/filmGrain.ts` is the reference implementation and
  `filmGrainRgb` in the WGSL mirrors it: PCG4D integer hash on
  (cell, frame, octave), a blue-noise lattice (white minus its 4-neighbour
  mean, so no low-frequency mottling) with quintic interpolation, two octaves,
  `monochromeBias` (0 colour … 1 mono), a three-point `response` curve, and
  `temporalCoherence`. Constants shared with the shader are checked by
  `filmGrain.test.ts`; change both sides together.
- **Temporal coherence is stateless** — a variance-preserving cross-fade
  between frame-keyed fields, not a previous-frame texture, so any frame index
  reproduces exactly (preview = export, seeks included) and moving edges never
  smear. Coherence 0 is a fresh field per frame.
- **Film stocks** (`GRAIN_FILM_STOCKS`) are data applied onto the settings by
  `applyGrainFilmStock` (size, softness, amount, monochrome bias, response);
  the shader only reads uniforms. Optical settings and coherence are kept.
- Grain size is relative to frame height and grains stay round on any aspect,
  so a smaller preview canvas shows the same grain as the export.
- The uniform layout is `GRAIN_UNIFORMS` (*Shader uniform contracts*).
  FFmpeg remains best-effort `noise` (no blue noise, coherence or response).

## Text overlay fonts

Text overlays (`TextOverlay`) carry an optional `font` id (string). When omitted or unknown on load, the overlay falls back to the default Roboto Regular for backward compatibility with old projects.

Bundled fonts live in `public/fonts/` and are registered in one place:

- `src/composition/textOverlay.ts` — `BUNDLED_FONTS`, `getBundledFont(id)`, `resolveFontFileForOverlay`, `buildDrawtextFilter`
- `src/ffmpeg/core.ts` — `ensureFont` / `ensureFontsForOverlays`, `FONT_URL_BY_VIRTUAL` (virtual name → fetch URL)
- `src/export/canvasRenderer.ts` — `drawTextLayer` sets `ctx.font` using the CSS `familyName`
- `src/styles/fonts.css` — `@font-face` declarations (required for Canvas2D metrics)
- `src/project/index.ts` — `applyProjectData` resolves font ids with safe fallback; `serializeProject` round-trips the id as-is

Adding a font:

1. Place a license-safe `.ttf` in `public/fonts/`.
2. Add an entry to `BUNDLED_FONTS` with stable `id`, display `label`, CSS `familyName`, `fileName`, and `virtualName` (the name written to the FFmpeg VFS).
3. Add a matching `@font-face` in `src/styles/fonts.css` pointing at `/fonts/<fileName>`.
4. If the virtual name is new, add a URL mapping in `FONT_URL_BY_VIRTUAL` in `core.ts`.
5. Add or update tests in `textOverlay.test.ts` (filter strings) and `project.roundtrip.test.ts` / `project.applyProjectData.core.test.ts` (round-trip + unknown fallback).
6. Update docs (README table + this section).

Current small set (license notes):
- Roboto Regular/Bold — Apache License 2.0 (Google)
- DejaVu Serif / Sans Mono — Bitstream Vera fonts (public domain-like) + DejaVu additions (free)

Never embed user-supplied custom fonts (out of scope).

## Timeline tracks

`editorStore.tracks` is the timeline's source of truth. A `Track` is a lane
(`kind: 'video' | 'audio' | 'text'`) holding `TrackItem`s — `{ clipId, startTime }`
placements on the **output** timeline. Everything else about layout is derived
from it.

- `src/timeline/trackStacking.ts` — the one place that answers "which video sits on
  top of which, and when?". `buildVideoStack` walks the video lanes bottom-up;
  `stackFromTracks(tracks, clips, time)` narrows that to the overlays visible at
  a given output time.
- `src/timeline/trackModel.ts` — every pure lane mutation (`addTrack`,
  `removeTrack`, `setTrackMuted`, `setTrackLocked`, `setTrackHeight`,
  `renameTrack`, `moveClipBetweenTracks`, `moveClipToVideoLayer`,
  `migrateLegacyClipsToTracks`) plus `toLegacyTimelineView`, the flattening step.
  It is the entry point: ids / defaults / lookups live in `trackBasics.ts`, the
  lane-chrome edits (`addTrack` … `renameTrack`) in `trackLanes.ts` and the
  titles-lane helpers in `titleTracks.ts`, all re-exported from here.
- `src/store/editorStore.ts` — the undoable actions the UI calls
  (`addTrack`, `toggleTrackMuted`, …). Components never mutate a `Track`.
- `src/components/TrackLaneHeader.tsx` — the lane's chrome: name, **M**ute,
  **L**ock, remove, height drag. Track state belongs here, not in the Inspector.

Two rules that used to be heuristics and are now settled:

1. **Stacking order is lane order.** The first video lane is the base sequence;
   each one above it composites on top. `Clip.layerIndex` is *derived* from that
   index for the FFmpeg filter graph — it is not an independent authoring knob,
   and the Inspector's "layer" field is a shortcut for `moveClipToVideoLayer`.
2. **`TrackItem.startTime` is the output timestamp on every video lane**, not
   just the base sequence. An overlay placed at 5s appears at 5s and ends at
   5s + its trimmed duration. Base-lane items are the one exception: their start
   times come from transition-aware segment math
   (`buildClipTimelineSegments`), because an xfade overlaps its neighbours.

`toLegacyTimelineView` stamps four **derived** fields onto the flattened clip
list that preview and export consume: `layerIndex`, `timelineStart`,
`trackMuted` and `trackLocked`. They travel on the clip so the deep export
paths (`webcodecsAudio.ts`, `ffmpeg/video.ts`) see lane state without every
call site growing a `tracks` parameter. `serializeProject` never writes them,
and setting them on a pool clip does nothing — change the track instead. The
function keeps a small identity cache: stamping necessarily allocates new clip
objects, and without it the store's `useShallow` selectors would see fresh
element identities every render and spin React into an update loop.

Lane **mute** drops a lane's audio from the preview, the WebCodecs premix and
the FFmpeg mix (as a `volume=0` segment, so the concat graph keeps one stream
per clip), and a muted lane keys no sidechain duck. It does not hide video.
Audio lanes are part of the export mix: the premix schedule is built with the
tracks, as the preview's is, and FFmpeg paths premix whenever an unmuted audio
lane holds clips (see *Lane buses* below). Lane **lock** blocks trim, drag, split and
delete; the guards live in the action hooks (`useTimelineActions`,
`useClipActions`, `useInspectorActions`), not in the components, so keyboard
shortcuts and programmatic callers are blocked too.

### Playhead

`playbackStore.playheadTime` is **output** time and has two writers: the
preview (playback tick, its scrub slider) and the timeline ruler
(`TimelineRuler` — click / drag, independent of whether the preview can run,
so Split works when WebGPU is unavailable). A ruler drag sets
`playbackStore.scrubbing`, which pauses preview playback in place.
`TimelinePlayhead` draws the line and subscribes on its own so the Timeline
does not re-render per tick. The ruler, marker and caption lanes sit in
`.timeline-axis-offset`, inset by `--timeline-gutter` (the lane-header
column, `TIMELINE_GUTTER_PX`), so one x is one time on every row.

### Edit modes (overwrite / insert / ripple / roll / slip / slide / snap)

- `src/timeline/editModes.ts` — the pure NLE edits (entry point; shared state and
  base-lane maths in `editModeCore.ts`, roll / slip / slide / ripple in
  `trimEdits.ts`, overwrite / insert / duplicate in `dropEdits.ts`). Each takes
  `{ tracks, clips, transitions }` and returns a new state or a refusal reason;
  `editorStore.commitEdit` applies it behind one `pushHistory`, so one undo
  restores placements, trims and transitions together. Deltas are output
  seconds; speed-ramped or looped clips are refused rather than trimmed
  approximately. Splitting an item duplicates the *placement* (new clip id,
  same file / object URL); covering one drops it. **Duplicate** is
  `duplicateItem`: the copy lands right after the source on the same lane
  (overlay/audio lanes follow the drop mode; the base lane always inserts, and
  the xfade that left the source now leaves the copy).
- Ripple is **lane-local** by default; `linkedRipple` also shifts every other
  non-base lane, and a locked lane that would have to move blocks the edit.
- After any edit, base-lane start times are rewritten from
  `buildClipTimelineSegments` and base xfades are re-keyed to the clip pairs
  they joined (`remapBaseTransitions`), so `TrackItem.startTime` never drifts
  from segment math.
- `src/timeline/timelineSnap.ts` — the magnet: `snapTimelineTime` /
  `snapClipStart` over playhead, clip edges, markers, caption edges and beats,
  using the beat-snap tolerance (widened to ~8px at low zoom).
- Tool / drop-mode / snap / link state is view state in `uiStore`;
  `TimelineTools.tsx` is the chrome, `useTimelineActions`
  (`handleMoveToTrack`, `handleEditNudge`, `handleRippleDelete`) the entry
  points, and the keys are in `useAppKeyboardShortcuts` /
  `KeyboardShortcutsModal`.

### Text tracks vs the caption track

Two decisions worth stating, because the type system allows other readings:

- **Captions stay their own track.** `CaptionEntry[]` is time-coded subtitle
  data with its own import/export formats and its own timeline lane
  (`CaptionLane`). It is *not* modelled as `kind: 'text'` track items.
- **`kind: 'text'` lanes are titles lanes.** Their `TrackItem.clipId` holds a
  `TextOverlay` id — the holding lane's `kind` selects which pool the id
  resolves against, which is why adding titles lanes needed no schema bump. A
  new text overlay is placed on the first unlocked titles lane at the playhead,
  so titles participate in lane mute (`visibleTextOverlays`) and ordering. Lock
  only keeps new overlays off a lane: editing an overlay already on a locked
  titles lane is not blocked yet. Overlays with no placement are always
  visible, so projects that never made a titles lane are unaffected.

### Auto-cut to music

`src/timeline/autoEdit.ts` rebuilds the main video lane so every cut lands on a
beat. `autoCutFromReference` takes an `AutoCutReference` — a clip's
`beatTimestamps` or the master audio lane, both reduced to
`{ beats, sourceOrigin, outputStart }` — and returns a new arrangement without
touching the source clips. `AutoCutPanel` (in the Library) applies it under a
single `pushHistory`, so one undo restores the prior tracks, clips and
transitions. Fewer than two beats, no B-roll, or a locked main lane all return
the input unchanged.

### Known gap

The **remote concat** ("GPU stitch", `handleGpuStitch`) sends trimmed clips to
the HuggingFace space for a resolution-normalize + concat; there is no
compositor on the other end. Eligibility is an **allow-list**
(`remoteConcatBlockers` in `renderEligibility.ts`): only plain base-lane
video clips (no fades, volume, speed, loop, reverse, stabilization, picture
transform, keyframes, key, opacity, inserts, still image or lane mute), no
transitions, finishing, captions, text overlays or master audio, and
`timelineNeedsAudioPremix` false. A new clip feature is refused until it is
added there on purpose. Anything else
refuses with a status message naming what it has; use Render for that. A clip
trimmed at the start is re-encoded (`buildTrimmedClipArgs`), because `-ss`
before `-i` with `-c copy` snaps to the previous keyframe.

### Encoder routing

`selectEncoderPath` (`src/export/encoderPath.ts`, pure) is the one decision
for canvas → WebCodecs → FFmpeg. `calculateRenderPlan` (the estimate) and
`hybridMergeClips` (the router) both call it; the estimate leaves the runtime
probes undefined. It returns `reasons` (`RenderPlan.encoderReasons`, Copy
Debug) and a `refusal` when the file would be wrong. Display P3 and HDR10
outputs never *fall* to FFmpeg (`wideOutputFfmpegRefusal`): without WebGPU,
or with a RIFE clip, they refuse; they always re-encode (no stream copy);
and a failed H.264 probe does not demote them, because it does not speak for
the HEVC / AV1 10-bit or tagged-P3 encoder `resolveEncoderCodec` picks when
the render starts (and refuses precisely). Force FFmpeg and the canvas
renderer still write Rec.709 (`wideColor: 'ignored'`). HDR10 titles and
captions are no longer refused: they composite in the working space (see
*Color pipeline*). `encoderPath.test.ts` table-tests that the estimate and
the router agree; add a row there for any new routing rule.

## Render cache, smart render and the RAM preview

Docs: `docs/render-cache.md`. Everything keys off the composition plan.

- **Keys** (`export/renderKey.ts`, pure): `frameKey(plan, ctx)` is XXH64
  (`utils/xxhash64.ts`, the reference algorithm in TS) over a canonical JSON of
  the drawn layers (clip ids, timeline indices and absolute transition starts
  removed; invisible titles / captions dropped), each clip's media fingerprint
  and frame-picking fields (trim, reverse, colour override), titles' clocks,
  the grain seed (grain on only) and `renderSettingsHash` (finishing, colour,
  size, `BUILD_ID` — a content hash of `src/`, `public/wasm/`, `public/fonts/`
  from `vite.config.ts`, `'dev'` in tests). **Key and render the
  `quantizePlan`-ed plan** (µs source times, float32 elsewhere), or a ripple's
  float noise breaks keys and frame choice. `segmentFrames` splits at structure
  changes and every 60 frames from the run start. A new compositor input that
  is not in the plan must go into the key.
- **Segmented export** (`export/renderCache/segmentedExport.ts`, deps injected,
  unit tested with fakes): copy (smart render) / hit (render cache) / render
  with a **fresh `VideoEncoder` per segment** and temporal NR reset at its
  start — that is what makes cached = uncached bit for bit. One sample entry
  per track: shared SPS / PPS → `avc1`, otherwise H.264 goes `avc3` with
  in-band parameter sets; a mismatch the plan did not foresee throws
  `SegmentConfigMismatchError` and `encodeTimelineComposite` re-runs it
  continuously. With the cache or smart render on, every WebCodecs timeline
  takes the compositor (`TimelineFrameSession`, `export/timelineFrameSession.ts`,
  which owns the SDR / HDR10 frame loop). `RenderPlan.renderCache` and
  `encoderReasons` report what ran.
- **Storage** (`renderCache/renderCache.ts`, `cacheBackend.ts`,
  `segmentRecord.ts`): OPFS `render-cache/<settingsKey>/<segmentKey>.chunk`,
  LRU under a budget (default 2 GiB) with `index.json`, planned hits pinned.
  `sharedRenderCache.ts` opens it lazily — keep the cache classes out of the
  entry chunk (the store imports it dynamically).
- **Smart render** (`smartRender.ts`): untouched full-frame H.264 base layers at
  the output size, export at 30 fps; copy from the first source key frame to
  the last closed decode-order prefix, render the rest. Cut-only timelines
  with a start-trimmed clip route to the GPU path for it
  (`smartRenderPrefersGpu`); plain cut-only stays FFmpeg lossless concat.
- **Settings** (`store/renderCacheStore.ts`, per browser,
  `clip_stacker.renderCache.v1`) reach export through
  `renderCacheConfig()` (`?no_render_cache` kill switch). UI: Export →
  *Render cache* (`RenderCacheFields`), **🗑 Clear render cache** beside Copy
  Debug.
- **RAM preview** (`webgpu/previewFrameCache.ts`, `previewWorkerCache.ts`,
  worker only): `previewCache` on a `render` snaps to 30 fps, presents a cached
  `GPUTexture` (exact `textureLoad` blit, `shaders/frameBlit.wgsl`) or stores
  the swapchain copy in the drawing task; titles are not in the key (main draws
  them). `prerender` fills without changing the shown frame; `cache-status`
  re-keys cached frames for the ruler's green bar. Main side:
  `hooks/usePreviewCacheControls.ts` (status poll, Render In→Out, idle
  background fill), `store/previewCacheStore.ts` (In / Out — Shift+I / O / X,
  Shift+Enter renders), `PreviewCacheBar`, `PreviewRenderControls`;
  `previewMetrics` has `cacheHits` / `cacheMisses` / `droppedFrames`.
- e2e: `e2e/renderCache.spec.ts` (smart render, title edit → only its frames,
  cached = uncached digests, reload, RAM preview playback with 0 dropped frames).
  The harness has `renderCache`, `previewCache` and `mp4Digest`.

## Nested sequences (compound clips)

A sequence is a timeline of its own — lanes, clips, A/B groups, base-lane
transitions, titles — that a parent places as one clip. The main timeline is
the implicit root sequence: its body is the editor's top-level fields, so a
project without sequences is exactly what it was. Captions, finishing,
colour management, master audio and the master bus stay root-only.

- **Types** (`types/sequence.ts`, `types/clip.ts`): `Sequence` /
  `SequenceBody`; a sequence clip is a `Clip` with
  `source: { type: 'sequence', sequenceId }`, an empty placeholder `File`
  and no `objectUrl`. `Clip.nested` (`NestedSequenceContent`: the inner
  timeline clips, transitions, visible titles, lanes, duration) is
  **derived** — stamped by `selectTimelineClips` through
  `resolveNestedSequences` (`composition/nestedSequences.ts`), never
  serialized. Unknown, cyclic or deeper-than-8 references stamp nothing.
- **Editor state** (`timeline/sequenceModel.ts`, pure; store actions in
  `store/editorSequences.ts`): `sequences`, `sequencePath` (open sequences,
  outermost first) and `rootStash`. Opening a sequence swaps its body into
  the top-level fields, so every existing edit, hook and undo path edits it
  unchanged; while open, its `sequences` entry is stale and
  `committedSequences` / `toCommitted` give the real one. Exit (and
  `exitToRoot`) re-sync every sequence clip's length bottom-up
  (`syncSequenceDurations`). Nest / place / create / rename / delete are one
  undo step; enter / exit push none. `EditSnapshot` carries the three
  fields, and URL revocation scans every body (`allSequenceClips`).
- **Rules**: `NESTED_SEQUENCE_MAX_DEPTH` = 8; `sequenceWouldCycle` refuses a
  placement whose sequence reaches the host. Nest needs a contiguous run on
  the main lane (overlays / titles may be anywhere) and moves A/B groups
  whole. A sequence clip cannot take speed, reverse, loops, keys, blend,
  stabilization, proxies or a picture transform (`sanitizeSequenceClip`,
  applied by `setClips` / `commitEdit` / load); fades, opacity, volume,
  trim and the PiP rect apply.
- **Preview / GPU export**: one recursive plan.
  `buildPreviewCompositionPlan` plans the sequence clip like any clip, then
  `expandNestedClipLayers` (`previewCompositionNested.ts`) replaces it with
  the nested plan at its `sourceTime` (= `parentTime − start + trimStart`):
  ids namespaced `parent>inner` (`nestedInstanceId` — never `::`, the
  decoder-cursor key separator), z inside the clip's slot, opacity
  multiplied, rects and title positions / sizes mapped into its rect, and
  titles animated on the nested clock (`PreviewTextLayer.time`). Compositors
  resolve layer ids through `withNestedInstances(clips)`, so each instance
  has its own media element / decoder cursor under the usual cap of 8.
  A transition touching a sequence clip renders as a dissolve.
- **Audio**: `buildAudioSchedule` recurses (`scheduleNested.ts`): inner
  entries are cut to the clip's trim window, shifted, namespaced, scaled by
  its volume and routed to the lane that holds it. Inner lane mute applies;
  inner lane FX / ducks do not (the parent lane's bus does). The sequence
  clip's own audio fades and automation are not applied yet.
- **Export routing**: nested sequences render only on the GPU compositor.
  `selectEncoderPath` never stream-copies them and refuses
  (`nestedSequenceFfmpegRefusal`) on Force FFmpeg, no WebGPU or no
  WebCodecs; a GPU failure refuses instead of falling back. There is no
  FFmpeg flattening and no intermediate file. Canvas and remote concat list
  them as blockers. Audio always premixes (`timelineNeedsAudioPremix`: a
  sequence clip has no file to mux). Export gates that ask about titles use
  `effectiveTextOverlays`.
- **Persistence**: `Project.sequences` (`SerializedSequence`) claims clips by
  id from the shared `clips` pool, so media embed / upload / autosave treat
  them like any clip (`projectSnapshotClips`); a sequence clip saves only
  `source`. `PROJECT_SCHEMA_VERSION` 3 (layout migration still keys on
  `NORMALIZED_LAYOUT_SCHEMA_VERSION`); a client that predates sequences
  ignores the field. On load (`applyProjectData`), malformed sequences are
  dropped, a sequence clip whose sequence is missing is skipped, and
  durations re-sync. Saves are always the whole project, even from inside a
  sequence (`selectProjectSnapshotEditorFields` reads the root from
  `rootStash`); Render exports the open timeline.
- **UI**: Library **▣ Sequences** (`SequencesPanel`: nest the checked clips /
  titles, New sequence, Open / Place / Rename / Delete), double-click a
  sequence clip to open it, `SequenceBreadcrumb` above the timeline (Main
  timeline › … › Exit to parent). Goldens: `nested-sequence`, `nested-pip`.
- **Not built**: captions / finishing per sequence, nested lane FX, a
  picture transform or keys on a sequence clip, cached renders.

## Undo history (patches, History panel, schema migrations)

Docs: `docs/undo-history.md`. One undoable domain: the editor's project
fields **plus** `settingsStore`'s finishing, export settings, colour
management and timecode (`history/projectDoc.ts`). View state (`uiStore`,
layout, playhead, preview caches) and selection alone are never steps.

- **Engine** (`src/history/`, domain, pure): `PatchHistory` keeps entries
  `{ label, patches, inversePatches, selectionBefore, selectionAfter,
  timestamp }` as Immer patches (`immer`, `historyImmer` with autofreeze off).
  `patchDiff.ts` diffs the state at an entry's start against its end
  (reference shortcut, so only what changed is walked; arrays align by `id` /
  `clipId`) — no `structuredClone` of the project anywhere. Undo / redo /
  jump apply the concatenated patch lists once.
- **Entry points** (`editorStore`): `transact(label, draft => …)` (Immer
  draft; nested transacts join the outer), `commitEdit`, `commitProjectEdit`,
  `applyFinishing` (all transacts), and the legacy `pushHistory(label)` →
  `set…` pattern, which opens a step that stays open until the next boundary
  (so async work after it lands in it). `pushHistoryDebounced(key, label)`
  joins the open step while the key repeats — coalescing by boundary, not
  by timer. A direct `settingsStore` write is its own labelled step
  ("Adjust Sharpen") unless a step is open.
- **Gestures** (`hooks/useHistoryGestures.ts`, installed by `App`): pointer
  down → up, a held key, and focus in a text field are one gesture; every
  change inside it is one step. A gesture with no recorded change adds none
  (a track-height drag is view state).
- **Object URLs**: a URL is revoked only when no live clip, A/B variant,
  master audio, open step or entry on either stack references it
  (`editorHistory.ts` `release`), so redo never brings back a revoked URL.
  Never revoke a clip's URL by hand.
- **Budget**: `HISTORY_BUDGET_BYTES` (32 MiB, estimated by
  `patchMeasure.ts`), never fewer than `MIN_HISTORY_STEPS` (50); the 500-clip
  test in `editorHistory.test.ts` pins it. A patch that fails to apply clears
  history instead of leaving it half applied.
- **Labels**: pass one to every `pushHistory` / `transact` / `commitEdit`
  ("Ripple delete Interview", "Apply preset Teal & Orange"); `ProjectOp`
  batches are labelled from `OP_LABELS` (`describeOps`). Unlabelled steps fall
  back to `describeProjectPatches`. Toolbar tooltips read "Undo …" / "Redo …".
- **History panel** (`components/HistoryPanel.tsx`, Inspector → *History*,
  lazy): one row per step with its time, current step highlighted, click to
  jump (`jumpToHistory(position)`); "Opened project" is position 0.
- **Load** goes through `resetHistory(snapshot)` with the loaded finishing /
  export / colour / timecode, so a load is never a step.
- **Schema migrations** (`project/migrations/`): `migrateProject` runs one
  pure `vN → vN+1` step per version (missing = 1) before `applyProjectData`
  coerces anything; v1 → v2 and v2 → v3 only stamp the version (the pixel
  layout conversion stays in coercion, keyed on the file's original version).
  A new schema version adds a step and a fixture under `fixtures/` with a
  test that it loads.
- Not built: the persisted op log (needs the OPFS media store, #279).

## Persistence (project snapshot, browser storage)

- `selectProjectSnapshot(editor, settings)` (`project/snapshot.ts`) is
  the one definition of what a project contains (clips, tracks, transitions,
  text, captions, master audio + markers, master bus, nested sequences,
  finishing, colour management, timecode start / rate). Manual save, remote save, autosave and the autosave hash all
  serialize it with `serializeProject(snapshot, options)`, and recovery
  restores every field. Add a project field to the snapshot, not to a call
  site; `projectSnapshotHasContent` decides whether there is anything to keep.
- `src/utils/storageKeys.ts` owns every `localStorage` / `sessionStorage` key
  (`clip_stacker.<name>.v1`; renamed keys keep their old name in `legacy`,
  read once and migrated). Use `safeGet` / `safeSet` / `safeRemove` — they
  never throw when storage is blocked or full (`safeSet` reports `quota`). A
  test fails if any other module touches storage directly.
- `RootErrorBoundary` (`main.tsx`) replaces a crashed tree with Reload /
  recover-from-autosave, Copy Debug and Try again.

## Captions / subtitles

The caption track (`CaptionEntry[]`) is separate from `TextOverlay`s: time-coded
cues that import/export as `.srt` / `.ass`. Both share `TextOverlayStyle`
(font, size, colours, box, position) — note captions anchor `x`/`y` at their
**bottom centre**, overlays at their **top left**.

Where the pieces live:

- `src/captions/subtitles.ts` — `parseSrt` / `parseAss` / `parseSubtitles`,
  `serializeSrt`, `buildAssDocument` (burn-in), `normalizeCaptions`,
  `DEFAULT_CAPTION_STYLE`. Pure string ↔ `CaptionEntry`, no FFmpeg or DOM.
- `src/ffmpeg/captions.ts` — the export passes. `buildBurnCaptionsArgs` /
  `buildSoftSubtitleArgs` are pure argv builders (that's what the tests cover);
  `applyCaptionsToRenderedVideo` runs them.
- `src/components/CaptionLane.tsx` — the timeline's **CC** lane.
- `src/components/CaptionsPanel.tsx` — the Inspector's *Captions* tab.
- `src/hooks/useCaptionActions.ts` — CRUD, import, `.srt` export.
- `src/captions/captionProvider.ts` — the auto-caption provider registry.
- `src/captions/captionSegments.ts` — `TranscriptSegment[]` → `CaptionEntry[]`
  (offsets, clamps, blank/non-speech filtering) and `mergeCaptions`. Pure; this
  is what the auto-caption unit tests cover.
- `src/captions/autoCaptionAudio.ts` — renders the audio to transcribe through the
  same `buildAudioSchedule` + `renderTimelineAudioMix` path as the export
  premix, so transcription hears trims, mute and automation.
- `src/wasm/whisperCaptionProvider.ts` + `whisperWorker.ts` + `whisperModule.ts`
  — the in-browser Whisper provider. The WASM build is optional and not
  committed (`npm run build:whisper`, `native/whisper/README.md`); missing =
  feature hidden, never a boot failure.
- `src/captions/whisperHttpCaptionProvider.ts` — the self-hosted endpoint provider.
- `src/hooks/useAutoCaption.ts` — picks a provider, runs it, writes the cues in
  one undo step. Providers are registered in `src/main.tsx` via
  `initCaptionProviders()`, so tests can `__resetCaptionProvidersForTests()`.

Two things to keep in mind when changing this:

1. **Caption export is a post-pass, not a filter-graph hook** — except on the
   compositor. Cues reach the preview and the GPU export through the
   composition plan (`buildPreviewCompositionPlan`'s `captionOptions` →
   `PreviewCaptionLayer` → `drawCaptionLayer`), so a burn-in on the WebCodecs
   path costs no extra encode. Everything else still runs on the blob
   `hybridMergeClips` returns (in `useRenderActions`): the soft `mov_text` mux
   (a stream copy, and never a burn), Force FFmpeg, and any machine without
   WebGPU. `hybridMergeClips` reports `captionsBurnedIn` so the caller skips
   the post-pass rather than burning a second copy. Do not "optimize" the rest
   away by folding `subtitles=` into the FFmpeg path only — that silently
   drops captions on the GPU and canvas paths.
2. **Burn-in depends on libass being in the core build.** `@ffmpeg/core` is
   built `--enable-libass` but *without* fontconfig, so libass can only resolve
   a family name by scanning a fonts directory — hence `fontsdir=.` plus
   `ensureFont` writing the bundled TTFs to the VFS root. The bold Roboto is
   selected with the ASS bold flag rather than by name, because its internal
   family is still "Roboto".

`Project.captions` / `Project.captionStyle` are optional, so projects saved
before captions existed still load (as an empty track). `applyProjectData`
coerces and drops malformed cues rather than throwing.

## Color pipeline

Default pixels stay Rec.709 SDR. Managed mode (Display P3, HDR10, or scene-linear Rec.2020) is `src/finishing/colorManagement.ts` plus the finishing-chain path in `src/webgpu/finishingPassChain.ts` (the managed passes are `ManagedFinishingChain` in `managedFinishing.ts`). Matrices, pass order (output transform, then display-referred grain), and the PQ-file vs SDR-preview split are in `docs/color-pipeline.md`. Force FFmpeg / canvas export sets `RenderPlan.wideColor: 'ignored'` and does not relabel the file. `shader-f16` is optional and never required.

- **HDR10 export is true 10-bit.** The export compositor's canvas is `rgba16float` (`planCanvasSurface`, `surface: 'offscreen'`), so layers composite in float before the PQ output transform. `YuvPackPass` (`shaders/yuvPack.wgsl`; CPU reference `finishing/yuvPack.ts`) packs the PQ texture into I420P10 — BT.2020 NCL, limited range (Y 64–940, C 64–960), chroma siting 0 ([1 2 1]/4 horizontally, a two-row mean vertically) — in a storage buffer; `Hdr10FrameReader` reads it through a three-slot `ReadbackRing` (pipelined `mapAsync`) into `new VideoFrame(planes, { format: 'I420P10', colorSpace: HDR10 })`. Buffers and bind groups are made once per frame size: nothing is allocated per frame (`hdr10FrameReader.test.ts` counts). The pack also has an 8-bit BT.709 `i420-bt709` mode, tested but not yet used by the SDR export.
- **HDR10 titles / captions** are drawn on the 2D text canvas and composited by `GraphicsOverlayPass` onto the scene-linear working texture before the output transform, at `ColorManagementSettings.graphicsWhiteNits` (default 203, 80–1000; Inspector → Output color). `finishing/hdrGraphics.ts` is the CPU reference.
- **HDR preview.** `useDisplayHdr` (`(dynamic-range: high)`, resolved on main and posted to the worker as `display-hdr`) → `PreviewEngine.setDisplayHdr`: an HDR10 project on an HDR display previews on an `rgba16float` / `extended` / Display P3 canvas (`pq-to-extended`); an SDR display keeps the `pq-to-sdr` downmap. A format change rebuilds the device resources through the same path device recovery uses.
- **Sources.** `importExternalTexture` takes `colorSpace` (`importColorSpaceFor`: Display P3 in managed mode, so P3 footage is not clipped to sRGB first). A clip's tags come from the file (`readVideoColorSpace`); `Clip.colorSpaceOverride` (`media/sourceColorSpace.ts`: Rec.709, sRGB, Display P3, Rec.2020 PQ / HLG) replaces them in the `VideoDecoderConfig`, which wins over in-band VUI, for the preview worker and GPU export alike. The Inspector shows "Source: Rec.2020 PQ (from file)" with an *Interpret as* select. The override is serialized; WebM-alpha tracks (Mediabunny's own decoder) and the `<video>` fallback ignore it.

## Overlay keying (chroma / luma)

`src/composition/overlayKey.ts` owns the key maths for **every** compositor. Add a
blend mode there, not in one backend.

- `keyPixel(r, g, b, key)` — the reference implementation, unit tested in
  `overlayKey.test.ts`. Chroma follows `vf_chromakey.c` (normalized BT.601
  limited-range UV distance, ramped from `similarity` over `blend`); luma
  follows `vf_lumakey.c` as `buildOverlayAlphaFilters` configures it.
- `preview.wgsl`'s `keyAlpha()` is the same function in WGSL, driven by the
  key block of the layer uniforms (`KEY_UNIFORM_FIELDS` in
  `PREVIEW_LAYER_UNIFORMS`, filled by `keyUniformValues`). It runs on
  the sampled colour *before* opacity and the fades, so a soft edge is not
  squashed by them.
- `applyKeyToImageData` is the Canvas2D export path (`drawClipLayer` pre-keys
  into a scratch canvas, since Canvas2D has no per-pixel hook).
- `buildOverlayAlphaFilters` in `overlayBlend.ts` is the FFmpeg fallback.

Because GPU export reuses the preview compositor, the shader covers the
preview *and* the default WebCodecs export. The FFmpeg filter is only reached
on the Force-FFmpeg / no-WebGPU path, so the two must agree numerically — the
limited-range chroma scale in `overlayKey.ts` is there for exactly that. The
GPU path never also runs `chromakey`; `RenderPlan.overlayKeying` records which
one ran. Transitions do not key (they composite base-layer cuts, which are not
overlays), and the MediaRecorder canvas path has no keying step at all — it
reports `overlayKeying: 'unsupported'` rather than keying silently wrong.

## Audio analysis WASM (FFT / beats)

Real-time and offline audio features use a small Emscripten module (kissfft, BSD-3-Clause) that produces frequency-band energy and beat onset envelopes for WebGPU uniforms and timeline markers.

### Layout

- `native/audio_analysis/` — C++ source + vendored kissfft; rebuild with `npm run build:audio-analysis` (requires `emcc`)
- `public/wasm/audio_analysis.{js,wasm}` — committed build artifacts (~14 KB gzipped WASM)
- `src/wasm/audioAnalysis.ts` — lazy loader + typed analyzer bindings (graceful disable on load failure)
- `src/wasm/offlineAnalysis.ts` — full-buffer / clip-load analysis → `beatTimestamps` / `bpmEstimate` on `Clip`
- `src/wasm/audioAnalysisWorker.ts` + `audioAnalysisClient.ts` — Worker offload (keep main-thread long tasks < 16 ms)
- `src/wasm/audioReactiveUniforms.ts` — shared `AudioReactive` uniform shape + WGSL snippet docs
- `src/webgpu/previewEngine.ts` — `setAudioReactive({ bass, mid, treble, beat })`; `packLayerUniforms` (`previewLayerUniforms.ts`) writes them to the `bass` … `beat` fields of `PREVIEW_LAYER_UNIFORMS` (`webgpu/uniformSpecs.ts`)
- `src/webgpu/shaders/preview.wgsl` — `Uniforms.bass|mid|treble|beat` + optional warm lift
- `src/timeline/beatMarkers.ts` + Timeline ruler — read-only beat overlay when metadata is present
- `src/export/canvasRenderer.ts` — `setWasmBassLevel()` for export parity with the same analysis source

### Adding analysis-driven shader uniforms

1. Produce energies via `createAudioAnalyzer` / worker `analyzeFrame` (or offline hop results).
2. Call `previewEngine.setAudioReactive({ bass, mid, treble, beat })` each preview frame (or clear with defaults).
3. In WGSL, read `u.bass` / `u.mid` / `u.treble` / `u.beat` (already on the preview uniform struct). For new transition shaders, either mirror those fields or include the snippet from `AUDIO_REACTIVE_WGSL_SNIPPET`.
4. Keep zeros when WASM is unavailable — shaders must remain no-ops (no crash / no visual glitch).

Do not vendor user-supplied DSP plugins; stick to kissfft (or another OSI-approved FFT) inside `native/audio_analysis/`.

## Native WASM toolchain

Three shipped Emscripten modules (plus the glue-free `media_engine_fx` build and the opt-in whisper target) share one flag file. Do not copy-paste `emcc` invocations.

- `native/toolchain.cmake` — shared SIMD / LTO / Closure / `STACK_SIZE` / `FILESYSTEM=0` / `-Wall -Wextra -Werror` (as the host build; warning flags never change the bytes) / strict C++17 / `-ffp-contract=off` (no FMA contraction, so host tests and WASM round alike) / `EXPORTED_RUNTIME_METHODS` / `INCOMING_MODULE_JS_API=locateFile,instantiateWasm`; per-module `GZIP_BUDGET`, `THREADS` (pthreads — whisper only), `EXCEPTIONS` (throw support — whisper only) and `MALLOC` (standalone modules; `media_engine_fx` uses emmalloc). It owns the optimisation flags: CMake's per-config `-O3 -DNDEBUG` defaults are cleared
- `native/CMakeLists.txt` — builds `audio_analysis`, `video_stabilize`, `media_engine` (and `media_engine_fx`) into `public/wasm/`; `-DCLIP_STACKER_WHISPER=ON` adds `native/whisper/` (whisper.cpp via its own CMake, `EXCLUDE_FROM_ALL`)
- `clip_stacker_standalone_wasm` (toolchain.cmake) — `-sSTANDALONE_WASM --no-entry`: plain `extern "C"` exports, no JS runtime, for realms that cannot load MODULARIZE glue (the AudioWorkletGlobalScope). Its only import is `env.emscripten_notify_memory_growth`; call `_initialize` after instantiating — emmalloc sets its heap up there, and skipping it makes the first allocation past the initial memory trap. Keep such modules free of static initializers
- `native/emsdk-version` — the pinned SDK (CI installs it; the committed artifacts come from it). `scripts/emscripten-flags.sh` is the cmake driver: it rejects SDKs < 3.1.64, warns above the tested major, and sends `WASM_DEBUG=1` builds to `native/build-debug/`
- `native/common/include/` — `cs_status.h` (every `int` entry point returns a `cs_status`; `cs_span_ok` bounds check), `cs_alloc.h` (`cs::Buffer` / `try_reserve` / `can_allocate`: OOM returns `CS_ENOMEM` instead of aborting under `-fno-exceptions`), `cs_math.h` (`cs::kPi`; no `M_PI`)
- `src/wasm/emscriptenLoader.ts` — the JS side of the boundary: `loadEmscriptenModule(name, factory)` (one instance per realm, transient fetch failures retry with backoff, then a cooldown instead of "disabled until reload"; a trap retires the instance) and `withHeap(mod, (heap) => …)` — **every `_malloc` goes through it**: null-checked, views rebuilt from the current buffer after each call, everything freed when the scope ends; null on OOM so callers fall back. `CS_STATUS` mirrors `cs_status.h`
- `scripts/wasm-size-check.sh` — **fails** if gzip(`.wasm`) exceeds 200 KB
- `native/host.cmake` + `-DCLIP_STACKER_HOST_TESTS=ON` — host (non-Emscripten) test build with `-Werror`; `scripts/test-native.sh` drives it
- **The allocator is not load-bearing**: `media_engine` (dlmalloc) and `media_engine_fx` (emmalloc) run the same bus code, and `allocator_tests` runs the all-FX bus golden under a poisoning, address-shifting `operator new` and requires it bit-identical to the system allocator's (`native/README.md` explains why that, not a host emmalloc link, is the evidence). Keep engine state in value-initialized storage (`std::vector`, `emplace_back()`, `new T()`)
- Configure exports `compile_commands.json` (linked to `native/compile_commands.json`, gitignored); `native/.clangd` points clangd at it — run clangd with `--query-driver=**/em++`
- CI `wasm` job installs `native/emsdk-version`, runs `npm run build:wasm` and fails on any `public/wasm` diff or stray file; the `native-host` job runs `scripts/test-native.sh`, which ctests every module, then `scripts/clang-tidy-native.sh` (`video_stabilize`'s pure matrix / smoothing helpers live in `stab_math.h`)

Keep WebGPU as the pixel owner. Do not fold video frames into this engine.

## Audio service (one real-time context, one decoder)

- `src/audio/audioService.ts` — the app's only real-time `AudioContext`
  (`getAudioContext()`): lazy, resumed by the first pointer / key gesture,
  closed on `pagehide` (suspended for the back/forward cache). Playback,
  `useMediaVolume` and the legacy canvas export's audio-reactive analyser
  share it; none of them closes it — they disconnect their nodes.
  `context.boundary.test.ts` fails if anything else constructs one.
- **Latency class.** `'interactive'` by default; the playback manager asks for
  `'balanced'` while the bus-graph worklet is in the graph. A context's hint is
  fixed at construction, so `applyPreferredLatency(idle)` replaces the context
  only at an idle Play and only when no media element is bound to it
  (`noteElementBinding`: a `MediaElementAudioSourceNode` ties its element to
  its context for good). `onAudioContextReplaced` listeners rebuild their
  nodes; decoded `AudioBuffer`s are context-free and kept.
- **Decoding** goes through `decodeAudio(source, { sampleRate })`
  (`src/audio/decodeAudio.ts`): an `OfflineAudioContext` at 48 kHz by
  default, so beat times, waveform peaks and export PCM no longer depend on
  the output device's rate. Whisper decodes at 16 kHz the same way. Nothing
  else calls `decodeAudioData` (the boundary test checks).
- **Playhead = what is heard.** `heardContextTime` uses
  `getOutputTimestamp()` (extrapolated, never ahead of `currentTime`), else
  `currentTime − outputLatency`; the playback clock then subtracts the bus
  graph's look-ahead and the user's offset.
- **A/V offset** (`src/store/audioSyncStore.ts`, ±500 ms in 5 ms steps) is
  per-browser view state (`clip_stacker.audioSyncOffset.v1`), never in a
  project. UI: the **A/V ms** field in the preview controls
  (`AudioSyncOffsetControl`; double-click resets).

## Media engine (timeline PCM mix)

C++ owns the export premix DSP: polyphase resample, volume/pan automation curves, fades, streaming mix. Live preview still uses the Web Audio graph; FFmpeg remains AAC/exotic-demux fallback.

### Layout

- `native/media_engine/` — `audio_mix.cpp` (`mix_timeline_audio_range`: schedule chunk → stereo f32, curves, pan law; JS passes the PCM blob length as `pcm_floats` and every slice is bounds-checked against it), `resampler.cpp` (64-tap polyphase sinc, SIMD128; linear kept behind `MIX_FLAG_LINEAR_RESAMPLE`), `time_stretch.cpp` (WSOLA, see *Variable speed remapping*). No bindings file: `EXPORTED_FUNCTIONS` is the binding layer
- `native/media_engine/tests/` — host ctest suite (THD+N goldens, chunk bit-equality, curve/pan parity, time stretch)
- `public/wasm/media_engine.{js,wasm}` — committed artifacts (gzip budget 200 KB)
- `src/wasm/mediaEngine.ts` — `openTimelineMixStream` (chunked; uploads only the source frames each chunk reads, each chunk in one `withHeap` scope, acquires/releases clip PCM lazily), `mixTimelineAudio` (whole buffer); lazy load, graceful disable
- `src/export/webcodecsAudio.ts` — `encodeScheduleAudioStreaming` feeds chunks straight to `AudioEncoder` (no length cap); `renderTimelineAudioMix` prefers WASM; OfflineAudioContext fallback (≤ `MAX_OFFLINE_AUDIO_SECONDS`)
- **Export premix runs in a worker.** `src/audio/audioRender.worker.ts` runs `openTimelineMixStream` (and the bus session / meter); `src/audio/audioRenderClient.ts` (`openMixStream`, the `MixStream` shape export uses) calls `open` with the schedule, answers the worker's `need-pcm` event from the main-thread provider (decoding needs `OfflineAudioContext`, which workers lack) in 4 MB `pcm-part` slices with a yield between them, and keeps one `pull` ahead so the worker mixes the next chunk while main encodes. Protocol: `audioRenderProtocol.ts`. Page parameters (`?media_engine_resampler`, `?wasm_debug`) are resolved on main and passed in; `?no_media_engine` never starts the worker. No Worker (tests) or a failed start → the same stream in this realm; a worker that dies mid-export fails the stream, and export falls back as for any engine failure. Output is bit-identical to the in-realm stream (`audioRenderClient.test.ts`).
- Kill switch: `?no_media_engine` (curves and everything else go back to OfflineAudioContext). Debug: `?media_engine_resampler=linear`.
- Keyframe semantics must match `sampleKeyframes` / `applyGainEnvelope` (`src/audio/gainEnvelope.ts`, the TS twin of `fade_gain` / `Curve` / `Panner`) / `StereoPannerNode`; change both sides together. Packed strides in `audio_mix.h` are mirrored in `mediaEngine.ts`.
- **Insert effects** (`Clip.audioEffects`, `src/audio/audioEffects.ts`): ≤ 4 RBJ biquads then one compressor per clip (`native/media_engine/src/eq.cpp`, `dynamics.cpp`), after resample and before the volume curve; a look-ahead true-peak **bus limiter** from `ExportSettings.masterLimiter` (off by default). They are effect-block rows (`MIX_FX_STRIDE`) plus four fields on an fx entry (`MIX_ENTRY_FX_STRIDE`, `MIX_FLAG_EFFECTS`; the fourth routes it to a lane bus), run through a stateful `mix_fx_session_*` (contiguous calls from frame 0; the bus reads `mix_fx_session_latency` frames ahead). No enabled block, no bus processing and no limiter → the stream stays on `mix_timeline_audio_range`, byte-identical to before (host test pins it).
- Preview gets inserts from the same C++: `src/audio/processedAudioCache.ts` runs `insert_chain_*` over a copy of the decoded buffer. Never add `BiquadFilterNode` / `DynamicsCompressorNode`; with the media engine off, inserts are bypassed everywhere. The limiter is export-only. FFmpeg paths premix whenever `timelineNeedsAudioPremix` (automation, inserts, limiter, lane buses, loudness, audio lanes).
- No pthreads until the mix is multi-threaded by design; COOP/COEP is already paid for FFmpeg.

Do not add more DSP inside `canvasRenderer` or FFmpeg `filter_complex` for mix/fade/resample this engine should own.

## Lane buses, master bus and loudness (media engine)

Every lane that can carry audio is a bus. The bus stage is C++
(`native/media_engine/src/fx/bus.cpp`, `BusGraph`), run by the export premix
(`mix_bus_session_create`) and, live, by the preview's AudioWorklet
(`bus_graph_*` in the glue-free `media_engine_fx.wasm`): one implementation,
so preview and export process identical samples (a 10 s all-FX chain nulls
bit for bit in `audioFx.parity.test.ts`).

```
lane input -> lane chain -> delay compensation -> sidechain duck --+
direct (unrouted) input -> delay compensation --------------------+-> sum
sum -> master chain -> output gain (loudness) -> final limiter -> meter -> out
```

- **Model** (`src/audio/audioBus.ts`, pure): `Track.audioFx` (ordered
  `BusEffect[]`: EQ ≤ 8 bands incl. low-pass, compressor, gate, de-esser,
  true-peak limiter, and the restoration kinds — see *Audio restoration*;
  ≤ 8 effects), `Track.duck` (absent = the legacy
  `BED_DUCK_LINEAR` step on audio lanes, `'off'`, or a sidechain duck under
  another lane), `Project.masterBus` (`fx`, `loudness` target). All optional:
  no schema bump; coerced on load (malformed effects dropped, fields
  clamped). Undo: `editorStore.setTrackAudioFx` / `setTrackDuck` /
  `setMasterBus` push one step (drags coalesce with a key); locked and titles
  lanes refuse.
- **Plan** (`src/audio/fxGraph.ts`): packs the lanes in timeline order except
  that a duck's key lane must come first (the engine runs lanes in packed
  order, frame by frame); a missing / self / cyclic key drops that duck. Text
  lanes are not buses. Entries route by `AudioScheduleEntry.trackId`.
- **Engine rows** (`audio_mix.h`, mirrored in `mediaEngineLayout.ts`):
  `MIX_FX_STRIDE` 15 (adds HOLD, RANGE_DB, KEY, AMOUNT, MODE), kinds 7–10
  (low-pass, gate, de-esser, ducker), 11–14 (restoration), `MIX_BUS_STRIDE` 3 (first row, row count, flags),
  `MIX_ENTRY_FX_BUS`. A ducker row in a lane's range runs after the chain and
  delay compensation.
- **Output taps (stems)**: `MIX_BUS_TAP` on a lane row (and
  `MIX_BUS_FLAG_TAP_DIRECT` for the direct input, last) taps what that lane
  adds to the master sum — post chain, delay compensation and duck — through
  a delay line of the master chain + final stage look-ahead, so tap frame N
  is output frame N; with no master stage the taps sum to the master within
  1 ulp. `bus_graph_process_taps` / `mix_bus_session_range` write them
  (tap-major, interleaved); a tapped layout always keeps its graph; untapped
  graphs run the original loop, bit-identical. TS: `planBusGraph(…,
  { tapTrackIds, tapDirect })` → `TimelineMixChunk.taps` (transferred from
  the render worker), `meterTaps` → `readTapMeters()` (one `loudness_meter_*`
  per tap). The preview never taps (`busLayoutMessage` clears the flags).
- **Limiter** is true peak: detection on 4× oversampled audio using the
  mixer's own polyphase sinc (`TruePeakDetector`, 32 frames of delay), a
  0.05 dB detection margin (ten times the worst overshoot the host battery
  measures without it), then a sample clamp. Latency = 32 + look-ahead (≥ 32).
- **Meter** (`native/media_engine/src/fx/loudness.cpp`): BS.1770-4 K-weighting at any rate,
  100 ms grid, momentary / short-term, gated integrated, EBU Tech 3342 LRA,
  true / sample peak. Readings are chunk-invariant. The graph meters its
  delivered output (skipping its own priming frames).
- **Export** (`src/export/exportAudioBus.ts`, `webcodecsAudio.ts`): with lane
  FX, ducks, master FX or a loudness target the premix runs the bus graph; a
  target makes it two passes — meter, then `target − measured` as a static
  gain plus a true-peak limiter at the target's ceiling (it replaces
  `ExportSettings.masterLimiter`). `RenderPlan.audioFx` (`engine` /
  `offline-fallback` / `none`) and `RenderPlan.loudness` report what ran.
  OfflineAudioContext fallback mixes dry. Auto-caption audio stays pre-bus,
  except that a lane's denoiser is applied to its clips (`withLaneDenoise`).
- **Preview** (`src/playback/busRouting.ts`, `src/wasm/audioFx.ts`,
  `public/worklets/audio-fx-processor.js`): each lane sums into one input of
  a bus-graph `AudioWorkletNode` (inputs = lanes + direct, ≤ 32); the main
  thread compiles `media_engine_fx.wasm` and posts the `WebAssembly.Module`.
  Parameter edits retune in place (`bus_graph_update`); a lane-set or order
  change builds a new node and reschedules sources. Without FX (and no LUFS
  meter open) the graph is not inserted at all. The playhead subtracts the
  graph's look-ahead. `?no_audio_fx` / a failed load → dry preview with an
  "FX not previewed" badge; never a `DynamicsCompressorNode` stand-in.
- **UI** (`src/components/audio/`): lane header **FX** → lane bus dialog
  (chain editor, "Duck under", gain-reduction meter); Master row FX + **LUFS**
  meter; Export → **Loudness** target.
- Every recursive DSP path flushes values below 1e-30 (WASM has no FTZ/DAZ);
  `silence_after_a_tone_stays_out_of_subnormals` guards it. Between stages
  `flush_sample` also zeroes NaN / inf, so one bad input cannot poison a
  graph (the property harness found that).
- **Real-time safe.** `bus_graph_process` (and `_process_taps`) / `update` /
  `meters` / `reset`, and a warmed-up `mix_bus_session_range` at a fixed chunk
  size, never allocate (`rt_safety_tests` counts `operator new`): `BusChain::matches`
  compares rows in place, loudness gating is a 0.1 dB histogram (−70 … +5
  LUFS, O(1) memory and read cost — flat over a 4 h programme, within 0.1 LU
  of exact gating), and gain-reduction meters keep only the minimum linear
  gain, converted to dB on read. The limiter's true-peak taps are generated
  data (`true_peak_taps.inc`, `npm run gen:true-peak-taps`), not a table built
  at create (−525 KB of BSS in `media_engine_fx`). Graph build is a few µs.
- **Control rate.** Compressor and de-esser compute gain every
  `kControlFrames` (16) frames and interpolate in between (the compressor's
  detector still runs per frame; its ramp is extrapolated one block ahead so
  it does not trail). `control_rate_*` tests bound the deviation from the
  per-sample reference; goldens were re-baselined with it.
- Frame positions crossing the JS boundary (`mix_timeline_audio_range`,
  `mix_fx_session_range`) are `double` (exact integers to 2^53), validated
  and carried as 64-bit in C++, so a long programme never wraps an `int`.
- Not built yet: keyframe automation of bus FX parameters, gate / de-esser on
  clip inserts, sends / aux buses.

## Audio restoration (media engine: RNNoise, de-hum, de-plosive, de-click)

Repair DSP lives in the engine, not in FFmpeg filters, so the preview hears
what export writes. `native/media_engine/README.md` has the DSP and
`include/restoration.h` the C API.

- **Kinds** (`MIX_FX_*`, mirrored in `mediaEngineLayout.ts`): 11 `DENOISE`
  (RNNoise v0.1.1, `native/third_party/rnnoise`, BSD-3, upstream files
  unmodified + `bridge/`), 12 `DEHUM` (mains notches + ≤ 8 harmonics),
  13 `DEPLOSIVE` (adaptive low cut), 14 `DECLICK` (Burg AR(32) +
  least-squares interpolation; clip-only, offline). The row grew AMOUNT and
  MODE (`MIX_FX_STRIDE` 15); append fields, never reorder.
- **Lane / master buses** take denoise, de-hum and de-plosive like any bus
  effect (`audioBus.ts`, `RestorationFxFields`), automatable through the
  registry. The denoiser is `DENOISE_LATENCY_FRAMES` (960) late — the FIFO
  plus RNNoise's own overlap-add — and the graph's delay compensation covers
  it. Stereo: the network runs on mid, the same gains go to side. RNNoise
  states are pooled (`rnnoise_states_are_pooled_across_graph_builds`), so
  `bus_graph_process` stays allocation-free (`rt_safety_tests`).
- **Clip restoration** (`Clip.audioRestoration`, `audio/audioRestoration.ts`)
  is an offline **source-domain** pass, not an insert: the decoded buffer is
  restored in the offline DSP worker (`timeStretch.worker.ts`'s `restore`,
  `restoration_session_*`) and cached by `RestoredAudioCache` under the
  remap cache's `source()`, so preview, premix, stems and the
  OfflineAudioContext fallback all hear the restored audio, and time remap
  runs on it. Its key is `restorationSignature`; an absent or all-off block
  is the original buffer (no schema bump). `?no_media_engine` bypasses it
  everywhere. UI: Inspector → *Restoration* (`InspectorClipRestorationSection`,
  **Detect mains** = `hum_detect`), one undo step per coalesced edit.
- **Voice** — RNNoise's per-hop voice probability (`voice_detector_*`,
  `voiceProbabilities`). A ducker row with `MODE` = `MIX_DUCK_KEY_VOICE`
  (`Track.duck.keyMode: 'voice'`, *Key on* in the duck picker) ducks only
  while the key lane's 400 ms mean probability is ≥ 0.5, with a 0.2 s
  look-ahead added to the graph, so knocks and beeps do not duck the bed.
- **Match loudness** (Library panel `LoudnessMatchPanel` →
  `actions/audioRestorationActions.ts` `matchClipLoudness`): measures each
  clip's trim window, post-restoration and pre-volume, with the BS.1770 meter
  in the worker (`analyze`), optionally gated to hops with voice ≥
  `DIALOGUE_VOICE_PROBABILITY`, and sets `Clip.volume` (0–2) in one
  `commitProjectEdit`. Locked lanes, volume automation and silent clips are
  skipped with a reason.
- **Spectrogram** — gpu-chores `stft_magnitude` (`docs/gpu-chores.md`):
  2048-point radix-2 in workgroup memory, f32 dB readback, CPU golden and
  kiss_fft parity (`e2e/shaders.spec.ts`). `components/audio/SpectrogramView.tsx`
  (lazy, under the Restoration section) shows before / after on a shared
  scale. A lane spectrogram is not built.
- **Size** — RNNoise's weights are most of both modules (`media_engine` ~158 KB,
  `media_engine_fx` ~137 KB gzip, budget 200 KB); a new model or kind must be
  measured against the budget, not raise it.
- RNNoise is trained at 48 kHz (the engine's rate); it reads synthetic white
  noise as part voice, so unit tests use brown / pink noise.

## Automation (parameter registry, curve v2, graph editor, recording)

Docs: `docs/automation.md`. One curve model for every keyframed parameter.

- **Registry** (`src/automation/params.ts`): one `AutomatableParam` per
  parameter (`id`, label, unit, range, default, interpolation, `owner`,
  `runtime`, `clock`). Clip / title lanes register the existing props; bus
  params are generated per effect kind, finishing params from
  `FINISHING_PASS_SPECS` (a new numeric finishing field is automatable with no
  extra code), transitions from `transitionSlots.ts` (kept apart so eager code
  does not pull the registry). `paramAccess.ts` reads / writes any lane by id
  + `ParamTarget`; the Inspector, graph editor, lane row and the `setKeyframes`
  op all go through it. Storage stays where it was (`Clip.keyframes` /
  `automation`, `TextOverlay.keyframes`) plus optional `AutomationMap`s on
  `Track`, `MasterBusSettings`, `FinishingSettings` and `ClipTransition`, keyed
  `automationKey(paramId, effectId?)`. No schema bump. Removing a bus effect
  drops its curves (`pruneEffectAutomation`, also on load / save).
- **Curve v2** (`curve.ts`): `Keyframe.interp` (`hold` / `linear` / `bezier`)
  + value-space handles (`inT` / `inV` / `outT` / `outV`). **A key without
  `interp` samples exactly as before** — keep it that way (goldens). Packed
  layout, shared by TS, C++ (`native/media_engine/src/curve.{h,cpp}`) and WGSL
  (`webgpu/automationCurve.ts`): 7 doubles per key `[t, v, kind, x1, y1, x2,
  y2]` for the segment leaving the key; kinds 0 linear, 1 CSS bezier, 2 / 3
  bell, 4 hold, 5 value bezier. Change all three together; `curve.parity.test.ts`
  (TS vs WASM, 1e-6) and `e2e/shaders.spec.ts` (TS vs the device) pin them.
  `compileCurve` caches per array in a `WeakMap` (keyframe arrays are
  immutable — never mutate one in place) and `sampleKeyframes` never
  allocates (the 1M-sample benchmark in `curve.test.ts`).
- **Engine** (`audio/busAutomation.ts` → `MIX_AUTO_STRIDE` rows, mirrored in
  `mediaEngineLayout.ts`): `BusGraph` samples curves every `kControlFrames` of
  timeline time and retunes stages in place (click-free, allocation-free).
  The worklet gets the layout as `automation` and play / seek as `transport`
  (`bus_graph_set_position`); export calls `mix_bus_session_set_automation`.
  Preview and export null (`audioFx.automation.test.ts`).
- **GPU**: finishing is resolved per frame by `resolveFinishingAt` in both
  compositors (keyed values join the render-cache key); transition
  `custom0`–`3` curves are uniforms after the static block
  (`CURVE_KEYS_UNIFORM_OFFSET`, ≤ 16 keys per slot, evaluated in `vs_main`).
- **UI**: `components/automation/` — `KeyToggle` (◇ / ◆), `AutomatedFxField`
  (every bus FX / duck field, under `BusAutomationScope`), `BusAutomationLane`
  (lane header **A**), `GraphEditor` (**Graph** in the timeline tools; SVG,
  canvas beyond 2000 keys), `FinishingAutomationPanel`. The bus dialogs,
  lane row and graph editor are lazy (entry chunk budget). View state is
  `store/automationViewStore.ts` (never serialized).
- **Recording** (`recording.ts`, `hooks/useAutomationRecorder.ts`): read /
  write / touch / latch per lane; a pass records on playhead ticks and commits
  once on stop through `actions/automationActions.ts` →
  `editorStore.commitProjectEdit` — one undo step per pass, drag or command.
- Not built: curves on clip inserts / sends / loudness, recording into clip,
  title or finishing lanes, a ◇ on every individual finishing slider.

## WebGPU transitions

Transitions are WGSL fragment-shader bodies spliced into one shared template,
so adding one is a `TransitionDef` object and ~5-20 lines of WGSL.

- `src/webgpu/transitions/shaderTemplate.ts` — the preamble/postamble, the
  `TransitionUniforms` struct, and the `sampleFrom` / `sampleTo` /
  `sampleMask` / `sampleMaskLuma` helpers a body may call.
- `src/webgpu/transitions/registry.ts` — the `TransitionDef` list. Drives the
  picker (`listTransitionOptions`), the preview pipeline, and the FFmpeg
  fallback (`getXfadeName`).
- `src/webgpu/transitions/transitionPass.ts` — pipeline cache (one pipeline
  per transition id, LRU-capped), uniform packing, and the wipe-mask texture.
- `src/webgpu/transitions/customShader.ts` — the parametric "Custom (WGSL)"
  transition: validation, content-addressed registration, sandboxed compile.
- `src/components/TransitionEditor.tsx` — type picker, per-transition params,
  and the custom-WGSL textarea.

Adding a transition:

1. Write the WGSL body. It must assign `result` (a `vec4<f32>`) and may read
   `uv`, `u.progress`, `u.resolutionX/Y`, and `u.custom0`-`u.custom3`.
2. Add a `TransitionDef` to `REGISTRY_LIST` with a stable `id`, a `label`, a
   `description` (the picker tooltip), and an `xfadeName`.
3. Expose tunables as `params` — they map **positionally** to `custom0`-`custom3`
   (`resolveCustomUniforms`), so slot order is the array order. The editor
   renders a number input per entry automatically.
4. Add a smoke-render case to `registry.test.ts`.

Two things to keep in mind:

1. **`xfadeName` is not decoration.** Export only uses the WGSL when the
   WebGPU path runs; `buildTransitionFilterComplex` falls back to FFmpeg's
   `xfade` for the CPU path, so every transition needs the closest real xfade
   name. There is no "unsupported transition" error — a missing entry silently
   exports as a plain `fade`.
2. **Custom shaders are user input.** The WGSL a user types is only ever
   spliced into the single `result = (...)` slot, and `validateCustomExpression`
   rejects the syntax that would let it escape (statements, comments,
   attributes, declarations, control flow). Keep that check in front of any new
   path that compiles a user expression. Invalid WGSL falls back to the base
   `custom` dissolve rather than throwing, so live typing never breaks playback.

The `lumaWipe` boundary comes from a mask texture bound at
`@group(0) @binding(4)`, never from clip content, so an HDR (>1.0) source
can't push the wipe threshold out of range. The cache ships a procedural
diagonal ramp; `previewEngine.setTransitionMask(bitmap)` replaces it (upload
once per project load, as `lutPass` does with LUTs).

## Video stabilization (WASM optical flow)

Camera-shake removal: a native module measures the camera path with sparse
optical flow, and the correction rides through every render path as a 2x3
affine. Enabled per clip with the Inspector's **Stabilize** toggle.

### Layout

- `native/video_stabilize/` — C++ source (no vendored deps); rebuild with
  `npm run build:video-stabilize` (requires `emcc`). See its README for the
  algorithm and the matrix convention.
- `public/wasm/video_stabilize.{js,wasm}` — committed build artifacts (~16 KB gzipped)
- `src/wasm/videoStabilize.ts` — lazy loader + typed bindings (graceful disable on load failure)
- `src/media/stabilizePipeline.ts` — decode → downscale → analyse; `computeAnalysisPlan` picks the resolution and sampling rate
- `src/media/stabilization.ts` — pure helpers: sampling, pixel-affine conversion, `.trf` serialization
- `src/hooks/useClipStabilization.ts` — runs analysis once per toggled-on clip in the background
- `src/webgpu/shaders/preview.wgsl` — `applyLayerWarp()` on the source UV (the matrix is composed with the picture transform first — see *Clip picture transform* below)
- `src/webgpu/transitions/shaderTemplate.ts` — the same warp inside `sampleFrom`/`sampleTo`
- `src/export/canvasRendererLayers.ts` — the Canvas2D equivalent via `ctx.transform`

### The matrix is an inverse warp in normalized UV

`[a, b, tx, c, d, ty]` maps an **output** UV to the **source** UV it should
sample, about the frame centre, with aspect and auto-crop already folded in.
That is what lets one array serve the preview, GPU export, and canvas export at
different resolutions. The CPU paths invert it (`stabMatrixToCanvasTransform`)
because `drawImage` pushes pixels the other way. Identity is `[1,0,0,0,1,0]`,
and every unstabilized path passes exactly that.

### Four things to keep in mind

1. **Analysis covers the whole source, never the trim window.** Matrix index
   maps directly to source time, so dragging a trim handle costs nothing.
   Scoping analysis to the trim would mean re-running optical flow on every
   trim edit — the most frequent edit there is.
2. **The matrices are not serialized.** Only `SerializedClip.stabilize` (the
   toggle) round-trips; a 60 s clip's matrices are tens of KB and are fully
   derived from the source. `useClipStabilization` refills them on load, which
   is why a freshly loaded project shows "Analysing camera motion…" again.
3. **Stabilization must be applied in the transition shader too.** It lives in
   `sampleFrom`/`sampleTo`, not in a transition body, because otherwise a
   stabilized clip snaps back to shaky for the length of every crossfade. Any
   new render path that samples clip pixels needs the same treatment.
4. **Analysis is two-phase and the smoother is centred.** Nothing is knowable
   until `finalize()`; `getMatrix` before that returns identity by design, not
   as an error. Do not try to make it streaming.

### FFmpeg export

`serializeTrf` / `buildVidstabTransformFilter` produce a `vidstabtransform`
input file, but **`@ffmpeg/core` is not built with libvidstab**, so that path
only works against a custom core. The shipped export paths warp on the GPU
(WebGPU export reuses the preview renderer) or through the Canvas2D transform,
which is why stabilization survives whichever encoder `hybridMergeClips` picks.

## Clip picture transform (rotation / scale / anchor)

One inverse 2x3 per layer sample. `src/composition/clipTransform.ts` composes the
stabilization matrix with the authored picture transform into a single
`warpMatrix` in the layer rect's centred UV — the same `[a, b, tx, c, d, ty]`
convention as stabilization. Preview, GPU export, transitions and Canvas2D all
consume that one array; identity is still `[1, 0, 0, 0, 1, 0]`, and a plain
layer carries no warp fields at all.

- **Authoring.** `rotation` (degrees, clockwise), `scaleX` / `scaleY`,
  `anchorX` / `anchorY` (pivot, 0–1 of the rect) are keyframe-only lanes on
  `ClipAnimatableProp`; an omitted lane is identity, so old projects do not
  move and no schema bump was needed. `x` / `y` / `width` / `height` remain
  the rect letterboxing and PiP use; the transform moves the picture within
  it. Sampled by `resolveAnimatedPictureTransform` (`animatedLayout.ts`);
  `setPictureTransformValue` is the one edit helper (Inspector fields and the
  preview's round rotate handle).
- **Multiply order.** Stabilize first, then the authored move — as an inverse
  lookup, `warp = stab ∘ picture⁻¹` (`composeLayerWarp`). The forward matrix
  is built in pixels and normalized back, so rotation stays rigid on a
  non-square rect.
- **Leaving the rect.** When the authored transform is not identity the layer
  also carries `pictureMatrix` (forward). The preview shader then rasterizes
  `pictureBounds` instead of the dest rect and masks samples outside the
  picture (`warpMask`, 1 px fwidth edge); the transition template masks per
  side with a hard edge (bodies may sample from non-uniform control flow).
  Stabilization alone keeps its clamp-to-edge.
- **Canvas2D** applies `stabMatrixToCanvasTransform(warpMatrix)` over the
  layer rect when a picture transform is present (the inner letterbox rect
  otherwise, as before).
- **Base-lane rects.** Transform lanes are not layout lanes
  (`clipHasLayoutKeyframes`), so rotating a base clip does not shrink its rect
  to the source size.
- **FFmpeg fallback.** `scale` + `rotate` only (`buildFfmpegPictureFilters`,
  `buildFfmpegFramePictureFilters`), routed through the compositing graph,
  at the first keyframe. `RenderPlan.pictureTransform` records `gpu` vs
  `ffmpeg`, and `pictureTransformGaps` lists what FFmpeg loses — notably the
  stabilization warp on a rotated clip (no libvidstab). The MediaRecorder
  canvas encoder is demoted for transformed clips rather than dropping them.
- **Not here.** Morph (RIFE) transition segments are drawn unwarped. A
  nested sequence clip takes no picture transform yet (`sanitizeSequenceClip`
  strips it); it, corner-pin and crop should add rows to this warp, not a new
  layout language.

## GPU device hygiene and profiling

- **Features.** `requestedOptionalFeatures` asks only for what a code path reads: `shader-f16`, plus `timestamp-query` under `?gpu_profile`. Nothing else is requested.
- **Fallback adapters** (SwiftShader / WARP, `adapter.info.isFallbackAdapter`) are reported in the probe and Copy Debug and refused for the on-screen preview (`assertPreviewAdapter` → `FallbackAdapterError`) unless `?test_harness` (CI runs on SwiftShader). Export may use one.
- **Device loss** recovers with backoff 250 ms → 500 ms → 1 s → 2 s → 4 s and gives up after 5 attempts (`gpu-recovery-failed`, "WebGPU device lost repeatedly…"); a device that lived ≥ 30 s resets the count.
- **Main-thread probe** stops at `requestAdapter` (`probeWebGpu({ device: false })`); the adapter is reused by the first `acquireGpuContext`, and the device is created by the first export or text fill. The preview worker probes when main's `configure` call arrives (profiling + fallback flags) and answers it with the probe.
- `captureStillFrame` caches one `VideoFrame` per `<img>` (cloned per call, redrawn when `src` changes, released by `ClipMediaPool.remove`); `textFill` configures through `canvasConfiguration()` like every canvas.
- **`?gpu_profile`** (`webgpu/gpuProfiler.ts`): GPU time per finishing pass, compositor, transition and export readback, from timestamp queries written by empty compute passes (no pass class knows about it), resolved through a three-slot readback ring (a busy frame is skipped, never stalled) into a per-label moving average. One profiler per realm; the worker returns its snapshot with each `render` result. Shown in `previewMetrics.gpuPassMs`, Copy Debug (*GPU profile*) and `GpuProfileOverlay` under the Effects Stack. Chrome quantizes timestamps to 100 µs.

## gpu-chores (import / library pixel work)

TypedArray image chores for clip import and library UX — luminance histogram, downsample-for-thumbs, optional blur. This is **not** FFmpeg encode/decode, **not** kissfft audio analysis, and **not** the WebGPU preview compositor (#114 / #118 / #187).

### Layout

- `src/gpu-chores/` — local stub of the shared `runJob({ op, prefer: 'auto' })` API
- Kernels: `luma_histogram_bt709` (256-bin Rec.709, Chromashift-compatible), `vectorscope_uv` (128² Rec.709 CbCr scatter, CPU golden in `cpu/vectorscope.ts`), `downsample_2d` (bilinear thumbs), `separable_blur` (UI soft masks), `stft_magnitude` (audio spectrogram: mono samples + hop → f32 dB rows; see *Audio restoration*)
- Backend order: adopt the **existing** preview `GPUDevice` (never `requestDevice()` from chores). If that device lives in the OffscreenCanvas preview worker, main thread posts an `ImageBitmap` (`chore-jobs`) and reads back aggregates only. Then chores Worker (TS golden) → main-thread TS. WebGL2 is not used (one GPU API per working set).
- Break-even: GPU only at ≥ 1 megapixel (`prefer: 'auto'`); `vectorscope_uv` shares the histogram threshold (one atomic add per pixel, ≤ 64 KiB readback). Small stills stay CPU. Kill switch: `?no_gpu_compute`.
- `GpuChoreJob.texture` passes an **already-resident** `GPUTexture` (the preview scopes' copy of the composed frame) instead of uploading pixels. WebGPU-only, borrowed — `runWebGpuJob` never destroys a caller-supplied texture.
- Diagnostics: `gpuComputeAvailable()` / `formatGpuChoreDiagnostics()` (inspector + Copy Debug). **WebGPU is required for GPU preview**; a failed adapter/device probe hard-fails the preview pane (Canvas2D is not the GPU fallback). Chores never `requestDevice()` after a failed probe.

Do not keep a second WebGL context for histograms. Keep COOP/COEP and the production CSP unchanged (workers already allowed via `worker-src 'self' blob:`).

## Live preview frame sourcing and scopes

The preview worker decodes its own frames. Main never seeks a hidden `<video>` on the happy path.

**One preview stack.** Any timeline with a video clip — a single clip
included — previews through `TimelineCompositorPreview`, the same composition
plan export draws (titles, captions, stabilization, finishing). There is no
separate single-clip preview; only an audio-only selection gets a plain
`<audio>` player. The playhead is always **output** time — convert with
`resolveClipOutputWindow` / `sourceTimeAtOutputLocal` before treating it as a
source timestamp (Split does).

**GPU devices are per realm.** `gpuDevice.ts` shares one device per JS realm:
main (export, text fill, main-thread preview fallback) and the preview worker
each own one. The worker forwards `gpu-error` / `gpu-lost` / `gpu-recovered` /
`gpu-recovery-failed`; main logs them via `recordRemoteGpuError` (Copy Debug
tags the realm) and the preview follows its compositor's `onDeviceState`,
never main's `onGpuDeviceLost`.

### Decoder-backed preview (`src/webgpu/`)

- `previewDecoderSource.ts` — worker-side `PreviewDecoderSource`. Main transfers each clip's `File` once (`clip-media`, structured-cloneable by reference — no byte copy); the worker opens one forward-only `DecoderFrameCursor` per **active** layer (`clipId::role::mediaObjectUrl`), exactly like GPU export, except that preview cursors (only those) configure `optimizeForLatency`.
- `src/export/container/demux.ts` — the one demuxer (Mediabunny `Input` + `BlobSource`: MP4, MOV, WebM, MKV) behind every `ClipFrameDecoder` (export, preview, proxies, stabilization). Opening reads the container index and the packets decoded, never the whole file; the index is cached per Blob (`WeakMap`, evicted on a failed open) and the accepted acceleration rung per codec + coded size. Tagged files put `colorSpace` in the decoder config (`readVideoColorSpace` exposes the tags). WebM VP8 / VP9 with alpha decode through Mediabunny's `VideoSampleSink` (a second decoder for the alpha side data, merged into I420A frames; software rung first).
- `src/media/decoderCursorPool.ts` — the shared cursor lifecycle: backward jump (> 1/60 s) closes and reopens the cursor **at the requested time** (`cursorStartAt` → `startAt`: decode from the previous key frame, same frames as decoding from the trim start), an exhausted cursor is freed immediately, and live cursors are hard-capped at `DEFAULT_MAX_DECODER_CURSORS` (8), matching `ClipMediaPool`. Forward jumps keep decoding through. **Both** `TimelineDecoderFrameProvider` (export) and `PreviewDecoderSource` (preview) use it, so the two paths cannot drift apart again.
- Per-layer fallback is per-layer, not global: stills, non-video clips, RIFE morph segments (their own blob URL) and anything the facade cannot open (an unknown container, a codec no decoder accepts) come back in `need-frames` and are captured from the `<video>` pool as before. WebM / alpha layers are decoder-served. A render whose `fallback` list is empty never round-trips to main at all.
- The `render` call's result carries `frameSources: { decoder, element }`, mirrored into `previewMetrics`. `element > 0` during scrub means some layer still needs `HTMLVideoElement.currentTime`.
- Feature detection + escape hatch: `previewDecodeFlags.ts`. `?legacy_preview_video` forces the old path (resolved on **main** and passed in `init` — a worker's `location.search` is the worker script's URL, not the page's).

**Measuring scrub long tasks.** No headless harness runs WebGPU in CI, so this is a manual protocol: open a 1080p multi-layer project, record a Performance profile while dragging the timeline scrubber for ~10 s, and compare `?legacy_preview_video` against the default. On the decoder path the main thread should show no `video.currentTime` / `seeked` work and no task > 50 ms; `previewMetrics.snapshot()` reports `elementSourcedLayers: 0` and the rolling frame/seek times.

### Scopes (waveform + vectorscope)

- Off by default (each enabled scope is a compute dispatch plus a readback per composed frame). Toggles live in the preview controls; `set-scopes` tells the worker, which emits a `scopes` event with the bins.
- `PreviewEngine.captureScopeTexture()` copies the composed canvas texture into a private offscreen texture (`COPY_DST | TEXTURE_BINDING`) and hands it to gpu-chores. The canvas configuration stays swapchain-only (`RENDER_ATTACHMENT | COPY_SRC`) — scopes never bind or copy *into* it. The copy must happen in the same task as the render that drew the frame.
- Kernels are ordinary gpu-chores ops, so `?no_gpu_compute` disables them and the CPU goldens (`lumaHistogramBt709`, `vectorscopeUv`) are the reference in tests.
- `src/components/PreviewScopes.tsx` draws both from the bins; a failed scope readback is logged and dropped, never failing the frame.

## Preview proxies

A proxy is a 960p H.264 mezzanine that preview reads instead of a big camera
file. Export never reads it.

- `src/media/proxyMedia.ts` — `PROXY_PROFILE` (a constant, not a codec panel),
  `planProxy`, `proxyDimensions`, `ProxyFrameSelector` (caps at 30 fps without
  inventing frames), `proxyStoreKey(sourceHash, profile)`,
  `resolvePreviewMedia` (proxy vs original for one clip). Pure.
- `src/media/proxyEncoder.ts` — `encodeProxy`: `ClipFrameDecoder` → canvas
  blit → `VideoEncoder` → `Mp4Writer` (Mediabunny, `src/export/container/`).
  Source timestamps are kept, so a proxy cursor opened on a trim window lands
  on the same source times. No FFmpeg.
- `src/project/mediaStore.ts` — the async `MediaStore` interface and
  `fingerprintMedia`. **In-memory only until #279** swaps in OPFS/IndexedDB
  (`setMediaStore`); nothing here survives a reload yet.
- `src/store/proxyStore.ts` — runtime state: the toggle, the build queue,
  per-clip progress/errors, and ready blobs keyed by store key (a split shares
  one proxy).
- `src/hooks/useProxyBuilder.ts` — the queue (one at a time, cancelled when the
  clip leaves) and `ProxyReconciler` (evict + delete when no clip references a
  key; an undo writes a recently evicted blob back).
- Preview: `PreviewWorkerAdapter.sendClipMedia` resolves each clip and re-sends
  when the resolved blob changes; the worker's `PreviewDecoderSource` tags it
  `proxy`/`original`, and the `render` result's `frameSources.proxy` lands in
  `previewMetrics` as `proxySourcedLayers` / `originalSourcedLayers`.
- Stabilization: `useClipStabilization` passes the proxy as
  `StabilizeOptions.source`. The plan is still sized from the original's
  dimensions and matrices are normalized UV, so export never re-analyses.

Never route a proxy into `TimelineDecoderFrameProvider`, the FFmpeg paths or
the canvas export. `Clip.proxy` is the only serialized part; replacing a
clip's `file` (RIFE) must clear it.

## WebCodecs codec ladder

Never hard-code `hardwareAcceleration: 'prefer-hardware'` — Chrome treats it as
*require hardware*. Encode probes `ENCODER_ACCELERATION_LADDER`
(`prefer-hardware` → `no-preference`), decode `DECODER_ACCELERATION_LADDER`
(adds `prefer-software`); `resolveEncoderCodec` only returns a config
`isConfigSupported` accepted and otherwise throws `NoSupportedEncoderError`, so
`hybridMergeClips` falls back to FFmpeg. The winning rung is in
`RenderPlan.videoEncoder` and Copy Debug. HEVC / AV1 codec strings are sized by
resolution (`hevcCodecString` / `av1CodecString`). Every encode loop closes
its frames in a `finally` (`encodeAndClose`) and waits on the codec queue with
`waitForQueueBelow` (`src/export/codecQueue.ts`), which rejects when the codec
closes or stalls instead of hanging.

`src/export/container/` owns Mediabunny: MP4 muxing goes through `Mp4Writer`
(it replaced the deprecated `mp4-muxer`) and all demuxing through `demux.ts`
(it replaced mp4box); both load Mediabunny lazily. Nothing outside the
directory imports it (tests aside). `Mp4Writer`'s `add*`
calls are synchronous so codec output callbacks can feed it; they queue onto
Mediabunny's async API in call order, a failed add is held and rethrown by
`await finalize()` (call `throwIfFailed()` in long encode loops), and each
track is offset so its first packet is at 0. Export, the silent AAC unit and
preview proxies all use it.

## Variable speed remapping (time stretch)

`automation.playbackRate` keyframes (existing `Keyframe` type — output-local seconds) remap timeline time to source time via ∫ rate(τ) dτ (`src/timeline/timeRemap.ts`). Preview video samples frames at the remapped `sourceTime`; audio is pitch-preserved with WSOLA in the media engine (not SoundTouch / LGPL).

### Layout

- `native/media_engine/src/time_stretch.cpp` — `time_stretch_session_{create,process,hop,destroy}`: the chunked form — about a second of output per call, from only the window of source it reads (`[min − 2·hop − tol − 64, max + 2·hop + tol + 64)` of that chunk's offsets, else `CS_ERANGE`), so a 10 minute clip at 0.5× peaks at a few MB of WASM heap (under 64 MB is asserted); the carried state is one segment, so chunked output equals `time_stretch_remap` bit for bit. `time_stretch_remap` (one call over the whole input): one f64 source offset per synthesis hop (`TIME_STRETCH_HOP` = 512, `2 * hop` periodic-Hann segments at 50% overlap). Each segment's start may move ±`tolerance` (default `hop / 2`) to where its first half best matches (normalized cross-correlation, coarse-to-fine) the natural continuation of the previous segment, so overlaps add in phase. Fractional starts read through the mixer's polyphase sinc (`sinc_prepare` / `sinc_read`); whole-frame starts copy, so rate 1 is bit-exact. One module, one heap with the mixer
- `src/wasm/timeStretch.ts` — `wasmRemapPlanar` drives the session chunk by chunk in one `withHeap` scope sized for the largest chunk (null when the media engine is unavailable, `?no_media_engine` is set, or the heap is full)
- `src/audio/timeStretch.worker.ts` + `timeStretchClient.ts` — `remapPlanarOffThread` runs it in a worker (the planar source is transferred there and back); no Worker or a failed start → this realm; a worker that dies takes the job's source with it, so `remapClipAudioBuffer` rebuilds it for the JS fallback. `RemappedAudioCache` keys are unchanged
- `src/audio/remapAudio.ts` + `remappedAudioCache.ts` — curve → remapped `AudioBuffer` for schedule / export premix; f64 offsets (`buildSourceOffsetMap`); a null or a trap from the WASM path falls back to the JS overlap-add in `remapAudio.ts`. There is no live (AudioWorklet) stretch: preview and export both play the remapped buffer
- `src/components/SpeedAutomationLane.tsx` — Cubase-style lane under the selected timeline clip
- Inspector **Speed (time remap)** `KeyframeMiniEditor` — same lane as volume/pan

When `playbackRate` automation is present, FFmpeg export uses the premix path (same as volume/pan: media-engine WASM when loaded, else OfflineAudioContext). Constant `clip.playbackRate` without a curve still uses `setpts` + chained `atempo` on the FFmpeg video path; export audio premix may use media-engine WASM (polyphase resample) when the module loads.

## Intercut generator (local FFmpeg)

Library macro that alternates two or three clips at a configurable (accelerating) cut rate and drops a new MP4 into the library. Planning lives in `src/timeline/intercut.ts`.

`sourceClock`:
- `freezeHidden` (default) — only the visible source’s `inpoint`/`outpoint` advance; the hidden clip freezes and resumes (keeps offscreen frames).
- `parallel` — both playheads track output wall time (cutting to B at t shows B at trimStart+t; offscreen frames are skipped).

`consumeMode`:
- `targetDuration` (default) — fill `automation.totalDurationSec` (plus optional `tailDurationSec` on the landing clip).
- `entireSources` — drain the material budget: freezeHidden → sum of source lengths; parallel → max of source lengths.

`automation.sliceIntervalsSec` (optional):
- Explicit hold durations (seconds) per slice, e.g. `2, 1, 1, 2, 3, 2`.
- When set, slice lengths follow this list (cycled as needed) and override Hz ramp / beat-sync timing.

`forceFinalClip` (`A` / `B` / `C` / `auto`) overrides the last swapping-phase slot; `tailDurationSec` holds the landing clip after the last cut when material remains. Beat-sync uses `beatsInTrimWindow()` + stride vs Hz; faster-than-beat strobes fall back to raw Hz.

Rendering (`src/ffmpeg/intercutGenerator.ts` + `src/timeline/intercutRender.ts`; the pure argv builders are in `src/ffmpeg/intercutArgs.ts`) does **not** use the concat demuxer. Its `inpoint`/`outpoint` is packet-granular: each cut pulled in the GOP before the inpoint and the AAC frames around it, so the picture ran long and `+genpts` stacked dozens of audio packets on one timestamp at every cut (audibly out of sync, worse as the strobe sped up). Instead:

1. `quantizeIntercutSlices` snaps slices (relative to each trim start) to a 30 fps output grid from cumulative time, so rounding never drifts; one source's slices never share a frame.
2. Picture: one `filter_complex` — per source `fps=30` → `select` (source frame ranges) → `setpts` (output frame numbers) → scale/pad — merged with `interleave`. Mixed resolution / fps / stills are handled in-graph; there is no separate normalize pass.
3. Sound: each audible source is decoded once to 16-bit PCM from its trim start (`aresample=async=1:first_pts=0`), then `assembleIntercutAudio` splices it in JS at `frame × 1470` samples (44100 / 30) with a 5 ms equal-power crossfade per cut. `aOnly` is A's continuous track; `silent` is zeros. `steadyStreams` does not splice: each source plays from its trim start for the whole output (silence-padded), muxed as its own AAC track (`A — title`, …) plus an equal-power mix (`1/sqrt(n)`) as the default track so the library player hears every bed. Length is always exactly `totalFrames` of audio.
4. One encode muxes both with `-frames:v totalFrames`; always a re-encode. UI: `IntercutModal` from Clip Library **Create Intercut Clip** (optional Clip C cycles A → B → C).

## Drive import and segment extract / replace

Behaviour and setup are in the README section "Google Drive import and segment extract / replace". Where things live:

- `remote/googleDrive.ts` — in-memory `drive.file` token plus library references. GIS and the Drive Picker both run in `drive-auth.html` (`remote/driveAuthPopup.ts`, protocol in `remote/driveAuth.ts`). The editor is `COOP: same-origin` + `COEP: require-corp`, so `window.opener` is null and the Picker iframe cannot load there. The sign-in document is the only response with `COOP: unsafe-none` and no COEP. It sends the token callback and the picked files over a same-origin `BroadcastChannel` (not `postMessage` to the opener). A closed popup does not reject; only those messages or a 120s timeout do. The token is never stored. `store/driveLibraryStore.ts` keeps `DriveMediaItem` references (localStorage `clip_stacker.driveLibrary.v1`, view state). `actions/segments/driveImport.ts` is the toolbar action.
- `remote/segments/extractSegment.ts` — `extractSegment()` and the routing rule (`chooseExtractRoute`, pure): small/local → FFmpeg.wasm, large Drive/remote → Contabo job. The browser limits are constants there; Drive files are never pulled into the browser unless small or the user forces it.
- `remote/segments/processSegment.ts` — "Send to processing" backends (`PROCESSING_BACKENDS`) and the manual Colab import.
- `remote/segments/segmentReplace.ts` (pure planner) + `replaceSegment.ts` (I/O) — `replaceSegment()`; one `commitEdit`. Never revoke a replaced clip's object URL by hand: edit history owns it.
- `actions/segments/segmentDeps.ts` wires the stores/FFmpeg/HF into the injectable `ProcessDeps`/`ReplaceDeps`, so the logic is tested without a browser (`segments.test.helpers.ts`).
- `ContaboStorageManagerClient.createJob/getJob/cancelJob/waitForJob/deleteMedia` (`project/contaboJobs.ts` has the types).

Invariants worth keeping: a segment result must match the requested length (`SEGMENT_DURATION_TOLERANCE_SEC`); check a processed *video* before muxing audio under it (the audio would pad a short video to length and hide the mismatch); a `blob:` URL must never become a clip's `remoteSourceUrl`; the Drive token must never reach storage or `job.json`.

## Delivery, large files and failure behaviour

Docs: `docs/delivery.md` (what `public/.htaccess` and `deploy.py` guarantee, and the guards for each) and `docs/hardening.md` (bundle sizes, the edge-case matrix, the soak numbers).

- **`.htaccess` is `FileInfo`-only** (`Header`, `<FilesMatch>`, `mod_rewrite`, `AddCharset`, `AddOutputFilterByType`): the staging host answers any other directive class with a 500. Every policy header is `unset` in both header tables before it is set once (`Header always set` alone sent COOP twice and turned cross-origin isolation off). `Cache-Control` is set **without** `always`, or `mod_expires` adds a second one. `src/utils/htaccess.test.ts` enforces this; change the file and run `scripts/check-htaccess-apache.mjs`.
- **`deploy.py` size-skips only content-hashed assets and pinned binaries.** Everything else (`index.html`, `utf16-boot.js`, `wasm/`, worklets, `.htaccess`) uploads every time, because a rebuilt file can keep its byte size.
- **Whole-file reads** (`media/wholeFileLimit.ts`): a browser reads a `File` whole only up to 2 GiB − 1. Video streams through the demuxer at any size; audio decode (`audio/decodeAudio.ts`) and FFmpeg do not. Every FFmpeg read of a user's file goes through `ffmpeg/inputFile.ts` `readInputFile(file, purpose)` (a test fails if another module imports `fetchFile`), which throws `FileTooLargeError` naming the file and the purpose. `project/oversizedMedia.ts` refuses a render up front while an over-limit clip is audible (`useRenderActions` sets the status); a muted lane, volume 0, or a source with no audio renders the picture. A project save that cannot embed a huge clip says so (`project/serializeWithMedia.ts`).
- **FFmpeg audio mux** (`ffmpeg/muxAudioGraph.ts`): a clip that is silent (muted lane, volume 0, no audio stream) becomes `anullsrc` of its duration and is never written to the 32-bit VFS; only the audible clips are inputs.
- **Copy Debug records the context of a failure**: online state, page visibility, JS heap, the origin's storage usage / quota (`utils/storageEstimate.ts`, read by the caller because the report is synchronous), and the last ten decoder → `<video>` fallbacks (`media/decoderFallbackLog.ts`, written by `DecoderCursorPool` and the clip export). New silent fallbacks should call `recordDecoderFallback`.
- **A lazy panel never takes the app down**: every `lazyNamed` panel renders inside a `LazyBoundary` (`components/lazyPanels.test.ts` fails otherwise). A full origin is never an export failure: `RenderCache.write` retries once after evicting and resolves false, autosave retries without embedded media.
