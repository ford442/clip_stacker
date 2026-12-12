/**
 * Read and write a keyframe lane by registry id (`params.ts`), wherever it
 * is stored: `Clip.keyframes` / `Clip.automation`, `TextOverlay.keyframes`,
 * `Track.automation`, `MasterBusSettings.automation`,
 * `FinishingSettings.automation` or `ClipTransition.automation`. The
 * `setKeyframes` project op, the Inspector's keyframe toggles, the graph
 * editor and the bus automation lane all go through here, so a lane means
 * the same thing to each of them.
 *
 * Pure: a write returns the owners it changed, and the caller commits them
 * (one undo step). A target that does not hold the parameter throws
 * {@link ParamAccessError}.
 */

import type { AutomationMap, Keyframe } from './curve';
import {
  automationKey,
  busParamSpec,
  CLIP_AUTOMATION_PROPS,
  getAutomatableParam,
  normalizeParamKeyframes,
  parseAutomationKey,
  withAutomationLane,
  type AutomatableParam,
} from './params';
import type { Clip, ClipAnimatableProp, ClipAutomationProp } from '../types/clip';
import type { TextAnimatableProp, TextOverlay } from '../types/text';
import type { Track } from '../types/track';
import type { ClipTransition } from '../types/transition';
import type { BusEffect, MasterBusSettings } from '../audio/audioBus';
import type { FinishingSettings } from '../finishing/finishing';

/** Everything that can hold a lane. */
export interface AutomationOwners {
  clips: readonly Clip[];
  textOverlays: readonly TextOverlay[];
  tracks: readonly Track[];
  transitions: readonly ClipTransition[];
  masterBus: MasterBusSettings | undefined;
  finishing: FinishingSettings | null | undefined;
}

/** Which owner a lane belongs to (the fields its parameter's owner needs). */
export interface ParamTarget {
  /** `clip.*` */
  clipId?: string | undefined;
  /** `text.*` */
  overlayId?: string | undefined;
  /** `bus.*` */
  trackId?: string | undefined;
  /** `bus.*` / `master.*` (every effect but the duck). */
  effectId?: string | undefined;
  /** `transition.*`: the main-lane index of the incoming clip. */
  afterClipIndex?: number | undefined;
}

/** The owners a write replaced. */
export type AutomationOwnersEdit = Partial<{
  clips: Clip[];
  textOverlays: TextOverlay[];
  tracks: Track[];
  transitions: ClipTransition[];
  masterBus: MasterBusSettings;
  finishing: FinishingSettings;
}>;

export class ParamAccessError extends Error {
  override name = 'ParamAccessError';
}

function fail(message: string): never {
  throw new ParamAccessError(message);
}

function paramOf(paramId: string): AutomatableParam {
  return getAutomatableParam(paramId) ?? fail(`unknown parameter "${paramId}"`);
}

const CLIP_AUTOMATION = new Set<string>(CLIP_AUTOMATION_PROPS);

/** `clip.opacity` → `opacity`. */
function propOf(paramId: string): string {
  return paramId.slice(paramId.indexOf('.') + 1);
}

function clipOf(owners: AutomationOwners, target: ParamTarget): Clip {
  return owners.clips.find((c) => c.id === target.clipId) ?? fail(`no clip "${target.clipId ?? ''}"`);
}

function overlayOf(owners: AutomationOwners, target: ParamTarget): TextOverlay {
  return owners.textOverlays.find((o) => o.id === target.overlayId) ?? fail(`no title "${target.overlayId ?? ''}"`);
}

function transitionOf(owners: AutomationOwners, target: ParamTarget): ClipTransition {
  return (
    owners.transitions.find((t) => t.afterClipIndex === target.afterClipIndex) ??
    fail(`no transition into main-lane clip ${target.afterClipIndex ?? '?'}`)
  );
}

function trackOf(owners: AutomationOwners, target: ParamTarget): Track {
  const track = owners.tracks.find((t) => t.id === target.trackId) ?? fail(`no lane "${target.trackId ?? ''}"`);
  if (track.kind === 'text') fail('a titles lane has no audio bus');
  return track;
}

/** The effect a bus parameter addresses, checked against the parameter's kind. */
function busEffectOf(param: AutomatableParam, fx: readonly BusEffect[] | undefined, target: ParamTarget): BusEffect {
  const spec = busParamSpec(param.id) ?? fail(`"${param.id}" is not a bus parameter`);
  const effect = fx?.find((e) => e.id === target.effectId) ?? fail(`no effect "${target.effectId ?? ''}" on that bus`);
  if (effect.kind !== spec.kind) fail(`"${param.id}" is a ${spec.kind} parameter, but that effect is a ${effect.kind}`);
  if (spec.kind === 'eq' && effect.kind === 'eq' && (spec.band ?? 0) >= effect.bands.length) {
    fail(`that EQ has ${effect.bands.length} band(s), not band ${(spec.band ?? 0) + 1}`);
  }
  return effect;
}

/** The `AutomationMap` key of a bus lane (checked against its effect, or its duck). */
function busLaneKey(param: AutomatableParam, owners: AutomationOwners, target: ParamTarget): string {
  const spec = busParamSpec(param.id) ?? fail(`"${param.id}" is not a bus parameter`);
  if (param.owner === 'master') {
    const effect = busEffectOf(param, owners.masterBus?.fx, target);
    return automationKey(param.id, effect.id);
  }
  const track = trackOf(owners, target);
  if (spec.kind === 'duck') {
    if (!track.duck || track.duck === 'off') fail('that lane has no sidechain duck to automate');
    return param.id;
  }
  return automationKey(param.id, busEffectOf(param, track.audioFx, target).id);
}

/** The keys of one lane; undefined when it has none. */
export function readParamKeyframes(
  owners: AutomationOwners,
  paramId: string,
  target: ParamTarget = {},
): readonly Keyframe[] | undefined {
  const param = paramOf(paramId);
  const prop = propOf(paramId);
  switch (param.owner) {
    case 'clip': {
      const clip = clipOf(owners, target);
      return CLIP_AUTOMATION.has(prop)
        ? clip.automation?.[prop as ClipAutomationProp]
        : clip.keyframes?.[prop as ClipAnimatableProp];
    }
    case 'text':
      return overlayOf(owners, target).keyframes?.[prop as TextAnimatableProp];
    case 'transition':
      return transitionOf(owners, target).automation?.[paramId];
    case 'track':
      return trackOf(owners, target).automation?.[busLaneKey(param, owners, target)];
    case 'master':
      return owners.masterBus?.automation?.[busLaneKey(param, owners, target)];
    case 'project':
      return owners.finishing?.automation?.[paramId];
  }
}

function nonEmpty<T extends object>(value: T): T | undefined {
  return Object.keys(value).length > 0 ? value : undefined;
}

/**
 * Replace one lane (an empty list clears it). Keys are coerced by the
 * registry: sorted, values clamped to the parameter's range, a discrete
 * parameter's segments held. Returns the owners that changed.
 */
export function writeParamKeyframes(
  owners: AutomationOwners,
  paramId: string,
  target: ParamTarget,
  keyframes: readonly Keyframe[],
): AutomationOwnersEdit {
  const param = paramOf(paramId);
  const prop = propOf(paramId);
  const keys = keyframes.length > 0 ? (normalizeParamKeyframes(param, keyframes) ?? fail('no valid keyframes')) : [];
  switch (param.owner) {
    case 'clip': {
      const clip = clipOf(owners, target);
      const next: Clip = { ...clip };
      if (CLIP_AUTOMATION.has(prop)) {
        const lanes = { ...(clip.automation ?? {}) };
        if (keys.length > 0) lanes[prop as ClipAutomationProp] = keys;
        else delete lanes[prop as ClipAutomationProp];
        const automation = nonEmpty(lanes);
        if (automation) next.automation = automation;
        else delete next.automation;
      } else {
        const lanes = { ...(clip.keyframes ?? {}) };
        if (keys.length > 0) lanes[prop as ClipAnimatableProp] = keys;
        else delete lanes[prop as ClipAnimatableProp];
        next.keyframes = nonEmpty(lanes);
      }
      return { clips: owners.clips.map((c) => (c.id === clip.id ? next : c)) };
    }
    case 'text': {
      const overlay = overlayOf(owners, target);
      const lanes = { ...(overlay.keyframes ?? {}) };
      if (keys.length > 0) lanes[prop as TextAnimatableProp] = keys;
      else delete lanes[prop as TextAnimatableProp];
      const next: TextOverlay = { ...overlay, keyframes: nonEmpty(lanes) };
      return { textOverlays: owners.textOverlays.map((o) => (o.id === overlay.id ? next : o)) };
    }
    case 'transition': {
      const transition = transitionOf(owners, target);
      const next = withAutomation(transition, withAutomationLane(transition.automation, paramId, keys));
      return { transitions: owners.transitions.map((t) => (t === transition ? next : t)) };
    }
    case 'track': {
      const track = trackOf(owners, target);
      const key = busLaneKey(param, owners, target);
      const next = withAutomation(track, withAutomationLane(track.automation, key, keys));
      return { tracks: owners.tracks.map((t) => (t.id === track.id ? next : t)) };
    }
    case 'master': {
      const key = busLaneKey(param, owners, target);
      const bus = owners.masterBus ?? {};
      return { masterBus: withAutomation(bus, withAutomationLane(bus.automation, key, keys)) };
    }
    case 'project': {
      const finishing = owners.finishing ?? fail('no finishing settings to automate');
      return { finishing: withAutomation(finishing, withAutomationLane(finishing.automation, paramId, keys)) };
    }
  }
}

/** `owner` with its `automation` replaced, the field omitted when empty. */
function withAutomation<T extends { automation?: AutomationMap | undefined }>(owner: T, map: AutomationMap | undefined): T {
  const next = { ...owner };
  if (map) next.automation = map;
  else delete next.automation;
  return next;
}

/** One keyed lane, as the graph editor lists them. */
export interface AutomationLaneRef {
  paramId: string;
  target: ParamTarget;
  keyframes: readonly Keyframe[];
}

function mapLanes(map: AutomationMap | undefined, base: ParamTarget, out: AutomationLaneRef[]): void {
  if (!map) return;
  for (const [key, keyframes] of Object.entries(map)) {
    const { paramId, effectId } = parseAutomationKey(key);
    if (!getAutomatableParam(paramId) || keyframes.length === 0) continue;
    out.push({ paramId, target: effectId ? { ...base, effectId } : base, keyframes });
  }
}

/** Every keyed lane on every owner (unknown parameters skipped). */
export function listAutomationLanes(owners: AutomationOwners): AutomationLaneRef[] {
  const out: AutomationLaneRef[] = [];
  for (const clip of owners.clips) {
    for (const [prop, keyframes] of [...Object.entries(clip.keyframes ?? {}), ...Object.entries(clip.automation ?? {})]) {
      if (keyframes && keyframes.length > 0 && getAutomatableParam(`clip.${prop}`)) {
        out.push({ paramId: `clip.${prop}`, target: { clipId: clip.id }, keyframes });
      }
    }
  }
  for (const overlay of owners.textOverlays) {
    for (const [prop, keyframes] of Object.entries(overlay.keyframes ?? {})) {
      if (keyframes && keyframes.length > 0) out.push({ paramId: `text.${prop}`, target: { overlayId: overlay.id }, keyframes });
    }
  }
  for (const transition of owners.transitions) mapLanes(transition.automation, { afterClipIndex: transition.afterClipIndex }, out);
  for (const track of owners.tracks) mapLanes(track.automation, { trackId: track.id }, out);
  mapLanes(owners.masterBus?.automation, {}, out);
  mapLanes(owners.finishing?.automation, {}, out);
  return out;
}

/** Stable identity of a lane (React keys, selection). */
export function automationLaneId(paramId: string, target: ParamTarget): string {
  return [paramId, target.clipId, target.overlayId, target.trackId, target.effectId, target.afterClipIndex]
    .map((part) => (part === undefined ? '' : String(part)))
    .join('|');
}
