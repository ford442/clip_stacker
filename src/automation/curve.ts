/**
 * Curve model v2: one packed layout, sampled the same way in TS, C++ and WGSL.
 *
 * A curve is a list of keyframes. Each key shapes the segment that leaves it:
 *
 * - `interp` omitted: the key's legacy `easing` (linear, CSS cubic-bezier,
 *   bell curves) between its value and the next. Packed and sampled exactly as
 *   before v2, so an old project's curves give the same doubles.
 * - `'hold'`: the key's value until the next key (a step).
 * - `'linear'`: a straight line to the next key.
 * - `'bezier'`: a 2-D cubic in (time, value) from this key's out handle to the
 *   next key's in handle (`outT` / `outV`, `inT` / `inV`, After Effects style,
 *   relative to their key). Handles default to a third of the segment, flat,
 *   so a bare `'bezier'` eases out and in. Time handles are clamped inside
 *   the segment (the curve stays a function of time); value handles are free,
 *   so a curve can overshoot.
 *
 * `packCurve` writes `CURVE_KEY_STRIDE` doubles per key — `MIX_KEY_*` in
 * `native/media_engine/include/audio_mix.h` and the rows `automationCurve.wgsl`
 * reads — and `samplePackedCurve` is the reference the C++ `Curve` and the
 * WGSL `sampleCurve` mirror operation for operation.
 *
 * `compileCurve` packs a keyframe array once and caches it by identity: a
 * keyframe array is never mutated after it is made (every edit builds a new
 * one), so sampling a curve per layer per frame costs a binary search and no
 * allocation.
 */

/** Easing of a legacy (pre-v2) key, toward the next key. */
export interface KeyframeEasing {
  type: 'linear' | 'bezier' | 'bellCurveSmooth' | 'bellCurveSharp';
  /** Cubic-bezier control points (0–1) used when type is 'bezier'. */
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
}

/** v2 segment interpolation; omitted = the legacy `easing`. */
export type KeyframeInterp = 'hold' | 'linear' | 'bezier';

export interface Keyframe {
  /** Local time in seconds. */
  t: number;
  value: number;
  /** Easing from this keyframe toward the next (defaults to linear). Ignored when `interp` is set. */
  easing?: KeyframeEasing;
  /** v2 interpolation of the segment leaving this key. */
  interp?: KeyframeInterp;
  /** In handle (bezier): time offset (<= 0, seconds) and value offset, relative to this key. */
  inT?: number;
  inV?: number;
  /** Out handle (bezier): time offset (>= 0, seconds) and value offset, relative to this key. */
  outT?: number;
  outV?: number;
}

/**
 * Keyframe lanes keyed by parameter (`automationKey` in `params.ts`): the
 * storage of the lanes that came with the registry — bus FX, ducks,
 * finishing fields and transition slots.
 */
export type AutomationMap = Record<string, Keyframe[]>;

/** Doubles per packed key. */
export const CURVE_KEY_STRIDE = 7;

/** Field offsets in a packed key (`MIX_KEY_*`). */
export const CURVE_KEY = {
  time: 0,
  value: 1,
  kind: 2,
  x1: 3,
  y1: 4,
  x2: 5,
  y2: 6,
} as const;

/**
 * Segment kinds (`MIX_EASING_*`). `cssBezier` normalizes value to 0–1 like
 * CSS `cubic-bezier`; `valueBezier` is the v2 2-D curve whose y handles are
 * value offsets. Unknown codes sample as `cssBezier`, as `applyEasing` does.
 */
export const CURVE_KIND = {
  linear: 0,
  cssBezier: 1,
  bellSmooth: 2,
  bellSharp: 3,
  hold: 4,
  valueBezier: 5,
} as const;

/** Most keys the WGSL evaluator reads per curve (`CURVE_MAX_KEYS` in the shader). */
export const CURVE_MAX_GPU_KEYS = 16;

/** Newton steps of the legacy CSS cubic-bezier solve. */
const BEZIER_NEWTON_STEPS = 8;
/** Bracketed Newton steps of the v2 bezier solve (`CURVE_SOLVE_STEPS` in C++ / WGSL). */
export const BEZIER_SOLVE_STEPS = 24;
/** |x(s) - u| that ends the solve early (f64; the WGSL f32 solve stops at exactly 0). */
const BEZIER_SOLVE_EPSILON = 1e-13;

export interface CompiledCurve {
  /** `count * CURVE_KEY_STRIDE` doubles, sorted by time (stable). */
  readonly keys: Float64Array;
  readonly count: number;
  /**
   * Segment the last sample landed in: playback samples in time order, so
   * the next sample is usually in the same segment and skips the search.
   * A cache only — any value gives the same samples.
   */
  cursor: number;
}

/** Stable sort by time (a copy). */
export function sortKeyframes(keyframes: readonly Keyframe[]): Keyframe[] {
  return [...keyframes].sort((a, b) => a.t - b.t);
}

function legacyEasingKind(easing: KeyframeEasing | undefined): number {
  switch (easing?.type ?? 'linear') {
    case 'linear':
      return CURVE_KIND.linear;
    case 'bellCurveSmooth':
      return CURVE_KIND.bellSmooth;
    case 'bellCurveSharp':
      return CURVE_KIND.bellSharp;
    default:
      return CURVE_KIND.cssBezier;
  }
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Write one sorted key (and the segment to `next`) at `out[offset]`.
 * `next` is undefined for the last key, whose segment fields are never read.
 */
function packKey(out: Float64Array | number[], offset: number, key: Keyframe, next: Keyframe | undefined): void {
  out[offset + CURVE_KEY.time] = key.t;
  out[offset + CURVE_KEY.value] = key.value;
  let kind: number;
  let x1: number;
  let y1: number;
  let x2: number;
  let y2: number;
  switch (key.interp) {
    case 'hold':
      kind = CURVE_KIND.hold;
      x1 = 0;
      y1 = 0;
      x2 = 1;
      y2 = 1;
      break;
    case 'linear':
      kind = CURVE_KIND.linear;
      x1 = 0;
      y1 = 0;
      x2 = 1;
      y2 = 1;
      break;
    case 'bezier': {
      kind = CURVE_KIND.valueBezier;
      const span = next ? next.t - key.t : 0;
      if (span > 0) {
        x1 = clamp01(finiteOr(key.outT, span / 3) / span);
        x2 = clamp01(1 + finiteOr(next!.inT, -span / 3) / span);
      } else {
        x1 = 1 / 3;
        x2 = 2 / 3;
      }
      y1 = finiteOr(key.outV, 0);
      y2 = finiteOr(next?.inV, 0);
      break;
    }
    default: {
      const easing = key.easing;
      kind = legacyEasingKind(easing);
      x1 = easing?.x1 ?? 0;
      y1 = easing?.y1 ?? 0;
      x2 = easing?.x2 ?? 1;
      y2 = easing?.y2 ?? 1;
    }
  }
  out[offset + CURVE_KEY.kind] = kind;
  out[offset + CURVE_KEY.x1] = x1;
  out[offset + CURVE_KEY.y1] = y1;
  out[offset + CURVE_KEY.x2] = x2;
  out[offset + CURVE_KEY.y2] = y2;
}

/** Pack `keyframes` (any order; sorted stably here) into a new array. */
export function packCurve(keyframes: readonly Keyframe[]): Float64Array {
  const sorted = sortKeyframes(keyframes);
  const out = new Float64Array(sorted.length * CURVE_KEY_STRIDE);
  for (let i = 0; i < sorted.length; i++) packKey(out, i * CURVE_KEY_STRIDE, sorted[i]!, sorted[i + 1]);
  return out;
}

/** Append `keyframes` packed onto `out` (the media engine's key blob); returns the key count. */
export function appendPackedCurve(out: number[], keyframes: readonly Keyframe[] | undefined): number {
  if (!keyframes?.length) return 0;
  const sorted = sortKeyframes(keyframes);
  const base = out.length;
  for (let i = 0; i < sorted.length; i++) packKey(out, base + i * CURVE_KEY_STRIDE, sorted[i]!, sorted[i + 1]);
  return sorted.length;
}

/**
 * CSS cubic-bezier easing — solves y(t) for given x=u using Newton iteration.
 * Control points are in unit square (standard CSS semantics).
 */
export function cubicBezier(u: number, x1: number, y1: number, x2: number, y2: number): number {
  const targetX = Math.max(0, Math.min(1, u));
  if (targetX <= 0) return 0;
  if (targetX >= 1) return 1;

  let t = targetX;
  for (let i = 0; i < BEZIER_NEWTON_STEPS; i++) {
    const x = 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t - targetX;
    const dx = 3 * (1 - t) * (1 - t) * x1 + 6 * (1 - t) * t * (x2 - x1) + 3 * t * t * (1 - x2);
    if (Math.abs(dx) < 1e-6) break;
    t -= x / dx;
    t = Math.max(0, Math.min(1, t));
  }

  return 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
}

/**
 * Bezier parameter `s` with x(s) = u, for x handles `x1`, `x2` in [0, 1]
 * (so x is monotone). Bracketed Newton: each step narrows [lo, hi] around
 * the root and falls back to bisection when Newton would leave it or the
 * slope is flat (a handle pinned to its key), so it converges for every
 * monotone curve. The C++ and WGSL solvers run these same steps.
 */
export function solveBezierParam(u: number, x1: number, x2: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  // x(s) = ((ax s + bx) s + cx) s
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  let lo = 0;
  let hi = 1;
  let s = u;
  for (let i = 0; i < BEZIER_SOLVE_STEPS; i++) {
    const x = ((ax * s + bx) * s + cx) * s - u;
    if (Math.abs(x) <= BEZIER_SOLVE_EPSILON) break;
    if (x > 0) hi = s;
    else lo = s;
    const dx = (3 * ax * s + 2 * bx) * s + cx;
    let next = dx > 1e-9 ? s - x / dx : -1;
    if (!(next >= lo && next <= hi)) next = 0.5 * (lo + hi);
    s = next;
  }
  return s;
}

/** Legacy easing by packed code: `applyEasing` operation for operation. */
function easeByKind(u: number, kind: number, x1: number, y1: number, x2: number, y2: number): number {
  const clamped = Math.max(0, Math.min(1, u));
  if (kind === CURVE_KIND.linear) return clamped;
  if (kind === CURVE_KIND.bellSmooth) return Math.sin(clamped * Math.PI);
  if (kind === CURVE_KIND.bellSharp) {
    const fold = clamped < 0.5 ? 2 * clamped : 2 * (1 - clamped);
    return fold === 0 ? 0 : Math.pow(2, 10 * fold - 10);
  }
  return cubicBezier(clamped, x1, y1, x2, y2);
}

// Hot path: literal offsets (S = CURVE_KEY_STRIDE; +0 time, +1 value,
// +2 kind, +3..+6 x1 y1 x2 y2) so V8 sees plain typed-array reads.
const S = 7;

/** Value of segment `a` → `a + 1` at segment progress `u` (0–1). */
function segmentValue(keys: ArrayLike<number>, a: number, u: number): number {
  const ka = a * S;
  const va = keys[ka + 1]!;
  const vb = keys[ka + S + 1]!;
  const kind = keys[ka + 2]!;
  // Linear first: `easeByKind` for code 0, inlined (same operations).
  if (kind === 0) return va + (vb - va) * Math.max(0, Math.min(1, u));
  if (kind === 4) return u < 1 ? va : vb;
  if (kind === 5) {
    const s = solveBezierParam(Math.max(0, Math.min(1, u)), keys[ka + 3]!, keys[ka + 5]!);
    const p1 = va + keys[ka + 4]!;
    const p2 = vb + keys[ka + 6]!;
    const r = 1 - s;
    return r * r * r * va + 3 * r * r * s * p1 + 3 * r * s * s * p2 + s * s * s * vb;
  }
  return va + (vb - va) * easeByKind(u, kind, keys[ka + 3]!, keys[ka + 4]!, keys[ka + 5]!, keys[ka + 6]!);
}

/**
 * Segment `a` such that keys `a`, `a + 1` hold `t` (keys[a].t < t <= keys[a + 1].t):
 * the segment ending at the first key at or after `t`. `t` must be past the
 * first key and not past the last.
 */
function findSegment(keys: ArrayLike<number>, count: number, t: number, hint: number): number {
  if (hint >= 0 && hint < count - 1 && keys[hint * S]! < t && t <= keys[hint * S + S]!) return hint;
  let lo = 1;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid * S]! < t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** `samplePackedCurve` from a known in-range segment. */
function sampleSegment(keys: ArrayLike<number>, a: number, t: number): number {
  const ta = keys[a * S]!;
  return segmentValue(keys, a, (t - ta) / (keys[a * S + S]! - ta));
}

/**
 * Sample a packed curve of `count` (>= 1) sorted keys at `t`. Before the
 * first key: its value. After the last (or NaN): the last segment's end
 * value — the last key's, except a bell segment, which returns to its start.
 */
export function samplePackedCurve(keys: ArrayLike<number>, count: number, t: number): number {
  if (count === 1 || t <= keys[0]!) return keys[1]!;
  const last = count - 1;
  if (!(t <= keys[last * S]!)) return segmentValue(keys, last - 1, 1);
  return sampleSegment(keys, findSegment(keys, count, t, -1), t);
}

/** `samplePackedCurve` on a compiled curve, starting the search at its cursor. */
function sampleWithCursor(curve: CompiledCurve, t: number): number {
  const keys = curve.keys;
  const count = curve.count;
  // Same segment as the last sample: the common case during playback.
  // Literal offsets (S = 7) and no clamp: here ta < t <= tb, so u is in (0, 1].
  const k = curve.cursor * 7;
  if (count > 1) {
    const ta = keys[k]!;
    const tb = keys[k + 7]!;
    if (ta < t && t <= tb) {
      const u = (t - ta) / (tb - ta);
      if (keys[k + 2] === 0) {
        // Linear, inlined: the same operations as `segmentValue`.
        const va = keys[k + 1]!;
        return va + (keys[k + 8]! - va) * u;
      }
      return segmentValue(keys, curve.cursor, u);
    }
  }
  return sampleAndMoveCursor(curve, t);
}

/** `sampleWithCursor` off its cached segment (kept apart so the hot path stays small enough to inline). */
function sampleAndMoveCursor(curve: CompiledCurve, t: number): number {
  const keys = curve.keys;
  const count = curve.count;
  if (count === 1 || t <= keys[0]!) return keys[1]!;
  const last = count - 1;
  if (!(t <= keys[last * S]!)) return segmentValue(keys, last - 1, 1);
  const a = findSegment(keys, count, t, -1);
  curve.cursor = a;
  return sampleSegment(keys, a, t);
}

const compiled = new WeakMap<readonly Keyframe[], CompiledCurve>();
/**
 * The last array compiled, and its curve: one object, not two module `let`s,
 * so the hot path reads two properties instead of two TDZ-checked bindings.
 */
const LAST: { source: readonly Keyframe[] | null; curve: CompiledCurve | null } = { source: null, curve: null };

/**
 * The packed form of `keyframes`, built once per array. Keyframe arrays are
 * immutable once made; a length change is still caught and recompiled.
 */
export function compileCurve(keyframes: readonly Keyframe[]): CompiledCurve {
  const last = LAST.curve;
  if (keyframes === LAST.source && last !== null && last.count === keyframes.length) return last;
  let curve = compiled.get(keyframes);
  if (!curve || curve.count !== keyframes.length) {
    curve = { keys: packCurve(keyframes), count: keyframes.length, cursor: 0 };
    compiled.set(keyframes, curve);
  }
  LAST.source = keyframes;
  LAST.curve = curve;
  return curve;
}

/** Sample a compiled curve (no allocation). */
export function sampleCompiledCurve(curve: CompiledCurve, t: number, defaultValue: number): number {
  return curve.count === 0 ? defaultValue : sampleWithCursor(curve, t);
}

/** Sample a scalar track at local time `t` (seconds); `defaultValue` when there are no keys. */
export function sampleKeyframes(keyframes: readonly Keyframe[] | undefined, t: number, defaultValue: number): number {
  if (!keyframes || keyframes.length === 0) return defaultValue;
  return sampleWithCursor(compileCurve(keyframes), t);
}

/** True when a segment leaving `key` is not a straight line (needs dense sampling to approximate). */
export function keyframeSegmentIsCurved(key: Keyframe): boolean {
  if (key.interp === 'linear') return false;
  if (key.interp === 'hold' || key.interp === 'bezier') return true;
  return Boolean(key.easing && key.easing.type !== 'linear');
}

const INTERPS = new Set<KeyframeInterp>(['hold', 'linear', 'bezier']);
const EASING_TYPES = new Set<KeyframeEasing['type']>(['linear', 'bezier', 'bellCurveSmooth', 'bellCurveSharp']);

function readEasing(raw: unknown): KeyframeEasing | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value['type'] !== 'string' || !EASING_TYPES.has(value['type'] as KeyframeEasing['type'])) return undefined;
  const easing: KeyframeEasing = { type: value['type'] as KeyframeEasing['type'] };
  for (const field of ['x1', 'y1', 'x2', 'y2'] as const) {
    const point = value[field];
    if (typeof point === 'number' && Number.isFinite(point)) easing[field] = point;
  }
  return easing;
}

/**
 * Validate one saved keyframe: finite `t` and `value` or null. Keeps a valid
 * legacy easing, the v2 interpolation and finite handles; drops the rest.
 */
export function readKeyframe(raw: unknown): Keyframe | null {
  if (!raw || typeof raw !== 'object') return null;
  const entry = raw as Record<string, unknown>;
  const t = entry['t'];
  const value = entry['value'];
  if (typeof t !== 'number' || !Number.isFinite(t) || typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return withKeyShape({ t, value }, entry);
}

/** `{ t, value }` plus `source`'s shape (easing, interp, finite handles), validated and deep-copied. */
export function withKeyShape(base: { t: number; value: number }, source: object): Keyframe {
  const entry = source as Record<string, unknown>;
  const key: Keyframe = { t: base.t, value: base.value };
  const easing = readEasing(entry['easing']);
  if (easing) key.easing = easing;
  const interp = entry['interp'];
  if (typeof interp === 'string' && INTERPS.has(interp as KeyframeInterp)) key.interp = interp as KeyframeInterp;
  for (const field of ['inT', 'inV', 'outT', 'outV'] as const) {
    const v = entry[field];
    if (typeof v === 'number' && Number.isFinite(v)) key[field] = v;
  }
  if (key.inT !== undefined && key.inT > 0) key.inT = 0;
  if (key.outT !== undefined && key.outT < 0) key.outT = 0;
  return key;
}

/**
 * Coerce a saved `AutomationMap` structurally: lanes sorted by key, each a
 * list of valid keyframes sorted by time, empty lanes dropped. Undefined
 * when nothing is left (so an absent map stays absent). Parameter ids are
 * not checked here — the registry (`params.ts`) is above this module — so
 * consumers skip ids they do not know.
 */
export function readAutomationMap(raw: unknown): AutomationMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: AutomationMap = {};
  for (const key of Object.keys(raw).sort()) {
    const lane = (raw as Record<string, unknown>)[key];
    if (!Array.isArray(lane) || key.length === 0) continue;
    const keys: Keyframe[] = [];
    for (const entry of lane) {
      const k = readKeyframe(entry);
      if (k) keys.push(k);
    }
    if (keys.length > 0) out[key] = keys.sort((a, b) => a.t - b.t);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
