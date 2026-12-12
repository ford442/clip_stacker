/**
 * Edit automation lanes by registry id (`automation/params.ts`) against the
 * live stores: the clips, titles, lanes, transitions and master bus in
 * `editorStore`, the finishing grade in `settingsStore`. Each call is one
 * undo step (`commitProjectEdit`, which also restores finishing when the
 * lane lives there); a drag passes a `coalesce` key so its stream of edits
 * folds into the step its first edit opened. A recording pass commits once,
 * at its end.
 */

import { editorActions, editorStore } from '../store/editorStore';
import { settingsStore } from '../store/settingsStore';
import { playbackStore } from '../store/playbackStore';
import { uiStore } from '../store/uiStore';
import type { GraphSnap } from '../automation/graphEditorModel';
import { collectSnapTargets, snapThresholdForZoom } from '../timeline/timelineSnap';
import { timecodeRate, type TimecodeRate } from '../interchange/timecode';
import type { Keyframe } from '../automation/curve';
import { getAutomatableParam } from '../automation/params';
import {
  ParamAccessError,
  readParamKeyframes,
  writeParamKeyframes,
  type AutomationOwners,
  type ParamTarget,
} from '../automation/paramAccess';

/** How long a coalesced drag stays one undo step after its last edit. */
const COALESCE_MS = 500;
const sessions = new Map<string, ReturnType<typeof setTimeout>>();

export function automationOwners(): AutomationOwners {
  const editor = editorStore.getState();
  return {
    clips: editor.clips,
    textOverlays: editor.textOverlays,
    tracks: editor.tracks,
    transitions: editor.transitions,
    masterBus: editor.masterBus,
    finishing: settingsStore.getState().finishing,
  };
}

/** A lane's keys, or undefined (none, or a target that does not hold it). */
export function paramLaneKeyframes(paramId: string, target: ParamTarget): readonly Keyframe[] | undefined {
  try {
    return readParamKeyframes(automationOwners(), paramId, target);
  } catch (error) {
    if (error instanceof ParamAccessError) return undefined;
    throw error;
  }
}

/**
 * Replace a lane (an empty list clears it). Returns why it was refused — a
 * locked lane, or a target that does not hold the parameter — or null.
 */
export function setParamKeyframes(
  paramId: string,
  target: ParamTarget,
  keyframes: readonly Keyframe[],
  coalesce?: string,
): string | null {
  const owners = automationOwners();
  if (getAutomatableParam(paramId)?.owner === 'track') {
    const track = owners.tracks.find((t) => t.id === target.trackId);
    if (track?.locked) return `${track.label ?? 'That lane'} is locked`;
  }
  let edit;
  try {
    edit = writeParamKeyframes(owners, paramId, target, keyframes);
  } catch (error) {
    if (error instanceof ParamAccessError) return error.message;
    throw error;
  }
  const { finishing, ...editor } = edit;
  if (coalesce !== undefined && sessions.has(coalesce)) {
    editorStore.setState(editor);
    if (finishing) settingsStore.getState().setFinishing(finishing);
  } else {
    editorActions.commitProjectEdit(editor, finishing);
  }
  if (coalesce !== undefined) {
    clearTimeout(sessions.get(coalesce));
    sessions.set(
      coalesce,
      setTimeout(() => sessions.delete(coalesce), COALESCE_MS),
    );
  }
  return null;
}

/** The playhead (output seconds, ≥ 0): where a ◆ toggle or a fader edit puts its key. */
export function automationPlayhead(): number {
  return Math.max(0, playbackStore.getState().playheadTime ?? 0);
}

/** The project's frame rate (frames per second), for key snapping and readouts. */
export function automationFrameRate(): TimecodeRate {
  return timecodeRate(settingsStore.getState().timecode.rate);
}

/**
 * How a key drag snaps: always to frames; to beats as well (within the
 * zoom's magnet radius) while the timeline magnet is on.
 */
export function automationSnap(pixelsPerSecond: number): GraphSnap {
  const rate = automationFrameRate();
  const snap: GraphSnap = { fps: rate.num / rate.den };
  if (uiStore.getState().snapEnabled) {
    const editor = editorStore.getState();
    snap.beats = collectSnapTargets({ tracks: editor.tracks, clips: editor.clips, masterAudio: editor.masterAudio }).beats;
    snap.thresholdSec = snapThresholdForZoom(pixelsPerSecond);
  }
  return snap;
}

let sessionCount = 0;

/** A fresh coalesce key: every edit made under it within the window is one undo step. */
export function automationSession(prefix: string): string {
  sessionCount += 1;
  return `${prefix}:${sessionCount}`;
}
