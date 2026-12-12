/**
 * Bus automation -> the media engine's packed automation rows.
 *
 * A lane's (or the master's) `AutomationMap` names parameters by registry id
 * plus effect id (`bus.eq.1.gainDb@<effectId>`); the engine wants the packed
 * effect row and `MIX_FX_*` field each curve drives
 * (`MIX_AUTO_*` in audio_mix.h), with the keys in one blob. Lanes whose
 * effect is gone, bypassed, or of another kind are skipped, as are ids the
 * registry does not know — automation never refuses a layout.
 */

import { appendPackedCurve, type AutomationMap } from '../automation/curve';
import { busParamSpec, getAutomatableParam, parseAutomationKey, type ParamOwner } from '../automation/params';
import {
  busRowKey,
  MIX_AUTO_MAX_ROWS,
  MIX_AUTO_STRIDE,
  MIX_FX_FIELD,
  MIX_KEY_STRIDE,
  type BusRowMap,
} from '../wasm/mediaEngineLayout';
import type { BusEffect } from './audioBus';

export interface BusAutomationSource {
  /** `bus` for a lane (`Track.automation`), `master` for `MasterBusSettings.automation`. */
  scope: 'bus' | 'master';
  map: AutomationMap | undefined;
  effects: BusEffect[] | undefined;
  /** Packed row of the chain's first effect. */
  firstRow: number;
  /** Row sources of the chain (`packBusEffectRows`' `rowMap`). */
  rowMap: BusRowMap;
  /** Packed row of the lane's resolved duck, if it has one. */
  duckRow?: number;
}

export interface BusAutomationPack {
  /** `MIX_AUTO_STRIDE` f64 per automated field. */
  rows: number[];
  /** `MIX_KEY_STRIDE` f64 per key, every curve's keys back to back. */
  keys: number[];
}

/** One packed automation row per automated field the graph has a stage for. */
export function packBusAutomation(sources: readonly BusAutomationSource[]): BusAutomationPack {
  const rows: number[] = [];
  const keys: number[] = [];
  for (const source of sources) {
    if (!source.map) continue;
    const owner: ParamOwner = source.scope === 'bus' ? 'track' : 'master';
    for (const key of Object.keys(source.map).sort()) {
      if (rows.length / MIX_AUTO_STRIDE >= MIX_AUTO_MAX_ROWS) return { rows, keys };
      const lane = source.map[key];
      if (!lane || lane.length === 0) continue;
      const { paramId, effectId } = parseAutomationKey(key);
      const param = getAutomatableParam(paramId);
      const spec = busParamSpec(paramId);
      if (!param || !spec || param.owner !== owner) continue;
      let row: number | undefined;
      if (spec.kind === 'duck') {
        row = source.duckRow;
      } else {
        const effect = source.effects?.find((e) => e.id === effectId);
        const local = effect?.kind === spec.kind ? source.rowMap.get(busRowKey(effect.id, spec.band)) : undefined;
        row = local === undefined ? undefined : source.firstRow + local;
      }
      if (row === undefined) continue;
      const first = keys.length / MIX_KEY_STRIDE;
      const count = appendPackedCurve(keys, lane);
      rows.push(row, MIX_FX_FIELD[spec.engineField], first, count, param.range[0], param.range[1]);
    }
  }
  return { rows, keys };
}
