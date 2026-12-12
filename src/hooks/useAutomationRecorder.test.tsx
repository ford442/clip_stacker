import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from './renderHook.test.helpers';
import { useAutomationRecorder } from './useAutomationRecorder';
import { editorStore, __resetEditorStoreForTests } from '../store/editorStore';
import { playbackStore, __resetPlaybackStoreForTests } from '../store/playbackStore';
import { createBusEffect } from '../audio/audioBus';
import { sampleKeyframes } from '../automation/curve';
import type { AutomationMode } from '../automation/recording';
import { paramLaneKeyframes } from '../actions/automationActions';
import { MAIN_VIDEO_TRACK_ID } from '../timeline/trackModel';

const PARAM = 'bus.compressor.thresholdDb';
let effectId = '';

function setup(mode: AutomationMode) {
  const comp = createBusEffect('compressor');
  effectId = comp.id;
  editorStore.getState().setTrackAudioFx(MAIN_VIDEO_TRACK_ID, [comp]);
  return renderHook(() =>
    useAutomationRecorder({ mode, paramId: PARAM, trackId: MAIN_VIDEO_TRACK_ID, effectId, range: 60, defaultValue: -24 }),
  );
}

const tick = (t: number) => act(() => playbackStore.getState().setPlayheadTime(t));
const play = (playing: boolean) => act(() => playbackStore.getState().setPlaying(playing));
const lane = () => paramLaneKeyframes(PARAM, { trackId: MAIN_VIDEO_TRACK_ID, effectId }) ?? [];

beforeEach(() => {
  __resetEditorStoreForTests();
  __resetPlaybackStoreForTests();
});

describe('useAutomationRecorder', () => {
  it('touch: writes while held, returns to the curve, and commits one undo step at stop', () => {
    const hook = setup('touch');
    tick(0);
    play(true);
    expect(hook.current.recording).toBe(true);
    const depth = editorStore.getState().undoDepth;
    tick(0.5);
    act(() => hook.current.touch(-40));
    tick(1);
    tick(1.5);
    act(() => hook.current.move(-30));
    tick(2);
    act(() => hook.current.release());
    expect(hook.current.held).toBeNull();
    tick(2.5);
    tick(3);
    // Nothing is committed while the pass runs.
    expect(editorStore.getState().undoDepth).toBe(depth);
    play(false);
    expect(editorStore.getState().undoDepth).toBe(depth + 1);
    const keys = lane();
    expect(sampleKeyframes(keys, 1.25, 0)).toBeCloseTo(-40);
    expect(sampleKeyframes(keys, 2, 0)).toBeCloseTo(-30);
    expect(sampleKeyframes(keys, 3, 0)).toBeCloseTo(-24);
    hook.unmount();
  });

  it('latch: keeps writing the last value after release until playback stops', () => {
    const hook = setup('latch');
    tick(0);
    play(true);
    tick(0.5);
    act(() => hook.current.touch(-12));
    tick(1);
    act(() => hook.current.release());
    expect(hook.current.held).toBe(-12);
    tick(2);
    tick(3);
    play(false);
    expect(hook.current.held).toBeNull();
    const keys = lane();
    expect(sampleKeyframes(keys, 2.5, 0)).toBeCloseTo(-12);
    expect(sampleKeyframes(keys, 0.25, 0)).toBeCloseTo(-24);
    hook.unmount();
  });

  it('write: holds the value the pass found and overwrites the whole pass', () => {
    const hook = setup('write');
    tick(0);
    play(true);
    tick(0.5);
    expect(hook.current.held).toBe(-24);
    tick(1);
    act(() => hook.current.touch(-6));
    tick(1.5);
    act(() => hook.current.release());
    tick(2);
    play(false);
    const keys = lane();
    expect(sampleKeyframes(keys, 0.75, 0)).toBeCloseTo(-24);
    expect(sampleKeyframes(keys, 1.75, 0)).toBeCloseTo(-6);
    hook.unmount();
  });

  it('read: records nothing', () => {
    const hook = setup('read');
    play(true);
    expect(hook.current.recording).toBe(false);
    tick(1);
    act(() => hook.current.touch(-6));
    tick(2);
    const depth = editorStore.getState().undoDepth;
    play(false);
    expect(editorStore.getState().undoDepth).toBe(depth);
    expect(lane()).toEqual([]);
    hook.unmount();
  });
});
