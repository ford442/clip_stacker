import { describe, expect, it, vi } from 'vitest';
import { RestoredAudioCache, type RestorePlanar } from './restoredAudioCache';
import { RemappedAudioCache } from './remappedAudioCache';
import type { AudioScheduleEntry } from './schedule';
import type { ClipAudioCache } from './clipAudioCache';
import { DEFAULT_DEHUM, DEFAULT_DENOISE, type ClipAudioRestoration } from './audioRestoration';
import { packRestorationRows } from '../wasm/mediaEngineLayout';

const RATE = 48_000;

function fakeBuffer(channels: Float32Array[], sampleRate = RATE): AudioBuffer {
  return {
    length: channels[0]!.length,
    numberOfChannels: channels.length,
    sampleRate,
    duration: channels[0]!.length / sampleRate,
    getChannelData: (ch: number) => channels[ch]!,
    copyToChannel: (data: Float32Array, ch: number) => channels[ch]!.set(data),
  } as unknown as AudioBuffer;
}

const ctx = {
  createBuffer: (channels: number, length: number, sampleRate: number) =>
    fakeBuffer(Array.from({ length: channels }, () => new Float32Array(length)), sampleRate),
} as unknown as BaseAudioContext;

const DENOISE: ClipAudioRestoration = { denoise: DEFAULT_DENOISE };

function entry(overrides: Partial<AudioScheduleEntry> = {}): AudioScheduleEntry {
  return {
    clipId: 'a',
    objectUrl: 'blob:a',
    timelineStart: 0,
    duration: 1,
    cycleDuration: 1,
    loopCount: 1,
    bufferOffset: 0,
    volume: 1,
    audioFadeIn: 0,
    audioFadeOut: 0,
    playbackRate: 1,
    ...overrides,
  };
}

function source(channels = 2): AudioBuffer {
  return fakeBuffer(Array.from({ length: channels }, (_, c) => new Float32Array([0.5, -0.25, c, 1])));
}

/** A stand-in engine: halves every sample and records what it was asked. */
function halving() {
  return vi.fn<RestorePlanar>(async (planes) => planes.map((plane) => plane.map((v) => v / 2)));
}

describe('RestoredAudioCache', () => {
  it('passes the source through when there is no enabled chain', async () => {
    const restore = halving();
    const cache = new RestoredAudioCache(restore);
    const src = source();
    expect(await cache.get(entry(), src, ctx)).toBe(src);
    expect(await cache.get(entry({ audioRestoration: { dehum: { ...DEFAULT_DEHUM, enabled: false } } }), src, ctx)).toBe(src);
    expect(restore).not.toHaveBeenCalled();
  });

  it('restores copies of the source with the packed rows, once per chain', async () => {
    const restore = halving();
    const cache = new RestoredAudioCache(restore);
    const src = source();
    const [a, b] = await Promise.all([
      cache.get(entry({ audioRestoration: DENOISE }), src, ctx),
      cache.get(entry({ audioRestoration: DENOISE }), src, ctx),
    ]);
    expect(a).toBe(b);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore.mock.calls[0]![1]).toBe(RATE);
    expect(restore.mock.calls[0]![2]).toEqual(packRestorationRows(DENOISE));
    expect(Array.from(a.getChannelData(0))).toEqual([0.25, -0.125, 0, 0.5]);
    expect(Array.from(src.getChannelData(0))).toEqual([0.5, -0.25, 0, 1]); // the source is untouched
    expect(await cache.get(entry({ audioRestoration: DENOISE }), src, ctx)).toBe(a);
    // A changed chain, or a new source, restores again.
    await cache.get(entry({ audioRestoration: { denoise: { ...DEFAULT_DENOISE, amount: 0.5 } } }), src, ctx);
    await cache.get(entry({ audioRestoration: DENOISE }), source(), ctx);
    expect(restore).toHaveBeenCalledTimes(3);
  });

  it('falls back to the dry source when the engine cannot run', async () => {
    const cache = new RestoredAudioCache(async () => null);
    const src = source(1);
    expect(await cache.get(entry({ audioRestoration: DENOISE }), src, ctx)).toBe(src);
  });

  it('sits under the remap cache: a plain entry plays the restored buffer', async () => {
    const restore = halving();
    const remap = new RemappedAudioCache(new RestoredAudioCache(restore));
    const src = source();
    const clips = { get: async () => src } as unknown as ClipAudioCache;
    const restored = await remap.get(entry({ audioRestoration: DENOISE }), clips, ctx);
    expect(restored).not.toBe(src);
    expect(restored!.getChannelData(1)[2]).toBe(0.5);
    expect(await remap.get(entry(), clips, ctx)).toBe(src);
  });
});
