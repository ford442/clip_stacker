/**
 * Restoration and analysis entry points of the media engine
 * (`native/media_engine/src/fx/restoration.cpp`, `dehum.cpp`, `denoise.cpp`):
 *
 * - `applyRestorationToPcm` — a clip's restoration chain (de-click, de-hum,
 *   de-plosive, RNNoise) over planar PCM in place, latency removed, so the
 *   result lines up with the source sample for sample.
 * - `detectMainsHum` — the mains frequency (50 / 60 Hz family, refined to
 *   ~0.01 Hz) of a stretch of audio, or none.
 * - `voiceProbabilities` — RNNoise's voice probability per 480-frame hop.
 * - `spectrumPowerDb` — Hann-windowed kiss_fft power spectra in dB: the
 *   spectrogram's CPU reference.
 *
 * All synchronous over an already-loaded module; null when the module is not
 * loaded, `?no_media_engine` is set, or the heap cannot hold the buffers.
 * Production runs the clip pass in the offline DSP worker
 * (`src/audio/timeStretchClient.ts`).
 */

import { CS_STATUS, getEmscriptenModule, withHeap } from './emscriptenLoader';
import { isMediaEngineMixEnabled, MEDIA_ENGINE_MODULE } from './mediaEngine';
import { MIX_FX_STRIDE, MIX_METER, MIX_VOICE_HOP_FRAMES } from './mediaEngineLayout';

interface RestorationModule {
  _restoration_session_create?(sampleRate: number, channels: number, effectsPtr: number, effectCount: number): number;
  _restoration_session_latency?(session: number): number;
  _restoration_session_process?(session: number, planarPtr: number, frames: number, channels: number): number;
  _restoration_session_destroy?(session: number): void;
  _hum_detect?(samplesPtr: number, frames: number, sampleRate: number, outPtr: number, capacity: number): number;
  _voice_detector_create?(): number;
  _voice_detector_process?(
    detector: number,
    planarPtr: number,
    frames: number,
    channels: number,
    outPtr: number,
    capacity: number,
  ): number;
  _voice_detector_destroy?(detector: number): void;
  _spectrum_power_db?(samplesPtr: number, frames: number, fftSize: number, hop: number, outPtr: number, capacity: number): number;
  _loudness_meter_create?(sampleRate: number, channels: number): number;
  _loudness_meter_process?(meter: number, interleavedPtr: number, frames: number): number;
  _loudness_meter_read?(meter: number, outPtr: number, capacity: number): number;
  _loudness_meter_destroy?(meter: number): void;
  _malloc(size: number): number;
  _free(ptr: number): void;
  HEAPU8: Uint8Array;
}

/** Frames per `restoration_session_process` call: bounds the heap a long clip needs. */
const RESTORATION_BLOCK_FRAMES = 1 << 16;
/** Longest stretch `detectMainsHum` reads (s): the estimate settles well before. */
const HUM_DETECT_MAX_SECONDS = 30;

function restorationModule(): RestorationModule | null {
  if (!isMediaEngineMixEnabled()) return null;
  return getEmscriptenModule<RestorationModule>(MEDIA_ENGINE_MODULE);
}

/**
 * Run packed restoration rows (`packRestorationRows`) over `channelData`
 * (1 or 2 planes, the first two of more) in place. The chain's latency is
 * flushed with silence and removed, so output frame i is input frame i
 * restored. True when applied (or there was nothing to apply).
 */
export function applyRestorationToPcm(channelData: Float32Array[], sampleRate: number, rows: number[]): boolean {
  if (rows.length === 0) return true;
  const mod = restorationModule();
  if (!mod || typeof mod._restoration_session_create !== 'function') return false;
  const planes = Math.min(2, channelData.length);
  if (planes === 0 || !(sampleRate > 0)) return false;
  let length = Infinity;
  for (let c = 0; c < planes; c++) length = Math.min(length, channelData[c]!.length);
  if (length === 0) return true;
  const block = Math.min(RESTORATION_BLOCK_FRAMES, length);

  const ok = withHeap(mod, (heap) => {
    const rowsPtr = heap.f64(rows);
    const pcmPtr = heap.alloc(block * planes * 4);
    const session = mod._restoration_session_create!(sampleRate, planes, rowsPtr, rows.length / MIX_FX_STRIDE);
    if (!session) return false;
    try {
      const latency = Math.max(0, mod._restoration_session_latency!(session));
      // Input frame i comes out as output frame i + latency: write output
      // frame g back at g - latency (always a frame already read).
      for (let begin = 0; begin < length + latency; begin += block) {
        const frames = Math.min(block, length + latency - begin);
        const input = heap.f32View(pcmPtr, frames * planes);
        input.fill(0);
        const real = Math.max(0, Math.min(frames, length - begin));
        for (let c = 0; c < planes; c++) {
          input.set(channelData[c]!.subarray(begin, begin + real), c * frames);
        }
        if (mod._restoration_session_process!(session, pcmPtr, frames, planes) !== CS_STATUS.OK) return false;
        const output = heap.f32View(pcmPtr, frames * planes);
        const skip = Math.max(0, latency - begin);
        if (skip >= frames) continue;
        const to = begin + skip - latency;
        for (let c = 0; c < planes; c++) {
          channelData[c]!.set(output.subarray(c * frames + skip, (c + 1) * frames), to);
        }
      }
      return true;
    } finally {
      mod._restoration_session_destroy?.(session);
    }
  });
  return ok === true;
}

export interface MainsHum {
  /** Detected fundamental (Hz). */
  frequency: number;
  /** How far the strongest line stands over its neighbourhood (dB, capped at 40). */
  prominenceDb: number;
}

/**
 * The mains hum in `samples` (mono), from at most the first 30 s: its
 * fundamental near 50 or 60 Hz, or null when there is none (or the engine is
 * unavailable). Undefined = the module could not run.
 */
export function detectMainsHum(samples: Float32Array, sampleRate: number): MainsHum | null | undefined {
  const mod = restorationModule();
  if (!mod || typeof mod._hum_detect !== 'function' || !(sampleRate > 0)) return undefined;
  const frames = Math.min(samples.length, Math.floor(HUM_DETECT_MAX_SECONDS * sampleRate));
  const result = withHeap(mod, (heap) => {
    const ptr = heap.f32(samples.subarray(0, frames));
    const out = heap.alloc(16);
    if (mod._hum_detect!(ptr, frames, sampleRate, out, 2) !== 2) return { hum: undefined };
    const [frequency, prominenceDb] = heap.readF64(out, 2);
    return { hum: frequency! > 0 ? { frequency: frequency!, prominenceDb: prominenceDb! } : null };
  });
  return result ? result.hum : undefined;
}

/**
 * RNNoise's voice probability (0..1), one reading per `MIX_VOICE_HOP_FRAMES`
 * of `channelData` (channels averaged; the network expects 48 kHz). Null
 * when the engine is unavailable.
 */
export function voiceProbabilities(channelData: Float32Array[]): Float32Array | null {
  const mod = restorationModule();
  if (!mod || typeof mod._voice_detector_create !== 'function') return null;
  const planes = Math.min(2, channelData.length);
  if (planes === 0) return new Float32Array(0);
  let length = Infinity;
  for (let c = 0; c < planes; c++) length = Math.min(length, channelData[c]!.length);
  const hops = Math.floor(length / MIX_VOICE_HOP_FRAMES);
  const probabilities = new Float32Array(hops);
  const blockHops = 256;
  const block = blockHops * MIX_VOICE_HOP_FRAMES;
  const ok = withHeap(mod, (heap) => {
    const pcmPtr = heap.alloc(block * planes * 4);
    const outPtr = heap.alloc(blockHops * 4);
    const detector = mod._voice_detector_create!();
    if (!detector) return false;
    try {
      let written = 0;
      for (let begin = 0; begin < hops * MIX_VOICE_HOP_FRAMES; begin += block) {
        const frames = Math.min(block, hops * MIX_VOICE_HOP_FRAMES - begin);
        const input = heap.f32View(pcmPtr, frames * planes);
        for (let c = 0; c < planes; c++) input.set(channelData[c]!.subarray(begin, begin + frames), c * frames);
        const got = mod._voice_detector_process!(detector, pcmPtr, frames, planes, outPtr, blockHops);
        if (got < 0) return false;
        probabilities.set(heap.readF32(outPtr, got), written);
        written += got;
      }
      return true;
    } finally {
      mod._voice_detector_destroy?.(detector);
    }
  });
  return ok === true ? probabilities : null;
}

/**
 * Power spectra (dB, `fftSize / 2 + 1` bins each, one every `hop` frames that
 * fits whole) of mono `samples`, at most `maxSpectra` of them. Null when the
 * engine is unavailable or the size is not a 2/3/5-smooth number ≤ 32768.
 */
export function spectrumPowerDb(
  samples: Float32Array,
  fftSize: number,
  hop: number,
  maxSpectra: number,
): Float32Array | null {
  const mod = restorationModule();
  if (!mod || typeof mod._spectrum_power_db !== 'function') return null;
  const bins = fftSize / 2 + 1;
  const fits = samples.length >= fftSize ? Math.floor((samples.length - fftSize) / hop) + 1 : 0;
  const count = Math.max(0, Math.min(maxSpectra, fits));
  if (count === 0) return new Float32Array(0);
  const frames = (count - 1) * hop + fftSize;
  const result = withHeap(mod, (heap) => {
    const ptr = heap.f32(samples.subarray(0, frames));
    const out = heap.alloc(count * bins * 4);
    const got = mod._spectrum_power_db!(ptr, frames, fftSize, hop, out, count * bins);
    return got < 0 ? null : heap.readF32(out, got * bins);
  });
  return result ?? null;
}

/** A hop counts as dialogue when RNNoise's voice probability is at least this. */
export const DIALOGUE_VOICE_PROBABILITY = 0.5;

/**
 * BS.1770-4 integrated loudness (LUFS, gated) of planar `channelData`
 * through the engine's meter. With `keepHops` (one flag per
 * `MIX_VOICE_HOP_FRAMES` hop), only the flagged hops are metered, joined
 * end to end. -Infinity when nothing passes the gate; null when the engine
 * is unavailable.
 */
export function measureIntegratedLoudness(
  channelData: Float32Array[],
  sampleRate: number,
  keepHops?: Uint8Array,
): number | null {
  const mod = restorationModule();
  if (!mod || typeof mod._loudness_meter_create !== 'function' || !(sampleRate > 0)) return null;
  const planes = Math.min(2, channelData.length);
  if (planes === 0) return -Infinity;
  let length = Infinity;
  for (let c = 0; c < planes; c++) length = Math.min(length, channelData[c]!.length);
  const block = 1 << 15;
  const result = withHeap(mod, (heap) => {
    const ptr = heap.alloc(block * planes * 4);
    const out = heap.alloc((MIX_METER.samplePeak + 1) * 8);
    const meter = mod._loudness_meter_create!(sampleRate, planes);
    if (!meter) return null;
    try {
      // Interleave in JS, one heap copy per block.
      const scratch = new Float32Array(block * planes);
      let filled = 0;
      const flush = () => {
        if (filled === 0) return;
        heap.f32View(ptr, filled * planes).set(scratch.subarray(0, filled * planes));
        mod._loudness_meter_process!(meter, ptr, filled);
        filled = 0;
      };
      for (let i = 0; i < length; i++) {
        if (keepHops && !keepHops[Math.floor(i / MIX_VOICE_HOP_FRAMES)]) continue;
        for (let c = 0; c < planes; c++) scratch[filled * planes + c] = channelData[c]![i]!;
        if (++filled === block) flush();
      }
      flush();
      const n = mod._loudness_meter_read!(meter, out, MIX_METER.samplePeak + 1);
      const values = heap.readF64(out, Math.max(0, n));
      return { lufs: values[MIX_METER.integrated] ?? -Infinity };
    } finally {
      mod._loudness_meter_destroy?.(meter);
    }
  });
  if (!result) return null;
  return Number.isFinite(result.lufs) ? result.lufs : -Infinity;
}

export interface ClipAudioAnalysis {
  /** Integrated loudness (LUFS) of everything, or of the dialogue only when asked; -Infinity = silent. */
  integratedLufs: number;
  /** Share of hops RNNoise heard as voice (only with `dialogueOnly`). */
  voicedShare?: number;
  /** Mains hum (only with `hum`): null = none found. */
  hum?: MainsHum | null;
}

/**
 * The analyses the Inspector and "Match loudness" ask for, over planar PCM
 * (already restored by the caller): loudness, optionally gated to dialogue
 * (voice probability ≥ 0.5 per 10 ms hop), and the mains hum. Null when the
 * engine is unavailable.
 */
export function analyzeClipAudio(
  channelData: Float32Array[],
  sampleRate: number,
  options: { dialogueOnly?: boolean; hum?: boolean } = {},
): ClipAudioAnalysis | null {
  let keep: Uint8Array | undefined;
  let voicedShare: number | undefined;
  if (options.dialogueOnly) {
    const probabilities = voiceProbabilities(channelData);
    if (!probabilities) return null;
    keep = new Uint8Array(probabilities.length);
    let voiced = 0;
    probabilities.forEach((p, i) => {
      if (p >= DIALOGUE_VOICE_PROBABILITY) {
        keep![i] = 1;
        voiced++;
      }
    });
    voicedShare = probabilities.length > 0 ? voiced / probabilities.length : 0;
  }
  const integratedLufs = measureIntegratedLoudness(channelData, sampleRate, keep);
  if (integratedLufs === null) return null;
  const analysis: ClipAudioAnalysis = { integratedLufs };
  if (voicedShare !== undefined) analysis.voicedShare = voicedShare;
  if (options.hum) {
    const mono = new Float32Array(channelData[0]?.length ?? 0);
    const planes = Math.min(2, channelData.length);
    for (let c = 0; c < planes; c++) {
      const plane = channelData[c]!;
      for (let i = 0; i < mono.length; i++) mono[i]! += plane[i]! / planes;
    }
    const hum = detectMainsHum(mono, sampleRate);
    if (hum === undefined) return null;
    analysis.hum = hum;
  }
  return analysis;
}
