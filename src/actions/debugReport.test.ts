import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateDebugReport } from './debugReport';
import { DEFAULT_EXPORT_SETTINGS } from '../types';
import type { Clip } from '../types';
import {
  setFfmpegManagerForTesting,
  resetFfmpegManagerForTesting,
  FfmpegManager,
} from '../ffmpeg/ffmpegManager';
import { clearGpuErrorLog, __resetGpuContextForTests } from '../webgpu/gpuDevice';
import { WorkerCrashedError, __clearWorkerCrashLogForTests, createWorkerClient } from '../workers/workerRpc';
import { InProcessWorker } from '../workers/inProcessWorker.test.helpers';
import { __clearDecoderFallbackLogForTests, recordDecoderFallback } from '../media/decoderFallbackLog';

function makeClip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'clip-1',
    file: new File([], 'test.mp4'),
    objectUrl: 'blob:test',
    title: 'Test Clip',
    kind: 'video',
    duration: 10,
    trimStart: 0,
    trimEnd: NaN,
    videoFadeIn: 0,
    videoFadeOut: 0,
    audioFadeIn: 0,
    audioFadeOut: 0,
    ...overrides,
  };
}

describe('generateDebugReport', () => {
  beforeEach(() => {
    resetFfmpegManagerForTesting();
    const mgr = new FfmpegManager({ useWorker: false });
    mgr.recordLog('[info] test log line');
    mgr.setLastCommand(['-i', 'input.mp4', '-filter_complex', '[0:v]null[v]', '-map', '[v]', 'out.mp4']);
    setFfmpegManagerForTesting(mgr);
    __resetGpuContextForTests();
    clearGpuErrorLog();
  });

  it('includes environment, clips, and FFmpeg command sections', () => {
    vi.stubGlobal('navigator', {
      userAgent: 'TestAgent/1.0',
      hardwareConcurrency: 8,
    });
    vi.stubGlobal('screen', { width: 1920, height: 1080 });
    vi.stubGlobal('window', {
      crossOriginIsolated: true,
      devicePixelRatio: 2,
      location: { href: 'http://localhost:4173/' },
    });

    const report = generateDebugReport({
      status: 'Render failed: test error',
      renderPlan: {
        path: 'lossless-concat',
        reason: 'All clips match',
        willReencode: false,
        description: 'Lossless concat',
      },
      encoderPath: 'ffmpeg',
      clips: [makeClip()],
      clipGroups: [],
      transitions: [],
      textOverlays: [],
      exportSettings: DEFAULT_EXPORT_SETTINGS,
      error: new Error('test error'),
    });

    expect(report).toContain('# clip_stacker Debug Report');
    expect(report).toContain('## Environment');
    expect(report).toContain('TestAgent/1.0');
    expect(report).toContain('## Render Plan');
    expect(report).toContain('Lossless concat');
    expect(report).toContain('## Last FFmpeg Command');
    expect(report).toContain('-filter_complex');
    expect(report).toContain('## filter_complex');
    expect(report).toContain('[0:v]null[v]');
    expect(report).toContain('## Error');
    expect(report).toContain('test error');
    expect(report).toContain('## FFmpeg Logs');
    expect(report).toContain('[info] test log line');
    expect(report).toContain('## gpu-chores');
    expect(report).toContain('## media-engine');
    expect(report).toContain('gpuComputeAvailable');
    expect(report).toContain('## WebGPU probe');
    expect(report).toContain('## WebGPU Optional Features');
    expect(report).toContain('## Export Encoder');
    expect(report).toContain('(no WebCodecs export run yet this session)');
    expect(report).toContain('## Audio Context');
    expect(report).toContain('(no live AudioContext yet)');
    expect(report).toContain('## WebGPU Errors (last 0)');
    expect(report).toContain('(none captured)');

    vi.unstubAllGlobals();
  });
  it('labels a worker crash and lists recent worker crashes', async () => {
    __clearWorkerCrashLogForTests();
    const worker = new InProcessWorker();
    const client = createWorkerClient<{ run: { req: void; res: void } }>(() => worker, { name: 'audio render' });
    const pending = client.call('run');
    worker.crash('out of memory');
    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WorkerCrashedError);

    const report = generateDebugReport({
      status: 'Render failed',
      renderPlan: null,
      encoderPath: 'webcodecs',
      clips: [],
      clipGroups: [],
      transitions: [],
      textOverlays: [],
      exportSettings: DEFAULT_EXPORT_SETTINGS,
      error,
    });
    expect(report).toContain('- Worker: audio render (crashed)');
    expect(report).toContain('## Worker crashes (last 1)');
    expect(report).toMatch(/audio render \(crashed\): audio render worker failed: out of memory/);
    __clearWorkerCrashLogForTests();
  });

  describe('failure context (offline, hidden tab, storage, decoder fallbacks)', () => {
    const base = {
      status: 'Render failed',
      renderPlan: null,
      encoderPath: 'webcodecs',
      clips: [],
      clipGroups: [],
      transitions: [],
      textOverlays: [],
      exportSettings: DEFAULT_EXPORT_SETTINGS,
    };

    it('reports connectivity and tab visibility', () => {
      vi.stubGlobal('navigator', { userAgent: 'TestAgent/1.0', onLine: false });
      const report = generateDebugReport(base);
      expect(report).toContain('- Online: false');
      expect(report).toMatch(/- Page visibility: (visible|hidden|prerender)/);
      vi.unstubAllGlobals();
    });

    it('says unknown rather than undefined when the browser has no onLine', () => {
      vi.stubGlobal('navigator', { userAgent: 'TestAgent/1.0' });
      const report = generateDebugReport(base);
      expect(report).toContain('- Online: unknown');
      expect(report).not.toContain('Online: undefined');
      vi.unstubAllGlobals();
    });

    it('lists the storage quota the caller read, or says it is unavailable', () => {
      const withStorage = generateDebugReport({
        ...base,
        storage: { usage: 500 * 1024 ** 2, quota: 1024 ** 3, persisted: false },
      });
      expect(withStorage).toContain('## Storage');
      expect(withStorage).toMatch(/Origin usage: .* of .* \(48\.8%\)/);
      expect(withStorage).toContain('Persistent (exempt from eviction): no');

      const without = generateDebugReport({ ...base, storage: null });
      expect(without).toContain('## Storage');
      expect(without).toContain('Not available in this browser');
    });

    it('lists decoder fallbacks with the reason', () => {
      __clearDecoderFallbackLogForTests();
      expect(generateDebugReport(base)).toMatch(/## Decoder fallbacks to <video> \(last 0\)\n\(none\)/);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      recordDecoderFallback('clip-9::base::blob:x', new Error('no decoder accepts avc1.64002A'));
      warn.mockRestore();

      const report = generateDebugReport(base);
      expect(report).toContain('## Decoder fallbacks to <video> (last 1)');
      expect(report).toContain('clip-9::base::blob:x: no decoder accepts avc1.64002A');
      __clearDecoderFallbackLogForTests();
    });
  });
});
