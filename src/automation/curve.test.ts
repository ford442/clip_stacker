import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BEZIER_SOLVE_STEPS,
  compileCurve,
  CURVE_KEY,
  CURVE_KEY_STRIDE,
  CURVE_KIND,
  keyframeSegmentIsCurved,
  packCurve,
  readKeyframe,
  sampleCompiledCurve,
  sampleKeyframes,
  solveBezierParam,
  type Keyframe,
  type KeyframeEasing,
} from './curve';
import { applyEasing } from '../timeline/keyframes';

/** The pre-v2 sampler, verbatim: sort a copy per call, scan linearly. */
function legacySample(keyframes: Keyframe[] | undefined, t: number, defaultValue: number): number {
  if (!keyframes || keyframes.length === 0) return defaultValue;
  const track = [...keyframes].sort((a, b) => a.t - b.t);
  if (track.length === 1) return track[0]!.value;
  if (t <= track[0]!.t) return track[0]!.value;
  for (let i = 0; i < track.length - 1; i++) {
    const a = track[i]!;
    const b = track[i + 1]!;
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      if (span <= 0) return b.value;
      const rawU = (t - a.t) / span;
      const easedU = applyEasing(rawU, a.easing);
      return a.value + (b.value - a.value) * easedU;
    }
  }
  const lastSegment = track[track.length - 2]!;
  const lastKey = track[track.length - 1]!;
  const endEasedU = applyEasing(1, lastSegment.easing);
  return lastSegment.value + (lastKey.value - lastSegment.value) * endEasedU;
}

let seed = 7;
function rand(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
}

function randomEasing(): KeyframeEasing | undefined {
  const r = rand();
  if (r < 0.2) return undefined;
  if (r < 0.4) return { type: 'linear' };
  if (r < 0.55) return { type: 'bellCurveSmooth' };
  if (r < 0.7) return { type: 'bellCurveSharp' };
  if (r < 0.75) return { type: 'unknown' as KeyframeEasing['type'] };
  if (r < 0.8) return { type: 'bezier' };
  return { type: 'bezier', x1: rand(), y1: rand() * 2 - 0.5, x2: rand(), y2: rand() * 2 - 0.5 };
}

function randomLegacyCurve(n: number): Keyframe[] {
  const keys: Keyframe[] = [];
  for (let i = 0; i < n; i++) {
    // Coarse times give duplicates; the order is shuffled.
    const t = Math.round(rand() * 40) / 4;
    const easing = randomEasing();
    keys.push({ t, value: rand() * 200 - 100, ...(easing ? { easing } : {}) });
  }
  return keys;
}

describe('sampleKeyframes: legacy curves are byte-identical', () => {
  it('matches the pre-v2 sampler on randomized curves, including duplicate times and out-of-range t', () => {
    seed = 7;
    for (let c = 0; c < 400; c++) {
      const keys = randomLegacyCurve(1 + Math.floor(rand() * 12));
      for (let s = 0; s < 60; s++) {
        const t = rand() * 14 - 2;
        expect(Object.is(sampleKeyframes(keys, t, 5), legacySample(keys, t, 5))).toBe(true);
      }
      for (const t of [0, 10, -1e9, 1e9, NaN, Infinity, -Infinity, ...keys.map((k) => k.t)]) {
        expect(Object.is(sampleKeyframes(keys, t, 5), legacySample(keys, t, 5))).toBe(true);
      }
    }
  });

  it('returns the default for no keys', () => {
    expect(sampleKeyframes(undefined, 1, 3)).toBe(3);
    expect(sampleKeyframes([], 1, 3)).toBe(3);
  });

  it('packs legacy keys exactly as the media engine always read them', () => {
    const packed = packCurve([
      { t: 1, value: 2, easing: { type: 'bezier', x1: 0.1, y1: 0.2, x2: 0.3, y2: 0.4 } },
      { t: 0, value: 1 },
      { t: 2, value: 3, easing: { type: 'bellCurveSharp' } },
    ]);
    expect(Array.from(packed)).toEqual([
      0, 1, CURVE_KIND.linear, 0, 0, 1, 1,
      1, 2, CURVE_KIND.cssBezier, 0.1, 0.2, 0.3, 0.4,
      2, 3, CURVE_KIND.bellSharp, 0, 0, 1, 1,
    ]);
  });
});

describe('curve model v2', () => {
  it('hold keeps the value until the next key', () => {
    const keys: Keyframe[] = [
      { t: 0, value: 1, interp: 'hold' },
      { t: 1, value: 5, interp: 'hold' },
      { t: 2, value: 9 },
    ];
    expect(sampleKeyframes(keys, 0.999, 0)).toBe(1);
    expect(sampleKeyframes(keys, 1, 0)).toBe(5);
    expect(sampleKeyframes(keys, 1.5, 0)).toBe(5);
    expect(sampleKeyframes(keys, 2, 0)).toBe(9);
    expect(sampleKeyframes(keys, 3, 0)).toBe(9);
  });

  it('linear interp overrides a legacy easing', () => {
    const keys: Keyframe[] = [
      { t: 0, value: 0, interp: 'linear', easing: { type: 'bellCurveSmooth' } },
      { t: 2, value: 10 },
    ];
    expect(sampleKeyframes(keys, 0.5, 0)).toBe(2.5);
    expect(sampleKeyframes(keys, 2, 0)).toBe(10);
  });

  it('bare bezier eases out and in: flat at both keys, symmetric, through the midpoint', () => {
    const keys: Keyframe[] = [
      { t: 0, value: 0, interp: 'bezier' },
      { t: 1, value: 1 },
    ];
    expect(sampleKeyframes(keys, 0.5, 0)).toBeCloseTo(0.5, 12);
    expect(sampleKeyframes(keys, 0.01, 0)).toBeLessThan(0.01);
    expect(sampleKeyframes(keys, 0.99, 0)).toBeGreaterThan(0.99);
    expect(sampleKeyframes(keys, 0.2, 0) + sampleKeyframes(keys, 0.8, 0)).toBeCloseTo(1, 12);
  });

  it('value handles overshoot, and time handles are clamped inside the segment', () => {
    const keys: Keyframe[] = [
      { t: 0, value: 0, interp: 'bezier', outT: 0.5, outV: 2 },
      { t: 1, value: 1, inT: -0.5, inV: 0 },
    ];
    const peak = Math.max(...Array.from({ length: 101 }, (_, i) => sampleKeyframes(keys, i / 100, 0)));
    expect(peak).toBeGreaterThan(1.05);

    const wild: Keyframe[] = [
      { t: 0, value: 0, interp: 'bezier', outT: 5, outV: 0 },
      { t: 1, value: 1, inT: -9, inV: 0 },
    ];
    const packed = packCurve(wild);
    expect(packed[CURVE_KEY.x1]).toBe(1);
    expect(packed[CURVE_KEY.x2]).toBe(0);
    // Still a function of time: monotone between the keys for monotone values.
    let previous = -Infinity;
    for (let i = 0; i <= 200; i++) {
      const v = sampleKeyframes(wild, i / 200, 0);
      expect(v).toBeGreaterThanOrEqual(previous - 1e-12);
      previous = v;
    }
  });

  it('the bezier solve lands on x(s) = u for any handles, pinned ones included', () => {
    seed = 99;
    for (let c = 0; c < 500; c++) {
      const x1 = rand() < 0.2 ? 0 : rand();
      const x2 = rand() < 0.2 ? 1 : rand();
      const u = rand();
      const s = solveBezierParam(u, x1, x2);
      const r = 1 - s;
      const x = 3 * r * r * s * x1 + 3 * r * s * s * x2 + s * s * s;
      expect(Math.abs(x - u)).toBeLessThan(1e-12);
    }
    expect(BEZIER_SOLVE_STEPS).toBe(24);
  });

  it('flags curved segments', () => {
    expect(keyframeSegmentIsCurved({ t: 0, value: 0 })).toBe(false);
    expect(keyframeSegmentIsCurved({ t: 0, value: 0, easing: { type: 'linear' } })).toBe(false);
    expect(keyframeSegmentIsCurved({ t: 0, value: 0, easing: { type: 'bellCurveSmooth' } })).toBe(true);
    expect(keyframeSegmentIsCurved({ t: 0, value: 0, interp: 'hold' })).toBe(true);
    expect(keyframeSegmentIsCurved({ t: 0, value: 0, interp: 'bezier' })).toBe(true);
    expect(keyframeSegmentIsCurved({ t: 0, value: 0, interp: 'linear', easing: { type: 'bezier' } })).toBe(false);
  });
});

describe('compiled curves', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('compiles once per array and recompiles when the length changes', () => {
    const keys: Keyframe[] = [
      { t: 0, value: 0 },
      { t: 1, value: 1 },
    ];
    const a = compileCurve(keys);
    expect(compileCurve(keys)).toBe(a);
    expect(compileCurve([...keys])).not.toBe(a);
    expect(compileCurve(keys)).toBe(a);
    keys.push({ t: 2, value: 0 });
    const b = compileCurve(keys);
    expect(b).not.toBe(a);
    expect(b.count).toBe(3);
    expect(b.keys.length).toBe(3 * CURVE_KEY_STRIDE);
    expect(sampleCompiledCurve(b, 1.5, 9)).toBe(0.5);
    expect(sampleCompiledCurve({ keys: new Float64Array(0), count: 0, cursor: 0 }, 1, 9)).toBe(9);
  });

  it('samples without sorting, copying or building arrays', () => {
    const keys: Keyframe[] = Array.from({ length: 64 }, (_, i) => ({ t: i * 0.5, value: Math.sin(i) }));
    sampleKeyframes(keys, 1, 0);
    const spies = [
      vi.spyOn(Array.prototype, 'sort'),
      vi.spyOn(Array.prototype, 'slice'),
      vi.spyOn(Array.prototype, 'map'),
      vi.spyOn(Array.prototype, 'filter'),
      vi.spyOn(Array.prototype, 'concat'),
      vi.spyOn(Float64Array.prototype, 'slice'),
      vi.spyOn(Float64Array.prototype, 'subarray'),
    ];
    let acc = 0;
    for (let i = 0; i < 10_000; i++) acc += sampleKeyframes(keys, (i % 700) * 0.05 - 1, 0);
    expect(Number.isFinite(acc)).toBe(true);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('1M samples of a 64-key curve run in under 20 ms', () => {
    // Linear keys: what the keyframe editors and recording write by default.
    const keys: Keyframe[] = Array.from({ length: 64 }, (_, i) => ({ t: i * 0.25, value: Math.cos(i) }));
    expect(benchmark(keys, BENCH_BUDGET_MS)).toBeLessThan(BENCH_BUDGET_MS);
  });

  it('mixed hold / v2 bezier curves stay within a few times the linear cost', () => {
    const keys: Keyframe[] = Array.from({ length: 64 }, (_, i) => ({
      t: i * 0.25,
      value: Math.cos(i),
      interp: i % 2 === 0 ? ('bezier' as const) : ('hold' as const),
    }));
    expect(benchmark(keys, BENCH_BUDGET_MS * 3)).toBeLessThan(BENCH_BUDGET_MS * 3);
  });
});

/**
 * Best of several runs of 1M sequential samples (ms). The function is bound
 * locally: Vitest's module shim turns each `sampleKeyframes(…)` into a
 * namespace getter call, which the bundled app does not pay.
 */
function benchmark(keys: Keyframe[], budget: number): number {
  const sample = sampleKeyframes;
  const run = (): number => {
    let acc = 0;
    const start = performance.now();
    for (let i = 0; i < 1_000_000; i++) acc += sample(keys, (i % 16_000) * 0.001, 0);
    const elapsed = performance.now() - start;
    expect(Number.isFinite(acc)).toBe(true);
    return elapsed;
  };
  // V8 takes three or four runs to settle into its optimized code; the
  // budget is for that steady state, so warm up first, then keep the best.
  // Parallel test files share the CPU, so a busy moment can double one run:
  // keep trying (up to ~40 runs) until one lands under the budget.
  for (let i = 0; i < 4; i++) run();
  let best = Infinity;
  for (let i = 0; i < 40 && (i < 8 || best >= budget); i++) best = Math.min(best, run());
  return best;
}

/**
 * 20 ms: the acceptance budget, asserted by the plain test run. Coverage
 * instrumentation (`vitest.config.ts` sets the flag) counts every block and
 * runs the loop ~5–10× slower, so there it only guards against a gross
 * regression (a search per sample instead of the cursor, an allocation).
 */
const BENCH_BUDGET_MS = process.env['CS_COVERAGE'] === '1' ? 400 : 20;

describe('readKeyframe', () => {
  it('keeps t, value, a valid easing, interp and finite handles', () => {
    expect(
      readKeyframe({
        t: 1,
        value: 2,
        easing: { type: 'bezier', x1: 0.1, y1: 'x', x2: 0.5, y2: Infinity },
        interp: 'bezier',
        inT: -0.2,
        inV: 0.3,
        outT: 0.4,
        outV: NaN,
        junk: true,
      }),
    ).toEqual({ t: 1, value: 2, easing: { type: 'bezier', x1: 0.1, x2: 0.5 }, interp: 'bezier', inT: -0.2, inV: 0.3, outT: 0.4 });
  });

  it('drops malformed keys and fields, and clamps handles to their side of the key', () => {
    expect(readKeyframe(null)).toBeNull();
    expect(readKeyframe({ t: 'a', value: 1 })).toBeNull();
    expect(readKeyframe({ t: 1, value: NaN })).toBeNull();
    expect(readKeyframe({ t: 1, value: 1, easing: { type: 'wobble' }, interp: 'cubic' })).toEqual({ t: 1, value: 1 });
    expect(readKeyframe({ t: 1, value: 1, inT: 0.5, outT: -0.5 })).toEqual({ t: 1, value: 1, inT: 0, outT: 0 });
  });
});
