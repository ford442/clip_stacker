/**
 * `stft_magnitude` on the GPU: one workgroup per spectrum
 * (`webgpu/shaders/stftMagnitude.wgsl`), the dB values read back as f32.
 *
 * The result stays f32 rather than going through an `r16float` texture: f16
 * steps are 0.03 dB at -60 dB, far outside the 1e-3 dB the op is held to
 * against kiss_fft, and the view draws it on a 2D canvas because the preview's
 * device usually lives in its worker, where this realm cannot sample it.
 */

import STFT_MAGNITUDE_WGSL from '../../webgpu/shaders/stftMagnitude.wgsl?raw';
import { STFT_BINS, STFT_FFT_SIZE, stftHannWindow, stftTwiddles } from '../cpu/stftMagnitude';
import type { GpuChoreJob, GpuChoreResult } from '../types';

export { STFT_MAGNITUDE_WGSL };

/** The most spectra one dispatch takes (one workgroup each, one dimension). */
export const STFT_MAX_SPECTRA = 65535;

/**
 * Pack only the windows a long hop reads, so the storage binding holds
 * `spectra × 2048` samples instead of the whole clip.
 */
function packWindows(samples: Float32Array, hop: number, spectra: number): { data: Float32Array; hop: number } {
  const span = (spectra - 1) * hop + STFT_FFT_SIZE;
  if (hop <= STFT_FFT_SIZE) return { data: samples.subarray(0, span), hop };
  const data = new Float32Array(spectra * STFT_FFT_SIZE);
  for (let s = 0; s < spectra; s++) data.set(samples.subarray(s * hop, s * hop + STFT_FFT_SIZE), s * STFT_FFT_SIZE);
  return { data, hop: STFT_FFT_SIZE };
}

function storage(device: GPUDevice, data: Float32Array<ArrayBufferLike>): GPUBuffer {
  const buffer = device.createBuffer({
    size: Math.max(16, Math.ceil(data.byteLength / 4) * 4),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, data.byteLength);
  return buffer;
}

/** The WebGPU `stft_magnitude` job (`runWebGpuJob` loads this on demand). */
export async function runStftWebGpuJob(device: GPUDevice, job: GpuChoreJob, reason: string): Promise<GpuChoreResult> {
  if (!job.samples) throw new Error('gpu-chores stft_magnitude: samples required');
  const spectrogram = await runStftMagnitudeGpu(device, job.samples, job.hop ?? 1, job.width);
  return { backend: 'webgpu', reason, spectrogram, width: job.width, height: STFT_BINS };
}

export async function runStftMagnitudeGpu(
  device: GPUDevice,
  samples: Float32Array,
  hop: number,
  spectra: number,
): Promise<Float32Array> {
  if (spectra < 1) return new Float32Array(0);
  if (spectra > STFT_MAX_SPECTRA) throw new Error(`stft_magnitude: at most ${STFT_MAX_SPECTRA} spectra per job`);
  const packed = packWindows(samples, hop, spectra);
  const byteLength = spectra * STFT_BINS * 4;
  const buffers: GPUBuffer[] = [];
  try {
    const input = storage(device, packed.data);
    const hann = storage(device, stftHannWindow());
    const twiddles = storage(device, new Float32Array(stftTwiddles()));
    const out = device.createBuffer({ size: byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const params = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const read = device.createBuffer({ size: byteLength, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    buffers.push(input, hann, twiddles, out, params, read);
    device.queue.writeBuffer(params, 0, new Uint32Array([spectra, packed.hop, 0, 0]));
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: STFT_MAGNITUDE_WGSL }), entryPoint: 'main' },
    });
    const bind = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [input, hann, twiddles, out, params].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(spectra);
    pass.end();
    encoder.copyBufferToBuffer(out, 0, read, 0, byteLength);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const result = new Float32Array(read.getMappedRange().slice(0));
    read.unmap();
    return result;
  } finally {
    for (const buffer of buffers) buffer.destroy();
  }
}
