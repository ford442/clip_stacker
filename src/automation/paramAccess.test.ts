import { describe, expect, it } from 'vitest';
import {
  automationLaneId,
  listAutomationLanes,
  ParamAccessError,
  readParamKeyframes,
  writeParamKeyframes,
  type AutomationOwners,
} from './paramAccess';
import { createTestClip } from '../project/project.test.helpers';
import { createBusEffect, type BusEffect } from '../audio/audioBus';
import { DEFAULT_FINISHING } from '../finishing/finishing';
import type { TextOverlay } from '../types/text';
import type { Track } from '../types/track';

function owners(): AutomationOwners {
  const eq: BusEffect = { ...createBusEffect('eq'), id: 'eq1' };
  const comp: BusEffect = { ...createBusEffect('compressor'), id: 'comp1' };
  const tracks: Track[] = [
    { id: 'v1', kind: 'video', items: [{ clipId: 'a', startTime: 0 }] },
    { id: 'a1', kind: 'audio', items: [], audioFx: [eq, comp] },
    { id: 'a2', kind: 'audio', items: [], duck: { sourceTrackId: 'a1', depthDb: 12, thresholdDb: -30, attack: 0.01, hold: 0.1, release: 0.3 } },
    { id: 't1', kind: 'text', items: [] },
  ];
  return {
    clips: [createTestClip('a', 4), createTestClip('b', 4)],
    textOverlays: [{ id: 'title', text: 'Hi' } as TextOverlay],
    tracks,
    transitions: [{ afterClipIndex: 1, type: 'radialIris', duration: 1 }],
    masterBus: { fx: [{ ...createBusEffect('limiter'), id: 'lim' }] },
    finishing: DEFAULT_FINISHING,
  };
}

const keys = [
  { t: 1, value: 1.5, interp: 'bezier' as const, outT: 0.2, outV: 0.1 },
  { t: 0, value: 0.5 },
];

describe('automation/paramAccess', () => {
  it('writes a clip lane where the clip keeps it (keyframes or automation)', () => {
    const base = owners();
    const edit = writeParamKeyframes(base, 'clip.opacity', { clipId: 'a' }, [{ t: 0, value: 2 }]);
    const a = edit.clips!.find((c) => c.id === 'a')!;
    // Clamped to the parameter's range.
    expect(a.keyframes?.opacity).toEqual([{ t: 0, value: 1 }]);
    expect(edit.clips![1]).toBe(base.clips[1]);
    const volume = writeParamKeyframes(base, 'clip.volume', { clipId: 'a' }, keys);
    expect(volume.clips![0]!.automation?.volume).toEqual([keys[1], keys[0]]);
    expect(readParamKeyframes({ ...base, ...volume }, 'clip.volume', { clipId: 'a' })).toEqual([keys[1], keys[0]]);
    // Clearing the only lane removes the field.
    const cleared = writeParamKeyframes({ ...base, ...volume }, 'clip.volume', { clipId: 'a' }, []);
    expect('automation' in cleared.clips![0]!).toBe(false);
    const noKeys = writeParamKeyframes({ ...base, ...edit }, 'clip.opacity', { clipId: 'a' }, []);
    expect(noKeys.clips![0]!.keyframes).toBeUndefined();
  });

  it('writes title, transition and finishing lanes', () => {
    const base = owners();
    const title = writeParamKeyframes(base, 'text.x', { overlayId: 'title' }, [{ t: 2, value: 0.5 }]);
    expect(title.textOverlays![0]!.keyframes?.x).toEqual([{ t: 2, value: 0.5 }]);
    const fade = writeParamKeyframes(base, 'transition.custom1', { afterClipIndex: 1 }, [{ t: 0, value: 0.2 }, { t: 1, value: 0.8 }]);
    expect(fade.transitions![0]!.automation).toEqual({ 'transition.custom1': [{ t: 0, value: 0.2 }, { t: 1, value: 0.8 }] });
    const bloom = writeParamKeyframes(base, 'finishing.bloom.amount', {}, [{ t: 0, value: 0.4 }]);
    expect(bloom.finishing!.automation).toEqual({ 'finishing.bloom.amount': [{ t: 0, value: 0.4 }] });
    expect(readParamKeyframes({ ...base, ...bloom }, 'finishing.bloom.amount')).toEqual([{ t: 0, value: 0.4 }]);
    const off = writeParamKeyframes({ ...base, ...bloom }, 'finishing.bloom.amount', {}, []);
    expect('automation' in off.finishing!).toBe(false);
  });

  it('keys a bus lane by its effect, and checks the effect is the right kind', () => {
    const base = owners();
    const gain = writeParamKeyframes(base, 'bus.eq.1.gainDb', { trackId: 'a1', effectId: 'eq1' }, [{ t: 0, value: 6 }]);
    expect(gain.tracks!.find((t) => t.id === 'a1')!.automation).toEqual({ 'bus.eq.1.gainDb@eq1': [{ t: 0, value: 6 }] });
    expect(readParamKeyframes({ ...base, ...gain }, 'bus.eq.1.gainDb', { trackId: 'a1', effectId: 'eq1' })).toHaveLength(1);
    const duck = writeParamKeyframes(base, 'bus.duck.depthDb', { trackId: 'a2' }, [{ t: 0, value: 20 }]);
    expect(duck.tracks!.find((t) => t.id === 'a2')!.automation).toEqual({ 'bus.duck.depthDb': [{ t: 0, value: 20 }] });
    const master = writeParamKeyframes(base, 'master.limiter.ceilingDb', { effectId: 'lim' }, [{ t: 0, value: -3 }]);
    expect(master.masterBus!.automation).toEqual({ 'master.limiter.ceilingDb@lim': [{ t: 0, value: -3 }] });
    expect(master.masterBus!.fx).toBe(base.masterBus!.fx);

    const refusals: [string, object][] = [
      ['bus.compressor.ratio', { trackId: 'a1', effectId: 'eq1' }],
      ['bus.eq.5.gainDb', { trackId: 'a1', effectId: 'eq1' }],
      ['bus.eq.0.gainDb', { trackId: 'a1', effectId: 'nope' }],
      ['bus.eq.0.gainDb', { trackId: 't1', effectId: 'eq1' }],
      ['bus.duck.depthDb', { trackId: 'a1' }],
      ['bus.eq.0.gainDb', { trackId: 'gone' }],
      ['clip.opacity', { clipId: 'gone' }],
      ['text.x', { overlayId: 'gone' }],
      ['transition.custom0', { afterClipIndex: 4 }],
      ['nope.param', {}],
    ];
    for (const [id, target] of refusals) {
      expect(() => writeParamKeyframes(base, id, target, [{ t: 0, value: 0 }]), id).toThrow(ParamAccessError);
    }
    expect(() => writeParamKeyframes({ ...base, finishing: null }, 'finishing.bloom.amount', {}, [{ t: 0, value: 0 }])).toThrow(
      /no finishing/,
    );
    expect(() => writeParamKeyframes(base, 'clip.opacity', { clipId: 'a' }, [{ t: Number.NaN, value: 0 } as never])).toThrow(
      /no valid keyframes/,
    );
  });

  it('lists every keyed lane with the target that holds it', () => {
    let state: AutomationOwners = owners();
    const apply = (id: string, target: object, value: number) => {
      state = { ...state, ...writeParamKeyframes(state, id, target, [{ t: 0, value }]) };
    };
    apply('clip.opacity', { clipId: 'a' }, 0.5);
    apply('clip.pan', { clipId: 'b' }, 0.25);
    apply('text.opacity', { overlayId: 'title' }, 0.5);
    apply('transition.custom0', { afterClipIndex: 1 }, 1);
    apply('bus.compressor.thresholdDb', { trackId: 'a1', effectId: 'comp1' }, -20);
    apply('master.limiter.release', { effectId: 'lim' }, 0.2);
    apply('finishing.grain.amount', {}, 0.3);
    const lanes = listAutomationLanes(state);
    expect(lanes.map((l) => automationLaneId(l.paramId, l.target))).toEqual([
      'clip.opacity|a||||',
      'clip.pan|b||||',
      'text.opacity||title|||',
      'transition.custom0|||||1',
      'bus.compressor.thresholdDb|||a1|comp1|',
      'master.limiter.release||||lim|',
      'finishing.grain.amount|||||',
    ]);
    for (const lane of lanes) expect(readParamKeyframes(state, lane.paramId, lane.target)).toBe(lane.keyframes);
  });
});
