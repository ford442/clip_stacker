import { describe, expect, it } from 'vitest';
import type { Clip, Track } from '../types';
import { MAX_WHOLE_FILE_BYTES } from '../media/wholeFileLimit';
import { oversizedAudibleClips, oversizedExportRefusal } from './oversizedMedia';
import { createTestClip } from './project.test.helpers';

const BIG = MAX_WHOLE_FILE_BYTES + 1;

function clip(id: string, size = 1024, extra: Partial<Clip> = {}): Clip {
  const c = { ...createTestClip(id, 10, `Title ${id}`), ...extra };
  Object.defineProperty(c.file, 'size', { value: size });
  return c;
}

const lane = (clipIds: string[], extra: Partial<Track> = {}): Track => ({
  id: `lane-${clipIds.join('-')}`,
  kind: 'video',
  items: clipIds.map((clipId, i) => ({ clipId, startTime: i * 10 })),
  ...extra,
});

describe('oversizedAudibleClips', () => {
  it('is empty for files a browser can read', () => {
    const clips = [clip('a'), clip('b', MAX_WHOLE_FILE_BYTES)];
    expect(oversizedAudibleClips([lane(['a', 'b'])], clips)).toEqual([]);
    expect(oversizedExportRefusal([lane(['a', 'b'])], clips)).toBeNull();
  });

  it('finds an oversized clip that would be heard', () => {
    const clips = [clip('a'), clip('big', BIG)];
    expect(oversizedAudibleClips([lane(['a', 'big'])], clips).map((c) => c.id)).toEqual(['big']);
  });

  it('lets a muted lane, volume 0, a silent source or a still render the picture', () => {
    const clips = [
      clip('muted', BIG),
      clip('quiet', BIG, { volume: 0 }),
      clip('silent', BIG, { hasAudio: false }),
      clip('still', BIG, { stillImage: true }),
    ];
    const tracks = [lane(['muted'], { muted: true }), lane(['quiet', 'silent', 'still'])];
    expect(oversizedAudibleClips(tracks, clips)).toEqual([]);
  });

  it('still refuses volume 0 when a volume curve brings sound back, and an audio-only source', () => {
    const swell = clip('swell', BIG, { volume: 0, automation: { volume: [{ t: 0, value: 0 }, { t: 5, value: 1 }] } });
    const song = clip('song', BIG, { kind: 'audio', hasAudio: false });
    expect(oversizedAudibleClips([lane(['swell', 'song'])], [swell, song]).map((c) => c.id)).toEqual(['swell', 'song']);
  });

  it('ignores clips no lane places, titles lanes and offline clips', () => {
    const clips = [clip('loose', BIG), clip('titled', BIG), clip('gone', BIG, { offline: { fileName: 'gone.mp4' } })];
    const tracks = [lane(['titled'], { kind: 'text' }), lane(['gone'])];
    expect(oversizedAudibleClips(tracks, clips)).toEqual([]);
  });

  it('looks inside nested sequences, unless the sequence clip sits on a muted lane', () => {
    const inner = clip('inner', BIG);
    const nestedClip = (trackMuted: boolean): Clip => ({
      ...clip('seq'),
      trackMuted,
      nested: { sequenceId: 's1', clips: [inner], transitions: [], textOverlays: [], tracks: [lane(['inner'])], duration: 10 },
    });
    expect(oversizedAudibleClips([lane(['seq'])], [], [nestedClip(false)]).map((c) => c.id)).toEqual(['inner']);
    expect(oversizedAudibleClips([lane(['seq'])], [], [nestedClip(true)])).toEqual([]);
  });
});

describe('oversizedExportRefusal', () => {
  it('names the clip and its size and says how to get the picture out', () => {
    const message = oversizedExportRefusal([lane(['big'])], [clip('big', 3 * 1024 ** 3)]);
    expect(message).toContain('"Title big" (3.0 GB) is over the 2.0 GB');
    expect(message).toContain('mute its lane');
    expect(message).toContain('transcode');
  });

  it('lists three and counts the rest', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const message = oversizedExportRefusal([lane(ids)], ids.map((id) => clip(id, BIG)));
    expect(message).toContain('"Title a"');
    expect(message).toContain('"Title c"');
    expect(message).not.toContain('"Title d"');
    expect(message).toContain('and 2 more are over');
  });
});
