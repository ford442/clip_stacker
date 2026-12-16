import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DECLICK,
  DEFAULT_DEHUM,
  DEFAULT_DENOISE,
  DEFAULT_DEPLOSIVE,
  clipAudioRestorationActive,
  normalizeClipAudioRestoration,
  restorationSignature,
  withRestorationBlock,
} from './audioRestoration';
import { createBusEffect, normalizeBusEffects, normalizeLaneDuck } from './audioBus';
import { MIX_DUCK_KEY, MIX_FX_FIELD as F, MIX_FX_STRIDE, packBusEffectRows, packDuckRow, packRestorationRows } from '../wasm/mediaEngineLayout';

describe('clip restoration model', () => {
  it('coerces saved chains: clamps fields, drops junk, keeps bypassed blocks', () => {
    expect(normalizeClipAudioRestoration(null)).toBeUndefined();
    expect(normalizeClipAudioRestoration({ nonsense: 1 })).toBeUndefined();
    const chain = normalizeClipAudioRestoration({
      declick: { thresholdDb: 1, longestMs: 99 },
      dehum: { enabled: false, frequency: 120, q: 'x', harmonics: 7.6 },
      deplosive: { frequency: 10, ratio: 50 },
      denoise: { amount: 2, reductionDb: -5 },
    });
    expect(chain).toEqual({
      declick: { enabled: true, thresholdDb: 6, longestMs: 4 },
      dehum: { enabled: false, frequency: 70, q: DEFAULT_DEHUM.q, harmonics: 8 },
      deplosive: { ...DEFAULT_DEPLOSIVE, frequency: 40, ratio: 20 },
      denoise: { enabled: true, amount: 1, reductionDb: 0 },
    });
  });

  it('is active, and has a signature, only while a block is enabled', () => {
    const off = { dehum: { ...DEFAULT_DEHUM, enabled: false } };
    expect(clipAudioRestorationActive(undefined)).toBe(false);
    expect(clipAudioRestorationActive(off)).toBe(false);
    expect(restorationSignature(off)).toBe('');
    const on = withRestorationBlock(off, 'denoise', true)!;
    expect(clipAudioRestorationActive(on)).toBe(true);
    // A bypassed block's settings do not change the key; the active ones do.
    expect(restorationSignature({ ...on, dehum: { ...DEFAULT_DEHUM, enabled: false, q: 80 } })).toBe(restorationSignature(on));
    expect(restorationSignature({ ...on, denoise: { ...DEFAULT_DENOISE, amount: 0.5 } })).not.toBe(restorationSignature(on));
    expect(restorationSignature(on)).toBe('denoise(amount=1,reductionDb=30)');
  });

  it('switches blocks on at their defaults and keeps settings when bypassed', () => {
    const a = withRestorationBlock(undefined, 'declick', true);
    expect(a).toEqual({ declick: DEFAULT_DECLICK });
    const b = withRestorationBlock({ declick: { ...DEFAULT_DECLICK, thresholdDb: 25 } }, 'declick', false);
    expect(b).toEqual({ declick: { ...DEFAULT_DECLICK, thresholdDb: 25, enabled: false } });
  });

  it('packs the enabled blocks in processing order, whatever the object order', () => {
    const rows = packRestorationRows({
      denoise: { ...DEFAULT_DENOISE, amount: 0.75, reductionDb: 18 },
      deplosive: { ...DEFAULT_DEPLOSIVE, enabled: false },
      dehum: { ...DEFAULT_DEHUM, frequency: 59.9, harmonics: 5 },
      declick: { ...DEFAULT_DECLICK, thresholdDb: 20, longestMs: 1.5 },
    });
    expect(rows).toHaveLength(3 * MIX_FX_STRIDE);
    const row = (i: number) => rows.slice(i * MIX_FX_STRIDE, (i + 1) * MIX_FX_STRIDE);
    expect(row(0)[F.kind]).toBe(14);
    expect(row(0)[F.thresholdDb]).toBe(20);
    expect(row(0)[F.hold]).toBeCloseTo(0.0015, 12);
    expect([row(1)[F.kind], row(1)[F.freq], row(1)[F.q], row(1)[F.mode]]).toEqual([12, 59.9, DEFAULT_DEHUM.q, 5]);
    expect([row(2)[F.kind], row(2)[F.amount], row(2)[F.rangeDb]]).toEqual([11, 0.75, 18]);
    expect(packRestorationRows({ dehum: { ...DEFAULT_DEHUM, enabled: false } })).toEqual([]);
  });
});

describe('restoration bus effects and the voice-keyed duck', () => {
  it('creates, coerces and packs the new bus kinds', () => {
    const fx = normalizeBusEffects([
      { ...createBusEffect('denoise'), amount: 3 },
      { ...createBusEffect('dehum'), harmonics: 0 },
      { ...createBusEffect('deplosive'), release: 9 },
    ])!;
    expect(fx.map((e) => e.kind)).toEqual(['denoise', 'dehum', 'deplosive']);
    expect(fx[0]).toMatchObject({ amount: 1, reductionDb: DEFAULT_DENOISE.reductionDb });
    expect(fx[1]).toMatchObject({ harmonics: 1, frequency: DEFAULT_DEHUM.frequency });
    expect(fx[2]).toMatchObject({ release: 1 });
    const rows = packBusEffectRows(fx);
    expect([0, 1, 2].map((i) => rows[i * MIX_FX_STRIDE + F.kind])).toEqual([11, 12, 13]);
  });

  it('keeps the key mode only when it is voice, and packs it into MODE', () => {
    expect(normalizeLaneDuck({ sourceTrackId: 'a', keyMode: 'voice' })).toMatchObject({ keyMode: 'voice' });
    expect(normalizeLaneDuck({ sourceTrackId: 'a', keyMode: 'level' })).not.toHaveProperty('keyMode');
    expect(normalizeLaneDuck({ sourceTrackId: 'a', keyMode: 'telepathy' })).not.toHaveProperty('keyMode');
    const duck = normalizeLaneDuck({ sourceTrackId: 'a', keyMode: 'voice' });
    if (!duck || duck === 'off') throw new Error('expected a duck');
    expect(packDuckRow(duck, 2)[F.mode]).toBe(MIX_DUCK_KEY.voice);
    expect(packDuckRow({ ...duck, keyMode: 'level' }, 2)[F.mode]).toBe(MIX_DUCK_KEY.level);
    expect(packDuckRow(duck, 2)[F.key]).toBe(2);
  });
});
