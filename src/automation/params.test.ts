import { describe, expect, it } from 'vitest';
import {
  AUTOMATABLE_PARAMS,
  automationKey,
  automationMapActive,
  busParamSpec,
  clampParamValue,
  denormalizeParamValue,
  finishingParamPath,
  formatParamValue,
  getAutomatableParam,
  listAutomatableParams,
  normalizeParamKeyframes,
  normalizeParamValue,
  parseAutomationKey,
  withAutomationLane,
  type AutomatableParam,
} from './params';
import { TRANSITION_CUSTOM_PARAM_IDS } from './transitionSlots';
import { KEYFRAME_PROPS } from '../actions/projectOps/spec';
import { MIX_FX_FIELD } from '../wasm/mediaEngineLayout';
import { FINISHING_PASS_SPECS } from '../finishing/finishingPresetSpecs';
import { DEFAULT_FINISHING } from '../finishing/finishing';

const param = (id: string): AutomatableParam => {
  const p = getAutomatableParam(id);
  expect(p, id).toBeDefined();
  return p!;
};

describe('automation/params: the registry', () => {
  it('has one descriptor per id, each with its default inside its range', () => {
    const ids = AUTOMATABLE_PARAMS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of AUTOMATABLE_PARAMS) {
      expect(p.range[0], p.id).toBeLessThanOrEqual(p.range[1]);
      expect(p.default, p.id).toBeGreaterThanOrEqual(p.range[0]);
      expect(p.default, p.id).toBeLessThanOrEqual(p.range[1]);
      expect(p.label.length, p.id).toBeGreaterThan(0);
      expect(p.id.includes('@'), p.id).toBe(false);
    }
  });

  it('keys each owner on its own clock', () => {
    for (const p of AUTOMATABLE_PARAMS) {
      const clock = { clip: 'clip', text: 'output', transition: 'progress', track: 'output', master: 'output', project: 'output' }[p.owner];
      expect(p.clock, p.id).toBe(clock);
    }
  });

  it('registers every existing clip lane, so every Inspector keyframe toggle has a descriptor', () => {
    for (const prop of KEYFRAME_PROPS) expect(param(`clip.${prop}`).owner).toBe('clip');
    for (const prop of ['x', 'y', 'opacity']) expect(param(`text.${prop}`).owner).toBe('text');
    expect(param('clip.volume').runtime).toBe('engine');
    expect(param('clip.opacity').runtime).toBe('gpu');
  });

  it('maps every bus parameter onto an engine row field', () => {
    const bus = [...listAutomatableParams('track'), ...listAutomatableParams('master')];
    expect(bus.length).toBeGreaterThan(40);
    for (const p of bus) {
      const spec = busParamSpec(p.id);
      expect(spec, p.id).toBeDefined();
      expect(MIX_FX_FIELD[spec!.engineField], p.id).toBeTypeOf('number');
      expect(p.runtime).toBe('engine');
    }
    expect(busParamSpec('bus.eq.3.gainDb')).toEqual({ kind: 'eq', band: 3, field: 'gainDb', engineField: 'gainDb' });
    expect(busParamSpec('master.compressor.makeupDb')?.engineField).toBe('gainDb');
    expect(busParamSpec('bus.duck.depthDb')?.engineField).toBe('rangeDb');
    // The duck is a lane's; the master has none. The limiter look-ahead sets latency: not a parameter.
    expect(getAutomatableParam('master.duck.depthDb')).toBeUndefined();
    expect(getAutomatableParam('bus.limiter.lookahead')).toBeUndefined();
  });

  it('generates a parameter for every numeric finishing field, defaulting to DEFAULT_FINISHING', () => {
    let fields = 0;
    const visit = (pass: string, spec: (typeof FINISHING_PASS_SPECS)[keyof typeof FINISHING_PASS_SPECS], path: string[]) => {
      if (spec.type === 'object') {
        for (const [name, child] of Object.entries(spec.fields)) visit(pass, child, [...path, name]);
      } else if (spec.type === 'number' && `${pass}.${path.join('.')}` !== 'lut.amount') {
        fields++;
        const p = param(`finishing.${pass}.${path.join('.')}`);
        expect(p.owner).toBe('project');
        expect(finishingParamPath(p.id)).toEqual({ pass, path });
      }
    };
    for (const [pass, spec] of Object.entries(FINISHING_PASS_SPECS)) visit(pass, spec, []);
    expect(fields).toBeGreaterThan(30);
    expect(param('finishing.bloom.amount').default).toBe(DEFAULT_FINISHING.bloom?.amount ?? param('finishing.bloom.amount').range[0]);
    expect(finishingParamPath('finishing.primaryColor.lift.r')).toEqual({ pass: 'primaryColor', path: ['lift', 0] });
    expect(getAutomatableParam('finishing.lut.amount')).toBeUndefined();
  });

  it('names the transition slots by their uniform', () => {
    expect(TRANSITION_CUSTOM_PARAM_IDS).toEqual(['transition.custom0', 'transition.custom1', 'transition.custom2', 'transition.custom3']);
    expect(param('transition.custom2').clock).toBe('progress');
  });
});

describe('automation/params: values', () => {
  const gain = getAutomatableParam('bus.eq.0.gainDb')!;

  it('clamps, normalizes and formats in the parameter\'s unit', () => {
    expect(clampParamValue(gain, 1e9)).toBe(gain.range[1]);
    expect(clampParamValue(gain, Number.NaN)).toBe(gain.default);
    expect(normalizeParamValue(gain, gain.range[0])).toBe(0);
    expect(denormalizeParamValue(gain, normalizeParamValue(gain, 3.5))).toBeCloseTo(3.5);
    expect(formatParamValue(gain, -3)).toBe('-3.0 dB');
    expect(formatParamValue(param('bus.eq.0.frequency'), 2500)).toBe('2.50 kHz');
    expect(formatParamValue(param('bus.eq.0.frequency'), 250)).toBe('250 Hz');
    expect(formatParamValue(param('clip.rotation'), 12.34)).toBe('12.3°');
    expect(formatParamValue(param('bus.compressor.attack'), 0.0125)).toBe('12.5 ms');
    expect(formatParamValue(param('bus.compressor.release'), 1.5)).toBe('1.50 s');
    expect(formatParamValue(param('clip.opacity'), 0.5)).toBe('0.500');
    expect(formatParamValue(param('clip.volume'), 1)).toBe('1.00');
  });

  it('coerces keyframes: sorted, clamped, invalid entries dropped, shape kept', () => {
    const keys = normalizeParamKeyframes(gain, [
      { t: 2, value: 1e3, interp: 'bezier', outT: 0.1, outV: 2 },
      { t: 'x', value: 1 },
      { t: 0, value: -1 },
    ]);
    expect(keys).toEqual([
      { t: 0, value: -1 },
      { t: 2, value: gain.range[1], interp: 'bezier', outT: 0.1, outV: 2 },
    ]);
    expect(normalizeParamKeyframes(gain, [])).toBeNull();
    expect(normalizeParamKeyframes(gain, 'nope')).toBeNull();
  });

  it('holds every segment of a discrete parameter', () => {
    const discrete: AutomatableParam = { ...gain, interpolation: 'discrete' };
    const keys = normalizeParamKeyframes(discrete, [{ t: 0, value: 0, easing: { type: 'bezier' } }]);
    expect(keys).toEqual([{ t: 0, value: 0, interp: 'hold' }]);
  });
});

describe('automation/params: maps', () => {
  it('keys a lane by parameter and effect', () => {
    expect(automationKey('bus.compressor.ratio', 'fx1')).toBe('bus.compressor.ratio@fx1');
    expect(automationKey('finishing.bloom.amount')).toBe('finishing.bloom.amount');
    expect(parseAutomationKey('bus.compressor.ratio@fx1')).toEqual({ paramId: 'bus.compressor.ratio', effectId: 'fx1' });
    expect(parseAutomationKey('finishing.bloom.amount')).toEqual({ paramId: 'finishing.bloom.amount' });
  });

  it('replaces one lane at a time, and empties to undefined', () => {
    const one = withAutomationLane(undefined, 'a', [{ t: 2, value: 1 }, { t: 1, value: 0 }]);
    expect(one).toEqual({ a: [{ t: 1, value: 0 }, { t: 2, value: 1 }] });
    expect(automationMapActive(one)).toBe(true);
    expect(withAutomationLane(one, 'a', [])).toBeUndefined();
    expect(automationMapActive(undefined)).toBe(false);
  });
});
