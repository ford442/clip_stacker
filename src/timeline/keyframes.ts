/**
 * Keyframe tracks — the timeline's entry point to the curve model
 * (`src/automation/curve.ts`): types, sampling, and the edit helpers the
 * keyframe editors use.
 */

import {
  cubicBezier,
  sortKeyframes,
  type Keyframe,
  type KeyframeEasing,
} from '../automation/curve';

export {
  cubicBezier,
  sampleKeyframes,
  sortKeyframes,
  type Keyframe,
  type KeyframeEasing,
} from '../automation/curve';

export const DEFAULT_LINEAR_EASING: KeyframeEasing = { type: 'linear' };

/** Preset bezier and bell-curve functions. */
export const EASING_PRESETS = {
  easeIn: { type: 'bezier' as const, x1: 0.42, y1: 0, x2: 1, y2: 1 },
  easeOut: { type: 'bezier' as const, x1: 0, y1: 0, x2: 0.58, y2: 1 },
  easeInOut: { type: 'bezier' as const, x1: 0.42, y1: 0, x2: 0.58, y2: 1 },
  bellCurveSmooth: { type: 'bellCurveSmooth' as const },
  bellCurveSharp: { type: 'bellCurveSharp' as const },
};

/**
 * Legacy easing of a 0–1 segment progress. `sampleKeyframes` evaluates the
 * same operations from the packed curve; this stays as the reference for
 * the editors' previews and the byte-identity tests.
 */
export function applyEasing(u: number, easing: KeyframeEasing | undefined): number {
  const clamped = Math.max(0, Math.min(1, u));
  const e = easing ?? DEFAULT_LINEAR_EASING;
  if (e.type === 'linear') return clamped;
  if (e.type === 'bellCurveSmooth') {
    return Math.sin(clamped * Math.PI);
  }
  if (e.type === 'bellCurveSharp') {
    const fold = clamped < 0.5 ? 2 * clamped : 2 * (1 - clamped);
    return fold === 0 ? 0 : Math.pow(2, 10 * fold - 10);
  }
  return cubicBezier(clamped, e.x1 ?? 0, e.y1 ?? 0, e.x2 ?? 1, e.y2 ?? 1);
}

export function upsertKeyframe(
  keyframes: Keyframe[] | undefined,
  t: number,
  value: number,
  mergeEpsilon = 0.02,
): Keyframe[] {
  const track = sortKeyframes(keyframes ?? []);
  const existing = track.findIndex((k) => Math.abs(k.t - t) <= mergeEpsilon);
  if (existing >= 0) {
    const next = [...track];
    next[existing] = { ...next[existing], t, value };
    return sortKeyframes(next);
  }
  return sortKeyframes([...track, { t, value }]);
}

export function removeKeyframeAt(
  keyframes: Keyframe[] | undefined,
  t: number,
  mergeEpsilon = 0.02,
): Keyframe[] | undefined {
  if (!keyframes?.length) return undefined;
  const next = keyframes.filter((k) => Math.abs(k.t - t) > mergeEpsilon);
  return next.length > 0 ? sortKeyframes(next) : undefined;
}
