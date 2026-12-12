/**
 * The automatable parameters of one bus (a lane's or the master's) as its
 * chain stands: each effect's registry parameters (EQ bands it has, not all
 * eight), then the lane's sidechain duck. The timeline automation lane's
 * picker and the graph editor's labels read this.
 */

import { BUS_EFFECT_LABELS, laneDuckActive, type BusEffect, type LaneDuck } from '../audio/audioBus';
import { automationKey, busParamSpec, listAutomatableParams, type AutomatableParam } from './params';

export interface BusLaneParam {
  /** The lane's key in the bus's `AutomationMap`. */
  key: string;
  paramId: string;
  effectId?: string | undefined;
  param: AutomatableParam;
  /** "Compressor 2 · Threshold". */
  label: string;
  /** What the parameter plays without keys (the effect's own setting). */
  staticValue: number;
}

function fieldOf(source: object, field: string): number | undefined {
  const value = (source as Record<string, unknown>)[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function busLaneParams(scope: 'bus' | 'master', fx: readonly BusEffect[] | undefined, duck?: LaneDuck): BusLaneParam[] {
  const params = listAutomatableParams(scope === 'bus' ? 'track' : 'master');
  const out: BusLaneParam[] = [];
  (fx ?? []).forEach((effect, index) => {
    const name = `${BUS_EFFECT_LABELS[effect.kind]} ${index + 1}`;
    for (const param of params) {
      const spec = busParamSpec(param.id);
      if (!spec || spec.kind !== effect.kind) continue;
      let holder: object = effect;
      let label = `${name} · ${param.label}`;
      if (effect.kind === 'eq') {
        const band = effect.bands[spec.band ?? 0];
        if (!band) continue;
        if (spec.field === 'gainDb' && (band.type === 'highPass' || band.type === 'lowPass')) continue;
        holder = band;
        label = `${name} · band ${(spec.band ?? 0) + 1} ${param.label.toLowerCase()}`;
      }
      out.push({
        key: automationKey(param.id, effect.id),
        paramId: param.id,
        effectId: effect.id,
        param,
        label,
        staticValue: fieldOf(holder, spec.field) ?? param.default,
      });
    }
  });
  if (scope === 'bus' && laneDuckActive(duck)) {
    for (const param of params) {
      const spec = busParamSpec(param.id);
      if (spec?.kind !== 'duck') continue;
      out.push({
        key: automationKey(param.id),
        paramId: param.id,
        param,
        label: param.label,
        staticValue: fieldOf(duck, spec.field) ?? param.default,
      });
    }
  }
  return out;
}
