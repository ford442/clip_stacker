/**
 * The graph editor's lanes, grouped by the clock their keys count on: the
 * output timeline (lane and master buses, finishing, titles), each clip's
 * own time, and each transition's progress. Lanes in one scope share a
 * time axis, so several parameters can be edited against each other.
 */

import type { Keyframe } from './curve';
import { automationKey, getAutomatableParam, type AutomatableParam } from './params';
import {
  automationLaneId,
  listAutomationLanes,
  ParamAccessError,
  readParamKeyframes,
  type AutomationOwners,
  type ParamTarget,
} from './paramAccess';
import type { GraphLane } from './graphEditorModel';
import { busLaneParams } from './busLaneParams';
import { getClipDuration } from '../timeline/clipTiming';

export interface GraphLaneInfo extends GraphLane {
  paramId: string;
  target: ParamTarget;
  label: string;
}

export interface GraphScope {
  /** `output`, `clip:<id>` or `transition:<afterClipIndex>`. */
  id: string;
  label: string;
  /** Length of the time axis (seconds, or 1 for a transition's progress). */
  duration: number;
  progress: boolean;
  lanes: GraphLaneInfo[];
}

/** A lane to show even before it has keys (the lane the editor was opened from). */
export interface LaneFocus {
  paramId: string;
  target: ParamTarget;
}

const KIND_LABEL = { video: 'Video', audio: 'Audio', text: 'Titles' } as const;

function laneLabel(owners: AutomationOwners, param: AutomatableParam, target: ParamTarget): string {
  const key = automationKey(param.id, target.effectId);
  switch (param.owner) {
    case 'track': {
      const track = owners.tracks.find((t) => t.id === target.trackId);
      const lane = track?.label ?? (track ? KIND_LABEL[track.kind] : 'Lane');
      const name = busLaneParams('bus', track?.audioFx, track?.duck).find((o) => o.key === key)?.label ?? param.label;
      return `${lane} · ${name}`;
    }
    case 'master':
      return `Master · ${busLaneParams('master', owners.masterBus?.fx).find((o) => o.key === key)?.label ?? param.label}`;
    case 'project':
      return `${param.group} · ${param.label}`;
    case 'text': {
      const overlay = owners.textOverlays.find((o) => o.id === target.overlayId);
      return `Title “${(overlay?.text ?? '').slice(0, 16)}” · ${param.label}`;
    }
    default:
      return param.label;
  }
}

function scopeOf(param: AutomatableParam, target: ParamTarget): string {
  if (param.clock === 'clip') return `clip:${target.clipId ?? ''}`;
  if (param.clock === 'progress') return `transition:${target.afterClipIndex ?? 0}`;
  return 'output';
}

/** Every keyed lane (plus `focus`), grouped into scopes; the output scope first. */
export function graphScopes(owners: AutomationOwners, outputDuration: number, focus?: LaneFocus | null): GraphScope[] {
  const refs = listAutomationLanes(owners).map((ref) => ({ ...ref }));
  if (focus && !refs.some((r) => automationLaneId(r.paramId, r.target) === automationLaneId(focus.paramId, focus.target))) {
    let keyframes: readonly Keyframe[] | undefined;
    try {
      keyframes = readParamKeyframes(owners, focus.paramId, focus.target);
    } catch (error) {
      if (!(error instanceof ParamAccessError)) throw error;
    }
    if (getAutomatableParam(focus.paramId)) refs.push({ paramId: focus.paramId, target: focus.target, keyframes: keyframes ?? [] });
  }
  const scopes = new Map<string, GraphScope>();
  for (const ref of refs) {
    const param = getAutomatableParam(ref.paramId);
    if (!param) continue;
    const id = scopeOf(param, ref.target);
    let scope = scopes.get(id);
    if (!scope) {
      scope = describeScope(owners, id, outputDuration);
      scopes.set(id, scope);
    }
    scope.lanes.push({
      id: automationLaneId(ref.paramId, ref.target),
      paramId: ref.paramId,
      target: ref.target,
      param,
      keyframes: ref.keyframes,
      label: laneLabel(owners, param, ref.target),
    });
  }
  for (const scope of scopes.values()) {
    const last = Math.max(0, ...scope.lanes.flatMap((l) => l.keyframes.map((k) => k.t)));
    if (!scope.progress) scope.duration = Math.max(scope.duration, last);
  }
  return [...scopes.values()].sort((a, b) => (a.id === 'output' ? -1 : b.id === 'output' ? 1 : a.label.localeCompare(b.label)));
}

function describeScope(owners: AutomationOwners, id: string, outputDuration: number): GraphScope {
  if (id.startsWith('clip:')) {
    const clip = owners.clips.find((c) => c.id === id.slice(5));
    return { id, label: `Clip “${clip?.title ?? '?'}”`, duration: clip ? getClipDuration(clip) : 1, progress: false, lanes: [] };
  }
  if (id.startsWith('transition:')) {
    return { id, label: `Transition before clip ${Number(id.slice(11)) + 1}`, duration: 1, progress: true, lanes: [] };
  }
  return { id, label: 'Output timeline', duration: Math.max(1, outputDuration), progress: false, lanes: [] };
}
