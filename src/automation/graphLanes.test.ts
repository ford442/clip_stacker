import { describe, expect, it } from 'vitest';
import { busLaneParams } from './busLaneParams';
import { graphScopes } from './graphLanes';
import { automationKey } from './params';
import { automationLaneId, type AutomationOwners } from './paramAccess';
import { createBusEffect, DEFAULT_LANE_DUCK, type BusEffect } from '../audio/audioBus';
import { DEFAULT_FINISHING } from '../finishing/finishing';
import { DEFAULT_EQ_BAND } from '../audio/audioEffects';
import type { Clip, Track } from '../types';

function eqWith(bands: number): BusEffect {
  const eq = createBusEffect('eq');
  if (eq.kind !== 'eq') throw new Error('not an eq');
  return { ...eq, bands: Array.from({ length: bands }, (_, i) => ({ ...DEFAULT_EQ_BAND, frequency: 100 * (i + 1), gainDb: i })) };
}

describe('automation/busLaneParams', () => {
  it('lists each effect’s parameters (only the EQ bands it has), then the duck', () => {
    const eq = eqWith(2);
    const comp = createBusEffect('compressor');
    const params = busLaneParams('bus', [eq, comp], { ...DEFAULT_LANE_DUCK, sourceTrackId: 'v1' });
    const ids = params.map((p) => p.paramId);
    expect(ids.filter((id) => id.startsWith('bus.eq.'))).toEqual([
      'bus.eq.0.frequency',
      'bus.eq.0.gainDb',
      'bus.eq.0.q',
      'bus.eq.1.frequency',
      'bus.eq.1.gainDb',
      'bus.eq.1.q',
    ]);
    expect(ids).toContain('bus.compressor.thresholdDb');
    expect(ids.slice(-5)).toEqual(['bus.duck.depthDb', 'bus.duck.thresholdDb', 'bus.duck.attack', 'bus.duck.hold', 'bus.duck.release']);
    const gain = params.find((p) => p.paramId === 'bus.eq.1.gainDb')!;
    expect(gain).toMatchObject({ key: automationKey('bus.eq.1.gainDb', eq.id), effectId: eq.id, staticValue: 1, label: 'EQ 1 · band 2 gain' });
    expect(params.find((p) => p.paramId === 'bus.duck.depthDb')).toMatchObject({ key: 'bus.duck.depthDb', staticValue: DEFAULT_LANE_DUCK.depthDb });
  });

  it('skips the gain of pass filters, ducks that are off, and ducks on the master', () => {
    const eq = eqWith(1);
    if (eq.kind !== 'eq') throw new Error('not an eq');
    const highPass: BusEffect = { ...eq, bands: [{ ...eq.bands[0]!, type: 'highPass' }] };
    const ids = busLaneParams('bus', [highPass], 'off').map((p) => p.paramId);
    expect(ids).toEqual(['bus.eq.0.frequency', 'bus.eq.0.q']);
    const master = busLaneParams('master', [createBusEffect('limiter')]).map((p) => p.paramId);
    expect(master).toEqual(['master.limiter.ceilingDb', 'master.limiter.release']);
    expect(busLaneParams('bus', undefined)).toEqual([]);
  });
});

describe('automation/graphLanes', () => {
  const clip = { id: 'c1', title: 'Shot', trimStart: 0, trimEnd: 4, duration: 4, keyframes: { opacity: [{ t: 0, value: 0 }, { t: 1, value: 1 }] } } as unknown as Clip;
  const eq = eqWith(1);
  const track: Track = {
    id: 'a1',
    kind: 'audio',
    items: [],
    label: 'Music',
    audioFx: [eq],
    automation: { [automationKey('bus.eq.0.gainDb', eq.id)]: [{ t: 0, value: 0 }, { t: 12, value: -6 }] },
  };
  const owners: AutomationOwners = {
    clips: [clip],
    textOverlays: [],
    tracks: [track],
    transitions: [{ afterClipIndex: 1, type: 'fade', duration: 1, automation: { 'transition.custom0': [{ t: 0, value: 1 }] } }],
    masterBus: undefined,
    finishing: { ...DEFAULT_FINISHING, automation: { 'finishing.bloom.amount': [{ t: 2, value: 0.5 }] } },
  };

  it('groups lanes by clock: the output timeline first, then clips and transitions', () => {
    const scopes = graphScopes(owners, 10);
    expect(scopes.map((s) => s.id)).toEqual(['output', 'clip:c1', 'transition:1']);
    const output = scopes[0]!;
    // A key past the programme's end widens the axis.
    expect(output.duration).toBe(12);
    expect(output.lanes.map((l) => l.label)).toEqual(['Music · EQ 1 · band 1 gain', 'Bloom & glow · Amount']);
    expect(scopes[1]).toMatchObject({ label: 'Clip “Shot”', progress: false });
    expect(scopes[2]).toMatchObject({ duration: 1, progress: true });
  });

  it('adds the focused lane even before it has keys', () => {
    const focus = { paramId: 'bus.eq.0.frequency', target: { trackId: 'a1', effectId: eq.id } };
    const output = graphScopes(owners, 10, focus)[0]!;
    const lane = output.lanes.find((l) => l.id === automationLaneId(focus.paramId, focus.target));
    expect(lane?.keyframes).toEqual([]);
    // A target that cannot hold the parameter is skipped, not thrown.
    expect(() => graphScopes(owners, 10, { paramId: 'bus.eq.0.q', target: { trackId: 'gone' } })).not.toThrow();
  });
});
