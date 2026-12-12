/**
 * The WGSL twin of `samplePackedCurve` (`automation/curve.ts`) and of
 * `curve_sample` (`native/media_engine/src/curve.cpp`): a curve of at most
 * `CURVE_MAX_GPU_KEYS` keys read from a `vec4` array, two vec4s per key —
 * `(time, value, kind, x1)`, `(y1, x2, y2, 0)` — the packed key of the TS
 * and C++ samplers split in two. Same segment search, same kinds (linear,
 * CSS bezier, bells, hold, value bezier), same solver steps; f32 instead of
 * f64. `automationCurveParity` in the test harness measures the gap on the
 * device (`e2e/shaders.spec.ts`).
 */

import {
  BEZIER_SOLVE_STEPS,
  CURVE_KEY,
  CURVE_KEY_STRIDE,
  CURVE_MAX_GPU_KEYS,
  type CompiledCurve,
} from '../automation/curve';

/** vec4s per key. */
export const GPU_CURVE_KEY_VEC4S = 2;
/** vec4s per curve slot (`CURVE_MAX_GPU_KEYS` keys). */
export const GPU_CURVE_SLOT_VEC4S = CURVE_MAX_GPU_KEYS * GPU_CURVE_KEY_VEC4S;
/** f32s per curve slot. */
export const GPU_CURVE_SLOT_FLOATS = GPU_CURVE_SLOT_VEC4S * 4;

/**
 * Write a compiled curve of ≤ `CURVE_MAX_GPU_KEYS` keys at `out[offset]`
 * (f32s; the slot's unused keys are left as they are — the shader never
 * reads past `count`). Returns false, writing nothing, for a longer curve:
 * the caller samples that one on the CPU instead.
 */
export function packGpuCurve(curve: CompiledCurve, out: Float32Array, offset: number): boolean {
  if (curve.count > CURVE_MAX_GPU_KEYS) return false;
  const keys = curve.keys;
  for (let i = 0; i < curve.count; i++) {
    const k = i * CURVE_KEY_STRIDE;
    const o = offset + i * GPU_CURVE_KEY_VEC4S * 4;
    out[o] = keys[k + CURVE_KEY.time]!;
    out[o + 1] = keys[k + CURVE_KEY.value]!;
    out[o + 2] = keys[k + CURVE_KEY.kind]!;
    out[o + 3] = keys[k + CURVE_KEY.x1]!;
    out[o + 4] = keys[k + CURVE_KEY.y1]!;
    out[o + 5] = keys[k + CURVE_KEY.x2]!;
    out[o + 6] = keys[k + CURVE_KEY.y2]!;
    out[o + 7] = 0;
  }
  return true;
}

/**
 * The evaluator's functions, reading keys from `keys` (a WGSL expression
 * naming a `vec4<f32>` array: a uniform struct member or a storage buffer).
 * `automationCurveSample(base, count, t)` samples the curve whose first key
 * is at vec4 index `base`; `count` ≥ 1.
 */
export function automationCurveWgsl(keys: string): string {
  return /* wgsl */ `
// ---- automation curve (automation/curve.ts, media_engine curve.cpp) ----
fn automationCubicBezier(x: f32, x1: f32, y1: f32, x2: f32, y2: f32) -> f32 {
  let goal = clamp(x, 0.0, 1.0);
  if (goal <= 0.0) { return 0.0; }
  if (goal >= 1.0) { return 1.0; }
  var s = goal;
  for (var i = 0; i < 8; i++) {
    let r = 1.0 - s;
    let px = 3.0 * r * r * s * x1 + 3.0 * r * s * s * x2 + s * s * s - goal;
    let dx = 3.0 * r * r * x1 + 6.0 * r * s * (x2 - x1) + 3.0 * s * s * (1.0 - x2);
    if (abs(dx) < 1e-6) { break; }
    s = clamp(s - px / dx, 0.0, 1.0);
  }
  let r = 1.0 - s;
  return 3.0 * r * r * s * y1 + 3.0 * r * s * s * y2 + s * s * s;
}

fn automationSolveBezier(x: f32, x1: f32, x2: f32) -> f32 {
  if (x <= 0.0) { return 0.0; }
  if (x >= 1.0) { return 1.0; }
  let cx = 3.0 * x1;
  let bx = 3.0 * (x2 - x1) - cx;
  let ax = 1.0 - cx - bx;
  var lo = 0.0;
  var hi = 1.0;
  var s = x;
  for (var i = 0; i < ${BEZIER_SOLVE_STEPS}; i++) {
    let err = ((ax * s + bx) * s + cx) * s - x;
    if (err == 0.0) { break; }
    if (err > 0.0) { hi = s; } else { lo = s; }
    let dx = (3.0 * ax * s + 2.0 * bx) * s + cx;
    var next = -1.0;
    if (dx > 1e-9) { next = s - err / dx; }
    if (!(next >= lo && next <= hi)) { next = 0.5 * (lo + hi); }
    s = next;
  }
  return s;
}

// sin(pi c) for c in [0, 1]: a Taylor polynomial (truncation < 1e-9) on the
// half that is nearer 0. WGSL's builtin sin only promises 2^-11 absolute,
// far looser than the samplers agree to elsewhere.
fn automationSinPi(c: f32) -> f32 {
  let x = 3.14159265358979 * min(c, 1.0 - c);
  let x2 = x * x;
  return x * (1.0 + x2 * (-1.0 / 6.0 + x2 * (1.0 / 120.0 + x2 * (-1.0 / 5040.0
    + x2 * (1.0 / 362880.0 + x2 * (-1.0 / 39916800.0 + x2 * (1.0 / 6227020800.0)))))));
}

fn automationSegment(base: u32, a: u32, x: f32) -> f32 {
  let ka = ${keys}[base + a * 2u];
  let ea = ${keys}[base + a * 2u + 1u];
  let va = ka.y;
  let vb = ${keys}[base + a * 2u + 2u].y;
  let kind = u32(ka.z + 0.5);
  let c = clamp(x, 0.0, 1.0);
  if (kind == 0u) { return va + (vb - va) * c; }
  if (kind == 4u) { return select(vb, va, x < 1.0); }
  if (kind == 5u) {
    // The TS / C++ Bernstein sum about va (the weights sum to 1): handle
    // offsets enter as offsets, so f32 does not cancel large control points.
    let s = automationSolveBezier(c, ka.w, ea.y);
    let r = 1.0 - s;
    let dv = vb - va;
    return va + 3.0 * r * r * s * ea.x + 3.0 * r * s * s * (dv + ea.z) + s * s * s * dv;
  }
  var eased: f32;
  if (kind == 2u) {
    eased = automationSinPi(c);
  } else if (kind == 3u) {
    let fold = select(2.0 * (1.0 - c), 2.0 * c, c < 0.5);
    eased = select(exp2(10.0 * fold - 10.0), 0.0, fold == 0.0);
  } else {
    eased = automationCubicBezier(c, ka.w, ea.x, ea.y, ea.z);
  }
  return va + (vb - va) * eased;
}

fn automationCurveSample(base: u32, count: u32, t: f32) -> f32 {
  let first = ${keys}[base];
  if (count <= 1u || t <= first.x) { return first.y; }
  let last = min(count, ${CURVE_MAX_GPU_KEYS}u) - 1u;
  if (!(t <= ${keys}[base + last * 2u].x)) { return automationSegment(base, last - 1u, 1.0); }
  // The segment ending at the first key at or after t (keys[a].t < t <= keys[a + 1].t).
  var b = 1u;
  for (; b < last; b++) {
    if (${keys}[base + b * 2u].x >= t) { break; }
  }
  let ta = ${keys}[base + (b - 1u) * 2u].x;
  let tb = ${keys}[base + b * 2u].x;
  return automationSegment(base, b - 1u, (t - ta) / (tb - ta));
}
`;
}

/** Curves evaluated by the probe shader below, at most. */
export const AUTOMATION_PROBE_MAX_CURVES = 1024;

/**
 * Compute shader for the parity probe: `samples[i] = (curve, t)`, written
 * to `results[i]`. Curve `c` has `counts[c]` keys at vec4 `c * GPU_CURVE_SLOT_VEC4S`.
 */
export const AUTOMATION_CURVE_PROBE_SHADER = /* wgsl */ `
@group(0) @binding(0) var<storage, read> curveKeys: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read> counts: array<u32>;
@group(0) @binding(2) var<storage, read> samples: array<vec2<f32>>;
@group(0) @binding(3) var<storage, read_write> results: array<f32>;
${automationCurveWgsl('curveKeys')}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = id.x;
  if (i >= arrayLength(&samples)) { return; }
  let curve = u32(samples[i].x);
  results[i] = automationCurveSample(curve * ${GPU_CURVE_SLOT_VEC4S}u, counts[curve], samples[i].y);
}
`;
