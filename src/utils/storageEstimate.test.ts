import { afterEach, describe, expect, it, vi } from 'vitest';
import { readStorageEstimate, storageEstimateLines } from './storageEstimate';

function stubStorage(storage: unknown): void {
  vi.stubGlobal('navigator', { ...navigator, storage });
}

describe('readStorageEstimate', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads usage, quota and persistence', async () => {
    stubStorage({ estimate: async () => ({ usage: 500, quota: 1000 }), persisted: async () => true });
    expect(await readStorageEstimate()).toEqual({ usage: 500, quota: 1000, persisted: true });
  });

  it('is null without navigator.storage, and when estimate() rejects', async () => {
    stubStorage(undefined);
    expect(await readStorageEstimate()).toBeNull();
    stubStorage({ estimate: async () => { throw new Error('denied'); } });
    expect(await readStorageEstimate()).toBeNull();
  });

  it('keeps the estimate when persisted() is missing or throws', async () => {
    stubStorage({ estimate: async () => ({ usage: 1, quota: 2 }) });
    expect(await readStorageEstimate()).toEqual({ usage: 1, quota: 2 });
    stubStorage({ estimate: async () => ({ usage: 1, quota: 2 }), persisted: async () => { throw new Error('x'); } });
    expect(await readStorageEstimate()).toEqual({ usage: 1, quota: 2 });
  });
});

describe('storageEstimateLines', () => {
  it('shows the percentage full, so a quota error has a visible cause', () => {
    expect(storageEstimateLines({ usage: 950 * 1024 ** 2, quota: 1024 ** 3, persisted: false })).toEqual([
      '- Origin usage: 950.0 MB of 1.0 GB (92.8%)',
      '- Persistent (exempt from eviction): no',
    ]);
  });

  it('says why when there is nothing to show', () => {
    expect(storageEstimateLines(null)[0]).toMatch(/Not available/);
    expect(storageEstimateLines({})[0]).toMatch(/no figures/);
    expect(storageEstimateLines({ usage: 10 })[0]).toBe('- Origin usage: 10.0 B');
  });
});
