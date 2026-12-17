import { describe, expect, it, vi, afterEach } from 'vitest';
import type { Clip, ClipGroup } from '../types';
import { syncClipGroups } from './editHistory';

function makeClip(id: string, objectUrl = `blob:${id}`): Clip {
  const file = new File(['x'], `${id}.mp4`, { type: 'video/mp4' });
  return {
    id,
    file,
    objectUrl,
    title: id,
    kind: 'video',
    duration: 1,
    trimStart: 0,
    trimEnd: NaN,
    videoFadeIn: 0,
    videoFadeOut: 0,
    audioFadeIn: 0,
    audioFadeOut: 0,
  };
}

describe('editHistory', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('syncClipGroups points variants at canonical clips', () => {
    const clip = makeClip('a');
  const groups: ClipGroup[] = [
      {
        id: 'g1',
        activeVariant: 'A',
        variants: { A: { ...clip, title: 'stale' }, B: null },
      },
    ];

    const synced = syncClipGroups(groups, [clip]);
    expect(synced[0]!.variants.A?.title).toBe('a');
    expect(synced[0]!.variants.A).toBe(clip);
  });

  it('syncClipGroups keeps a variant whose clip is not in the pool', () => {
    const orphan = makeClip('gone');
    const groups: ClipGroup[] = [{ id: 'g1', activeVariant: 'A', variants: { A: orphan, B: null } }];
    expect(syncClipGroups(groups, [])[0]!.variants.A).toBe(orphan);
  });
});
