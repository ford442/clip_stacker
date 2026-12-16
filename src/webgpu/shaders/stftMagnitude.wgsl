// gpu-chores `stft_magnitude`: one Hann-windowed 2048-point power spectrum
// per workgroup, in dB. The CPU reference is `gpu-chores/cpu/stftMagnitude.ts`
// and the golden is the media engine's kiss_fft (`spectrum_power_db`): same
// periodic Hann (computed in f64, stored as f32), same f32 windowing product,
// the transform unscaled, 10·log10(|X|²) floored at -200 dB.
//
// The transform is an iterative radix-2 decimation in time over workgroup
// shared memory: the samples are loaded bit-reversed, then 11 butterfly
// stages run with a barrier between them. 2 × 2048 f32 is exactly the 16 KiB
// of workgroup storage WebGPU guarantees, so nothing else may live there.

const N: u32 = 2048u;
const HALF: u32 = 1024u;
const BINS: u32 = 1025u;
const LOG2_N: u32 = 11u;
const THREADS: u32 = 256u;
// 10 / log2(10): 10·log10(p) = DB_PER_LOG2 · log2(p).
const DB_PER_LOG2: f32 = 3.0102999566398120;
const FLOOR_POWER: f32 = 1e-20;
const FLOOR_DB: f32 = -200.0;

struct StftParams {
  spectra: u32,
  hop: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<storage, read> samples: array<f32>;
@group(0) @binding(1) var<storage, read> hann: array<f32>;
// cos / -sin of 2πk/N for k < N/2, computed in f64 on the CPU.
@group(0) @binding(2) var<storage, read> twiddles: array<vec2<f32>>;
@group(0) @binding(3) var<storage, read_write> spectraDb: array<f32>;
@group(0) @binding(4) var<uniform> params: StftParams;

var<workgroup> re: array<f32, 2048>;
var<workgroup> im: array<f32, 2048>;

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) lid: u32) {
  let spectrum = wg.x;
  // Uniform per workgroup, so every invocation takes the same branch and the
  // barriers below stay in uniform control flow.
  if (spectrum >= params.spectra) {
    return;
  }
  let start = spectrum * params.hop;

  for (var i = lid; i < N; i += THREADS) {
    let j = reverseBits(i) >> (32u - LOG2_N);
    re[j] = samples[start + i] * hann[i];
    im[j] = 0.0;
  }
  workgroupBarrier();

  var span = 1u;
  for (var stage = 0u; stage < LOG2_N; stage++) {
    let stride = HALF / span;
    for (var b = lid; b < HALF; b += THREADS) {
      let pos = b % span;
      let i = (b / span) * 2u * span + pos;
      let j = i + span;
      let w = twiddles[pos * stride];
      let xr = re[j];
      let xi = im[j];
      let tr = w.x * xr - w.y * xi;
      let ti = w.x * xi + w.y * xr;
      let ar = re[i];
      let ai = im[i];
      re[j] = ar - tr;
      im[j] = ai - ti;
      re[i] = ar + tr;
      im[i] = ai + ti;
    }
    workgroupBarrier();
    span *= 2u;
  }

  let base = spectrum * BINS;
  for (var k = lid; k < BINS; k += THREADS) {
    let p = re[k] * re[k] + im[k] * im[k];
    spectraDb[base + k] = select(FLOOR_DB, DB_PER_LOG2 * log2(p), p > FLOOR_POWER);
  }
}
