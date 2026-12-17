# Native WASM modules

Shared Emscripten toolchain for audio analysis, stabilization, and the media
engine (timeline mix, insert effects, WSOLA time stretch), plus the opt-in
whisper module. Flags live in `toolchain.cmake`; the shell driver is
`scripts/emscripten-flags.sh`.

```bash
npm run build:wasm            # release → public/wasm (committed)
npm run build:wasm:debug      # -O0 -g, ASSERTIONS → native/build-debug/wasm
npm run build:whisper         # opt-in, -DCLIP_STACKER_WHISPER=ON (not committed)
```

Artifacts are written to `public/wasm/` and committed. Gzip size > 200 KB fails
the build. CI rebuilds every module and fails on `git diff -- public/wasm`.

The CMake tree lives in `$WASM_BUILD_DIR` (default `native/build/`, or
`native/build-debug/` for debug builds, whose output never touches
`public/wasm`). The dev and preview servers serve `native/build-debug/wasm` at
`/wasm-debug/`; open the app with `?wasm_debug` to load it (main-thread loaders
pick it up directly; workers get it through the base URL main passes them).

## Emscripten version

`native/emsdk-version` pins the SDK the committed artifacts come from; CI's
`wasm` job installs exactly that version. `scripts/emscripten-flags.sh` refuses
SDKs older than 3.1.64, warns above the tested major, and notes when a
different version will produce bytes the drift check rejects. To move the pin:
install the new SDK, `npm run build:wasm`, commit `native/emsdk-version` and
`public/wasm/` together.

The glue is ES6 (`EXPORT_ES6`) and resolves its `.wasm` with
`new URL(..., import.meta.url)` by default — emsdk >= 4 no longer accepts
`USE_ES6_IMPORT_META=0`. The loaders always pass `locateFile`, so that default
is never used. `INCOMING_MODULE_JS_API` is pinned to `locateFile` and
`instantiateWasm` (Vitest compiles `file://` bytes itself through the latter).

## Shared conventions (`common/include/`)

- `cs_status.h` — every `int`-returning entry point returns a `cs_status`
  (`CS_OK = 0`, `CS_EINVAL`, `CS_ENOMEM`, `CS_ESTATE`, `CS_ERANGE`,
  `CS_EINTERNAL`), mirrored by `CS_STATUS` in `src/wasm/emscriptenLoader.ts`.
  `cs_span_ok(offset, count, size)` is the bounds check for any buffer JS
  describes with an offset and a length (e.g. `pcm_floats` in the mixer).
- `cs_alloc.h` — the modules build with `-fno-exceptions`, so a failed
  `std::vector` allocation aborts and kills the module for the session.
  Caller-sized buffers use `cs::Buffer` (nothrow new) or `cs::try_reserve` /
  `cs::can_allocate` and return `CS_ENOMEM` instead.
- `cs_math.h` — `cs::kPi`; the code builds as strict C++17 (no GNU
  extensions), where `M_PI` is not guaranteed.

WASM and host targets both compile with `-Wall -Wextra -Werror` (a vendored
file silences its own warnings per file, e.g. kissfft). Warning flags never
change the emitted bytes.

## Host tests (no Emscripten)

Every DSP translation unit that ships in `public/wasm/` is also built with the
native compiler as a static `<module>_dsp` library and tested through ctest
(ASan + UBSan on by default), so numeric regressions fail without going
through the JS glue:

```bash
npm run test:native                      # configure + build + ctest in native/build-host
npm run test:native:pr                   # the PR subset (ctest -L pr): skips the long battery
HOST_SANITIZE=0 npm run test:native      # plain Release build
npm run fuzz:native                      # libFuzzer, all targets (clang; FUZZ_SECONDS=60 each)
FUZZ_TARGETS=mix_fuzz FUZZ_SECONDS_MIX=300 npm run fuzz:native   # one target, its own budget
bash scripts/clang-tidy-native.sh        # clang-tidy (native/.clang-tidy) over the host database
native/build-host/media_engine/tests/media_engine_tests --list
native/build-host/video_stabilize/video_stabilize_tests translated   # name filter
native/build-host/media_engine/tests/bus_fx_tests --long             # only the long cases
```

Each test binary is registered twice: `<name>` (label `pr`, runs with
`--fast`, skipping `LONG_TEST_CASE`s) and `<name>_long` (label `nightly`,
`--long`, only those). PR CI runs `-L pr` under GCC and again under clang
(which adds a 30 s run of each fuzz target), and the GCC job runs
`scripts/clang-tidy-native.sh`; `.github/workflows/nightly-native.yml` runs
everything on both compilers plus 10 minutes of each fuzz target. Sanitizers are
`address,undefined,float-cast-overflow` on both compilers (GCC leaves
float-cast-overflow out of `undefined`).

| Module | ctest | Covers |
| --- | --- | --- |
| `audio_analysis` | `audio_analysis_tests` | a sine lights only its band; silence stays at zero energy / zero beat; `getHopSize` = FFT/2 (and FFT size rounding); a click after silence fires one onset, `resetAnalyzer` clears it. kissfft builds with the same `-ffp-contract=off` host flags. |
| `video_stabilize` | `video_stabilize_tests` | static frames finalize to identity; a translated frame gives a `tx`/`ty` that follows the content shift (opposite the camera move) in normalized UV; matrices before finalize are identity; invalid `stab_create` is null. `stab_math.h` (similarity fit, smoother, motion → UV corrections) is tested directly on synthetic motion. |
| `media_engine` | `media_engine_tests` | resampler THD+N goldens, chunk bit-equality, curve / pan parity, slice bounds against `pcm_floats`; frame positions past `INT_MAX` do not wrap (the range entry points take a 64-bit-safe `double` start). |
| `media_engine` | `bus_fx_tests` | lane buses and loudness: EBU Tech 3341 integrated / momentary / short-term / true-peak and Tech 3342 LRA signals (synthesised); duck timing; true-peak limiting of inter-sample peaks; gate, de-esser, delay compensation; chunk / block invariance with every effect; standalone graph == session; inactive layouts byte-identical to the legacy mix; two-pass normalization; no subnormals in silence after a tone. Output taps (stems): with no master stage every lane's tap plus direct sums to the output within 1 ulp (graph and session, any blocking; tapping leaves the output bit-identical), an impulse on any lane lands on the same tap and output frame through master / final limiters, and the tap API contract (null taps, retunes that change the tapped set, a dry tapped layout keeping its graph). Histogram loudness gating within 0.1 LU of exact gating, and its read cost flat from 1 min to a 4 h programme; true-peak taps (`true_peak_taps.inc`) equal the live sinc table; graph build with limiters well under a render quantum; control-rate compressor / de-esser within a bounded deviation of the per-sample reference. |
| `media_engine` | `time_stretch_tests` | WSOLA: rate 1 is bit-exact (mono, stereo, offsets a hair off whole frames); 2x and 0.5x keep pitch (zero-crossing) and level; the similarity search keeps a slowed tone's envelope flat where plain OLA (tolerance 0) dips; positions past 2^24 frames stay sub-sample; output past the last offset and reads outside the input are silence; bad args are `CS_EINVAL`. The chunked `time_stretch_session_*` equals the whole-buffer call bit for bit for any chunking, refuses a window short of its reads (`CS_ERANGE`), and each call's window stays a second or so of source however long the clip. |
| `media_engine` | `rt_safety_tests` | counting `operator new` / `delete`: `bus_graph_process` / `_process_taps` / `update` / `meters` / `reset` and the loudness meter never allocate after create; a warmed-up `mix_bus_session_range` (taps, inserts, resampling) at a fixed chunk size allocates nothing; nor do lanes with de-hum, de-plosive and RNNoise, a voice-keyed duck and their automation, or `restoration_session_process` after create. |
| `media_engine` | `restoration_tests` | RNNoise bridge bit-exact with upstream at floor 0; speech + pink noise (8.7 dB SNR): noise cut ≥ 6 dB overall and ≥ 15 dB in the pauses, speech loss ≤ 2 dB, the lane stage's pause floor ≥ 10 dB down and within its attenuation limit; latency two hops, amount 0 = the delayed input, blocking-invariant, pooled states, in-place retune and automation; de-hum ≥ 30 dB on every harmonic with the programme within 1.5 dB; mains detection of 50 / 60 Hz (and drifted) within 0.01 Hz, no false hum; de-click repairs every click with the residual ≥ 20 dB down and leaves clean audio alone; de-plosive bit-transparent without pops, cuts a pop, corner follows it; the voice-keyed duck ignores knocks and beeps but ducks speech; NaN / inf recovery, no subnormals; `spectrum_power_db` within 1e-3 dB of a direct DFT. |
| `media_engine` | `fx_property_tests` | seeded random FX rows and signals (SplitMix64; `FX_PROPERTY_SEEDS` for longer soaks), restoration kinds and duck key modes included: finite output, a structural peak bound, the final limiter's ceiling, no subnormals, whole / 128 / random block invariance and retunes; an inactive insert chain is an identity. |
| `media_engine` | `allocator_tests` | the allocator is not load-bearing (below): the all-FX bus golden through the worklet graph and the export session is bit-identical under the system allocator and a poisoning, address-shifting `operator new`. |
| `media_engine` | `fx_fuzz` (clang, `-DCLIP_STACKER_HOST_FUZZ=ON`) | libFuzzer: arbitrary rows (every kind, restoration included) and samples into the bus graph, same properties; a restoration session over fuzzed blocks; `hum_detect`, the voice detector and `spectrum_power_db` on fuzzed input. |
| `media_engine` | `mix_fuzz` (libFuzzer) | `mix_timeline_audio_range`: random schedules, slices (raw, near-valid and near-`INT_MIN`/`INT_MAX` ints) and keyframes against an exactly sized `pcm_floats` blob; a non-OK status is fine, a sanitizer finding is not; successful mixes are chunk-invariant bit for bit. It found the `first_frame` index overflow fixed in `resampler.h`. |
| `video_stabilize` | `stab_fuzz` (libFuzzer) | the C API end to end: random sizes (1–160 x 1–120, raw ints for `stab_create`), radii, textures and motion; matrices / zoom finite, zoom ≥ 1, push after finalize refused, warps within the exact RGBA buffers. |

### The allocator is not load-bearing

`media_engine` (dlmalloc) and `media_engine_fx` (emmalloc, the worklet's
module) compile the same bus sources, and preview / export parity assumes
they produce the same samples. Two allocators differ only in where a block
lands and what it holds before it is written (fresh `memory.grow` pages are
zero, a reused block keeps its last owner's bytes), so output could depend on
the allocator only through a read of unwritten memory or arithmetic on
addresses. Linking emmalloc or dlmalloc into a host binary would not test
that (ASan owns `malloc` there, and host placement says nothing about
wasm32's). `allocator_tests` instead replaces `operator new` / `delete` with
one that defers to the system allocator or fills each new block with a
poison byte (0xFF = NaN, 0x7F = huge, 0xA5 = noise; freed blocks are
refilled) and moves it by a different multiple of 16 bytes, churns the heap,
and requires the golden to match the system allocator's run bit for bit.
Every media-engine allocation goes through `operator new`. Today the code is
immune by construction: all state lives in value-initialized storage
(`std::vector`, `emplace_back()`, `new T()`), which the language zeroes
whatever the allocator returned. The test fails if that stops being true; a
class with a user-provided constructor that leaves state for `reset()` to
fill, with the reset missing, is the case it was checked against. It cannot
see uninitialized *stack* reads; MemorySanitizer would, but needs an
instrumented C++ standard library.

Tests use the tiny runner in `host_test/host_test.h` (no third-party test
framework). Configuring `native/` with plain `cmake` requires
`-DCLIP_STACKER_HOST_TESTS=ON` (`host.cmake` holds the host flags); anything
else must go through `emcmake`. CI runs the same script in the `native-host`
job. New DSP (insert effects, a threaded mix) should land its goldens here
before the WASM glue changes.

## clangd

The WASM configure passes `CMAKE_EXPORT_COMPILE_COMMANDS=ON` and links
`$WASM_BUILD_DIR/compile_commands.json` to `native/compile_commands.json`
(gitignored — it holds machine-absolute paths). `native/.clangd` points clangd
at it. Because the database invokes `em++`, start clangd with
`--query-driver` so it picks up Emscripten's sysroot and the wasm32 target:

```jsonc
// VS Code settings.json
"clangd.arguments": ["--query-driver=**/em++"]
```

Either configure leaves `native/compile_commands.json` in place:
`npm run build:wasm` always points it at the WASM tree, and `npm run
test:native` points it at the host tree unless it already resolves to a WASM
database that covers every source the host build compiles (a WASM database
configured before a source existed is replaced, with a warning). Prefer the WASM one when you have emsdk (it is what actually ships,
with em++'s sysroot); the host one is the no-emsdk fallback.
