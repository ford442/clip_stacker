/**
 * `stft_magnitude` reference: Hann-windowed 2048-point power spectra in dB,
 * one every `hop` samples that fits whole. It follows the WGSL
 * (`webgpu/shaders/stftMagnitude.wgsl`) step for step — periodic Hann built
 * in f64 and stored as f32, the f32 windowing product, a bit-reversed radix-2
 * transform, 10·log10(|X|²) floored at -200 dB — but transforms in f64. The
 * golden both are held to is the media engine's kiss_fft
 * (`spectrumPowerDb`), within 1e-3 dB.
 */

import type { GpuChoreJob, GpuChoreResult } from '../types';

/** Transform length (points). */
export const STFT_FFT_SIZE = 2048;
/** Bins per spectrum: DC through Nyquist. */
export const STFT_BINS = STFT_FFT_SIZE / 2 + 1;
/** Value written for a bin with no power (|X|² ≤ 1e-20). */
export const STFT_FLOOR_DB = -200;

const LOG2_N = 11;
const FLOOR_POWER = 1e-20;

/** Periodic Hann, as f32 (the shader's `hann` buffer). */
export function stftHannWindow(): Float32Array {
  const w = new Float32Array(STFT_FFT_SIZE);
  for (let i = 0; i < STFT_FFT_SIZE; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / STFT_FFT_SIZE);
  return w;
}

/** cos / -sin of 2πk/N for k < N/2, interleaved (the shader's `twiddles` buffer). */
export function stftTwiddles(): Float64Array {
  const t = new Float64Array(STFT_FFT_SIZE);
  for (let k = 0; k < STFT_FFT_SIZE / 2; k++) {
    const angle = (2 * Math.PI * k) / STFT_FFT_SIZE;
    t[2 * k] = Math.cos(angle);
    t[2 * k + 1] = -Math.sin(angle);
  }
  return t;
}

/** Spectra that fit whole in `length` samples at `hop`. */
export function stftSpectrumCount(length: number, hop: number): number {
  if (!(hop >= 1) || length < STFT_FFT_SIZE) return 0;
  return Math.floor((length - STFT_FFT_SIZE) / hop) + 1;
}

function bitReverse(i: number): number {
  let r = 0;
  for (let b = 0; b < LOG2_N; b++) r |= ((i >> b) & 1) << (LOG2_N - 1 - b);
  return r;
}

let tables: { hann: Float32Array; twiddles: Float64Array; reversed: Uint16Array } | null = null;

function stftTables() {
  if (!tables) {
    const reversed = new Uint16Array(STFT_FFT_SIZE);
    for (let i = 0; i < STFT_FFT_SIZE; i++) reversed[i] = bitReverse(i);
    tables = { hann: stftHannWindow(), twiddles: stftTwiddles(), reversed };
  }
  return tables;
}

/** The CPU `stft_magnitude` job (main-thread fallback and the chores worker). */
export function stftCpuJob(job: GpuChoreJob, reason: string): GpuChoreResult {
  if (!job.samples) throw new Error('gpu-chores stft_magnitude: samples required');
  const spectrogram = stftMagnitudeDb(job.samples, job.hop ?? 1, job.width);
  return { backend: 'cpu', reason, spectrogram, width: spectrogram.length / STFT_BINS, height: STFT_BINS };
}

/**
 * `spectra` power spectra (dB, `STFT_BINS` each, spectrum-major) of mono
 * `samples`, one every `hop` samples from the start.
 */
export function stftMagnitudeDb(samples: Float32Array, hop: number, spectra = stftSpectrumCount(samples.length, hop)): Float32Array {
  const count = Math.max(0, Math.min(spectra, stftSpectrumCount(samples.length, hop)));
  const out = new Float32Array(count * STFT_BINS);
  const { hann, twiddles, reversed } = stftTables();
  const re = new Float64Array(STFT_FFT_SIZE);
  const im = new Float64Array(STFT_FFT_SIZE);
  for (let s = 0; s < count; s++) {
    const start = s * hop;
    for (let i = 0; i < STFT_FFT_SIZE; i++) {
      const j = reversed[i]!;
      re[j] = Math.fround(samples[start + i]! * hann[i]!);
      im[j] = 0;
    }
    for (let span = 1; span < STFT_FFT_SIZE; span *= 2) {
      const stride = STFT_FFT_SIZE / 2 / span;
      for (let group = 0; group < STFT_FFT_SIZE; group += 2 * span) {
        for (let pos = 0; pos < span; pos++) {
          const i = group + pos;
          const j = i + span;
          const wr = twiddles[2 * pos * stride]!;
          const wi = twiddles[2 * pos * stride + 1]!;
          const xr = re[j]!;
          const xi = im[j]!;
          const tr = wr * xr - wi * xi;
          const ti = wr * xi + wi * xr;
          re[j] = re[i]! - tr;
          im[j] = im[i]! - ti;
          re[i] = re[i]! + tr;
          im[i] = im[i]! + ti;
        }
      }
    }
    const base = s * STFT_BINS;
    for (let k = 0; k < STFT_BINS; k++) {
      const p = re[k]! * re[k]! + im[k]! * im[k]!;
      out[base + k] = p > FLOOR_POWER ? 10 * Math.log10(p) : STFT_FLOOR_DB;
    }
  }
  return out;
}

/** Bins further than this under their spectrum's peak are past the f32 golden's own precision. */
export const STFT_GOLDEN_RANGE_DB = 50;

/**
 * Worst |a − b| (dB) between two sets of spectra: over the bins within
 * `STFT_GOLDEN_RANGE_DB` of their spectrum's peak in `golden` (`inRange`,
 * counted in `compared`), and over every bin (`all`).
 */
export function stftGoldenError(a: Float32Array, golden: Float32Array): { inRange: number; all: number; compared: number } {
  let inRange = 0;
  let all = 0;
  let compared = 0;
  for (let base = 0; base + STFT_BINS <= Math.min(a.length, golden.length); base += STFT_BINS) {
    let peak = -Infinity;
    for (let k = 0; k < STFT_BINS; k++) peak = Math.max(peak, golden[base + k]!);
    for (let k = 0; k < STFT_BINS; k++) {
      const d = Math.abs(a[base + k]! - golden[base + k]!);
      all = Math.max(all, d);
      if (golden[base + k]! >= peak - STFT_GOLDEN_RANGE_DB) {
        inRange = Math.max(inRange, d);
        compared++;
      }
    }
  }
  return { inRange, all, compared };
}
