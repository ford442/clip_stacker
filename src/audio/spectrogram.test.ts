import { describe, expect, it } from 'vitest';
import { STFT_BINS, STFT_FFT_SIZE } from '../gpu-chores/cpu/stftMagnitude';
import {
  SPECTROGRAM_RANGE_DB,
  SPECTROGRAM_TARGET_SPECTRA,
  monoMix,
  spectrogramHop,
  spectrogramPeakDb,
  spectrogramRgba,
  spectrogramSpectra,
} from './spectrogram';

describe('spectrogram display', () => {
  it('sizes the hop to about one spectrum per column, never below 256', () => {
    expect(spectrogramHop(STFT_FFT_SIZE - 1)).toBe(0);
    expect(spectrogramHop(STFT_FFT_SIZE)).toBe(256);
    const long = 48000 * 60;
    const hop = spectrogramHop(long);
    expect(spectrogramSpectra(long, hop)).toBeLessThanOrEqual(SPECTROGRAM_TARGET_SPECTRA);
    expect(spectrogramSpectra(long, hop)).toBeGreaterThan(SPECTROGRAM_TARGET_SPECTRA - 2);
    expect(spectrogramSpectra(100, 0)).toBe(0);
  });

  it('averages channels into one', () => {
    const a = new Float32Array([1, 0, -1]);
    expect(monoMix([a])).toBe(a);
    expect(Array.from(monoMix([a, new Float32Array([0, 1, 1])]))).toEqual([0.5, 0.5, 0]);
    expect(monoMix([])).toHaveLength(0);
  });

  it('draws high frequencies at the top on a log axis, scaled to the reference', () => {
    const spectra = 2;
    const db = new Float32Array(spectra * STFT_BINS).fill(-300);
    // Spectrum 0: a loud line at bin 512 (12 kHz at 48 kHz); spectrum 1: at bin 2 (47 Hz).
    db[512] = 0;
    db[STFT_BINS + 2] = 0;
    expect(spectrogramPeakDb(db)).toBe(0);
    const rows = 40;
    const rgba = spectrogramRgba(db, spectra, 48000, rows);
    const bright = (s: number) => {
      const lit: number[] = [];
      for (let r = 0; r < rows; r++) if (rgba[(r * spectra + s) * 4]! > 200) lit.push(r);
      return lit;
    };
    expect(Math.max(...bright(0))).toBeLessThan(rows / 4); // near the top
    expect(Math.min(...bright(1))).toBeGreaterThan((3 * rows) / 4); // near the bottom
    // Every pixel is opaque; quiet bins sit at the dark end of the scale.
    for (let i = 3; i < rgba.length; i += 4) expect(rgba[i]).toBe(255);
    const quiet = spectrogramRgba(db, spectra, 48000, rows, SPECTROGRAM_RANGE_DB + 10);
    expect(quiet[(10 * spectra) * 4]).toBe(0);
  });
});
