/**
 * The automatable-parameter registry: one descriptor per parameter a curve
 * can drive — clip layout and audio lanes, title lanes, transition custom
 * slots, lane / master bus FX, sidechain ducks and finishing fields.
 *
 * Descriptors are kind-level (`bus.compressor.thresholdDb`, not "the
 * compressor on lane 2"); an instance is a descriptor plus the object that
 * holds the keyframes (`paramAccess.ts`). The data stays where it always
 * lived — `Clip.keyframes` / `Clip.automation`, `TextOverlay.keyframes` —
 * so old projects load unchanged; the new lanes (bus FX, ducks, finishing,
 * transitions) are `AutomationMap`s keyed by {@link automationKey}.
 *
 * The Inspector's keyframe toggles, the graph editor, the bus automation
 * lane and the `setKeyframes` project op all address parameters by `id`.
 */

import type { AutomationMap, Keyframe } from './curve';
import { readKeyframe } from './curve';
import { MAX_CLIP_VOLUME, MIN_CLIP_VOLUME } from '../audio/audioVolume';
import { COMPRESSOR_LIMITS, DEFAULT_COMPRESSOR, DEFAULT_EQ_BAND, EQ_LIMITS, LIMITER_LIMITS } from '../audio/audioEffects';
import { DEESSER_LIMITS, DEFAULT_LANE_DUCK, DUCK_LIMITS, GATE_LIMITS, MAX_BUS_EQ_BANDS } from '../audio/audioBus';
import {
  DEFAULT_DEHUM,
  DEFAULT_DENOISE,
  DEFAULT_DEPLOSIVE,
  DEHUM_LIMITS,
  DENOISE_LIMITS,
  DEPLOSIVE_LIMITS,
} from '../audio/audioRestoration';
import { DEFAULT_FINISHING } from '../finishing/finishing';
import { FINISHING_PASS_SPECS, type FieldSpec } from '../finishing/finishingPresetSpecs';
import { MAX_CLIP_PLAYBACK_RATE, MIN_CLIP_PLAYBACK_RATE } from '../timeline/playbackRate';
import { TRANSITION_CUSTOM_PARAM_IDS } from './transitionSlots';

export type ParamUnit = 'linear' | 'dB' | 'deg' | 'Hz' | 'normalized' | 'seconds';
export type ParamOwner = 'clip' | 'track' | 'master' | 'project' | 'transition' | 'text';
export type ParamRuntime = 'gpu' | 'engine' | 'cpu';
/**
 * What a key's `t` counts: clip-local seconds, output (timeline) seconds,
 * or a transition's progress 0 … 1.
 */
export type ParamClock = 'clip' | 'output' | 'progress';

export interface AutomatableParam {
  /** Stable id: `clip.opacity`, `bus.eq.0.gainDb`, `finishing.bloom.amount`. */
  id: string;
  label: string;
  unit: ParamUnit;
  /** Values are clamped here when sampled. */
  range: readonly [number, number];
  default: number;
  /** `discrete` lanes step (every segment holds); `continuous` ones interpolate. */
  interpolation: 'continuous' | 'discrete';
  owner: ParamOwner;
  /** Who evaluates the curve: the GPU passes, the media engine, or the CPU (layout, schedule). */
  runtime: ParamRuntime;
  clock: ParamClock;
  /** Display group (graph editor tree, pickers). */
  group: string;
}

type ParamInit = Omit<AutomatableParam, 'interpolation'> & Partial<Pick<AutomatableParam, 'interpolation'>>;

function param(init: ParamInit): AutomatableParam {
  return { interpolation: 'continuous', ...init };
}

const range = (r: { min: number; max: number }): readonly [number, number] => [r.min, r.max];

// ---------------------------------------------------------------------------
// Clips and titles

const clipParam = (
  prop: string,
  label: string,
  unit: ParamUnit,
  r: readonly [number, number],
  def: number,
  runtime: ParamRuntime = 'gpu',
  group = 'Layout',
): AutomatableParam =>
  param({ id: `clip.${prop}`, label, unit, range: r, default: def, owner: 'clip', runtime, clock: 'clip', group });

const CLIP_PARAMS: AutomatableParam[] = [
  clipParam('x', 'X', 'normalized', [-2, 3], 0),
  clipParam('y', 'Y', 'normalized', [-2, 3], 0),
  clipParam('width', 'Width', 'normalized', [0, 4], 0),
  clipParam('height', 'Height', 'normalized', [0, 4], 0),
  clipParam('opacity', 'Opacity', 'normalized', [0, 1], 1),
  clipParam('uvScaleX', 'Crop scale X', 'linear', [0.01, 10], 1),
  clipParam('uvScaleY', 'Crop scale Y', 'linear', [0.01, 10], 1),
  clipParam('uvOffsetX', 'Crop offset X', 'normalized', [-1, 1], 0),
  clipParam('uvOffsetY', 'Crop offset Y', 'normalized', [-1, 1], 0),
  clipParam('rotation', 'Rotation', 'deg', [-3600, 3600], 0, 'gpu', 'Transform'),
  clipParam('scaleX', 'Scale X', 'linear', [-10, 10], 1, 'gpu', 'Transform'),
  clipParam('scaleY', 'Scale Y', 'linear', [-10, 10], 1, 'gpu', 'Transform'),
  clipParam('anchorX', 'Anchor X', 'normalized', [0, 1], 0.5, 'gpu', 'Transform'),
  clipParam('anchorY', 'Anchor Y', 'normalized', [0, 1], 0.5, 'gpu', 'Transform'),
  clipParam('volume', 'Volume', 'linear', [MIN_CLIP_VOLUME, MAX_CLIP_VOLUME], 1, 'engine', 'Audio'),
  clipParam('pan', 'Pan', 'linear', [-1, 1], 0, 'engine', 'Audio'),
  clipParam('playbackRate', 'Speed', 'linear', [MIN_CLIP_PLAYBACK_RATE, MAX_CLIP_PLAYBACK_RATE], 1, 'cpu', 'Speed'),
];

/** `Clip.automation` lanes; every other clip parameter is a `Clip.keyframes` lane. */
export const CLIP_AUTOMATION_PROPS = ['volume', 'pan', 'playbackRate'] as const;

const textParam = (prop: string, label: string, def: number): AutomatableParam =>
  param({
    id: `text.${prop}`,
    label,
    unit: 'normalized',
    range: prop === 'opacity' ? [0, 1] : [-1, 2],
    default: def,
    owner: 'text',
    runtime: 'cpu',
    clock: 'output',
    group: 'Title',
  });

const TEXT_PARAMS: AutomatableParam[] = [textParam('x', 'X', 0.1), textParam('y', 'Y', 0.1), textParam('opacity', 'Opacity', 1)];

const TRANSITION_PARAMS: AutomatableParam[] = TRANSITION_CUSTOM_PARAM_IDS.map((id, i) =>
  param({
    id,
    label: `Parameter ${i + 1}`,
    unit: 'linear',
    range: [-1000, 1000],
    default: 0,
    owner: 'transition',
    runtime: 'gpu',
    clock: 'progress',
    group: 'Transition',
  }),
);

// ---------------------------------------------------------------------------
// Buses (lane and master) and ducks

/** The engine row field a bus parameter drives (`MIX_FX_*` name in `mediaEngineLayout.ts`). */
export type BusEngineField =
  | 'freq'
  | 'gainDb'
  | 'q'
  | 'thresholdDb'
  | 'ratio'
  | 'attack'
  | 'release'
  | 'kneeDb'
  | 'hold'
  | 'rangeDb'
  | 'amount';

export interface BusParamSpec {
  /** Effect kind, or `duck` for the lane's sidechain duck. */
  kind: 'eq' | 'compressor' | 'gate' | 'deesser' | 'limiter' | 'denoise' | 'dehum' | 'deplosive' | 'duck';
  /** EQ band index (eq only). */
  band?: number;
  /** The `BusEffect` / `LaneDuckSettings` field. */
  field: string;
  engineField: BusEngineField;
}

const BUS_SPECS = new Map<string, BusParamSpec>();

function busParams(scope: 'bus' | 'master'): AutomatableParam[] {
  const owner: ParamOwner = scope === 'bus' ? 'track' : 'master';
  const out: AutomatableParam[] = [];
  const add = (
    spec: BusParamSpec,
    label: string,
    unit: ParamUnit,
    r: readonly [number, number],
    def: number,
    group: string,
  ) => {
    const tail = spec.band === undefined ? `${spec.kind}.${spec.field}` : `${spec.kind}.${spec.band}.${spec.field}`;
    const id = `${scope}.${tail}`;
    BUS_SPECS.set(id, spec);
    out.push(param({ id, label, unit, range: r, default: def, owner, runtime: 'engine', clock: 'output', group }));
  };
  for (let band = 0; band < MAX_BUS_EQ_BANDS; band++) {
    const group = `EQ band ${band + 1}`;
    add({ kind: 'eq', band, field: 'frequency', engineField: 'freq' }, 'Frequency', 'Hz', range(EQ_LIMITS.frequency), DEFAULT_EQ_BAND.frequency, group);
    add({ kind: 'eq', band, field: 'gainDb', engineField: 'gainDb' }, 'Gain', 'dB', range(EQ_LIMITS.gainDb), 0, group);
    add({ kind: 'eq', band, field: 'q', engineField: 'q' }, 'Q', 'linear', range(EQ_LIMITS.q), DEFAULT_EQ_BAND.q, group);
  }
  const c = COMPRESSOR_LIMITS;
  add({ kind: 'compressor', field: 'thresholdDb', engineField: 'thresholdDb' }, 'Threshold', 'dB', range(c.thresholdDb), DEFAULT_COMPRESSOR.thresholdDb, 'Compressor');
  add({ kind: 'compressor', field: 'ratio', engineField: 'ratio' }, 'Ratio', 'linear', range(c.ratio), DEFAULT_COMPRESSOR.ratio, 'Compressor');
  add({ kind: 'compressor', field: 'attack', engineField: 'attack' }, 'Attack', 'seconds', range(c.attack), DEFAULT_COMPRESSOR.attack, 'Compressor');
  add({ kind: 'compressor', field: 'release', engineField: 'release' }, 'Release', 'seconds', range(c.release), DEFAULT_COMPRESSOR.release, 'Compressor');
  add({ kind: 'compressor', field: 'kneeDb', engineField: 'kneeDb' }, 'Knee', 'dB', range(c.kneeDb), DEFAULT_COMPRESSOR.kneeDb, 'Compressor');
  add({ kind: 'compressor', field: 'makeupDb', engineField: 'gainDb' }, 'Make-up', 'dB', range(c.makeupDb), 0, 'Compressor');
  const g = GATE_LIMITS;
  add({ kind: 'gate', field: 'thresholdDb', engineField: 'thresholdDb' }, 'Threshold', 'dB', range(g.thresholdDb), -50, 'Gate');
  add({ kind: 'gate', field: 'rangeDb', engineField: 'rangeDb' }, 'Range', 'dB', range(g.rangeDb), 40, 'Gate');
  add({ kind: 'gate', field: 'attack', engineField: 'attack' }, 'Attack', 'seconds', range(g.attack), 0.001, 'Gate');
  add({ kind: 'gate', field: 'hold', engineField: 'hold' }, 'Hold', 'seconds', range(g.hold), 0.05, 'Gate');
  add({ kind: 'gate', field: 'release', engineField: 'release' }, 'Release', 'seconds', range(g.release), 0.1, 'Gate');
  const d = DEESSER_LIMITS;
  add({ kind: 'deesser', field: 'frequency', engineField: 'freq' }, 'Frequency', 'Hz', range(d.frequency), 6000, 'De-esser');
  add({ kind: 'deesser', field: 'thresholdDb', engineField: 'thresholdDb' }, 'Threshold', 'dB', range(d.thresholdDb), -30, 'De-esser');
  add({ kind: 'deesser', field: 'ratio', engineField: 'ratio' }, 'Ratio', 'linear', range(d.ratio), 4, 'De-esser');
  add({ kind: 'deesser', field: 'rangeDb', engineField: 'rangeDb' }, 'Range', 'dB', range(d.rangeDb), 6, 'De-esser');
  // The look-ahead is structure (it sets the graph's latency): not automatable.
  add({ kind: 'limiter', field: 'ceilingDb', engineField: 'thresholdDb' }, 'Ceiling', 'dB', range(LIMITER_LIMITS.ceilingDb), -1, 'Limiter');
  add({ kind: 'limiter', field: 'release', engineField: 'release' }, 'Release', 'seconds', range(LIMITER_LIMITS.release), 0.1, 'Limiter');
  // Restoration: the harmonic count is structure (the notch cascade's length).
  const n = DENOISE_LIMITS;
  add({ kind: 'denoise', field: 'amount', engineField: 'amount' }, 'Amount', 'normalized', range(n.amount), DEFAULT_DENOISE.amount, 'Noise reduction');
  add({ kind: 'denoise', field: 'reductionDb', engineField: 'rangeDb' }, 'Reduction limit', 'dB', range(n.reductionDb), DEFAULT_DENOISE.reductionDb, 'Noise reduction');
  const h = DEHUM_LIMITS;
  add({ kind: 'dehum', field: 'frequency', engineField: 'freq' }, 'Mains', 'Hz', range(h.frequency), DEFAULT_DEHUM.frequency, 'De-hum');
  add({ kind: 'dehum', field: 'q', engineField: 'q' }, 'Q', 'linear', range(h.q), DEFAULT_DEHUM.q, 'De-hum');
  const p = DEPLOSIVE_LIMITS;
  const pd = DEFAULT_DEPLOSIVE;
  add({ kind: 'deplosive', field: 'frequency', engineField: 'freq' }, 'Frequency', 'Hz', range(p.frequency), pd.frequency, 'De-plosive');
  add({ kind: 'deplosive', field: 'thresholdDb', engineField: 'thresholdDb' }, 'Threshold', 'dB', range(p.thresholdDb), pd.thresholdDb, 'De-plosive');
  add({ kind: 'deplosive', field: 'ratio', engineField: 'ratio' }, 'Ratio', 'linear', range(p.ratio), pd.ratio, 'De-plosive');
  add({ kind: 'deplosive', field: 'rangeDb', engineField: 'rangeDb' }, 'Range', 'dB', range(p.rangeDb), pd.rangeDb, 'De-plosive');
  add({ kind: 'deplosive', field: 'attack', engineField: 'attack' }, 'Attack', 'seconds', range(p.attack), pd.attack, 'De-plosive');
  add({ kind: 'deplosive', field: 'release', engineField: 'release' }, 'Release', 'seconds', range(p.release), pd.release, 'De-plosive');
  if (scope === 'bus') {
    const k = DUCK_LIMITS;
    const def = DEFAULT_LANE_DUCK;
    add({ kind: 'duck', field: 'depthDb', engineField: 'rangeDb' }, 'Duck depth', 'dB', range(k.depthDb), def.depthDb, 'Duck');
    add({ kind: 'duck', field: 'thresholdDb', engineField: 'thresholdDb' }, 'Duck threshold', 'dB', range(k.thresholdDb), def.thresholdDb, 'Duck');
    add({ kind: 'duck', field: 'attack', engineField: 'attack' }, 'Duck attack', 'seconds', range(k.attack), def.attack, 'Duck');
    add({ kind: 'duck', field: 'hold', engineField: 'hold' }, 'Duck hold', 'seconds', range(k.hold), def.hold, 'Duck');
    add({ kind: 'duck', field: 'release', engineField: 'release' }, 'Duck release', 'seconds', range(k.release), def.release, 'Duck');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Finishing (generated from the preset field specs, so a new numeric field is automatable)

/** Where a finishing parameter lives in `FinishingSettings`: pass, then the path inside it. */
export interface FinishingParamPath {
  pass: string;
  path: readonly (string | number)[];
}

const FINISHING_PATHS = new Map<string, FinishingParamPath>();
const RGB = ['r', 'g', 'b'] as const;
/** Fields that are not parameters: `lut.amount` is a load-time alias of `intensity`. */
const FINISHING_SKIP = new Set(['lut.amount']);

function unitFor(description: string, min: number, max: number): ParamUnit {
  if (/degree/i.test(description)) return 'deg';
  if (/\bEV\b/.test(description)) return 'linear';
  if (min >= 0 && max <= 1) return 'normalized';
  return 'linear';
}

function finishingLabel(path: readonly (string | number)[]): string {
  return path
    .map((part) => (typeof part === 'number' ? RGB[part]!.toUpperCase() : part.replace(/([A-Z])/g, ' $1').toLowerCase()))
    .join(' ')
    .replace(/^./, (c) => c.toUpperCase());
}

/** The default value at `path` of a pass (`DEFAULT_FINISHING`), when it is a number. */
function defaultAt(pass: string, path: readonly (string | number)[]): number | undefined {
  let node: unknown = (DEFAULT_FINISHING as Record<string, unknown>)[pass];
  for (const part of path) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string | number, unknown>)[part];
  }
  return typeof node === 'number' && Number.isFinite(node) ? node : undefined;
}

function finishingParams(): AutomatableParam[] {
  const out: AutomatableParam[] = [];
  const visit = (pass: string, group: string, spec: FieldSpec, path: (string | number)[]) => {
    if (spec.type === 'object') {
      for (const [name, child] of Object.entries(spec.fields)) visit(pass, group, child, [...path, name]);
      return;
    }
    if (spec.type !== 'number' && spec.type !== 'rgb') return;
    const dotted = [pass, ...path].join('.');
    if (FINISHING_SKIP.has(dotted)) return;
    const channels = spec.type === 'rgb' ? [0, 1, 2] : [null];
    for (const channel of channels) {
      const full = channel === null ? path : [...path, channel];
      const id = `finishing.${pass}.${full.map((p) => (typeof p === 'number' ? RGB[p] : p)).join('.')}`;
      FINISHING_PATHS.set(id, { pass, path: full });
      const def = defaultAt(pass, full) ?? (spec.type === 'rgb' ? (spec.min < 0 ? 0 : 1) : spec.min);
      out.push(
        param({
          id,
          label: finishingLabel(full),
          unit: unitFor(spec.description, spec.min, spec.max),
          range: [spec.min, spec.max],
          default: Math.min(spec.max, Math.max(spec.min, def)),
          owner: 'project',
          runtime: 'gpu',
          clock: 'output',
          group: group,
        }),
      );
    }
  };
  for (const [pass, spec] of Object.entries(FINISHING_PASS_SPECS)) {
    if (spec.type !== 'object') continue;
    const group = spec.description.split(/ [—(]/)[0]!.replace(/\.$/, '');
    for (const [name, child] of Object.entries(spec.fields)) visit(pass, group, child, [name]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The registry

/** Every automatable parameter, in display order. */
export const AUTOMATABLE_PARAMS: readonly AutomatableParam[] = [
  ...CLIP_PARAMS,
  ...TEXT_PARAMS,
  ...TRANSITION_PARAMS,
  ...busParams('bus'),
  ...busParams('master'),
  ...finishingParams(),
];

const BY_ID = new Map(AUTOMATABLE_PARAMS.map((p) => [p.id, p]));

export function getAutomatableParam(id: string): AutomatableParam | undefined {
  return BY_ID.get(id);
}

export function listAutomatableParams(owner?: ParamOwner): AutomatableParam[] {
  return owner ? AUTOMATABLE_PARAMS.filter((p) => p.owner === owner) : [...AUTOMATABLE_PARAMS];
}

/** The bus field a `bus.*` / `master.*` parameter drives. */
export function busParamSpec(id: string): BusParamSpec | undefined {
  return BUS_SPECS.get(id);
}

/** Where a `finishing.*` parameter lives in `FinishingSettings`. */
export function finishingParamPath(id: string): FinishingParamPath | undefined {
  return FINISHING_PATHS.get(id);
}

export function clampParamValue(p: AutomatableParam, value: number): number {
  if (!Number.isFinite(value)) return p.default;
  return Math.min(p.range[1], Math.max(p.range[0], value));
}

/** `value` as 0 … 1 of the parameter's range (the graph editor's normalized view). */
export function normalizeParamValue(p: AutomatableParam, value: number): number {
  const span = p.range[1] - p.range[0];
  return span > 0 ? (value - p.range[0]) / span : 0;
}

export function denormalizeParamValue(p: AutomatableParam, unit: number): number {
  return p.range[0] + unit * (p.range[1] - p.range[0]);
}

/** Human-readable value with its unit (graph editor readout, lane tooltips). */
export function formatParamValue(p: AutomatableParam, value: number): string {
  switch (p.unit) {
    case 'dB':
      return `${value.toFixed(1)} dB`;
    case 'Hz':
      return value >= 1000 ? `${(value / 1000).toFixed(2)} kHz` : `${value.toFixed(0)} Hz`;
    case 'deg':
      return `${value.toFixed(1)}°`;
    case 'seconds':
      return value < 1 ? `${(value * 1000).toFixed(1)} ms` : `${value.toFixed(2)} s`;
    case 'normalized':
      return value.toFixed(3);
    case 'linear':
      return value.toFixed(2);
  }
}

// ---------------------------------------------------------------------------
// Automation maps

/**
 * Key of one lane in an `AutomationMap`: the parameter id, plus the bus
 * effect it belongs to (`bus.compressor.thresholdDb@<effectId>`) — a chain
 * may hold two compressors.
 */
export function automationKey(paramId: string, effectId?: string): string {
  return effectId ? `${paramId}@${effectId}` : paramId;
}

export function parseAutomationKey(key: string): { paramId: string; effectId?: string } {
  const at = key.indexOf('@');
  return at < 0 ? { paramId: key } : { paramId: key.slice(0, at), effectId: key.slice(at + 1) };
}

/** Sorted keys, clamped values; at least one key. Null when nothing valid is left. */
export function normalizeParamKeyframes(p: AutomatableParam, raw: unknown): Keyframe[] | null {
  if (!Array.isArray(raw)) return null;
  const keys: Keyframe[] = [];
  for (const entry of raw) {
    const key = readKeyframe(entry);
    if (!key) continue;
    key.value = clampParamValue(p, key.value);
    if (p.interpolation === 'discrete') {
      key.interp = 'hold';
      delete key.easing;
    }
    keys.push(key);
  }
  if (keys.length === 0) return null;
  return keys.sort((a, b) => a.t - b.t);
}

/** `map` with one lane replaced (an empty list removes it); undefined when nothing is left. */
export function withAutomationLane(
  map: AutomationMap | undefined,
  key: string,
  keyframes: readonly Keyframe[],
): AutomationMap | undefined {
  const next: AutomationMap = { ...(map ?? {}) };
  if (keyframes.length > 0) next[key] = [...keyframes].sort((a, b) => a.t - b.t);
  else delete next[key];
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Whether any lane in `map` has keys. */
export function automationMapActive(map: AutomationMap | undefined): boolean {
  return !!map && Object.values(map).some((keys) => keys.length > 0);
}
