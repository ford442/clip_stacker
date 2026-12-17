import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  automationOwners,
  automationPlayhead,
  automationSession,
  automationSnap,
  paramLaneKeyframes,
  setParamKeyframes,
} from './automationActions';
import { editorStore, __resetEditorStoreForTests } from '../store/editorStore';
import { settingsStore } from '../store/settingsStore';
import { playbackStore, __resetPlaybackStoreForTests } from '../store/playbackStore';
import { uiStore, __resetUiStoreForTests } from '../store/uiStore';
import { createBusEffect } from '../audio/audioBus';
import { DEFAULT_FINISHING } from '../finishing/finishing';
import { automationKey } from '../automation/params';
import { MAIN_VIDEO_TRACK_ID } from '../timeline/trackModel';

const lane = () => editorStore.getState().tracks.find((t) => t.id === MAIN_VIDEO_TRACK_ID)!;

beforeEach(() => {
  __resetEditorStoreForTests();
  __resetPlaybackStoreForTests();
  __resetUiStoreForTests();
  settingsStore.setState({ finishing: structuredClone(DEFAULT_FINISHING) });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('actions/automationActions', () => {
  it('writes a bus lane by registry id as one undo step', () => {
    const comp = createBusEffect('compressor');
    editorStore.getState().setTrackAudioFx(MAIN_VIDEO_TRACK_ID, [comp]);
    const depth = editorStore.getState().undoDepth;
    const target = { trackId: MAIN_VIDEO_TRACK_ID, effectId: comp.id };
    expect(setParamKeyframes('bus.compressor.thresholdDb', target, [{ t: 0, value: -30 }, { t: 2, value: -10 }])).toBeNull();
    expect(lane().automation?.[automationKey('bus.compressor.thresholdDb', comp.id)]).toHaveLength(2);
    expect(paramLaneKeyframes('bus.compressor.thresholdDb', target)).toHaveLength(2);
    expect(editorStore.getState().undoDepth).toBe(depth + 1);
    editorStore.getState().undo();
    expect(lane().automation).toBeUndefined();
  });

  it('folds a coalesced drag into the step its first edit opened', () => {
    const comp = createBusEffect('compressor');
    editorStore.getState().setTrackAudioFx(MAIN_VIDEO_TRACK_ID, [comp]);
    const depth = editorStore.getState().undoDepth;
    const target = { trackId: MAIN_VIDEO_TRACK_ID, effectId: comp.id };
    const session = automationSession('test');
    for (let i = 0; i < 5; i++) setParamKeyframes('bus.compressor.ratio', target, [{ t: 0, value: 2 + i }], session);
    expect(editorStore.getState().undoDepth).toBe(depth + 1);
    expect(paramLaneKeyframes('bus.compressor.ratio', target)).toEqual([{ t: 0, value: 6 }]);
    // Once another step has started, the same key opens a new step.
    editorStore.getState().pushHistory('Other');
    setParamKeyframes('bus.compressor.ratio', target, [{ t: 0, value: 9 }], session);
    expect(editorStore.getState().undoDepth).toBe(depth + 2);
    expect(automationSession('test')).not.toBe(session);
  });

  it('refuses a locked lane and a target that does not hold the parameter', () => {
    const comp = createBusEffect('compressor');
    editorStore.getState().setTrackAudioFx(MAIN_VIDEO_TRACK_ID, [comp]);
    expect(setParamKeyframes('bus.gate.hold', { trackId: MAIN_VIDEO_TRACK_ID, effectId: comp.id }, [{ t: 0, value: 0.1 }])).toMatch(/./);
    expect(paramLaneKeyframes('bus.gate.hold', { trackId: MAIN_VIDEO_TRACK_ID, effectId: comp.id })).toBeUndefined();
    editorStore.getState().toggleTrackLocked(MAIN_VIDEO_TRACK_ID);
    expect(setParamKeyframes('bus.compressor.ratio', { trackId: MAIN_VIDEO_TRACK_ID, effectId: comp.id }, [{ t: 0, value: 3 }])).toMatch(/locked/);
    expect(lane().automation).toBeUndefined();
  });

  it('keys finishing in the settings store; undo restores the grade', () => {
    const depth = editorStore.getState().undoDepth;
    expect(setParamKeyframes('finishing.bloom.amount', {}, [{ t: 1, value: 0.4 }])).toBeNull();
    expect(settingsStore.getState().finishing.automation).toEqual({ 'finishing.bloom.amount': [{ t: 1, value: 0.4 }] });
    expect(automationOwners().finishing?.automation).toBeDefined();
    expect(editorStore.getState().undoDepth).toBe(depth + 1);
    editorStore.getState().undo();
    expect(settingsStore.getState().finishing.automation).toBeUndefined();
  });

  it('snaps to the project frame grid, and to beats only with the magnet on', () => {
    settingsStore.getState().setTimecode({ start: '00:00:00:00', rate: '25' });
    editorStore.setState({ masterAudio: { startTime: 0, beatTimestamps: [1.234] } as never });
    uiStore.setState({ snapEnabled: false });
    expect(automationSnap(100)).toEqual({ fps: 25 });
    uiStore.setState({ snapEnabled: true });
    const snap = automationSnap(100);
    expect(snap.beats).toEqual([1.234]);
    expect(snap.thresholdSec).toBeGreaterThan(0);
  });

  it('reads the playhead as output seconds, never negative', () => {
    expect(automationPlayhead()).toBe(0);
    playbackStore.getState().setPlayheadTime(3.5);
    expect(automationPlayhead()).toBe(3.5);
  });
});
