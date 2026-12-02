import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __clearDecoderFallbackLogForTests,
  getDecoderFallbackLog,
  recordDecoderFallback,
} from './decoderFallbackLog';

describe('decoder fallback log', () => {
  afterEach(() => {
    __clearDecoderFallbackLogForTests();
    vi.restoreAllMocks();
  });

  it('records the layer, the reason and the time, and logs to the console', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    recordDecoderFallback('base:clip-1:0', new Error('Unsupported codec'));
    recordDecoderFallback('pip:clip-2:1', 'plain string');
    const [first, second] = getDecoderFallbackLog();
    expect(first).toMatchObject({ where: 'base:clip-1:0', message: 'Unsupported codec' });
    expect(second).toMatchObject({ where: 'pip:clip-2:1', message: 'plain string' });
    expect(first!.timestamp).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('keeps the ten most recent', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 14; i++) recordDecoderFallback(`clip-${i}`, new Error('x'));
    const log = getDecoderFallbackLog();
    expect(log).toHaveLength(10);
    expect(log[0]!.where).toBe('clip-4');
    expect(log[9]!.where).toBe('clip-13');
  });
});
