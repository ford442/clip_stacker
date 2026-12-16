/**
 * Shared gpu-chores job API (local stub).
 *
 * Cross-app kernels for import / library / inspector pixel work — not FFmpeg
 * encode/decode and not the WebGPU preview compositor.
 */

export type GpuChoreOp =
  | 'luma_histogram_bt709'
  | 'vectorscope_uv'
  | 'downsample_2d'
  | 'separable_blur'
  | 'stft_magnitude';

/** Caller hint. `auto` applies documented break-even thresholds. */
export type GpuChorePrefer = 'auto' | 'webgpu' | 'wasm' | 'cpu';

/**
 * Backend that actually ran the kernel.
 * `wasm` here means the off-thread Worker running the TS/WASM-golden CPU math
 * (no separate image-FFT module; kissfft stays audio-only).
 */
export type GpuChoreBackend = 'webgpu' | 'wasm' | 'cpu';

export interface LumaLevels {
  /** Black point (0–255) at the low clip percentile. */
  black: number;
  /** White point (0–255) at the high clip percentile. */
  white: number;
  /** Mean luma bin (0–255). */
  mean: number;
}

export interface GpuChoreJob {
  op: GpuChoreOp;
  prefer?: GpuChorePrefer | undefined;
  /** RGBA8 tightly packed. Required for CPU/Worker; optional for WebGPU if `source` is set. */
  pixels?: Uint8ClampedArray | Uint8Array | undefined;
  width: number;
  height: number;
  /**
   * GPU-ingestible bitmap. When a device is adopted, histogram/downsample can
   * upload this without a full CPU ImageData copy.
   */
  source?: ImageBitmap | HTMLCanvasElement | OffscreenCanvas | HTMLVideoElement | HTMLImageElement | undefined;
  /** downsample_2d destination size. */
  outWidth?: number | undefined;
  outHeight?: number | undefined;
  /** separable_blur radius in pixels (integer ≥ 1). */
  radius?: number | undefined;
  /** vectorscope_uv bin grid edge length (default VECTORSCOPE_SIZE). */
  binSize?: number | undefined;
  /**
   * Already-resident GPU texture to read instead of uploading `pixels`/`source`
   * (preview scopes read the composed frame copy). Caller keeps ownership — the
   * WebGPU path never destroys it. WebGPU-only; ignored by CPU/worker backends.
   */
  texture?: GPUTexture | undefined;
  /**
   * stft_magnitude: mono PCM. `width` is the number of spectra (2048-point,
   * one every `hop` samples) and `height` is `STFT_BINS`.
   */
  samples?: Float32Array | undefined;
  /** stft_magnitude: samples between spectra (≥ 1). */
  hop?: number | undefined;
}

/** Job fields that can be posted to the preview worker (bitmap transferred separately). */
export type GpuChoreJobSpec = Pick<
  GpuChoreJob,
  'op' | 'prefer' | 'width' | 'height' | 'outWidth' | 'outHeight' | 'radius' | 'binSize' | 'samples' | 'hop'
>;

export interface GpuChoreResult {
  backend: GpuChoreBackend;
  reason: string;
  /** 256 Rec.709 luma bins (histogram op). */
  histogram?: Uint32Array;
  levels?: LumaLevels;
  /** `binSize²` CbCr bins, row-major with Cr on rows (vectorscope op). */
  vectorscope?: Uint32Array;
  /** Bin grid edge length the vectorscope was computed at. */
  binSize?: number;
  /** stft_magnitude: `width × STFT_BINS` power values in dB, spectrum-major. */
  spectrogram?: Float32Array;
  /** RGBA8 output (downsample / blur). */
  pixels?: Uint8ClampedArray;
  width?: number;
  height?: number;
}

export interface GpuComputeAvailability {
  available: boolean;
  reason: string;
}

export interface GpuChoreBreadcrumb {
  op: GpuChoreOp;
  backend: GpuChoreBackend;
  reason: string;
  width: number;
  height: number;
  pixelCount: number;
  at: number;
}
