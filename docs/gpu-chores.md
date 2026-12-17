# gpu-chores

Local stub of the cross-app **gpu-chores** job API (`runJob({ op, prefer: 'auto' })`) for clip-import analysis and library thumbs.

This is **not**:

- FFmpeg WASM encode/decode (`src/ffmpeg/`)
- kissfft audio analysis (`src/wasm/audioAnalysis.ts`)
- the WebGPU preview compositor (`src/webgpu/previewEngine.ts`)

## Ops

| `op` | Output | Use |
| --- | --- | --- |
| `luma_histogram_bt709` | 256×u32 + auto levels | Inspector exposure peek |
| `downsample_2d` | small RGBA | Library / scrubber posters (96×54) |
| `separable_blur` | RGBA | Optional UI soft masks |
| `stft_magnitude` | `spectra × 1025` f32 dB | Inspector clip spectrogram (before / after restoration) |

Rec.709 luma uses encoded sRGB weights `0.2126 / 0.7152 / 0.0722` (Chromashift / WebGPU fundamentals). Downsample golden is bilinear; Canvas2D `drawImage` may differ slightly (mipmaps) — MAE &lt; 4/channel is the documented tolerance.

Workgroups: `@workgroup_size(8, 8)`.

### `stft_magnitude`

The job carries mono `samples` (f32) and a `hop`; the result's `spectrogram`
holds one row of 1025 power values per 2048-frame window
(`stftSpectrumCount`), `10·log10(|X|²)` with a −200 dB floor.

- **GPU** (`shaders/stftMagnitude.wgsl`): one workgroup of 256 threads per
  spectrum, Hann window, bit-reversed load into two 2048-entry `f32` arrays in
  workgroup memory (exactly 16 KiB, the WebGPU minimum), radix-2 butterflies
  with a barrier per stage. The window and twiddles are built in f64 on the
  CPU and uploaded, so the shader takes no `sin` / `cos`. Hops above 2048 are
  packed window by window before upload.
- **CPU golden** (`cpu/stftMagnitude.ts`): the same radix-2 in f64; the unit
  test and `e2e/shaders.spec.ts` (`stftMagnitudeParity` in the harness, on the
  device) compare against kiss_fft (`spectrum_power_db` in the media engine)
  within 1e-3 dB for every bin within 50 dB of its spectrum's peak — kiss_fft
  is f32, so its deepest bins are only good to a few hundredths of a dB.
- **Output is an f32 readback**, not an `r16float` texture: f16 holds about
  three decimal digits (~0.06 dB at −100 dB), which cannot meet the golden,
  and the spectrogram is drawn on the CPU from the values. In the preview
  worker the samples go over `chore-jobs` without a bitmap.
- GPU from `STFT_GPU_MIN_SPECTRA` (64) spectra.

## Backends

1. **WebGPU** — only if a `GPUDevice` was already acquired (`acquireGpuContext` / preview engine / preview worker). Chores call `adoptGpuDevice` / `peekGpuDevice` and **never** `requestDevice()`. After a failed WebGPU probe, GPU preview hard-fails (Canvas2D is not a GPU fallback) and chores stay on Worker/TS.
2. When live preview owns the device in the **OffscreenCanvas worker**, main-thread import posts an `ImageBitmap` on `chore-jobs` and gets back aggregates (256×u32 histogram + 96×54 RGBA). The main thread does not `getImageData` the full still.
3. **Worker** (`backend: 'wasm'`) — rasterize the bitmap off-thread, then the same TS golden math. No extra image-FFT WASM; audio kissfft stays source of truth for beats.
4. **Main-thread TS** — last resort / tiny images (&lt; 256²) / Vitest.

WebGL2 is deferred on purpose: do not dual-hot GL + WebGPU on the same clip pixels.

## Break-even (`prefer: 'auto'`)

| Kernel | GPU when |
| --- | --- |
| histogram | source ≥ **1 MP** and a device is adopted |
| downsample | source ≥ **1 MP** and dest area ≤ source/4 |
| blur | `pixels * radius` ≥ 2e6 |
| stft | ≥ **64** spectra |

Below 256², skip the Worker too (postMessage overhead). Kill switch: `?no_gpu_compute`.

## Diagnostics

- `gpuComputeAvailable()` → `{ available, reason }`
- Inspector **Levels** crumb + **Copy Debug** `## gpu-chores` section
