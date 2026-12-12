/**
 * Finishing automation: `FinishingSettings.automation` lanes
 * (`finishing.<pass>.<field>` registry ids, output seconds) sampled into the
 * settings a frame is drawn with. Both compositors (the preview worker's and
 * the main-realm one export uses) resolve per frame at the plan's output
 * time, so preview and export draw the same values. Temporal passes keep
 * their state: only uniforms change.
 */

import { sampleKeyframes } from '../automation/curve';
import { clampParamValue, finishingParamPath, getAutomatableParam } from '../automation/params';
import type { FinishingSettings } from './finishing';

/** The automated lanes that name a known finishing field, in key order. */
function activeLanes(settings: FinishingSettings) {
  const map = settings.automation;
  if (!map) return [];
  const lanes = [];
  for (const key of Object.keys(map).sort()) {
    const keys = map[key];
    const param = getAutomatableParam(key);
    const path = finishingParamPath(key);
    if (!keys || keys.length === 0 || !param || !path) continue;
    lanes.push({ keys, param, path });
  }
  return lanes;
}

/** Whether any finishing field is keyframed. */
export function finishingHasAutomation(settings: FinishingSettings | undefined): boolean {
  return !!settings && activeLanes(settings).length > 0;
}

/**
 * The automated values at output time `t`, in key order: what a frame's
 * content key adds when finishing is keyframed (the frame key drops
 * absolute time).
 */
export function finishingAutomationValues(settings: FinishingSettings | undefined, t: number): number[] {
  if (!settings) return [];
  return activeLanes(settings).map(({ keys, param }) => clampParamValue(param, sampleKeyframes(keys, t, param.default)));
}

/**
 * `settings` with every keyframed field set to its value at output time
 * `t`. Returns `settings` itself (same object) when nothing is keyframed,
 * so unautomated projects draw exactly as before; otherwise only the
 * objects on an automated path are copied.
 */
export function resolveFinishingAt(settings: FinishingSettings, t: number): FinishingSettings {
  const lanes = activeLanes(settings);
  if (lanes.length === 0) return settings;
  const out = { ...settings } as Record<string, unknown>;
  const copied = new Set<unknown>();
  for (const { keys, param, path } of lanes) {
    const pass = out[path.pass];
    if (!pass || typeof pass !== 'object') continue;
    const value = clampParamValue(param, sampleKeyframes(keys, t, param.default));
    let node: Record<string | number, unknown> = copied.has(pass) ? (pass as Record<string, unknown>) : cloneInto(out, path.pass, pass);
    copied.add(node);
    for (let i = 0; i < path.path.length - 1; i++) {
      const part = path.path[i]!;
      const child = node[part];
      if (!child || typeof child !== 'object') break;
      const next = copied.has(child) ? (child as Record<string | number, unknown>) : cloneInto(node, part, child);
      copied.add(next);
      node = next;
    }
    const last = path.path[path.path.length - 1]!;
    if (typeof node[last] === 'number') node[last] = value;
  }
  return out as FinishingSettings;
}

/** Replace `parent[key]` with a shallow copy of `child` (arrays stay arrays) and return it. */
function cloneInto(parent: Record<string | number, unknown>, key: string | number, child: unknown) {
  const copy = (Array.isArray(child) ? [...child] : { ...(child as object) }) as Record<string | number, unknown>;
  parent[key] = copy;
  return copy;
}

/** What a finishing parameter plays without keys: its field in `settings`, else the registry default. */
export function finishingStaticValue(settings: FinishingSettings, paramId: string): number {
  const path = finishingParamPath(paramId);
  let node: unknown = path ? (settings as Record<string, unknown>)[path.pass] : undefined;
  for (const part of path?.path ?? []) {
    node = node && typeof node === 'object' ? (node as Record<string | number, unknown>)[part] : undefined;
  }
  return typeof node === 'number' && Number.isFinite(node) ? node : (getAutomatableParam(paramId)?.default ?? 0);
}
