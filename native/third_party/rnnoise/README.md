# RNNoise (vendored)

Recurrent-network noise suppression by Jean-Marc Valin (Xiph.Org / Mozilla),
BSD-3-Clause (`COPYING`). Used by the media engine's denoiser and voice
detector (`native/media_engine/src/fx/denoise.cpp`).

- Upstream: <https://github.com/xiph/rnnoise>, tag **v0.1.1**, commit
  `6cbfd53eb348a8d394e0757b4025c6ded34eb2b6`.
- Model: the built-in one (`src/rnn_data.c`, ~88 k int8 weights: GRUs of
  24, 48 and 96 units). v0.2's larger model does not fit the 200 KB gzip
  budget of `media_engine_fx.wasm`; this one adds about 70 KB.
- Frame: 480 samples at 48 kHz (10 ms), 960-sample analysis window, 50 %
  overlap-add. Input and output are in 16-bit scale (±32768).

## What is here

`src/` and `include/` are the upstream files **unmodified**: only the ones
the library needs (no `rnn_reader.c`, no training code). `diff -r` against
the tag shows no change.

`bridge/` is first-party code built in place of `src/denoise.c`, which it
`#include`s, so it can reach upstream's static helpers without patching
them:

- `cs_rnnoise_init` points the GRU state at storage inside the state block,
  so neither creating (the caller allocates `cs_rnnoise_size()` bytes) nor
  resetting a state allocates. Upstream callocs it.
- `cs_rnnoise_process` is `rnnoise_process_frame` plus a gain floor (the
  denoiser's attenuation limit) and the per-bin gains it applied. At floor 0
  it is bit for bit upstream's frame (a host test checks).
- `cs_rnnoise_apply_gains` runs a second channel through a state's
  high-pass, window, transform and overlap-add with given gains: the
  stereo denoiser's side channel follows the mid channel's gains.
- `cs_fft_plan_*` / `cs_fft_power`: upstream's kiss_fft for the hum
  detector and the spectrogram's reference spectra.
- Upstream's one global (`common`, the window / DCT / FFT tables) is renamed
  `cs_rnnoise_common` by a macro around the include. `cs_rnnoise_prepare`
  builds it (it allocates the FFT plan once per process).

## Build

`native/media_engine/CMakeLists.txt` compiles `bridge/rnnoise_bridge.c`,
`src/rnn.c`, `src/rnn_data.c`, `src/pitch.c`, `src/celt_lpc.c` and
`src/kiss_fft.c` into both `media_engine.wasm` and `media_engine_fx.wasm`
(and the host test library). Vendored code is not changed for warnings:
`rnn.c`'s deliberate null-pointer trap is silenced per file. clang-tidy
skips `third_party/` (`scripts/clang-tidy-native.sh`), the bridge included.

## Updating

Copy the same file list from a new tag, run `npm run test:native` (the
bridge's floor-0 parity test and the denoiser's noise-reduction battery)
and `npm run build:wasm` (gzip budgets), and update the commit above.
