import { describe, expect, it } from 'vitest';
import { withLaneDenoise } from './autoCaptionAudio';
import { createBusEffect, type BusDenoiseEffect } from '../audio/audioBus';
import { DEFAULT_DECLICK, DEFAULT_DENOISE } from '../audio/audioRestoration';
import type { AudioScheduleEntry } from '../audio/scheduleEntry';
import type { Track } from '../types';

function entry(clipId: string, trackId: string | undefined, extra: Partial<AudioScheduleEntry> = {}): AudioScheduleEntry {
  return {
    clipId,
    objectUrl: `blob:${clipId}`,
    timelineStart: 0,
    duration: 1,
    cycleDuration: 1,
    loopCount: 1,
    bufferOffset: 0,
    volume: 1,
    audioFadeIn: 0,
    audioFadeOut: 0,
    playbackRate: 1,
    ...(trackId ? { trackId } : {}),
    ...extra,
  };
}

const denoiser = (patch: Partial<BusDenoiseEffect> = {}): BusDenoiseEffect => ({
  ...(createBusEffect('denoise') as BusDenoiseEffect),
  amount: 0.8,
  reductionDb: 20,
  ...patch,
});

describe('withLaneDenoise', () => {
  it('runs clips on a denoised lane through RNNoise with that lane’s settings', () => {
    const tracks: Track[] = [
      { id: 'dialogue', kind: 'audio', items: [], audioFx: [createBusEffect('compressor'), denoiser()] },
      { id: 'music', kind: 'audio', items: [] },
      { id: 'bypassed', kind: 'audio', items: [], audioFx: [denoiser({ enabled: false })] },
      { id: 'muted', kind: 'audio', items: [], muted: true, audioFx: [denoiser()] },
    ];
    const schedule = [
      entry('a', 'dialogue', { audioRestoration: { declick: DEFAULT_DECLICK } }),
      entry('b', 'music'),
      entry('c', 'bypassed'),
      entry('d', 'muted'),
      entry('e', undefined),
      entry('f', 'dialogue', { audioRestoration: { denoise: { ...DEFAULT_DENOISE, amount: 0.3 } } }),
    ];
    const out = withLaneDenoise(schedule, tracks);
    expect(out[0]!.audioRestoration).toEqual({
      declick: DEFAULT_DECLICK,
      denoise: { enabled: true, amount: 0.8, reductionDb: 20 },
    });
    for (const i of [1, 2, 3, 4, 5]) expect(out[i]).toBe(schedule[i]);
  });

  it('returns the schedule itself when no lane denoises', () => {
    const schedule = [entry('a', 'x')];
    expect(withLaneDenoise(schedule, [{ id: 'x', kind: 'audio', items: [] }])).toBe(schedule);
  });
});
