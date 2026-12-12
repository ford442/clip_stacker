/**
 * TS / WGSL curve parity on the device (`?test_harness`,
 * `automationCurveParity`): random curves of every segment kind
 * (`automation/randomCurve.ts`), evaluated by the WGSL sampler
 * (`webgpu/automationCurve.ts`, the code the transition template runs) in a
 * compute pass and by `samplePackedCurve`, the TS reference. Both read the
 * same f32-rounded keys and times, so the gap is f32 arithmetic alone.
 */

import { CURVE_KEY, CURVE_KEY_STRIDE, CURVE_MAX_GPU_KEYS, packCurve, samplePackedCurve } from '../../automation/curve';
import { randomCurve, seededRandom } from '../../automation/randomCurve';
import {
  AUTOMATION_CURVE_PROBE_SHADER,
  AUTOMATION_PROBE_MAX_CURVES,
  GPU_CURVE_SLOT_FLOATS,
  packGpuCurve,
} from '../../webgpu/automationCurve';

export interface CurveParityReport {
  curves: number;
  samples: number;
  /** Worst |gpu − ts| over the curve's key value range (≥ 1). */
  worstRelative: number;
  /**
   * `worstRelative` once the change a few f32 ulps of the segment position
   * make (`INPUT_ULPS`, measured on the reference) is allowed for: on a
   * steep segment that alone exceeds 1e-6 of the range, whatever the
   * evaluator does, so this is the evaluator's own error.
   */
  worstBeyondInput: number;
  /** Samples the two sides gave bit-identical f32 results for. */
  exactFraction: number;
  /** `worstRelative` per segment kind (`CURVE_KIND` code; -1 outside the keys). */
  worstByKind: Record<string, number>;
}

/** f32 ulps of the segment offset `t − t₀` allowed for in `worstBeyondInput`. */
const INPUT_ULPS = 4;

/** Time of the key that starts the segment `t` falls in (the first key's outside them). */
function segmentStart(keys: Float64Array, t: number): number {
  const count = keys.length / CURVE_KEY_STRIDE;
  let a = 0;
  while (a + 1 < count && keys[(a + 1) * CURVE_KEY_STRIDE]! < t) a++;
  return keys[a * CURVE_KEY_STRIDE]!;
}

/** Kind code of the segment `t` falls in, or -1 before the first / after the last key. */
function segmentKind(keys: Float64Array, t: number): number {
  const count = keys.length / CURVE_KEY_STRIDE;
  if (count < 2 || t <= keys[0]! || t > keys[(count - 1) * CURVE_KEY_STRIDE]!) return -1;
  let b = 1;
  while (keys[b * CURVE_KEY_STRIDE]! < t) b++;
  return keys[(b - 1) * CURVE_KEY_STRIDE + CURVE_KEY.kind]!;
}

export async function automationCurveParity(seed = 369, curveCount = 300, samplesPerCurve = 64): Promise<CurveParityReport> {
  const curves = Math.min(curveCount, AUTOMATION_PROBE_MAX_CURVES);
  const random = seededRandom(seed);
  const keyData = new Float32Array(curves * GPU_CURVE_SLOT_FLOATS);
  const counts = new Uint32Array(curves);
  const samples = new Float32Array(curves * samplesPerCurve * 2);
  const references: Float64Array[] = [];
  const ranges: number[] = [];
  for (let c = 0; c < curves; c++) {
    // The f32 keys the shader reads, back in f64 for the reference.
    const packed = Float64Array.from(Float32Array.from(packCurve(randomCurve(random, CURVE_MAX_GPU_KEYS))));
    const count = packed.length / CURVE_KEY_STRIDE;
    packGpuCurve({ keys: packed, count, cursor: 0 }, keyData, c * GPU_CURVE_SLOT_FLOATS);
    counts[c] = count;
    references.push(packed);
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = 0; k < count; k++) {
      const v = packed[k * CURVE_KEY_STRIDE + 1]!;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    ranges.push(Math.max(1, hi - lo));
    const t0 = packed[0]!;
    const t1 = packed[(count - 1) * CURVE_KEY_STRIDE]!;
    for (let i = 0; i < samplesPerCurve; i++) {
      const s = (c * samplesPerCurve + i) * 2;
      samples[s] = c;
      samples[s + 1] = Math.fround(t0 - 0.25 + random() * (t1 - t0 + 0.5));
    }
  }

  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  try {
    const storage = (data: ArrayBufferView, usage: number): GPUBuffer => {
      const buffer = device.createBuffer({ size: Math.max(16, data.byteLength), usage: usage | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(buffer, 0, data as BufferSource);
      return buffer;
    };
    const n = curves * samplesPerCurve;
    const keysBuffer = storage(keyData, GPUBufferUsage.STORAGE);
    const countsBuffer = storage(counts, GPUBufferUsage.STORAGE);
    const samplesBuffer = storage(samples, GPUBufferUsage.STORAGE);
    const results = device.createBuffer({ size: n * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ size: n * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: AUTOMATION_CURVE_PROBE_SHADER }), entryPoint: 'main' },
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [keysBuffer, countsBuffer, samplesBuffer, results].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(n / 64));
    pass.end();
    encoder.copyBufferToBuffer(results, 0, readback, 0, n * 4);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const gpu = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();

    let worst = 0;
    let worstBeyondInput = 0;
    let exact = 0;
    const worstByKind: Record<string, number> = {};
    for (let i = 0; i < n; i++) {
      const c = samples[i * 2]!;
      const t = samples[i * 2 + 1]!;
      const keys = references[c]!;
      const count = keys.length / CURVE_KEY_STRIDE;
      const want = samplePackedCurve(keys, count, t);
      if (Math.fround(want) === gpu[i]) exact++;
      const error = Math.abs(gpu[i]! - want);
      worst = Math.max(worst, error / ranges[c]!);
      // What the f32 rounding of the segment position alone can move the
      // value by: a few ulps of t, measured on the reference.
      const h = INPUT_ULPS * 2 ** -24 * Math.max(Math.abs(t - segmentStart(keys, t)), 1e-30);
      const band = Math.max(
        Math.abs(samplePackedCurve(keys, count, t + h) - want),
        Math.abs(samplePackedCurve(keys, count, t - h) - want),
      );
      const beyond = Math.max(0, error - band) / ranges[c]!;
      worstBeyondInput = Math.max(worstBeyondInput, beyond);
      const kind = String(segmentKind(keys, t));
      worstByKind[kind] = Math.max(worstByKind[kind] ?? 0, error / ranges[c]!);
    }
    return { curves, samples: n, worstRelative: worst, worstBeyondInput, exactFraction: exact / n, worstByKind };
  } finally {
    device.destroy();
  }
}
