/**
 * TS / C++ curve parity: `samplePackedCurve` (the reference) against the
 * media engine's `automation_curve_sample` (`native/media_engine/src/curve.cpp`,
 * the shipped `media_engine.wasm`) on random curves of every segment kind.
 * The WGSL evaluator is checked against the same reference on the GPU in
 * `e2e/shaders.spec.ts` (WebGPU needs a browser).
 */

import { beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withHeap } from '../wasm/emscriptenLoader';
import { loadMediaEngineModule } from '../wasm/mediaEngine';
import { CURVE_KEY_STRIDE, packCurve, samplePackedCurve, type Keyframe } from './curve';
import { randomCurve, seededRandom } from './randomCurve';

const WASM_BASE = pathToFileURL(path.resolve(process.cwd(), 'public/wasm') + path.sep).href;

interface CurveModule {
  _automation_curve_sample(keysPtr: number, keyCount: number, timesPtr: number, n: number, outPtr: number): number;
}

let mod: (Awaited<ReturnType<typeof loadMediaEngineModule>> & CurveModule) | null = null;

beforeAll(async () => {
  mod = (await loadMediaEngineModule({ baseUrl: WASM_BASE })) as typeof mod;
});

function sampleInWasm(keys: Float64Array, times: Float64Array): Float64Array {
  const out = withHeap(mod!, (heap) => {
    const outPtr = heap.alloc(times.length * 8);
    const status = mod!._automation_curve_sample(
      heap.f64(keys),
      keys.length / CURVE_KEY_STRIDE,
      heap.f64(times),
      times.length,
      outPtr,
    );
    expect(status).toBe(0);
    return heap.f64View(outPtr, times.length).slice();
  });
  expect(out).not.toBeNull();
  return out!;
}

describe('curve parity: TS reference vs C++ (media_engine.wasm)', () => {
  it('agrees within 1e-6 on 300 random curves of every segment kind', () => {
    expect(mod).not.toBeNull();
    const random = seededRandom(369);
    let worst = 0;
    let exact = 0;
    let total = 0;
    for (let trial = 0; trial < 300; trial++) {
      const curve: Keyframe[] = randomCurve(random);
      const keys = packCurve(curve);
      const count = keys.length / CURVE_KEY_STRIDE;
      const span = curve[curve.length - 1]!.t - curve[0]!.t;
      // Forward runs with jumps back (the C++ cursor path), and points outside the keys.
      const times = new Float64Array(400);
      let at = curve[0]!.t - 0.5;
      for (let i = 0; i < times.length; i++) {
        at = random() < 0.05 ? curve[0]!.t + random() * span : at + random() * (span / 150 + 0.001);
        times[i] = at;
      }
      const wasm = sampleInWasm(keys, times);
      for (let i = 0; i < times.length; i++) {
        const ts = samplePackedCurve(keys, count, times[i]!);
        const diff = Math.abs(ts - wasm[i]!);
        worst = Math.max(worst, diff / Math.max(1, Math.abs(ts)));
        if (diff === 0) exact++;
        total++;
      }
    }
    expect(worst).toBeLessThan(1e-6);
    // Off libm (bell curves), the two are the same operations: bit-exact.
    expect(exact / total).toBeGreaterThan(0.9);
  });
});
