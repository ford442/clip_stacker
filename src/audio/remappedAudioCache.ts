/**
 * Resolve the AudioBuffer for a schedule entry — restored first when the clip
 * has a restoration chain (`RestoredAudioCache`), then optionally
 * pitch-preserving remapped when `rateRemap` is set, or reversed.
 */

import type { AudioScheduleEntry } from './schedule';
import type { ClipAudioCache } from './clipAudioCache';
import { restorationSignature } from './audioRestoration';
import { remapClipAudioBuffer } from './remapAudio';
import { RestoredAudioCache } from './restoredAudioCache';
import { reverseTrimmedAudioBuffer } from '../timeline/reverseClip';

interface RemapCacheEntry {
  key: string;
  buffer: AudioBuffer;
}

/** Session cache for remapped buffers (keyed by clip + curve signature). */
export class RemappedAudioCache {
  private readonly entries = new Map<string, RemapCacheEntry>();

  constructor(private readonly restored: RestoredAudioCache = new RestoredAudioCache()) {}

  /** The clip's decoded source, restored when the entry asks for it. */
  private async source(
    entry: AudioScheduleEntry,
    sourceCache: ClipAudioCache,
    ctx: BaseAudioContext,
  ): Promise<AudioBuffer | null> {
    const source = await sourceCache.get(entry.clipId, entry.objectUrl);
    if (!source || !entry.audioRestoration) return source;
    return this.restored.get(entry, source, ctx);
  }

  private signature(entry: AudioScheduleEntry): string {
    const clip = entry.rateRemapClip;
    const keys = clip?.automation?.playbackRate ?? [];
    const curve = keys.map((k) => `${k.t}:${k.value}`).join(',');
    return [
      entry.clipId,
      entry.objectUrl,
      clip?.trimStart ?? entry.reverseClip?.trimStart ?? 0,
      clip?.trimEnd ?? entry.reverseClip?.trimEnd ?? 'nan',
      clip?.playbackRate ?? 1,
      clip?.reversed || entry.reverseAudio ? 'rev' : 'fwd',
      curve,
      entry.duration,
      restorationSignature(entry.audioRestoration),
    ].join('|');
  }

  async get(
    entry: AudioScheduleEntry,
    sourceCache: ClipAudioCache,
    ctx: BaseAudioContext,
  ): Promise<AudioBuffer | null> {
    if (entry.reverseAudio && entry.reverseClip) {
      const key = this.signature(entry);
      const existing = this.entries.get(entry.clipId);
      if (existing && existing.key === key) return existing.buffer;

      const source = await this.source(entry, sourceCache, ctx);
      if (!source) return null;
      const trimEnd = Number.isFinite(entry.reverseClip.trimEnd)
        ? (entry.reverseClip.trimEnd as number)
        : entry.reverseClip.duration;
      const reversed = reverseTrimmedAudioBuffer(
        source,
        entry.reverseClip.trimStart,
        trimEnd,
        ctx,
      );
      if (!reversed) return null;
      this.entries.set(entry.clipId, { key, buffer: reversed });
      return reversed;
    }

    if (!entry.rateRemap || !entry.rateRemapClip) {
      return this.source(entry, sourceCache, ctx);
    }

    const key = this.signature(entry);
    const existing = this.entries.get(entry.clipId);
    if (existing && existing.key === key) return existing.buffer;

    const source = await this.source(entry, sourceCache, ctx);
    if (!source) return null;

    const remapped = await remapClipAudioBuffer(entry.rateRemapClip, source, ctx);
    if (!remapped) return null;
    this.entries.set(entry.clipId, { key, buffer: remapped });
    return remapped;
  }

  clear(): void {
    this.entries.clear();
    this.restored.clear();
  }

  delete(clipId: string): void {
    this.entries.delete(clipId);
    this.restored.delete(clipId);
  }

  prune(keepIds: ReadonlySet<string>): void {
    for (const id of this.entries.keys()) {
      if (!keepIds.has(id)) this.entries.delete(id);
    }
    this.restored.prune(keepIds);
  }
}
