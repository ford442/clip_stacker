/**
 * The packed row layouts `src/wasm/mediaEngine.ts` uploads to the media
 * engine, mirrored from `native/media_engine/include/audio_mix.h` (strides,
 * flags, `MIX_FX_KIND`, `MIX_EASING_*`). Pure: no module, no heap. Change a
 * stride here and in the header together.
 */

import { appendPackedCurve, CURVE_KEY_STRIDE, type Keyframe } from '../automation/curve';
import {
  clipAudioEffectsActive,
  masterLimiterActive,
  MAX_EQ_BANDS,
  type AudioEqBandType,
  type ClipAudioEffects,
  type MasterLimiterSettings,
} from '../audio/audioEffects';
import { busEffectActive, type BusEffect, type LaneDuckSettings } from '../audio/audioBus';
import {
  clipAudioRestorationActive,
  type ClipAudioRestoration,
  type DeHumSettings,
  type DenoiseSettings,
  type DePlosiveSettings,
} from '../audio/audioRestoration';

export const MEDIA_ENGINE_CHANNELS = 2;
/** f64 fields per packed mix entry (`MIX_ENTRY_STRIDE` in audio_mix.h). */
export const MIX_ENTRY_STRIDE = 12;
/** i32 fields per source slice (`MIX_SLICE_STRIDE`). */
export const MIX_SLICE_STRIDE = 6;
/** f64 fields per packed keyframe (`MIX_KEY_STRIDE`): the curve model's packed key. */
export const MIX_KEY_STRIDE = CURVE_KEY_STRIDE;
/** Source frames uploaded beyond what a chunk reads (`MIX_SOURCE_MARGIN_FRAMES`). */
export const MIX_SOURCE_MARGIN_FRAMES = 64;
/** `MIX_FLAG_LINEAR_RESAMPLE`: phase-1 linear interpolation (debug / fallback). */
export const MIX_FLAG_LINEAR_RESAMPLE = 1;
/** `MIX_FLAG_EFFECTS`: entries are `MIX_ENTRY_FX_STRIDE` wide (fx session only). */
export const MIX_FLAG_EFFECTS = 2;
/** f64 fields per fx mix entry (`MIX_ENTRY_FX_STRIDE`): legacy twelve + first / count / state / bus. */
export const MIX_ENTRY_FX_STRIDE = 16;
/** f64 fields per packed effect block (`MIX_FX_STRIDE`). */
export const MIX_FX_STRIDE = 15;
/** i32 fields per lane bus (`MIX_BUS_STRIDE`): first effect row, row count, flags. */
export const MIX_BUS_STRIDE = 3;
/** Field offsets within a lane bus row (`MIX_BUS_FX_FIRST`, `MIX_BUS_FX_COUNT`, `MIX_BUS_FLAGS`). */
export const MIX_BUS = { fxFirst: 0, fxCount: 1, flags: 2 } as const;
/** `MIX_BUS_TAP` (a lane's flags field): write the lane's output tap (stem). */
export const MIX_BUS_TAP = 1;
/** `MIX_BUS_FLAG_METER`: run the BS.1770 meter (and gain-reduction readouts). */
export const MIX_BUS_FLAG_METER = 1;
/** `MIX_BUS_FLAG_TAP_DIRECT`: tap the direct (unrouted) input too, as the last tap. */
export const MIX_BUS_FLAG_TAP_DIRECT = 2;
/** Lane buses per graph (`MIX_BUS_MAX_LANES`); lanes past it mix direct. */
export const MIX_BUS_MAX_LANES = 32;
/** `MIX_METER_*`: the meter readout layout (then one gain reduction per lane). */
export const MIX_METER = {
  momentary: 0,
  shortTerm: 1,
  integrated: 2,
  range: 3,
  truePeak: 4,
  samplePeak: 5,
  masterGainReduction: 6,
  laneGainReduction: 7,
} as const;
/** f64 fields per automation row (`MIX_AUTO_STRIDE`): row, field, first key, key count, min, max. */
export const MIX_AUTO_STRIDE = 6;
/** Automation rows per graph (`MIX_AUTO_MAX_ROWS`). */
export const MIX_AUTO_MAX_ROWS = 256;
/** `MIX_FX_*` field offsets within a row. */
export const MIX_FX_FIELD = {
  kind: 0,
  enabled: 1,
  freq: 2,
  gainDb: 3,
  q: 4,
  thresholdDb: 5,
  ratio: 6,
  attack: 7,
  release: 8,
  kneeDb: 9,
  hold: 10,
  rangeDb: 11,
  key: 12,
  amount: 13,
  mode: 14,
} as const;
const F = MIX_FX_FIELD;
/** `MIX_FX_KIND` codes. */
const MIX_FX_KIND: Record<
  | AudioEqBandType
  | 'compressor'
  | 'limiter'
  | 'gate'
  | 'deesser'
  | 'ducker'
  | 'denoise'
  | 'dehum'
  | 'deplosive'
  | 'declick',
  number
> = {
  peaking: 1,
  lowShelf: 2,
  highShelf: 3,
  highPass: 4,
  compressor: 5,
  limiter: 6,
  lowPass: 7,
  gate: 8,
  deesser: 9,
  ducker: 10,
  denoise: 11,
  dehum: 12,
  deplosive: 13,
  declick: 14,
};
/** Ducker `MIX_FX_MODE` (`MIX_DUCK_KEY_*`). */
export const MIX_DUCK_KEY = { level: 0, voice: 1 } as const;
/** Frames per voice-probability reading (`MIX_VOICE_HOP_FRAMES`). */
export const MIX_VOICE_HOP_FRAMES = 480;

/** One zeroed, enabled row of `kind`; `fields` fills the rest by name. */
function fxRow(kind: keyof typeof MIX_FX_KIND, fields: Partial<Record<keyof typeof F, number>>): number[] {
  const row = new Array<number>(MIX_FX_STRIDE).fill(0);
  row[F.kind] = MIX_FX_KIND[kind];
  row[F.enabled] = 1;
  for (const [name, value] of Object.entries(fields)) row[F[name as keyof typeof F]] = value as number;
  return row;
}

/**
 * Append `keys` as packed rows (`MIX_KEY_STRIDE`, sorted like
 * `sampleKeyframes`: the curve model's own packing); returns the row count.
 */
export function packKeyframes(out: number[], keys: Keyframe[] | undefined): number {
  return appendPackedCurve(out, keys);
}

/**
 * Pack a clip's insert chain as `MIX_FX_STRIDE` rows: enabled EQ bands (at
 * most `MAX_EQ_BANDS`) then the compressor. Bypassed blocks are left out, so
 * an all-bypassed chain packs to nothing and mixes bit-exact.
 */
export function packAudioEffectRows(effects: ClipAudioEffects | undefined): number[] {
  const rows: number[] = [];
  if (!clipAudioEffectsActive(effects)) return rows;
  for (const band of (effects!.eq ?? []).filter((b) => b.enabled).slice(0, MAX_EQ_BANDS)) {
    rows.push(...fxRow(band.type, { freq: band.frequency, gainDb: band.gainDb, q: band.q }));
  }
  const c = effects!.compressor;
  if (c?.enabled) {
    rows.push(
      ...fxRow('compressor', {
        gainDb: c.makeupDb,
        thresholdDb: c.thresholdDb,
        ratio: c.ratio,
        attack: c.attack,
        release: c.release,
        kneeDb: c.kneeDb,
      }),
    );
  }
  return rows;
}

/** The bus limiter as one `MIX_FX_STRIDE` row (empty when off). */
export function packLimiterRow(limiter: MasterLimiterSettings | null | undefined): number[] {
  if (!masterLimiterActive(limiter)) return [];
  const l = limiter!;
  return fxRow('limiter', { thresholdDb: l.ceilingDb, attack: l.lookahead, release: l.release });
}

/** A true-peak limiter row at `ceilingDb` (the loudness target's final stage). */
export function packTruePeakLimiterRow(ceilingDb: number): number[] {
  return fxRow('limiter', { thresholdDb: ceilingDb, attack: 0.005, release: 0.1 });
}

/**
 * Where each packed bus row came from: `effectId` for a dynamics effect,
 * `effectId#band` for an EQ band (its index in `bands`), as the row's index
 * relative to the chain's first row. Automation finds its row here.
 */
export type BusRowMap = Map<string, number>;

export function busRowKey(effectId: string, band?: number): string {
  return band === undefined ? effectId : `${effectId}#${band}`;
}

/**
 * A bus chain as `MIX_FX_STRIDE` rows, in order: one row per enabled EQ band,
 * then one per dynamics effect. Bypassed effects (and bands) are left out.
 * `rowMap`, when given, records each row's source (`busRowKey`).
 */
export function packBusEffectRows(fx: BusEffect[] | undefined, rowMap?: BusRowMap): number[] {
  const rows: number[] = [];
  const note = (key: string) => rowMap?.set(key, rows.length / MIX_FX_STRIDE);
  for (const effect of fx ?? []) {
    if (!busEffectActive(effect)) continue;
    if (effect.kind !== 'eq') note(busRowKey(effect.id));
    switch (effect.kind) {
      case 'eq':
        effect.bands.forEach((band, i) => {
          if (!band.enabled) return;
          note(busRowKey(effect.id, i));
          rows.push(...fxRow(band.type, { freq: band.frequency, gainDb: band.gainDb, q: band.q }));
        });
        break;
      case 'compressor':
        rows.push(
          ...fxRow('compressor', {
            gainDb: effect.makeupDb,
            thresholdDb: effect.thresholdDb,
            ratio: effect.ratio,
            attack: effect.attack,
            release: effect.release,
            kneeDb: effect.kneeDb,
          }),
        );
        break;
      case 'gate':
        rows.push(
          ...fxRow('gate', {
            thresholdDb: effect.thresholdDb,
            rangeDb: effect.rangeDb,
            attack: effect.attack,
            hold: effect.hold,
            release: effect.release,
          }),
        );
        break;
      case 'deesser':
        rows.push(
          ...fxRow('deesser', {
            freq: effect.frequency,
            thresholdDb: effect.thresholdDb,
            ratio: effect.ratio,
            rangeDb: effect.rangeDb,
          }),
        );
        break;
      case 'limiter':
        rows.push(
          ...fxRow('limiter', { thresholdDb: effect.ceilingDb, attack: effect.lookahead, release: effect.release }),
        );
        break;
      case 'denoise':
        rows.push(...denoiseRow(effect));
        break;
      case 'dehum':
        rows.push(...dehumRow(effect));
        break;
      case 'deplosive':
        rows.push(...deplosiveRow(effect));
        break;
    }
  }
  return rows;
}

function denoiseRow(d: Omit<DenoiseSettings, 'enabled'>): number[] {
  return fxRow('denoise', { amount: d.amount, rangeDb: d.reductionDb });
}

function dehumRow(d: Omit<DeHumSettings, 'enabled'>): number[] {
  return fxRow('dehum', { freq: d.frequency, q: d.q, mode: d.harmonics });
}

function deplosiveRow(d: Omit<DePlosiveSettings, 'enabled'>): number[] {
  return fxRow('deplosive', {
    freq: d.frequency,
    thresholdDb: d.thresholdDb,
    ratio: d.ratio,
    rangeDb: d.rangeDb,
    attack: d.attack,
    release: d.release,
  });
}

/**
 * A clip's restoration chain as `MIX_FX_STRIDE` rows for
 * `restoration_session_create`, in processing order (de-click, de-hum,
 * de-plosive, denoise); bypassed blocks are left out.
 */
export function packRestorationRows(r: ClipAudioRestoration | undefined): number[] {
  const rows: number[] = [];
  if (!clipAudioRestorationActive(r)) return rows;
  if (r!.declick?.enabled) {
    rows.push(...fxRow('declick', { thresholdDb: r!.declick.thresholdDb, hold: r!.declick.longestMs / 1000 }));
  }
  if (r!.dehum?.enabled) rows.push(...dehumRow(r!.dehum));
  if (r!.deplosive?.enabled) rows.push(...deplosiveRow(r!.deplosive));
  if (r!.denoise?.enabled) rows.push(...denoiseRow(r!.denoise));
  return rows;
}

/** A sidechain duck keyed by lane bus `keyIndex` (must be packed before the ducked lane). */
export function packDuckRow(duck: LaneDuckSettings, keyIndex: number): number[] {
  return fxRow('ducker', {
    key: keyIndex,
    mode: MIX_DUCK_KEY[duck.keyMode ?? 'level'],
    rangeDb: duck.depthDb,
    thresholdDb: duck.thresholdDb,
    attack: duck.attack,
    hold: duck.hold,
    release: duck.release,
  });
}

/** A usable playback rate: finite and positive, else 1. */
export function sanitizedRate(rate: number | undefined): number {
  return Number.isFinite(rate) && (rate ?? 0) > 0 ? rate! : 1;
}
