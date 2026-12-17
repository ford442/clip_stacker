/**
 * Clip restoration and dialogue loudness against the live editor store:
 * edit a clip's restoration chain, find its mains hum, and "Match loudness"
 * (set the selected clips' gain so each reaches a LUFS target, measured by the
 * media engine's BS.1770 meter, optionally on dialogue only — RNNoise voice
 * probability ≥ 0.5). The analyses run in the offline DSP worker
 * (`analyzeClipAudioOffThread`), on the restored audio of the clip's trim
 * window, before its volume, inserts and buses.
 */

import { editorActions, editorStore } from '../store/editorStore';
import { isClipLocked } from '../timeline/trackModel';
import {
  clipAudioRestorationActive,
  normalizeClipAudioRestoration,
  type ClipAudioRestoration,
} from '../audio/audioRestoration';
import { analyzeClipAudioOffThread, restorePlanarOffThread } from '../audio/timeStretchClient';
import { monoMix, spectrogramHop, spectrogramSpectra } from '../audio/spectrogram';
import { runJob } from '../gpu-chores/runJob';
import { STFT_BINS } from '../gpu-chores/cpu/stftMagnitude';
import type { GpuChoreBackend } from '../gpu-chores/types';
import { decodeAudioBuffer } from '../media/waveform';
import { packRestorationRows } from '../wasm/mediaEngineLayout';
import type { MainsHum } from '../wasm/mediaEngineRestoration';
import type { Clip } from '../types';

/** Clip gain limits (`Clip.volume`). */
const MAX_CLIP_VOLUME = 2;

/** Mains detection reads at most this much of the trim window (the engine stops at 30 s). */
const HUM_ANALYSIS_SECONDS = 30;

/**
 * Replace a clip's restoration chain (undefined removes it). Edits within a
 * short window fold into one undo step. Returns why it was refused, or null.
 */
export function setClipAudioRestoration(clipId: string, next: ClipAudioRestoration | undefined): string | null {
  const editor = editorStore.getState();
  if (isClipLocked(editor.tracks, clipId)) return 'That clip’s lane is locked';
  const chain = normalizeClipAudioRestoration(next);
  editor.pushHistoryDebounced(`audioRestoration:${clipId}`, 'Edit restoration');
  editor.setClips((prev) =>
    prev.map((clip) => {
      if (clip.id !== clipId) return clip;
      if (!chain) {
        const { audioRestoration: _removed, ...rest } = clip;
        return rest;
      }
      return { ...clip, audioRestoration: chain };
    }),
  );
  return null;
}

function trimWindow(clip: Clip): { start: number; end: number } {
  const end = Number.isFinite(clip.trimEnd) ? clip.trimEnd : clip.duration;
  return { start: Math.max(0, clip.trimStart), end: Math.max(clip.trimStart, end) };
}

/** Why a clip has no audio to analyse, or null. */
function audioProblem(clip: Clip): string | null {
  if (clip.offline) return 'media offline';
  if (clip.source?.type === 'sequence') return 'a sequence clip';
  if (clip.hasAudio === false || clip.stillImage) return 'no audio';
  if (!clip.objectUrl) return 'no media';
  return null;
}

/** The clip's trim window as planar copies (≤ 2 channels, ≤ `maxSeconds`). */
async function trimmedPlanes(clip: Clip, maxSeconds = Infinity): Promise<{ planes: Float32Array[]; sampleRate: number }> {
  const buffer = await decodeAudioBuffer(clip.objectUrl);
  const { start, end } = trimWindow(clip);
  const from = Math.min(buffer.length, Math.floor(start * buffer.sampleRate));
  const to = Math.min(buffer.length, Math.ceil(Math.min(end, start + maxSeconds) * buffer.sampleRate));
  const planes: Float32Array[] = [];
  for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) {
    planes.push(buffer.getChannelData(c).slice(from, Math.max(from, to)));
  }
  return { planes, sampleRate: buffer.sampleRate };
}

export type HumDetection =
  | { status: 'found'; hum: MainsHum }
  | { status: 'none' }
  | { status: 'failed'; reason: string };

/** The mains hum in the clip's trim window (its first 30 s), before restoration. */
export async function detectClipMainsHum(clipId: string): Promise<HumDetection> {
  const clip = editorStore.getState().clips.find((c) => c.id === clipId);
  if (!clip) return { status: 'failed', reason: 'clip not found' };
  const problem = audioProblem(clip);
  if (problem) return { status: 'failed', reason: problem };
  let pcm;
  try {
    pcm = await trimmedPlanes(clip, HUM_ANALYSIS_SECONDS);
  } catch {
    return { status: 'failed', reason: 'could not decode its audio' };
  }
  const analysis = await analyzeClipAudioOffThread(pcm.planes, pcm.sampleRate, [], { hum: true });
  if (!analysis) return { status: 'failed', reason: 'the media engine is unavailable' };
  return analysis.hum ? { status: 'found', hum: analysis.hum } : { status: 'none' };
}

/** Linear clip gain that moves `measuredLufs` to `targetLufs`, and whether the clamp held it back. */
export function loudnessMatchGain(measuredLufs: number, targetLufs: number): { volume: number; clamped: boolean } {
  const wanted = 10 ** ((targetLufs - measuredLufs) / 20);
  const volume = Math.min(MAX_CLIP_VOLUME, Math.max(0, wanted));
  return { volume, clamped: volume !== wanted };
}

export interface LoudnessMatchResult {
  clipId: string;
  name: string;
  /** Loudness of the restored trim window at volume 1 (LUFS). */
  measuredLufs?: number;
  /** Share of the window RNNoise heard as voice (dialogue gating only). */
  voicedShare?: number;
  /** The volume written. */
  volume?: number;
  /** The +6 dB clip gain limit kept it short of the target. */
  clamped?: boolean;
  /** Why it was left alone. */
  skipped?: string;
}

export interface LoudnessMatchOptions {
  /** Measure only what RNNoise hears as speech. */
  dialogueOnly?: boolean;
  /** Called after each clip is measured (for a progress line). */
  onProgress?: (done: number, total: number) => void;
}

/**
 * Measure each clip and set its volume so it plays at `targetLufs`, in one
 * undo step. Clips on locked lanes, with volume automation, or without audio
 * are skipped and reported.
 */
export async function matchClipLoudness(
  clipIds: readonly string[],
  targetLufs: number,
  options: LoudnessMatchOptions = {},
): Promise<LoudnessMatchResult[]> {
  const results: LoudnessMatchResult[] = [];
  for (const [index, clipId] of clipIds.entries()) {
    const editor = editorStore.getState();
    const clip = editor.clips.find((c) => c.id === clipId);
    const result: LoudnessMatchResult = { clipId, name: clip?.title || clip?.file.name || clipId };
    results.push(result);
    const skip =
      !clip
        ? 'clip not found'
        : isClipLocked(editor.tracks, clipId)
          ? 'lane is locked'
          : (clip.automation?.volume?.length ?? 0) > 0
            ? 'has volume automation'
            : audioProblem(clip);
    if (skip || !clip) {
      result.skipped = skip ?? 'clip not found';
      options.onProgress?.(index + 1, clipIds.length);
      continue;
    }
    try {
      const pcm = await trimmedPlanes(clip);
      const rows = clipAudioRestorationActive(clip.audioRestoration) ? packRestorationRows(clip.audioRestoration) : [];
      const analysis = await analyzeClipAudioOffThread(pcm.planes, pcm.sampleRate, rows, {
        dialogueOnly: options.dialogueOnly === true,
      });
      if (!analysis) {
        result.skipped = 'the media engine is unavailable';
      } else {
        if (analysis.voicedShare !== undefined) result.voicedShare = analysis.voicedShare;
        if (!Number.isFinite(analysis.integratedLufs)) {
          result.skipped = options.dialogueOnly ? 'no dialogue heard' : 'silent';
        } else {
          result.measuredLufs = analysis.integratedLufs;
          const { volume, clamped } = loudnessMatchGain(analysis.integratedLufs, targetLufs);
          result.volume = volume;
          if (clamped) result.clamped = true;
        }
      }
    } catch {
      result.skipped = 'could not decode its audio';
    }
    options.onProgress?.(index + 1, clipIds.length);
  }

  const volumes = new Map<string, number>();
  for (const r of results) if (r.volume !== undefined) volumes.set(r.clipId, r.volume);
  if (volumes.size > 0) {
    // Re-read: the clips may have been edited while they were measured.
    const editor = editorStore.getState();
    const clips = editor.clips.map((clip) => {
      const volume = volumes.get(clip.id);
      return volume === undefined || isClipLocked(editor.tracks, clip.id) ? clip : { ...clip, volume };
    });
    editorActions.commitProjectEdit({ clips }, { label: 'Match loudness' });
  }
  return results;
}

export interface ClipSpectrograms {
  /** dB, `spectra × STFT_BINS`, of the trim window as decoded. */
  before: Float32Array;
  /** The same after the clip's restoration chain (absent without one, or without the engine). */
  after?: Float32Array;
  spectra: number;
  sampleRate: number;
  /** Seconds of the window each spectrum advances. */
  hopSeconds: number;
  backend: GpuChoreBackend;
}

async function spectrogramOf(mono: Float32Array, hop: number, spectra: number) {
  return runJob({ op: 'stft_magnitude', samples: mono, hop, width: spectra, height: STFT_BINS });
}

/**
 * Spectra of the clip's trim window before and after its restoration chain
 * (gpu-chores `stft_magnitude`: the GPU when this realm or the preview worker
 * has a device, else the chores worker). Null when it has no audio to show.
 */
export async function loadClipSpectrograms(clip: Clip): Promise<ClipSpectrograms | null> {
  if (audioProblem(clip)) return null;
  const pcm = await trimmedPlanes(clip);
  const length = pcm.planes[0]?.length ?? 0;
  const hop = spectrogramHop(length);
  const spectra = spectrogramSpectra(length, hop);
  if (spectra === 0) return null;
  const restoring = clipAudioRestorationActive(clip.audioRestoration);
  // The restoration pass consumes its planes; keep the originals for "before".
  const copies = restoring ? pcm.planes.map((plane) => new Float32Array(plane)) : [];
  const before = await spectrogramOf(monoMix(pcm.planes), hop, spectra);
  if (!before.spectrogram) return null;
  const result: ClipSpectrograms = {
    before: before.spectrogram,
    spectra,
    sampleRate: pcm.sampleRate,
    hopSeconds: hop / pcm.sampleRate,
    backend: before.backend,
  };
  if (restoring) {
    const restored = await restorePlanarOffThread(copies, pcm.sampleRate, packRestorationRows(clip.audioRestoration));
    if (restored) {
      const after = await spectrogramOf(monoMix(restored), hop, spectra);
      if (after.spectrogram) result.after = after.spectrogram;
    }
  }
  return result;
}
