import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { __setMediaEngineKillSwitchForTests, _resetMediaEngineLoadStateForTests, loadMediaEngineModule } from './mediaEngine';
import {
  analyzeClipAudio,
  applyRestorationToPcm,
  detectMainsHum,
  measureIntegratedLoudness,
  voiceProbabilities,
} from './mediaEngineRestoration';
import { MIX_VOICE_HOP_FRAMES, packRestorationRows } from './mediaEngineLayout';
import { DEFAULT_DEHUM, DEFAULT_DENOISE } from '../audio/audioRestoration';

const WASM_BASE = pathToFileURL(path.resolve(process.cwd(), 'public/wasm') + path.sep).href;
const RATE = 48000;

let seed = 7;
function noise(): number {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 31 - 1;
}

/** Brown (1/f²) noise: room rumble, steady and nothing like speech. */
function brown(amplitude: number, seconds: number): Float32Array {
  const x = new Float32Array(Math.round(seconds * RATE));
  let y = 0;
  for (let i = 0; i < x.length; i++) {
    y = 0.995 * y + 0.1 * noise();
    x[i] = amplitude * y;
  }
  return x;
}

function tone(freq: number, amplitude: number, seconds: number): Float32Array {
  const x = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < x.length; i++) x[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / RATE);
  return x;
}

function rmsDb(x: Float32Array, from = 0, to = x.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i]! ** 2;
  return 10 * Math.log10(sum / Math.max(1, to - from) + 1e-30);
}

/** Power of `freq` in `x` (single-bin DFT, dB). */
function lineDb(x: Float32Array, freq: number, from: number): number {
  let re = 0;
  let im = 0;
  for (let i = from; i < x.length; i++) {
    const w = (2 * Math.PI * freq * i) / RATE;
    re += x[i]! * Math.cos(w);
    im += x[i]! * Math.sin(w);
  }
  const n = x.length - from;
  return 20 * Math.log10((2 * Math.hypot(re, im)) / n + 1e-30);
}

describe('media engine restoration bridge', () => {
  beforeAll(async () => {
    expect(await loadMediaEngineModule({ baseUrl: WASM_BASE })).toBeTruthy();
  });
  beforeEach(() => {
    __setMediaEngineKillSwitchForTests(false);
  });

  it('removes the chain latency: a dry denoiser (amount 0) gives the input back sample for sample', () => {
    const x = new Float32Array(RATE);
    for (let i = 0; i < x.length; i++) x[i] = 0.3 * noise();
    const copy = new Float32Array(x);
    const rows = packRestorationRows({ denoise: { ...DEFAULT_DENOISE, amount: 0 } });
    expect(applyRestorationToPcm([copy], RATE, rows)).toBe(true);
    let worst = 0;
    for (let i = 0; i < x.length; i++) worst = Math.max(worst, Math.abs(copy[i]! - x[i]!));
    expect(worst).toBe(0);
  });

  // Synthetic white noise is a poor probe for RNNoise (it was trained on
  // recorded noise, and reads white noise as 20-40% voice); steady rumble is
  // what it is for. The speech + noise measurements are the host tests'.
  it('RNNoise takes steady room rumble down by more than 10 dB', () => {
    const x = brown(0.02, 3);
    const before = rmsDb(x, RATE);
    const planes = [new Float32Array(x), new Float32Array(x)];
    expect(applyRestorationToPcm(planes, RATE, packRestorationRows({ denoise: DEFAULT_DENOISE }))).toBe(true);
    expect(before - rmsDb(planes[0]!, RATE)).toBeGreaterThan(10);
    expect(before).toBeGreaterThan(-45);
    expect(planes[1]).toEqual(planes[0]); // identical channels stay identical (mid / side)
  });

  it('de-hum notches 60 Hz and its harmonics by 30 dB and leaves a 1 kHz tone alone', () => {
    const programme = tone(1000, 0.3, 2);
    const hum = [60, 120, 180].map((f) => tone(f, 0.05, 2));
    const x = programme.map((v, i) => v + hum[0]![i]! + hum[1]![i]! + hum[2]![i]!);
    const rows = packRestorationRows({ dehum: { ...DEFAULT_DEHUM, frequency: 60 } });
    expect(applyRestorationToPcm([x], RATE, rows)).toBe(true);
    const settle = RATE / 2;
    for (const f of [60, 120, 180]) expect(lineDb(x, f, settle) - lineDb(hum[0]!, 60, settle)).toBeLessThan(-30);
    expect(Math.abs(lineDb(x, 1000, settle) - lineDb(programme, 1000, settle))).toBeLessThan(0.1);
  });

  it('finds the mains frequency, and none in a clean tone', () => {
    const x = tone(59.97, 0.02, 4);
    const h2 = tone(119.94, 0.01, 4);
    for (let i = 0; i < x.length; i++) x[i] = x[i]! + h2[i]! + 0.01 * noise();
    const hum = detectMainsHum(x, RATE);
    expect(hum?.frequency).toBeCloseTo(59.97, 1);
    expect(hum?.prominenceDb).toBeGreaterThan(10);
    const clean = new Float32Array(4 * RATE);
    for (let i = 0; i < clean.length; i++) clean[i] = 0.1 * noise();
    expect(detectMainsHum(clean, RATE)).toBeNull();
  });

  it('meters BS.1770 loudness: a stereo 997 Hz tone at −20 dBFS reads −20 LUFS', () => {
    const x = tone(997, 0.1, 5);
    expect(measureIntegratedLoudness([x, x], RATE)).toBeCloseTo(-20, 1);
    expect(measureIntegratedLoudness([new Float32Array(RATE)], RATE)).toBe(-Infinity);
  });

  it('reads one voice probability per hop, and gates dialogue loudness on it', () => {
    const x = brown(0.05, 2);
    const p = voiceProbabilities([x]);
    expect(p).toHaveLength(Math.floor(x.length / MIX_VOICE_HOP_FRAMES));
    for (const v of p!) expect(v >= 0 && v <= 1).toBe(true);
    // Rumble is not speech: nothing passes the dialogue gate.
    const analysis = analyzeClipAudio([x], RATE, { dialogueOnly: true });
    expect(analysis?.voicedShare).toBeLessThan(0.05);
    expect(analysis?.integratedLufs).toBe(-Infinity);
    const all = analyzeClipAudio([x], RATE, { hum: true });
    // K-weighting takes most of a rumble's low end: finite, but well under its RMS.
    expect(all?.integratedLufs).toBeGreaterThan(-50);
    expect(all?.integratedLufs).toBeLessThan(-25);
    expect(all?.hum).toBeNull();
  });

  it('reports the engine missing as null / undefined, never as a reading', () => {
    __setMediaEngineKillSwitchForTests(true);
    try {
      expect(applyRestorationToPcm([new Float32Array(10)], RATE, packRestorationRows({ denoise: DEFAULT_DENOISE }))).toBe(false);
      expect(detectMainsHum(new Float32Array(10), RATE)).toBeUndefined();
      expect(measureIntegratedLoudness([new Float32Array(10)], RATE)).toBeNull();
      expect(analyzeClipAudio([new Float32Array(10)], RATE)).toBeNull();
    } finally {
      __setMediaEngineKillSwitchForTests(false);
      _resetMediaEngineLoadStateForTests();
    }
  });
});
