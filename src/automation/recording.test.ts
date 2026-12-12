import { describe, expect, it } from 'vitest';
import {
  finishRecordingPass,
  passHasWritten,
  recordSample,
  startRecordingPass,
  thinPoints,
  TOUCH_RETURN_SEC,
  type AutomationMode,
} from './recording';
import { sampleKeyframes, type Keyframe } from './curve';

/** Play 0 … `end` s at 100 Hz; `control(t)` gives the fader and whether it is held. */
function pass(mode: AutomationMode, end: number, control: (t: number) => [number, boolean], existing?: Keyframe[]) {
  const p = startRecordingPass(mode, 0);
  for (let i = 0; i <= end * 100; i++) {
    const t = i / 100;
    const [value, touching] = control(t);
    recordSample(p, t, value, touching);
  }
  return finishRecordingPass(p, end, existing, 24, 0);
}

const flat: Keyframe[] = [
  { t: 0, value: -6 },
  { t: 10, value: -6 },
];

describe('automation/recording', () => {
  it('a touch on an empty lane keeps the static value before and after it', () => {
    const keys = pass('touch', 4, (t) => [9, t >= 1 && t < 2])!;
    expect(sampleKeyframes(keys, 0.5, 0)).toBe(0);
    expect(sampleKeyframes(keys, 1.5, 0)).toBe(9);
    expect(sampleKeyframes(keys, 3, 0)).toBe(0);
    // Written from the very start, nothing precedes it: no anchor key at 0.
    expect(pass('write', 1, () => [5, false])!.filter((k) => k.t === 0)).toEqual([{ t: 0, value: 5 }]);
  });

  it('read never writes', () => {
    const p = startRecordingPass('read', 0);
    recordSample(p, 0.5, 3, true);
    expect(passHasWritten(p)).toBe(false);
    expect(finishRecordingPass(p, 1, flat, 24, 0)).toBeNull();
  });

  it('write replaces the whole pass, held or not, and returns to the old curve after it', () => {
    const keys = pass('write', 2, (t) => [t * 3, false], flat)!;
    // A straight ramp thins to its two ends (plus the punch-in and the return).
    expect(keys.filter((k) => k.t > 0 && k.t <= 2)).toEqual([{ t: 2, value: 6 }]);
    expect(sampleKeyframes(keys, 1, 0)).toBeCloseTo(3);
    expect(sampleKeyframes(keys, 2 + TOUCH_RETURN_SEC, 0)).toBe(-6);
    expect(sampleKeyframes(keys, 5, 0)).toBe(-6);
  });

  it('touch writes only while held, then ramps back', () => {
    const keys = pass('touch', 4, (t) => (t >= 1 && t < 2 ? [0, true] : [12, false]), flat)!;
    expect(sampleKeyframes(keys, 0.5, 0)).toBe(-6);
    expect(sampleKeyframes(keys, 1.5, 0)).toBe(0);
    expect(sampleKeyframes(keys, 2 + TOUCH_RETURN_SEC + 0.01, 0)).toBe(-6);
    // The untouched value (12) is never written.
    expect(keys.every((k) => k.value !== 12)).toBe(true);
  });

  it('latch keeps writing the last value after the release, to the end of the pass', () => {
    const keys = pass('latch', 4, (t) => (t >= 1 && t < 2 ? [3, true] : [t < 1 ? 9 : 3, false]), flat)!;
    expect(sampleKeyframes(keys, 0.5, 0)).toBe(-6);
    expect(sampleKeyframes(keys, 3.5, 0)).toBe(3);
    expect(sampleKeyframes(keys, 4 + TOUCH_RETURN_SEC + 0.5, 0)).toBe(-6);
  });

  it('records onto an empty lane, returning to the parameter default', () => {
    const keys = pass('write', 1, () => [5, false])!;
    expect(sampleKeyframes(keys, 0.5, 0)).toBe(5);
    expect(sampleKeyframes(keys, 1 + TOUCH_RETURN_SEC, 0)).toBe(0);
    expect(keys[0]).toEqual({ t: 0, value: 5 });
  });

  it('a seek back closes the span; two touches make two spans', () => {
    const p = startRecordingPass('touch', 0);
    recordSample(p, 1, 2, true);
    recordSample(p, 1.5, 2, true);
    recordSample(p, 0.5, 4, true); // looped back
    recordSample(p, 0.8, 4, true);
    recordSample(p, 0.9, 4, false);
    const keys = finishRecordingPass(p, 1, flat, 24, 0)!;
    expect(sampleKeyframes(keys, 0.6, 0)).toBe(4);
    expect(sampleKeyframes(keys, 1.2, 0)).toBe(2);
  });

  it('ignores non-finite readings', () => {
    const p = startRecordingPass('write', 0);
    recordSample(p, Number.NaN, 1, true);
    recordSample(p, 0, Number.POSITIVE_INFINITY, true);
    expect(passHasWritten(p)).toBe(false);
  });

  it('thins within the tolerance of the range and keeps the corners', () => {
    const points: Keyframe[] = Array.from({ length: 101 }, (_, i) => ({ t: i / 100, value: i < 50 ? 0 : 1 + (i % 2) * 1e-4 }));
    const thinned = thinPoints(points, 10);
    expect(thinned.length).toBeLessThan(6);
    expect(thinned[0]).toEqual(points[0]);
    expect(thinned.at(-1)).toEqual(points.at(-1));
    for (const p of points) expect(Math.abs(sampleKeyframes(thinned, p.t, 0) - p.value)).toBeLessThan(0.021);
    expect(thinPoints(points.slice(0, 2), 1)).toEqual(points.slice(0, 2));
  });
});
