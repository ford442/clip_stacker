import { describe, it, expect } from 'vitest';
import type { Clip, ClipGroup, ClipTransition, Track } from '../types';
import {
  BED_DUCK_LINEAR,
  bedOverlapsDialogue,
  buildAudioSchedule,
  effectiveEntryVolume,
  entriesActiveAtOrAfter,
  schedulesMatchStructure,
} from './schedule';

function makeClip(
  id: string,
  duration: number,
  overrides: Partial<Clip> = {},
): Clip {
  return {
    id,
    file: new File([], `${id}.mp4`),
    objectUrl: `blob:${id}`,
    title: id,
    kind: 'video',
    duration,
    trimStart: 0,
    trimEnd: NaN,
    videoFadeIn: 0,
    videoFadeOut: 0,
    audioFadeIn: 0,
    audioFadeOut: 0,
    ...overrides,
  };
}

describe('buildAudioSchedule', () => {
  it('lays out hard-cut base clips sequentially with no gap', () => {
    const clips = [makeClip('a', 5), makeClip('b', 3)];
    const schedule = buildAudioSchedule(clips, [], []);

    expect(schedule).toHaveLength(2);
    expect(schedule[0]).toMatchObject({
      clipId: 'a',
      timelineStart: 0,
      duration: 5,
      bufferOffset: 0,
    });
    expect(schedule[1]).toMatchObject({
      clipId: 'b',
      timelineStart: 5,
      duration: 3,
    });
    // Adjacent clips abut — no audible gap at the cut.
    expect(schedule[1]?.timelineStart).toBe(
      schedule[0]!.timelineStart + schedule[0]!.duration,
    );
  });

  it('overlaps clips during dissolve transitions', () => {
    const clips = [makeClip('a', 5), makeClip('b', 3)];
    const transitions: ClipTransition[] = [
      { afterClipIndex: 1, type: 'dissolve', duration: 0.5 },
    ];
    const schedule = buildAudioSchedule(clips, [], transitions);

    expect(schedule[0]?.timelineStart).toBe(0);
    expect(schedule[0]?.duration).toBe(5);
    expect(schedule[1]?.timelineStart).toBe(4.5);
    expect(schedule[1]?.duration).toBe(3);
  });

  it('respects trim as bufferOffset and duration', () => {
    const clips = [
      makeClip('a', 10, { trimStart: 2, trimEnd: 7, volume: 1.5 }),
    ];
    const schedule = buildAudioSchedule(clips, [], []);

    expect(schedule[0]?.bufferOffset).toBe(2);
    expect(schedule[0]?.duration).toBe(5);
    expect(schedule[0]?.volume).toBe(1.5);
    expect(schedule[0]?.playbackRate).toBe(1);
  });

  it('shortens schedule duration by playbackRate', () => {
    const clips = [makeClip('a', 10, { playbackRate: 2 })];
    const schedule = buildAudioSchedule(clips, [], []);
    expect(schedule[0]?.duration).toBe(5);
    expect(schedule[0]?.playbackRate).toBe(2);
  });

  it('plays a reversed trim from a buffer that already starts at 0', () => {
    const clips = [makeClip('a', 10, { trimStart: 2, trimEnd: 7, reversed: true, playbackRate: 2 })];
    const schedule = buildAudioSchedule(clips, [], []);
    expect(schedule[0]?.reverseAudio).toBe(true);
    expect(schedule[0]?.bufferOffset).toBe(0);
    expect(schedule[0]?.duration).toBe(2.5);
    expect(schedule[0]?.playbackRate).toBe(2);
    expect(schedule[0]?.rateRemap).toBeUndefined();
  });

  it('marks rateRemap and plays remapped buffers at 1×', () => {
    const clips = [
      makeClip('a', 10, {
        automation: {
          playbackRate: [
            { t: 0, value: 1 },
            { t: 2, value: 3 },
          ],
        },
      }),
    ];
    const schedule = buildAudioSchedule(clips, [], []);
    expect(schedule[0]?.rateRemap).toBe(true);
    expect(schedule[0]?.playbackRate).toBe(1);
    expect(schedule[0]?.bufferOffset).toBe(0);
    // ∫₀² (1+t)dt = 4; remaining 6s source @ 3× → +2; total out = 4s
    expect(schedule[0]?.duration).toBeCloseTo(4, 2);
  });

  it('clamps volume into 0–200%', () => {
    const clips = [makeClip('a', 2, { volume: 5 })];
    expect(buildAudioSchedule(clips, [], [])[0]?.volume).toBe(2);
  });

  it('schedules PiP overlays from output time 0', () => {
    const clips = [
      makeClip('base', 8),
      makeClip('pip', 3, { layerIndex: 1 }),
    ];
    const schedule = buildAudioSchedule(clips, [], []);
    const pip = schedule.find((e) => e.clipId === 'pip');
    expect(pip).toMatchObject({ timelineStart: 0, duration: 3 });
  });

  it('skips inactive A/B group variants', () => {
    const clipA = makeClip('a', 4, { groupId: 'g1', groupVariant: 'A' });
    const clipB = makeClip('b', 4, { groupId: 'g1', groupVariant: 'B' });
    const clipC = makeClip('c', 2);
    const clips = [clipA, clipB, clipC];
    const groups: ClipGroup[] = [
      {
        id: 'g1',
        activeVariant: 'A',
        variants: { A: clipA, B: clipB },
      },
    ];
    const schedule = buildAudioSchedule(clips, groups, []);
    expect(schedule.map((e) => e.clipId)).toEqual(['a', 'c']);
  });
});

describe('entriesActiveAtOrAfter', () => {
  it('filters finished clips', () => {
    const entries = buildAudioSchedule(
      [makeClip('a', 5), makeClip('b', 3)],
      [],
      [],
    );
    expect(entriesActiveAtOrAfter(entries, 0).map((e) => e.clipId)).toEqual([
      'a',
      'b',
    ]);
    expect(entriesActiveAtOrAfter(entries, 5).map((e) => e.clipId)).toEqual([
      'b',
    ]);
    expect(entriesActiveAtOrAfter(entries, 8)).toEqual([]);
  });
});

describe('bed ducking helpers', () => {
  it('marks audio-track clips as beds and ducks under overlapping dialogue', () => {
    const dialogue = makeClip('vox', 4);
    const bed = makeClip('music', 8, { kind: 'audio' });
    const tracks: Track[] = [
      {
        id: 'audio-1',
        kind: 'audio',
        label: 'Music',
        items: [{ clipId: 'music', startTime: 0 }],
      },
    ];
    const schedule = buildAudioSchedule([dialogue, bed], [], [], tracks);
    const bedEntry = schedule.find((e) => e.clipId === 'music');
    const voxEntry = schedule.find((e) => e.clipId === 'vox');
    expect(bedEntry?.isBed).toBe(true);
    expect(voxEntry?.isBed).toBeFalsy();
    expect(bedOverlapsDialogue(bedEntry!, schedule)).toBe(true);
    expect(effectiveEntryVolume(bedEntry!, schedule)).toBeCloseTo(
      bedEntry!.volume * BED_DUCK_LINEAR,
    );
  });

  it('detects structure-only schedule equality for live gain updates', () => {
    const base = buildAudioSchedule([makeClip('a', 2)], [], []);
    const louder = base.map((e) => ({ ...e, volume: 1.5 }));
    expect(schedulesMatchStructure(base, louder)).toBe(true);
    expect(
      schedulesMatchStructure(base, [
        { ...base[0]!, timelineStart: 1 },
      ]),
    ).toBe(false);
  });
});

describe('insert effects on the schedule', () => {
  const eq = { type: 'peaking' as const, frequency: 1000, gainDb: 6, q: 1, enabled: true };

  it('carries an active chain and drops a fully bypassed one', () => {
    const [wet] = buildAudioSchedule([makeClip('a', 2, { audioEffects: { eq: [eq] } })], [], []);
    expect(wet!.audioEffects).toEqual({ eq: [eq] });
    const [dry] = buildAudioSchedule(
      [makeClip('a', 2, { audioEffects: { eq: [{ ...eq, enabled: false }] } })],
      [],
      [],
    );
    expect(dry!.audioEffects).toBeUndefined();
  });

  it('treats an effect edit as a structure change (the processed buffer changes)', () => {
    const base = buildAudioSchedule([makeClip('a', 2, { audioEffects: { eq: [eq] } })], [], []);
    const boosted = buildAudioSchedule(
      [makeClip('a', 2, { audioEffects: { eq: [{ ...eq, gainDb: 9 }] } })],
      [],
      [],
    );
    expect(schedulesMatchStructure(base, boosted)).toBe(false);
    expect(schedulesMatchStructure(base, base.map((e) => ({ ...e, volume: 0.5 })))).toBe(true);
  });
});

describe('clip restoration on the schedule', () => {
  const denoise = { enabled: true, amount: 1, reductionDb: 30 };

  it('carries an active chain (normalized) and drops a bypassed one', () => {
    const [wet] = buildAudioSchedule([makeClip('a', 2, { audioRestoration: { denoise: { ...denoise, amount: 7 } } })], [], []);
    expect(wet!.audioRestoration).toEqual({ denoise });
    const [dry] = buildAudioSchedule([makeClip('a', 2, { audioRestoration: { denoise: { ...denoise, enabled: false } } })], [], []);
    expect(dry!.audioRestoration).toBeUndefined();
  });

  it('treats a restoration edit as a structure change (the restored buffer changes)', () => {
    const base = buildAudioSchedule([makeClip('a', 2, { audioRestoration: { denoise } })], [], []);
    const edited = buildAudioSchedule([makeClip('a', 2, { audioRestoration: { denoise: { ...denoise, amount: 0.5 } } })], [], []);
    expect(schedulesMatchStructure(base, edited)).toBe(false);
    expect(schedulesMatchStructure(base, buildAudioSchedule([makeClip('a', 2, { audioRestoration: { denoise } })], [], []))).toBe(true);
  });
});

describe('lane mute (#168 Phase A)', () => {
  const base = makeClip('base', 4);
  const overlay = makeClip('overlay', 2, { layerIndex: 1, timelineStart: 5 });

  it('places an overlay-lane clip at its derived timelineStart, not output 0', () => {
    const schedule = buildAudioSchedule([base, overlay], [], []);
    expect(schedule.find((e) => e.clipId === 'overlay')?.timelineStart).toBe(5);
  });

  it('drops clips flattened from a muted video lane', () => {
    const schedule = buildAudioSchedule(
      [{ ...base, trackMuted: true }, overlay],
      [],
      [],
    );
    expect(schedule.map((e) => e.clipId)).toEqual(['overlay']);

    const overlayMuted = buildAudioSchedule(
      [base, { ...overlay, trackMuted: true }],
      [],
      [],
    );
    expect(overlayMuted.map((e) => e.clipId)).toEqual(['base']);
  });

  it('drops bed entries from a muted audio lane', () => {
    const bed = makeClip('bed', 8, { kind: 'audio' });
    const tracks: Track[] = [
      { id: 'v1', kind: 'video', items: [{ clipId: 'base', startTime: 0 }] },
      { id: 'a1', kind: 'audio', items: [{ clipId: 'bed', startTime: 0 }] },
    ];

    expect(
      buildAudioSchedule([base, bed], [], [], tracks).map((e) => e.clipId),
    ).toEqual(['base', 'bed']);

    const muted = tracks.map((t) => (t.id === 'a1' ? { ...t, muted: true } : t));
    expect(
      buildAudioSchedule([base, bed], [], [], muted).map((e) => e.clipId),
    ).toEqual(['base']);
  });
});

describe('buildAudioSchedule: lane routing', () => {
  const lanes = (duck?: Track['duck']): Track[] => [
    { id: 'v1', kind: 'video', items: [{ clipId: 'vox', startTime: 0 }] },
    { id: 'v2', kind: 'video', items: [{ clipId: 'pip', startTime: 1 }] },
    { id: 'a1', kind: 'audio', items: [{ clipId: 'music', startTime: 0 }], ...(duck ? { duck } : {}) },
  ];
  const clips = () => [
    makeClip('vox', 6),
    makeClip('pip', 2, { layerIndex: 1, timelineStart: 1 }),
    makeClip('music', 8, { kind: 'audio' }),
  ];

  it('tags every entry with its holding lane', () => {
    const schedule = buildAudioSchedule(clips(), [], [], lanes());
    expect(Object.fromEntries(schedule.map((e) => [e.clipId, e.trackId]))).toEqual({
      vox: 'v1',
      pip: 'v2',
      music: 'a1',
    });
  });

  it('without tracks, entries carry no lane (they mix to the master sum)', () => {
    const schedule = buildAudioSchedule([makeClip('vox', 6)], [], []);
    expect(schedule[0]).not.toHaveProperty('trackId');
  });

  it('a lane with its own ducking opts out of the legacy step', () => {
    const legacy = buildAudioSchedule(clips(), [], [], lanes());
    const music = legacy.find((e) => e.clipId === 'music')!;
    expect(effectiveEntryVolume(music, legacy)).toBe(music.volume * BED_DUCK_LINEAR);

    for (const duck of ['off', { sourceTrackId: 'v1', depthDb: 9, thresholdDb: -40, attack: 0.05, hold: 0.2, release: 0.5 }] as const) {
      const schedule = buildAudioSchedule(clips(), [], [], lanes(duck));
      const entry = schedule.find((e) => e.clipId === 'music')!;
      expect(entry.laneDuck).toBe(duck === 'off' ? 'off' : 'sidechain');
      expect(effectiveEntryVolume(entry, schedule)).toBe(entry.volume);
      // Changing a lane's ducking is a structure change: the preview reroutes.
      expect(schedulesMatchStructure(legacy, schedule)).toBe(false);
    }
  });
});
