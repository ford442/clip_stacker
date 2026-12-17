/**
 * Spectrogram display maths (pure): how many spectra a clip gets, the mono
 * mix they are taken from, and the dB → RGBA image the Inspector draws. The
 * spectra themselves come from the gpu-chores `stft_magnitude` op.
 */

import { STFT_BINS, STFT_FFT_SIZE, stftSpectrumCount } from '../gpu-chores/cpu/stftMagnitude';

/** About one spectrum per displayed column. */
export const SPECTROGRAM_TARGET_SPECTRA = 640;
/** Shortest hop: below it a short clip would only repeat columns. */
const MIN_HOP = 256;
/** Lowest frequency on the (logarithmic) axis. */
export const SPECTROGRAM_MIN_HZ = 30;
/** Dynamic range shown below the reference peak. */
export const SPECTROGRAM_RANGE_DB = 90;

/** Hop that gives about `target` spectra over `length` samples (0 = too short for one). */
export function spectrogramHop(length: number, target = SPECTROGRAM_TARGET_SPECTRA): number {
  if (length < STFT_FFT_SIZE) return 0;
  return Math.max(MIN_HOP, Math.ceil((length - STFT_FFT_SIZE) / Math.max(1, target - 1)));
}

export function spectrogramSpectra(length: number, hop: number): number {
  return hop > 0 ? stftSpectrumCount(length, hop) : 0;
}

/** Channels averaged into one. */
export function monoMix(planes: readonly Float32Array[]): Float32Array {
  const first = planes[0];
  if (!first) return new Float32Array(0);
  if (planes.length === 1) return first;
  const out = new Float32Array(first.length);
  for (const plane of planes) {
    for (let i = 0; i < out.length; i++) out[i]! += (plane[i] ?? 0) / planes.length;
  }
  return out;
}

/** Highest value in a set of spectra (the colour scale's top). */
export function spectrogramPeakDb(db: Float32Array): number {
  let peak = -Infinity;
  for (const v of db) if (v > peak) peak = v;
  return peak;
}

/** Dark blue → purple → orange → pale yellow (perceptually ordered, dark = quiet). */
const STOPS: readonly (readonly [number, number, number])[] = [
  [0, 0, 4],
  [40, 11, 84],
  [137, 34, 106],
  [227, 89, 51],
  [249, 201, 50],
  [252, 255, 164],
];

function colour(t: number, out: Uint8ClampedArray, o: number): void {
  const x = Math.min(1, Math.max(0, t)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(x));
  const f = x - i;
  const a = STOPS[i]!;
  const b = STOPS[i + 1]!;
  out[o] = a[0] + (b[0] - a[0]) * f;
  out[o + 1] = a[1] + (b[1] - a[1]) * f;
  out[o + 2] = a[2] + (b[2] - a[2]) * f;
  out[o + 3] = 255;
}

/**
 * RGBA pixels (`spectra` wide, `rows` high, high frequencies at the top) of
 * `db`, on a log frequency axis from 30 Hz to Nyquist. Each row shows the
 * loudest bin it covers; `referenceDb` is the top of the colour scale, so a
 * before / after pair drawn with the same reference compares directly.
 */
export function spectrogramRgba(
  db: Float32Array,
  spectra: number,
  sampleRate: number,
  rows: number,
  referenceDb = spectrogramPeakDb(db),
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(spectra * rows * 4);
  const nyquist = sampleRate / 2;
  const binHz = sampleRate / STFT_FFT_SIZE;
  const low = Math.min(SPECTROGRAM_MIN_HZ, nyquist / 2);
  // Bin range per row, bottom row first.
  const ranges: [number, number][] = [];
  for (let r = 0; r < rows; r++) {
    const f0 = low * (nyquist / low) ** (r / rows);
    const f1 = low * (nyquist / low) ** ((r + 1) / rows);
    const b0 = Math.min(STFT_BINS - 1, Math.round(f0 / binHz));
    ranges.push([b0, Math.max(b0, Math.min(STFT_BINS - 1, Math.round(f1 / binHz) - 1))]);
  }
  const floor = referenceDb - SPECTROGRAM_RANGE_DB;
  for (let s = 0; s < spectra; s++) {
    const base = s * STFT_BINS;
    for (let r = 0; r < rows; r++) {
      const [b0, b1] = ranges[r]!;
      let v = -Infinity;
      for (let b = b0; b <= b1; b++) v = Math.max(v, db[base + b] ?? -Infinity);
      colour((v - floor) / SPECTROGRAM_RANGE_DB, out, ((rows - 1 - r) * spectra + s) * 4);
    }
  }
  return out;
}
