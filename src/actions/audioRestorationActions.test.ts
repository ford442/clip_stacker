import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Clip } from '../types';
import { editorStore, __resetEditorStoreForTests } from '../store/editorStore';
import { MAIN_VIDEO_TRACK_ID } from '../timeline/trackModel';
import { DEFAULT_DENOISE } from '../audio/audioRestoration';
import type { ClipAudioAnalysis } from '../wasm/mediaEngineRestoration';

const analyze = vi.hoisted(() =>
  vi.fn<(planes: Float32Array[], rate: number, rows: number[], o: { dialogueOnly?: boolean; hum?: boolean }) => Promise<ClipAudioAnalysis | null>>(),
);
vi.mock('../audio/timeStretchClient', () => ({
  analyzeClipAudioOffThread: analyze,
  restorePlanarOffThread: vi.fn(async (planes: Float32Array[]) => planes),
}));
vi.mock('../media/waveform', () => ({
  decodeAudioBuffer: vi.fn(async () => {
    const plane = new Float32Array(48000 * 4).fill(0.1);
    return { sampleRate: 48000, length: plane.length, numberOfChannels: 1, getChannelData: () => plane };
  }),
}));

const { detectClipMainsHum, loudnessMatchGain, matchClipLoudness, setClipAudioRestoration } = await import(
  './audioRestorationActions'
);

function makeClip(id: string, extra: Partial<Clip> = {}): Clip {
  return {
    id,
    file: new File(['x'], `${id}.mp4`, { type: 'video/mp4' }),
    objectUrl: `blob:${id}`,
    title: id,
    kind: 'video',
    duration: 4,
    trimStart: 1,
    trimEnd: 3,
    videoFadeIn: 0,
    videoFadeOut: 0,
    audioFadeIn: 0,
    audioFadeOut: 0,
    ...extra,
  };
}

const clip = (id: string) => editorStore.getState().clips.find((c) => c.id === id)!;

beforeEach(() => {
  __resetEditorStoreForTests();
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  analyze.mockReset();
  for (const c of [makeClip('a'), makeClip('b'), makeClip('c', { automation: { volume: [{ t: 0, value: 1 }] } })]) {
    editorStore.getState().addClip(c);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('actions/audioRestorationActions', () => {
  it('edits a clip chain as an undo step and refuses on a locked lane', () => {
    const depth = editorStore.getState().undoDepth;
    expect(setClipAudioRestoration('a', { denoise: { ...DEFAULT_DENOISE, amount: 4 } })).toBeNull();
    expect(clip('a').audioRestoration).toEqual({ denoise: { ...DEFAULT_DENOISE, amount: 1 } });
    expect(editorStore.getState().undoDepth).toBe(depth + 1);
    expect(setClipAudioRestoration('a', undefined)).toBeNull();
    expect(clip('a')).not.toHaveProperty('audioRestoration');

    editorStore.getState().toggleTrackLocked(MAIN_VIDEO_TRACK_ID);
    expect(setClipAudioRestoration('a', { denoise: DEFAULT_DENOISE })).toMatch(/locked/);
    expect(clip('a').audioRestoration).toBeUndefined();
  });

  it('computes the gain to a target and caps it at the +6 dB clip limit', () => {
    expect(loudnessMatchGain(-29, -23).volume).toBeCloseTo(10 ** (6 / 20), 12);
    expect(loudnessMatchGain(-17, -23)).toEqual({ volume: 10 ** (-6 / 20), clamped: false });
    expect(loudnessMatchGain(-40, -23)).toEqual({ volume: 2, clamped: true });
  });

  it('matches loudness in one undo step, measuring the restored trim window', async () => {
    setClipAudioRestoration('b', { denoise: DEFAULT_DENOISE });
    analyze.mockImplementation(async (planes, _rate, rows, options) => {
      // The trim window (1 s … 3 s) of the decoded source, nothing else.
      expect(planes[0]).toHaveLength(2 * 48000);
      expect(options.dialogueOnly).toBe(true);
      return rows.length > 0 ? { integratedLufs: -30, voicedShare: 0.8 } : { integratedLufs: -20, voicedShare: 0.6 };
    });
    const depth = editorStore.getState().undoDepth;
    const progress: number[] = [];
    const results = await matchClipLoudness(['a', 'b', 'c'], -23, { dialogueOnly: true, onProgress: (n) => progress.push(n) });
    expect(progress).toEqual([1, 2, 3]);
    expect(results.map((r) => r.skipped ?? null)).toEqual([null, null, 'has volume automation']);
    expect(results[0]).toMatchObject({ measuredLufs: -20, voicedShare: 0.6 });
    expect(results[1]).toMatchObject({ measuredLufs: -30, clamped: true, volume: 2 });
    expect(clip('a').volume).toBeCloseTo(10 ** (-3 / 20), 12);
    expect(clip('b').volume).toBe(2);
    expect(clip('c').volume).toBeUndefined();
    expect(editorStore.getState().undoDepth).toBe(depth + 1);
    editorStore.getState().undo();
    expect(clip('a').volume).toBeUndefined();
  });

  it('reports silence, no dialogue and a missing engine without touching the clip', async () => {
    analyze.mockResolvedValueOnce({ integratedLufs: -Infinity, voicedShare: 0 }).mockResolvedValueOnce(null);
    const results = await matchClipLoudness(['a', 'b'], -23, { dialogueOnly: true });
    expect(results.map((r) => r.skipped)).toEqual(['no dialogue heard', 'the media engine is unavailable']);
    expect(clip('a').volume).toBeUndefined();
  });

  it('detects the mains hum on the dry trim window', async () => {
    analyze.mockResolvedValueOnce({ integratedLufs: -20, hum: { frequency: 50.02, prominenceDb: 18 } });
    expect(await detectClipMainsHum('a')).toEqual({ status: 'found', hum: { frequency: 50.02, prominenceDb: 18 } });
    expect(analyze.mock.calls[0]![2]).toEqual([]);
    expect(analyze.mock.calls[0]![3]).toEqual({ hum: true });
    analyze.mockResolvedValueOnce({ integratedLufs: -20, hum: null });
    expect(await detectClipMainsHum('a')).toEqual({ status: 'none' });
    expect(await detectClipMainsHum('missing')).toMatchObject({ status: 'failed' });
  });
});
