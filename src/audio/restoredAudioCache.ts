/**
 * Clip restoration (`Clip.audioRestoration`): the decoded source run through
 * the media engine's restoration chain (de-click → de-hum → de-plosive →
 * RNNoise) once, in source time, in the offline DSP worker, and cached per
 * clip.
 *
 * It sits under every other audio stage: `RemappedAudioCache` asks it for the
 * clip's source, so the rate remap, reverse, inserts, buses and the mix all
 * read the restored samples — in the preview (`playbackManager`) and in the
 * export premix and its OfflineAudioContext fallback alike, which is what
 * makes the two hear the same thing. Restoring the whole source (not the
 * trim window) means a trim drag never re-runs it.
 *
 * Without the media engine (`?no_media_engine`, a failed load) the clip
 * plays dry: there is no Web Audio approximation.
 */

import type { AudioScheduleEntry } from './scheduleEntry';
import { restorationSignature } from './audioRestoration';
import { packRestorationRows } from '../wasm/mediaEngineLayout';
import { restorePlanarOffThread } from './timeStretchClient';

interface RestoredEntry {
  source: AudioBuffer;
  key: string;
  buffer: AudioBuffer;
}

/** Restore `source` with `rows`; null when the engine could not run. */
export type RestorePlanar = (planes: Float32Array[], sampleRate: number, rows: number[]) => Promise<Float32Array[] | null>;

export class RestoredAudioCache {
  private readonly entries = new Map<string, RestoredEntry>();
  private readonly inflight = new Map<string, Promise<AudioBuffer>>();

  constructor(private readonly restore: RestorePlanar = restorePlanarOffThread) {}

  /** `source` restored per the entry's chain, or `source` itself when there is none (or no engine). */
  async get(entry: AudioScheduleEntry, source: AudioBuffer, ctx: BaseAudioContext): Promise<AudioBuffer> {
    const signature = restorationSignature(entry.audioRestoration);
    if (!signature) return source;
    const key = `${signature}|${source.sampleRate}`;
    const cached = this.entries.get(entry.clipId);
    if (cached && cached.source === source && cached.key === key) return cached.buffer;

    const inflightKey = `${entry.clipId}|${key}`;
    const pending = this.inflight.get(inflightKey);
    if (pending) return pending;

    const work = (async () => {
      try {
        // Stereo at most, like the mix; the copies travel to the worker.
        const channels = Math.min(2, source.numberOfChannels);
        const planes: Float32Array[] = [];
        for (let c = 0; c < channels; c++) planes.push(new Float32Array(source.getChannelData(c)));
        const restored = await this.restore(planes, source.sampleRate, packRestorationRows(entry.audioRestoration));
        if (!restored) return source;
        const buffer = ctx.createBuffer(channels, source.length, source.sampleRate);
        for (let c = 0; c < channels; c++) buffer.copyToChannel(restored[c]! as Float32Array<ArrayBuffer>, c);
        this.entries.set(entry.clipId, { source, key, buffer });
        return buffer;
      } finally {
        this.inflight.delete(inflightKey);
      }
    })();
    this.inflight.set(inflightKey, work);
    return work;
  }

  clear(): void {
    this.entries.clear();
  }

  delete(clipId: string): void {
    this.entries.delete(clipId);
  }

  prune(keepIds: ReadonlySet<string>): void {
    for (const id of this.entries.keys()) {
      if (!keepIds.has(id)) this.entries.delete(id);
    }
  }
}
