import { describe, expect, it } from 'vitest';
import type { Clip } from '../types';
import { buildMuxAudioGraph, muxClipIsSilent } from './muxAudioGraph';

function clip(id: string, extra: Partial<Clip> = {}): Clip {
  return {
    id,
    file: new File([], `${id}.mp4`, { type: 'video/mp4' }),
    objectUrl: `blob:${id}`,
    title: id,
    kind: 'video',
    duration: 10,
    trimStart: 1,
    trimEnd: 6,
    videoFadeIn: 0,
    videoFadeOut: 0,
    audioFadeIn: 0,
    audioFadeOut: 0,
    ...extra,
  };
}

describe('buildMuxAudioGraph', () => {
  it('keeps the trim / fade / volume chain of an audible clip exactly as before', () => {
    const { filterComplex, sourceClipIndexes } = buildMuxAudioGraph([
      clip('a', { audioFadeIn: 0.5, audioFadeOut: 1, volume: 0.5 }),
      clip('b'),
    ]);
    expect(sourceClipIndexes).toEqual([0, 1]);
    expect(filterComplex).toBe(
      [
        '[1:a]atrim=start=1:end=6,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.5,afade=t=out:st=4:d=1,volume=0.5000[amux0]',
        '[2:a]atrim=start=1:end=6,asetpts=PTS-STARTPTS[amux1]',
        '[amux0][amux1]concat=n=2:v=0:a=1[aout]',
      ].join(';'),
    );
  });

  it('plays a muted-lane clip as silence of its output length, without a file input', () => {
    const { filterComplex, sourceClipIndexes } = buildMuxAudioGraph([
      clip('muted', { trackMuted: true }),
      clip('live'),
    ]);
    expect(sourceClipIndexes).toEqual([1]);
    expect(filterComplex).toBe(
      [
        'anullsrc=r=48000:cl=stereo,atrim=duration=5,asetpts=PTS-STARTPTS[amux0]',
        // Input 1 is the first *audible* clip's file, not the second clip's.
        '[1:a]atrim=start=1:end=6,asetpts=PTS-STARTPTS[amux1]',
        '[amux0][amux1]concat=n=2:v=0:a=1[aout]',
      ].join(';'),
    );
  });

  it('treats volume 0 and sources with no audio stream as silence too', () => {
    const clips = [clip('quiet', { volume: 0 }), clip('mute-source', { hasAudio: false }), clip('still', { stillImage: true, file: new File([], 'still.png', { type: 'image/png' }) })];
    expect(clips.map(muxClipIsSilent)).toEqual([true, true, true]);
    expect(buildMuxAudioGraph(clips).sourceClipIndexes).toEqual([]);
  });

  it('keeps an audio-only clip and a normal one audible', () => {
    expect(muxClipIsSilent(clip('song', { kind: 'audio' }))).toBe(false);
    expect(muxClipIsSilent(clip('v'))).toBe(false);
  });

  it('is all silence (and still a valid concat) when nothing is audible', () => {
    const { filterComplex, sourceClipIndexes } = buildMuxAudioGraph([clip('a', { trackMuted: true }), clip('b', { trackMuted: true })]);
    expect(sourceClipIndexes).toEqual([]);
    expect(filterComplex.endsWith('[amux0][amux1]concat=n=2:v=0:a=1[aout]')).toBe(true);
    expect(filterComplex).not.toContain('[1:a]');
  });
});
