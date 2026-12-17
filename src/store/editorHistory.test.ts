import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Clip } from '../types';
import { DEFAULT_EXPORT_SETTINGS } from '../types';
import {
  __resetEditorStoreForTests,
  editorStore,
  useCanRedo,
  useCanUndo,
  useHistoryVersion,
  useRedoLabel,
  useUndoLabel,
} from './editorStore';
import { act, renderHook } from '../hooks/renderHook.test.helpers';
import { settingsStore } from './settingsStore';
import { DEFAULT_FINISHING } from '../finishing/finishing';
import { DEFAULT_COLOR_MANAGEMENT } from '../finishing/colorManagement';
import { HISTORY_BUDGET_BYTES, MIN_HISTORY_STEPS } from '../history/patchHistory';
import { createDefaultTracks, MAIN_VIDEO_TRACK_ID } from '../timeline/trackModel';
import { splitClipAt } from '../timeline/clipOperations';

function makeClip(id: string, extra: Partial<Clip> = {}): Clip {
  return {
    id,
    file: new File(['x'], `${id}.mp4`, { type: 'video/mp4' }),
    objectUrl: `blob:${id}`,
    title: id,
    kind: 'video',
    duration: 10,
    trimStart: 0,
    trimEnd: NaN,
    videoFadeIn: 0,
    videoFadeOut: 0,
    audioFadeIn: 0,
    audioFadeOut: 0,
    ...extra,
  };
}

const state = () => editorStore.getState();

/** A project of `count` clips on the main lane, with a little analysis data each. */
function loadSyntheticProject(count: number): void {
  const clips = Array.from({ length: count }, (_, i) =>
    makeClip(`c${i}`, { beatTimestamps: Array.from({ length: 40 }, (__, b) => b * 0.5), volume: 1 }),
  );
  const tracks = createDefaultTracks().map((track) =>
    track.id === MAIN_VIDEO_TRACK_ID
      ? { ...track, items: clips.map((clip, i) => ({ clipId: clip.id, startTime: i * 10 })) }
      : track,
  );
  state().resetHistory({
    clips,
    tracks,
    clipGroups: [],
    transitions: [],
    textOverlays: [],
    captions: [],
    captionStyle: {},
    masterAudioMarkers: [],
    selectedClipId: null,
    masterAudio: null,
  });
}

describe('editor history (patches)', () => {
  beforeEach(() => {
    settingsStore.setState({
      finishing: DEFAULT_FINISHING,
      exportSettings: DEFAULT_EXPORT_SETTINGS,
      colorManagement: DEFAULT_COLOR_MANAGEMENT,
    });
    __resetEditorStoreForTests();
    vi.spyOn(URL, 'createObjectURL').mockImplementation((): string => 'blob:created');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('transact drafts the whole project as one labelled step', () => {
    state().setClips([makeClip('a')]);
    state().transact('Retime and grade', (draft) => {
      draft.clips[0]!.volume = 0.5;
      draft.finishing = { ...draft.finishing, grain: { ...draft.finishing.grain!, enabled: true } };
      draft.exportSettings.filename = 'graded';
    });
    expect(state().undoLabel).toBe('Retime and grade');
    expect(settingsStore.getState().exportSettings.filename).toBe('graded');
    state().undo();
    expect(state().clips[0]!.volume).toBeUndefined();
    expect(settingsStore.getState().finishing.grain?.enabled).toBe(DEFAULT_FINISHING.grain?.enabled);
    expect(settingsStore.getState().exportSettings.filename).toBe(DEFAULT_EXPORT_SETTINGS.filename);
    expect(state().redoLabel).toBe('Retime and grade');
  });

  it('export settings and colour management are undoable', () => {
    settingsStore.getState().setExportSettings({ ...DEFAULT_EXPORT_SETTINGS, crf: 30 });
    settingsStore.getState().setColorManagement({ ...DEFAULT_COLOR_MANAGEMENT, graphicsWhiteNits: 300 });
    expect(state().historyRows().map((row) => row.label)).toEqual(['Change export settings', 'Change output colour']);
    state().undo();
    expect(settingsStore.getState().colorManagement).toEqual(DEFAULT_COLOR_MANAGEMENT);
    state().undo();
    expect(settingsStore.getState().exportSettings.crf).toBe(DEFAULT_EXPORT_SETTINGS.crf);
  });

  it('a finishing slider drag is one step', () => {
    const token = state().beginHistoryGesture();
    for (let i = 1; i <= 30; i++) {
      const grade = settingsStore.getState().finishing;
      settingsStore.getState().setFinishing({ ...grade, bloom: { ...grade.bloom!, enabled: true, amount: i / 30 } });
    }
    state().endHistoryGesture(token);
    expect(state().historyRows()).toHaveLength(1);
    expect(state().undoLabel).toBe('Adjust Bloom & glow');
    state().undo();
    expect(settingsStore.getState().finishing).toEqual(DEFAULT_FINISHING);
  });

  it('commitEdit inside a gesture joins it; a later edit is a new step', () => {
    state().setClips([makeClip('a')]);
    const token = state().beginHistoryGesture();
    state().pushHistory('Trim a');
    state().setClips((clips) => clips.map((clip) => ({ ...clip, trimStart: 1 })));
    state().setClips((clips) => clips.map((clip) => ({ ...clip, trimStart: 2 })));
    state().endHistoryGesture(token);
    state().pushHistory('Rename a');
    state().setClips((clips) => clips.map((clip) => ({ ...clip, title: 'A' })));
    expect(state().historyRows().map((row) => row.label)).toEqual(['Trim a', 'Rename a']);
  });

  it('selection-only changes are not steps, and undo restores the selection', () => {
    state().setClips([makeClip('a'), makeClip('b')]);
    state().setSelectedClipId('a');
    expect(state().undoDepth).toBe(0);
    state().pushHistory('Delete a');
    state().setClips((clips) => clips.filter((clip) => clip.id !== 'a'));
    state().setSelectedClipId(null);
    state().undo();
    expect(state().selectedClipId).toBe('a');
  });

  it('keeps a deleted clip’s URL while a step can restore it, and revokes it after', () => {
    state().setClips([makeClip('a'), makeClip('b')]);
    state().pushHistory('Delete b');
    state().setClips((clips) => clips.filter((clip) => clip.id !== 'b'));
    state().undo();
    state().redo();
    state().undo();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(state().clips.find((clip) => clip.id === 'b')?.objectUrl).toBe('blob:b');
    state().redo();
    // A new step clears nothing here (b's delete is on the undo stack).
    state().pushHistory('Rename a');
    state().setClips((clips) => clips.map((clip) => ({ ...clip, title: 'A' })));
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    // Undo the rename and the delete, then branch: b's re-delete step is gone.
    state().undo();
    state().undo();
    state().pushHistory('Rename b');
    state().setClips((clips) => clips.map((clip) => ({ ...clip, title: 'B' })));
    expect(URL.revokeObjectURL).not.toHaveBeenCalled(); // b is live again
  });

  it('a split shares its source URL, so undoing and dropping it never revokes the head', () => {
    const source = makeClip('a');
    state().setClips([source]);
    state().setTracks((tracks) =>
      tracks.map((track) => (track.id === MAIN_VIDEO_TRACK_ID ? { ...track, items: [{ clipId: 'a', startTime: 0 }] } : track)),
    );
    const split = splitClipAt(source, 4);
    expect(split).not.toBeNull();
    state().pushHistory('Split');
    state().setClips(split!);
    state().undo();
    state().pushHistory('Other');
    state().setClips((clips) => clips.map((clip) => ({ ...clip, title: 'x' })));
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:a');
  });

  it('resetHistory applies load settings without recording a step', () => {
    loadSyntheticProject(3);
    state().resetHistory({
      clips: [],
      tracks: createDefaultTracks(),
      clipGroups: [],
      transitions: [],
      textOverlays: [],
      captions: [],
      captionStyle: {},
      masterAudioMarkers: [],
      selectedClipId: null,
      masterAudio: null,
      exportSettings: { ...DEFAULT_EXPORT_SETTINGS, filename: 'loaded' },
      timecode: { start: '00:00:10:00', rate: '25' },
    });
    expect(settingsStore.getState().exportSettings.filename).toBe('loaded');
    expect(settingsStore.getState().timecode.rate).toBe('25');
    expect(state().undoDepth).toBe(0);
    // Every clip of the outgoing project is unreachable now.
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:c0');
  });

  it('jumpToHistory moves to any step', () => {
    state().setClips([makeClip('a')]);
    for (const title of ['one', 'two', 'three']) {
      state().pushHistory(`Title ${title}`);
      state().setClips((clips) => clips.map((clip) => ({ ...clip, title })));
    }
    state().jumpToHistory(1);
    expect(state().clips[0]!.title).toBe('one');
    expect(state().historyRows().map((row) => row.state)).toEqual(['done', 'undone', 'undone']);
    expect(state().redoLabel).toBe('Title two');
    state().jumpToHistory(3);
    expect(state().clips[0]!.title).toBe('three');
  });

  it(`a 500-clip project keeps ${MIN_HISTORY_STEPS}+ steps inside ${HISTORY_BUDGET_BYTES / 2 ** 20} MB`, () => {
    loadSyntheticProject(500);
    const history = () => state().historyRows();
    for (let step = 0; step < 120; step++) {
      const clips = state().clips;
      const index = (step * 37) % clips.length;
      const target = clips[index]!;
      switch (step % 4) {
        case 0: // trim one clip
          state().pushHistory('Trim');
          state().setClips((all) => all.map((clip) => (clip.id === target.id ? { ...clip, trimStart: (step % 9) / 10 } : clip)));
          break;
        case 1: // delete one clip and ripple the lane
          state().commitEdit(
            {
              clips: clips.filter((clip) => clip.id !== target.id),
              tracks: state().tracks.map((track) =>
                track.id === MAIN_VIDEO_TRACK_ID
                  ? {
                      ...track,
                      items: track.items
                        .filter((item) => item.clipId !== target.id)
                        .map((item, i) => ({ ...item, startTime: i * 10 })),
                    }
                  : track,
              ),
              transitions: state().transitions,
            },
            'Ripple delete',
          );
          break;
        case 2: // a finishing slider
          settingsStore.getState().setFinishing({
            ...settingsStore.getState().finishing,
            grain: { ...settingsStore.getState().finishing.grain!, amount: (step % 10) / 10 },
          });
          break;
        default: // add a clip at the front
          state().pushHistory('Add clip');
          state().setClips((all) => [makeClip(`new${step}`, { beatTimestamps: [0, 0.5, 1] }), ...all]);
      }
    }
    // Seal the last open step.
    state().pushHistory('end');
    // A few of the 120 edits change nothing (the value was already set) and are no step.
    const steps = history().length;
    expect(steps).toBeGreaterThanOrEqual(100);
    expect(steps).toBeGreaterThanOrEqual(MIN_HISTORY_STEPS);
    // The engine's own estimate of what the 120 steps retain.
    expect(state().historyBytes).toBeGreaterThan(0);
    expect(state().historyBytes).toBeLessThanOrEqual(HISTORY_BUDGET_BYTES);
    // Fifty undos walk back cleanly.
    for (let i = 0; i < 50; i++) state().undo();
    expect(state().undoDepth).toBe(steps - 50);
  });

  it('undo re-points A/B variants at the restored clip objects, and keeps variant URLs alive', () => {
    const a = makeClip('a', { groupId: 'g', groupVariant: 'A' });
    const b = makeClip('b', { groupId: 'g', groupVariant: 'B' });
    state().setClips([a]);
    state().setClipGroups([{ id: 'g', variants: { A: a, B: b }, activeVariant: 'A' }]);
    state().pushHistory('Rename a');
    state().setClips((clips) => clips.map((clip) => ({ ...clip, title: 'renamed' })));
    state().undo();
    const restored = state().clips[0]!;
    expect(restored.title).toBe('a');
    expect(state().clipGroups[0]!.variants.A).toBe(restored);
    // b is only a variant (not on the timeline): its URL is live.
    state().pushHistory('Rename again');
    state().setClips((clips) => clips.map((clip) => ({ ...clip, title: 'again' })));
    state().undo();
    state().pushHistory('Branch');
    state().setClips((clips) => clips.map((clip) => ({ ...clip, title: 'branch' })));
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:b');
  });

  it('lane FX, ducking and master bus edits are labelled steps that coalesce by key', () => {
    const lane = state().tracks[0]!.id;
    state().setTrackDuck(lane, 'off', 'duck-drag');
    state().setMasterBus({ loudness: { targetLufs: -14, truePeakDb: -1 } }, 'bus-drag');
    state().setMasterBus({ loudness: { targetLufs: -16, truePeakDb: -1 } }, 'bus-drag');
    // Same value again is no step at all.
    state().setMasterBus({ loudness: { targetLufs: -16, truePeakDb: -1 } }, 'bus-drag');
    expect(state().historyRows().map((row) => row.label)).toEqual(['Edit ducking', 'Edit master bus']);
    state().undo();
    expect(state().masterBus).toBeUndefined();
    state().setTrackDuck(lane, undefined);
    state().setMasterBus(undefined);
    expect(state().undoLabel).toBe('Edit ducking');
  });

  it('resetHistory gives a loaded clip without a URL one', () => {
    const plain = makeClip('p', { objectUrl: '' });
    state().resetHistory({
      clips: [plain],
      tracks: createDefaultTracks(),
      clipGroups: [],
      transitions: [],
      textOverlays: [],
      captions: [],
      captionStyle: {},
      masterAudioMarkers: [],
      selectedClipId: null,
      masterAudio: null,
    });
    expect(state().clips[0]!.objectUrl).toBe('blob:created');
    expect(state().undoDepth).toBe(0);
    expect(state().undoLabel).toBeNull();
  });
});

describe('history hooks', () => {
  beforeEach(() => __resetEditorStoreForTests());

  it('report availability, labels and the step-list version', () => {
    const hook = renderHook(() => ({
      canUndo: useCanUndo(),
      canRedo: useCanRedo(),
      undoLabel: useUndoLabel(),
      redoLabel: useRedoLabel(),
      version: useHistoryVersion(),
    }));
    expect(hook.current).toMatchObject({ canUndo: false, canRedo: false, undoLabel: null, redoLabel: null });
    const before = hook.current.version;
    act(() => {
      state().transact('Add caption', (draft) => {
        draft.captions.push({ id: 'c', startSec: 0, endSec: 1, text: 'hi' });
      });
    });
    expect(hook.current).toMatchObject({ canUndo: true, undoLabel: 'Add caption' });
    expect(hook.current.version).not.toBe(before);
    act(() => state().undo());
    expect(hook.current).toMatchObject({ canUndo: false, canRedo: true, redoLabel: 'Add caption' });
    hook.unmount();
  });
});
