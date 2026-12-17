import { beforeAll, describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadMediaEngineModule } from '../wasm/mediaEngine';
import { spectrumPowerDb } from '../wasm/mediaEngineRestoration';
import {
  STFT_BINS,
  STFT_FFT_SIZE,
  STFT_FLOOR_DB,
  stftCpuJob,
  stftGoldenError,
  stftHannWindow,
  stftMagnitudeDb,
  stftSpectrumCount,
  stftTwiddles,
} from './cpu/stftMagnitude';
import { runJob } from './runJob';
import { selectBackend, STFT_GPU_MIN_SPECTRA } from './breakEven';
import { listAssembledShaders } from '../webgpu/shaderCatalog';

const WASM_BASE = pathToFileURL(path.resolve(process.cwd(), 'public/wasm') + path.sep).href;
const RATE = 48000;

/** Deterministic programme: a few partials, a chirp and a broadband floor, so every bin holds energy. */
function programme(seconds: number): Float32Array {
  const n = Math.floor(seconds * RATE);
  const x = new Float32Array(n);
  let seed = 12345;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const noise = (seed / 2 ** 32 - 0.5) * 0.3;
    const t = i / RATE;
    x[i] =
      0.4 * Math.sin(2 * Math.PI * 220 * t) +
      0.2 * Math.sin(2 * Math.PI * 1234.5 * t) +
      0.05 * Math.sin(2 * Math.PI * (300 + 4000 * t) * t) +
      noise;
  }
  return x;
}

describe('stft_magnitude', () => {
  beforeAll(async () => {
    expect(await loadMediaEngineModule({ baseUrl: WASM_BASE })).toBeTruthy();
  });

  // kiss_fft runs in f32 here: its rounding sits ~140 dB under the frame's
  // energy, so a bin 100 dB down a spectrum is only good to ~0.01 dB in the
  // golden itself. The 1e-3 dB bound holds for every bin within
  // STFT_GOLDEN_RANGE_DB of its spectrum's peak (`stftGoldenError`, which the
  // e2e test holds the GPU to as well).
  it('matches the media engine kiss_fft golden within 1e-3 dB', () => {
    const x = programme(1.5);
    const hop = 997;
    const spectra = stftSpectrumCount(x.length, hop);
    const golden = spectrumPowerDb(x, STFT_FFT_SIZE, hop, spectra);
    expect(golden).not.toBeNull();
    const ours = stftMagnitudeDb(x, hop);
    expect(ours.length).toBe(spectra * STFT_BINS);
    expect(golden!.length).toBe(ours.length);
    const error = stftGoldenError(ours, golden!);
    expect(error.compared).toBeGreaterThan(0.9 * ours.length);
    expect(error.inRange).toBeLessThan(1e-3);
    expect(error.all).toBeLessThan(0.02);
  });

  it('puts a bin-centred tone in its bin at the analytic level', () => {
    const bin = 64;
    const amplitude = 0.5;
    const x = new Float32Array(STFT_FFT_SIZE);
    for (let i = 0; i < x.length; i++) x[i] = amplitude * Math.cos((2 * Math.PI * bin * i) / STFT_FFT_SIZE);
    const db = stftMagnitudeDb(x, STFT_FFT_SIZE);
    // Hann's coherent gain is 1/2: |X[k]| = A · N / 4.
    expect(db[bin]).toBeCloseTo(20 * Math.log10((amplitude * STFT_FFT_SIZE) / 4), 5);
    // Hann's first neighbours carry half the peak amplitude; the rest is empty.
    expect(db[bin + 1]! - db[bin]!).toBeCloseTo(-6.0206, 3);
    expect(db[bin + 3]!).toBeLessThan(db[bin]! - 100);
  });

  it('floors silence at -200 dB and counts only whole spectra', () => {
    expect(Array.from(stftMagnitudeDb(new Float32Array(STFT_FFT_SIZE), 1).slice(0, 4))).toEqual([
      STFT_FLOOR_DB,
      STFT_FLOOR_DB,
      STFT_FLOOR_DB,
      STFT_FLOOR_DB,
    ]);
    expect(stftSpectrumCount(STFT_FFT_SIZE - 1, 100)).toBe(0);
    expect(stftSpectrumCount(STFT_FFT_SIZE + 99, 100)).toBe(1);
    expect(stftSpectrumCount(STFT_FFT_SIZE + 100, 100)).toBe(2);
    expect(stftMagnitudeDb(new Float32Array(STFT_FFT_SIZE + 100), 100, 1).length).toBe(STFT_BINS);
  });

  it('builds the shader tables the WGSL reads', () => {
    const hann = stftHannWindow();
    expect(hann[0]).toBe(0);
    expect(hann[STFT_FFT_SIZE / 2]).toBe(1);
    expect(hann[STFT_FFT_SIZE / 4]).toBeCloseTo(0.5, 7);
    const t = stftTwiddles();
    expect(t.length).toBe(STFT_FFT_SIZE);
    expect([t[0], t[1]]).toEqual([1, -0]);
    expect(t[2 * 512]).toBeCloseTo(0, 12);
    expect(t[2 * 512 + 1]).toBeCloseTo(-1, 12);
  });

  it('runs through runJob and the CPU runner with the same result', async () => {
    const x = programme(0.5);
    const spectra = stftSpectrumCount(x.length, 512);
    const viaJob = await runJob({ op: 'stft_magnitude', samples: x, hop: 512, width: spectra, height: STFT_BINS, prefer: 'cpu' });
    expect(viaJob.backend).toBe('cpu');
    expect(viaJob.width).toBe(spectra);
    expect(viaJob.height).toBe(STFT_BINS);
    expect(viaJob.spectrogram).toEqual(stftMagnitudeDb(x, 512));
    expect(() => stftCpuJob({ op: 'stft_magnitude', width: 1, height: STFT_BINS }, 'test')).toThrow(/samples required/);
  });

  it('takes the GPU from 64 spectra when a device is adopted', () => {
    const base = { op: 'stft_magnitude' as const, prefer: 'auto' as const, height: STFT_BINS, gpuAvailable: true, workerAvailable: true };
    expect(selectBackend({ ...base, width: STFT_GPU_MIN_SPECTRA }).backend).toBe('webgpu');
    expect(selectBackend({ ...base, width: STFT_GPU_MIN_SPECTRA - 1 }).backend).not.toBe('webgpu');
  });

  it('is in the shader catalog the e2e compile test walks', () => {
    const shader = listAssembledShaders().find((s) => s.name === 'stftMagnitude.wgsl');
    expect(shader?.code).toContain('var<workgroup> re: array<f32, 2048>');
  });
});
