/**
 * The graph editor's pure model: view mapping (time ↔ x, value ↔ y in units
 * or normalized 0 … 1 of each parameter's range), hit tests and box select,
 * the interpolation commands (linear / hold / ease / flatten), key and
 * tangent-handle moves, snapping to frames and beats, and the
 * frame-accurate readout. `components/automation/GraphEditor.tsx` draws it.
 */

import { compileCurve, keyframeSegmentIsCurved, sampleCompiledCurve, sortKeyframes, type Keyframe } from './curve';
import { clampParamValue, denormalizeParamValue, normalizeParamValue, type AutomatableParam } from './params';
import { snapTimelineTime } from '../timeline/timelineSnap';
import { framesToTimecode, type TimecodeRate } from '../interchange/timecode';

export type GraphValueMode = 'units' | 'normalized';

export interface GraphView {
  /** Visible time range (seconds on the lanes' clock). */
  t0: number;
  t1: number;
  width: number;
  height: number;
  mode: GraphValueMode;
  /** Units mode: the visible value range (shared by every shown lane). */
  v0: number;
  v1: number;
}

/** Inner padding (px) so keys at the edges stay grabbable. */
export const GRAPH_PAD = 8;

export function timeToX(view: GraphView, t: number): number {
  const span = view.t1 - view.t0 || 1;
  return GRAPH_PAD + ((t - view.t0) / span) * (view.width - 2 * GRAPH_PAD);
}

export function xToTime(view: GraphView, x: number): number {
  const span = view.t1 - view.t0 || 1;
  return view.t0 + ((x - GRAPH_PAD) / (view.width - 2 * GRAPH_PAD)) * span;
}

/** The view's 0 … 1 for `value` of `param`. */
function unitOf(view: GraphView, param: AutomatableParam, value: number): number {
  if (view.mode === 'normalized') return normalizeParamValue(param, value);
  const span = view.v1 - view.v0 || 1;
  return (value - view.v0) / span;
}

export function valueToY(view: GraphView, param: AutomatableParam, value: number): number {
  return view.height - GRAPH_PAD - unitOf(view, param, value) * (view.height - 2 * GRAPH_PAD);
}

export function yToValue(view: GraphView, param: AutomatableParam, y: number): number {
  const unit = (view.height - GRAPH_PAD - y) / (view.height - 2 * GRAPH_PAD);
  return view.mode === 'normalized' ? denormalizeParamValue(param, unit) : view.v0 + unit * (view.v1 - view.v0);
}

/** A units-mode value range that fits every lane's keys (and its handles), padded. */
export function fitValueRange(lanes: readonly { param: AutomatableParam; keyframes: readonly Keyframe[] }[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const { param, keyframes } of lanes) {
    if (keyframes.length === 0) {
      lo = Math.min(lo, param.default);
      hi = Math.max(hi, param.default);
    }
    for (const k of keyframes) {
      lo = Math.min(lo, k.value, k.value + (k.inV ?? 0), k.value + (k.outV ?? 0));
      hi = Math.max(hi, k.value, k.value + (k.inV ?? 0), k.value + (k.outV ?? 0));
    }
  }
  if (!Number.isFinite(lo)) return [0, 1];
  if (hi - lo < 1e-9) {
    const pad = Math.max(1, Math.abs(lo) * 0.1);
    return [lo - pad, hi + pad];
  }
  const pad = (hi - lo) * 0.1;
  return [lo - pad, hi + pad];
}

/** How a lane maps onto a drawing: time → x, x → time, value → y. */
export interface CurveMapping {
  tToX: (t: number) => number;
  xToT: (x: number) => number;
  vToY: (v: number) => number;
}

/**
 * SVG path of a lane from `x0` to `x1`: a straight line per linear segment, a
 * step per hold, and a vertex every `stepPx` along curved segments only — so
 * a long lane with a few keys stays a short path.
 */
export function lanePath(
  map: CurveMapping,
  keyframes: readonly Keyframe[],
  defaultValue: number,
  x0: number,
  x1: number,
  stepPx = 2,
): string {
  const keys = sortKeyframes(keyframes);
  const curve = keys.length > 0 ? compileCurve(keys) : null;
  const at = (x: number) => (curve ? sampleCompiledCurve(curve, map.xToT(x), defaultValue) : defaultValue);
  const out: string[] = [];
  const point = (x: number, v: number) => out.push(`${out.length === 0 ? 'M' : 'L'}${x.toFixed(1)} ${map.vToY(v).toFixed(1)}`);
  point(x0, at(x0));
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const xe = map.tToX(key.t);
    if (xe <= x0) continue;
    const prev = keys[i - 1];
    const b = Math.min(xe, x1);
    const end = (x: number) => (x === xe ? key.value : at(x));
    if (prev && prev.interp === 'hold') {
      point(b, prev.value);
      if (xe <= x1) point(xe, key.value);
    } else if (prev && keyframeSegmentIsCurved(prev)) {
      const a = Math.max(map.tToX(prev.t), x0);
      for (let x = a + stepPx; x < b; x += stepPx) point(x, at(x));
      point(b, end(b));
    } else {
      point(b, prev ? end(b) : key.value);
    }
    if (xe >= x1) break;
  }
  point(x1, at(x1));
  return out.join(' ');
}

/** SVG path of a lane across the view (see {@link lanePath}). */
export function curvePath(view: GraphView, param: AutomatableParam, keyframes: readonly Keyframe[], stepPx = 2): string {
  const map: CurveMapping = {
    tToX: (t) => timeToX(view, t),
    xToT: (x) => xToTime(view, x),
    vToY: (v) => valueToY(view, param, v),
  };
  return lanePath(map, keyframes, param.default, GRAPH_PAD, view.width - GRAPH_PAD, stepPx);
}

/** A key, addressed by lane and index. */
export interface KeyRef {
  lane: string;
  index: number;
}

export function keyRefId(ref: KeyRef): string {
  return `${ref.lane}#${ref.index}`;
}

export interface GraphLane {
  id: string;
  param: AutomatableParam;
  keyframes: readonly Keyframe[];
}

/** Keys whose points fall inside the box (screen px; any corner order). */
export function keysInBox(
  view: GraphView,
  lanes: readonly GraphLane[],
  box: { x0: number; y0: number; x1: number; y1: number },
): KeyRef[] {
  const xa = Math.min(box.x0, box.x1);
  const xb = Math.max(box.x0, box.x1);
  const ya = Math.min(box.y0, box.y1);
  const yb = Math.max(box.y0, box.y1);
  const out: KeyRef[] = [];
  for (const lane of lanes) {
    lane.keyframes.forEach((k, index) => {
      const x = timeToX(view, k.t);
      const y = valueToY(view, lane.param, k.value);
      if (x >= xa && x <= xb && y >= ya && y <= yb) out.push({ lane: lane.id, index });
    });
  }
  return out;
}

/** The nearest key within `radius` px, if any. */
export function hitKey(view: GraphView, lanes: readonly GraphLane[], x: number, y: number, radius = 6): KeyRef | null {
  let best: KeyRef | null = null;
  let bestDist = radius * radius;
  for (const lane of lanes) {
    lane.keyframes.forEach((k, index) => {
      const dx = timeToX(view, k.t) - x;
      const dy = valueToY(view, lane.param, k.value) - y;
      const d = dx * dx + dy * dy;
      if (d <= bestDist) {
        bestDist = d;
        best = { lane: lane.id, index };
      }
    });
  }
  return best;
}

export type InterpCommand = 'linear' | 'hold' | 'ease' | 'flatten';

/**
 * Apply an interpolation command to the segments leaving the selected keys
 * (and, for `ease` / `flatten`, the in-handles of those keys).
 *
 * - linear / hold: that segment type; handles dropped.
 * - ease: bezier with flat handles a third of the way to each neighbour.
 * - flatten: bezier, keeping each handle's time but zeroing its value offset
 *   (a flat tangent through the key).
 */
export function applyInterpCommand(keyframes: readonly Keyframe[], selected: ReadonlySet<number>, command: InterpCommand): Keyframe[] {
  return keyframes.map((key, i) => {
    if (!selected.has(i)) return key;
    const { easing: _easing, interp: _interp, inT, inV: _inV, outT, outV: _outV, ...rest } = key;
    const prev = keyframes[i - 1];
    const next = keyframes[i + 1];
    switch (command) {
      case 'linear':
        return { ...rest, interp: 'linear' };
      case 'hold':
        return { ...rest, interp: 'hold' };
      case 'ease':
        return {
          ...rest,
          interp: 'bezier',
          ...(next ? { outT: (next.t - key.t) / 3, outV: 0 } : {}),
          ...(prev ? { inT: -(key.t - prev.t) / 3, inV: 0 } : {}),
        };
      case 'flatten':
        return {
          ...rest,
          interp: 'bezier',
          ...(next ? { outT: outT ?? (next.t - key.t) / 3, outV: 0 } : {}),
          ...(prev ? { inT: inT ?? -(key.t - prev.t) / 3, inV: 0 } : {}),
        };
    }
  });
}

/**
 * Move the selected keys by `dt` seconds and `dv` value (clamped to the
 * parameter's range). A key never crosses an unselected neighbour, so the
 * lane keeps its order; selected keys move together.
 */
export function moveKeys(
  keyframes: readonly Keyframe[],
  selected: ReadonlySet<number>,
  dt: number,
  dv: number,
  param: AutomatableParam,
  minTime = -Infinity,
): Keyframe[] {
  // The largest time shift every selected key can take without passing an unselected one.
  let shift = dt;
  keyframes.forEach((key, i) => {
    if (!selected.has(i)) return;
    let j = i - 1;
    while (j >= 0 && selected.has(j)) j--;
    const lower = j >= 0 ? keyframes[j]!.t : minTime;
    let m = i + 1;
    while (m < keyframes.length && selected.has(m)) m++;
    const upper = m < keyframes.length ? keyframes[m]!.t : Infinity;
    if (key.t + shift < lower) shift = lower - key.t;
    if (key.t + shift > upper) shift = upper - key.t;
  });
  return keyframes.map((key, i) =>
    selected.has(i) ? { ...key, t: key.t + shift, value: clampParamValue(param, key.value + dv) } : key,
  );
}

/**
 * Drag a key's tangent handle to (`handleT`, `handleV`), absolute time and
 * value. The out handle stays at or after the key, the in handle at or before
 * it; the segment becomes a bezier.
 */
export function setHandle(
  keyframes: readonly Keyframe[],
  index: number,
  side: 'in' | 'out',
  handleT: number,
  handleV: number,
): Keyframe[] {
  const key = keyframes[index];
  if (!key) return [...keyframes];
  const dt = handleT - key.t;
  const dv = handleV - key.value;
  return keyframes.map((k, i) => {
    if (i === index) {
      return side === 'out'
        ? { ...k, interp: 'bezier' as const, outT: Math.max(0, dt), outV: dv }
        : { ...k, inT: Math.min(0, dt), inV: dv };
    }
    // An in handle shapes the segment arriving from the previous key: make it a bezier.
    if (side === 'in' && i === index - 1 && k.interp !== 'bezier') {
      const { easing: _easing, ...rest } = k;
      return { ...rest, interp: 'bezier' as const };
    }
    return k;
  });
}

/** Where a bezier handle sits (absolute time, value), or null when the segment has none. */
export function handlePoint(keyframes: readonly Keyframe[], index: number, side: 'in' | 'out'): { t: number; value: number } | null {
  const key = keyframes[index];
  if (!key) return null;
  if (side === 'out') {
    const next = keyframes[index + 1];
    if (key.interp !== 'bezier' || !next) return null;
    return { t: key.t + (key.outT ?? (next.t - key.t) / 3), value: key.value + (key.outV ?? 0) };
  }
  const prev = keyframes[index - 1];
  if (!prev || prev.interp !== 'bezier') return null;
  return { t: key.t + (key.inT ?? -(key.t - prev.t) / 3), value: key.value + (key.inV ?? 0) };
}

export interface GraphSnap {
  /** Frames per second of the grid (the timeline's rate). */
  fps?: number | undefined;
  /** Beat times on the lanes' clock. */
  beats?: readonly number[] | undefined;
  /** Magnet radius for beats, seconds. */
  thresholdSec?: number | undefined;
}

/** Snap a key time: to a beat within the radius, else to the nearest frame. */
export function snapGraphTime(t: number, snap: GraphSnap): number {
  if (snap.beats && snap.beats.length > 0) {
    const hit = snapTimelineTime(t, { beats: [...snap.beats] }, snap.thresholdSec);
    if (hit.kind) return hit.time;
  }
  if (snap.fps && snap.fps > 0) return Math.round(t * snap.fps) / snap.fps;
  return t;
}

/** `HH:MM:SS:FF` (+ the exact seconds) of a time on the output clock. */
export function frameReadout(t: number, rate: TimecodeRate): string {
  const fps = rate.num / rate.den;
  const frames = Math.round(Math.max(0, t) * fps);
  return `${framesToTimecode(frames, rate)} (${t.toFixed(3)} s)`;
}
