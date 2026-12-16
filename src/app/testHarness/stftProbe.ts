/**
 * `stft_magnitude` on the device against the media engine's kiss_fft golden
 * (`?test_harness`, `stftMagnitudeParity`): the WGSL transform
 * (`webgpu/shaders/stftMagnitude.wgsl`) and `spectrum_power_db` over the
 * same seeded programme, once with overlapping spectra and once with a hop
 * long enough that the runner packs the windows it reads.
 */

import { loadMediaEngineModule } from '../../wasm/mediaEngine';
import { spectrumPowerDb } from '../../wasm/mediaEngineRestoration';
import { STFT_FFT_SIZE, stftGoldenError, stftMagnitudeDb, stftSpectrumCount } from '../../gpu-chores/cpu/stftMagnitude';
import { runStftMagnitudeGpu } from '../../gpu-chores/webgpu/stftMagnitude';

export interface StftParityReport {
  /** Spectra compared, over both hops. */
  spectra: number;
  /** Worst |gpu − kiss_fft| (dB) within STFT_GOLDEN_RANGE_DB of each spectrum's peak. */
  inRange: number;
  /** Worst |gpu − kiss_fft| (dB) over every bin. */
  all: number;
  /** Share of bins inside the range. */
  comparedShare: number;
  /** The f64 CPU reference against the same golden (`inRange`), for scale. */
  referenceInRange: number;
}

const RATE = 48000;

function programme(seconds: number): Float32Array {
  const n = Math.floor(seconds * RATE);
  const x = new Float32Array(n);
  let seed = 2024;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const t = i / RATE;
    x[i] =
      0.4 * Math.sin(2 * Math.PI * 220 * t) +
      0.2 * Math.sin(2 * Math.PI * 1234.5 * t) +
      0.05 * Math.sin(2 * Math.PI * (300 + 4000 * t) * t) +
      (seed / 2 ** 32 - 0.5) * 0.3;
  }
  return x;
}

export async function stftMagnitudeParity(): Promise<StftParityReport> {
  if (!(await loadMediaEngineModule())) throw new Error('media engine unavailable');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  try {
    const x = programme(2);
    const report: StftParityReport = { spectra: 0, inRange: 0, all: 0, comparedShare: 0, referenceInRange: 0 };
    let compared = 0;
    let bins = 0;
    for (const hop of [997, 3 * STFT_FFT_SIZE + 5]) {
      const spectra = stftSpectrumCount(x.length, hop);
      const golden = spectrumPowerDb(x, STFT_FFT_SIZE, hop, spectra);
      if (!golden) throw new Error('kiss_fft golden unavailable');
      const gpu = await runStftMagnitudeGpu(device, x, hop, spectra);
      const error = stftGoldenError(gpu, golden);
      const reference = stftGoldenError(stftMagnitudeDb(x, hop), golden);
      report.spectra += spectra;
      report.inRange = Math.max(report.inRange, error.inRange);
      report.all = Math.max(report.all, error.all);
      report.referenceInRange = Math.max(report.referenceInRange, reference.inRange);
      compared += error.compared;
      bins += golden.length;
    }
    report.comparedShare = bins > 0 ? compared / bins : 0;
    return report;
  } finally {
    device.destroy();
  }
}
