/**
 * Seeded random curves for the curve parity checks: TS / C++ in vitest
 * (`curve.parity.test.ts`) and TS / WGSL on the GPU (the `?test_harness`
 * `automationCurveParity` probe, run by `e2e/shaders.spec.ts`). Every
 * segment kind, ties and overshooting handles.
 */

import type { Keyframe } from './curve';

/** Deterministic 0 … 1 generator (LCG). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const EASINGS = ['linear', 'bezier', 'bellCurveSmooth', 'bellCurveSharp'] as const;

/**
 * A random curve of 1 … `maxKeys` keys over a few seconds, values in
 * [-scale, scale]: legacy easings, hold, linear and value-bezier segments.
 */
export function randomCurve(random: () => number, maxKeys = 16, scale = 10): Keyframe[] {
  const count = 1 + Math.floor(random() * maxKeys);
  const keys: Keyframe[] = [];
  let t = random() * 2 - 1;
  for (let i = 0; i < count; i++) {
    t += random() < 0.05 ? 0 : 0.05 + random() * 0.6;
    const key: Keyframe = { t, value: (random() * 2 - 1) * scale };
    const kind = Math.floor(random() * 6);
    if (kind < 4) {
      const type = EASINGS[kind]!;
      if (type !== 'linear' || random() < 0.5) {
        key.easing = { type, x1: random(), y1: random() * 1.6 - 0.3, x2: random(), y2: random() * 1.6 - 0.3 };
      }
    } else if (kind === 4) {
      key.interp = 'hold';
    } else {
      key.interp = 'bezier';
      if (random() < 0.8) {
        key.outT = random();
        key.outV = (random() * 2 - 1) * scale;
      }
      if (random() < 0.8) {
        key.inT = -random();
        key.inV = (random() * 2 - 1) * scale;
      }
    }
    keys.push(key);
  }
  // The next key's in-handle shapes a bezier segment too.
  for (let i = 1; i < keys.length; i++) {
    if (keys[i - 1]!.interp === 'bezier' && keys[i]!.inT === undefined && random() < 0.5) {
      keys[i]!.inT = -random();
      keys[i]!.inV = (random() * 2 - 1) * scale;
    }
  }
  return keys;
}
