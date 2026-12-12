import { useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { playbackStore } from '../store/playbackStore';
import { sampleKeyframes } from '../automation/curve';
import {
  finishRecordingPass,
  recordSample,
  startRecordingPass,
  type AutomationMode,
} from '../automation/recording';
import type { ParamTarget } from '../automation/paramAccess';
import { automationPlayhead, paramLaneKeyframes, setParamKeyframes } from '../actions/automationActions';

export interface AutomationRecorderOptions {
  mode: AutomationMode;
  /** The lane being recorded; null records nothing. */
  paramId: string | null;
  trackId?: string | undefined;
  effectId?: string | undefined;
  /** The parameter's value span (for thinning). */
  range: number;
  /** What the lane plays without keys. */
  defaultValue: number;
}

export interface AutomationRecorder {
  /** The control's own value while it overrides the curve (held, latched, write), else null. */
  held: number | null;
  /** A pass is running (playback with a write / touch / latch mode). */
  recording: boolean;
  touch: (value: number) => void;
  move: (value: number) => void;
  release: () => void;
}

/**
 * Drive a Cubase-style automation pass from a control: while the preview
 * plays in write / touch / latch, every playhead tick records the control
 * (`automation/recording.ts`); when playback stops the pass merges into the
 * lane and commits **once**, so a pass is one undo step.
 */
export function useAutomationRecorder(options: AutomationRecorderOptions): AutomationRecorder {
  const playing = useStore(playbackStore, (s) => s.playing);
  const [held, setHeld] = useState<number | null>(null);
  const live = useRef({ value: 0, touching: false });
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  const { mode, paramId, trackId, effectId } = options;
  const recording = playing && mode !== 'read' && paramId !== null;

  useEffect(() => {
    if (!recording || paramId === null) return;
    const target: ParamTarget = { trackId, effectId };
    const start = automationPlayhead();
    live.current.value = sampleKeyframes(paramLaneKeyframes(paramId, target), start, latest.current.defaultValue);
    const pass = startRecordingPass(mode, start);
    let first = true;
    const unsubscribe = playbackStore.subscribe((state, previous) => {
      const time = state.playheadTime;
      if (time === null || time === previous.playheadTime) return;
      // Write mode holds the control where the pass found it until it is moved.
      if (first && mode === 'write' && !live.current.touching) setHeld(live.current.value);
      first = false;
      recordSample(pass, Math.max(0, time), live.current.value, live.current.touching);
    });
    return () => {
      unsubscribe();
      const { range, defaultValue } = latest.current;
      const next = finishRecordingPass(pass, automationPlayhead(), paramLaneKeyframes(paramId, target), range, defaultValue);
      if (next) setParamKeyframes(paramId, target, next);
      if (!live.current.touching) setHeld(null);
    };
  }, [recording, mode, paramId, trackId, effectId]);

  return {
    held,
    recording,
    touch: (value) => {
      live.current = { value, touching: true };
      setHeld(value);
    },
    move: (value) => {
      live.current.value = value;
      setHeld(value);
    },
    release: () => {
      live.current.touching = false;
      // Touch returns to the curve; latch and write keep the value until the pass ends.
      if (!recording || mode === 'touch') setHeld(null);
    },
  };
}
