
import { createStore } from 'zustand/vanilla';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type {
  CaptionEntry,
  Clip,
  ClipGroup,
  ClipTransition,
  MasterAudio,
  TextOverlay,
  TextOverlayStyle,
  Track,
  TrackKind,
  SyncMarker,
} from '../types';
import { computeTotalDuration } from '../timeline/transitions';
import {
  addTrack as addTrackToList,
  createDefaultTracks,
  removeTrack as removeTrackFromList,
  renameTrack as renameTrackInList,
  setTrackAudioFx as setTrackAudioFxInList,
  setTrackDuck as setTrackDuckInList,
  setTrackHeight as setTrackHeightInList,
  setTrackLocked as setTrackLockedInList,
  setTrackMuted as setTrackMutedInList,
  visibleTextOverlays,
} from '../timeline/trackModel';
import { syncClipGroups, type EditSnapshot } from '../timeline/editHistory';
import type { EditState } from '../timeline/editModes';
import { normalizeCaptions } from '../captions/subtitles';
import { planAddClip } from '../timeline/planAddClip';
import type { FinishingSettings } from '../finishing/finishing';
import type { ColorManagementSettings } from '../finishing/colorManagement';
import type { HistoryRow } from '../history/patchHistory';
import type { ProjectDoc } from '../history/projectDoc';
import {
  normalizeMasterBus,
  type BusEffect,
  type LaneDuck,
  type MasterBusSettings,
} from '../audio/audioBus';
import { settingsStore } from './settingsStore';
import { selectTimelineClips } from './selectors';
import { registerExportStateSource } from '../export/exportSources';
import { isSequenceClip, sanitizeSequenceClip } from '../timeline/sequenceResolve';
import { committedSequences, type SequenceEditorState } from '../timeline/sequenceModel';
import { createEditorSequenceActions, type EditorSequenceActions } from './editorSequences';
import { createEditorHistory, type EditorHistoryBinding, type HistoryBoundState } from './editorHistory';
import type { ExportSettings, ProjectTimecode } from '../types';

/**
 * Durable editing state (#144).
 *
 * The timeline's core data — clips, clip groups, transitions, text overlays and
 * the current selection — plus the undo/redo history lives here rather than in
 * React `useState`. A single Zustand store lets Timeline, Inspector and Preview
 * subscribe to only the slices they render, so a slider drag no longer re-renders
 * the whole app. The transient playhead stays in `playbackStore`, outside React.
 *
 * `useEditHistory` is a thin binding over this store and keeps its previous
 * public API, so existing `App.tsx` call sites are unchanged.
 */

/** Matches React's `SetStateAction<T>` so functional updaters keep working. */
export type StateUpdater<T> = T | ((prev: T) => T);

function resolveUpdater<T>(action: StateUpdater<T>, prev: T): T {
  return typeof action === 'function'
    ? (action as (prev: T) => T)(prev)
    : action;
}

/** Sequence clips keep only what they can honour (`sanitizeSequenceClip`). */
function sanitizeClips(clips: Clip[]): Clip[] {
  let changed = false;
  const next = clips.map((clip) => {
    const clean = sanitizeSequenceClip(clip);
    if (clean !== clip) changed = true;
    return clean;
  });
  return changed ? next : clips;
}

/** A loaded clip always has a URL to play (sequence clips have no media). */
function ensureObjectUrl(clip: Clip): Clip {
  if (clip.objectUrl || isSequenceClip(clip)) return clip;
  return { ...clip, objectUrl: URL.createObjectURL(clip.file) };
}

/**
 * The editor edits one sequence at a time through `clips` / `tracks` /
 * `clipGroups` / `transitions` / `textOverlays` — the main timeline, or the
 * nested sequence open in `sequencePath` (see `timeline/sequenceModel.ts`).
 */
export interface EditorState extends EditorSequenceActions, HistoryBoundState {
  clips: Clip[];
  tracks: Track[];
  clipGroups: ClipGroup[];
  transitions: ClipTransition[];
  textOverlays: TextOverlay[];
  /** Time-coded caption cues, sorted by start time (see `captions/subtitles.ts`). */
  captions: CaptionEntry[];
  /** Project-wide caption style; per-cue `style` overrides win over it. */
  captionStyle: Partial<TextOverlayStyle>;
  masterAudioMarkers: SyncMarker[];
  selectedClipId: string | null;
  masterAudio: MasterAudio | null;
  /** Master bus FX and export loudness target (`audio/audioBus.ts`); undefined = none. */
  masterBus: MasterBusSettings | undefined;
  setClips: (action: StateUpdater<Clip[]>) => void;
  setTracks: (action: StateUpdater<Track[]>) => void;

  // ── Lane chrome (#168 Phase A) ────────────────────────────────────────────
  // Discrete, undoable lane operations. The timeline calls these rather than
  // reaching for `setTracks` so all track mutation stays in `trackModel.ts`.
  /** Append an empty lane of `kind` (video lanes group above the audio lanes). */
  addTrack: (kind: TrackKind) => void;
  /** Remove a lane. No-op for the main video lane, the last video lane, or a locked lane. */
  removeTrack: (trackId: string) => void;
  /** Toggle a lane's mute flag (drops it from the audio mix). */
  toggleTrackMuted: (trackId: string) => void;
  /** Toggle a lane's lock flag (blocks trim / drag / delete on its clips). */
  toggleTrackLocked: (trackId: string) => void;
  /** Set a lane's row height in px (clamped by `trackModel`). */
  setTrackHeight: (trackId: string, height: number) => void;
  /** Rename a lane. */
  renameTrack: (trackId: string, label: string) => void;
  /**
   * Replace a lane's bus FX chain as one undo step. `coalesce` (a stable key
   * per drag, e.g. `busfx:${trackId}`) folds rapid slider moves into one step.
   * Locked and titles lanes refuse the edit.
   */
  setTrackAudioFx: (trackId: string, fx: BusEffect[] | undefined, coalesce?: string) => void;
  /** Set a lane's ducking (sidechain / `'off'` / legacy); same rules as `setTrackAudioFx`. */
  setTrackDuck: (trackId: string, duck: LaneDuck | undefined, coalesce?: string) => void;
  /** Replace the master bus (FX + loudness target) as one undo step. */
  setMasterBus: (next: MasterBusSettings | undefined, coalesce?: string) => void;
  /**
   * Commit a pure edit-mode result (`timeline/editModes.ts`) as one undo step:
   * lane placements, clip trims and base-lane transitions change together, so a
   * single undo restores all three. Clips the edit dropped leave their A/B
   * groups and the selection.
   */
  commitEdit: (next: EditState, label?: string) => void;
  /**
   * Add an imported clip to the pool and place it (`planAddClip`: next free
   * slot on the right lane, A/B grouping by file name). Does not push history —
   * an import of several files is one undo step, so the caller pushes once.
   */
  addClip: (clip: Clip) => void;
  setClipGroups: (action: StateUpdater<ClipGroup[]>) => void;
  setTransitions: (action: StateUpdater<ClipTransition[]>) => void;
  setTextOverlays: (action: StateUpdater<TextOverlay[]>) => void;
  setCaptions: (action: StateUpdater<CaptionEntry[]>) => void;
  setCaptionStyle: (action: StateUpdater<Partial<TextOverlayStyle>>) => void;
  setMasterAudioMarkers: (action: StateUpdater<SyncMarker[]>) => void;
  setSelectedClipId: (action: StateUpdater<string | null>) => void;
  setMasterAudio: (action: StateUpdater<MasterAudio | null>) => void;

  /**
   * Open an undo step before a discrete edit (see `history/patchHistory.ts`:
   * the step stays open until the next history boundary, so awaited work
   * after it lands in it). `label` names it in the History panel and the
   * Undo tooltip; without one the step is described from what it changed.
   */
  pushHistory: (label?: string) => void;
  /**
   * Like `pushHistory`, but a second call with the same `group` joins the
   * step the first one opened (an inspector field edited key by key). A
   * pointer drag or held key is one step anyway (gestures).
   */
  pushHistoryDebounced: (group: string, label?: string) => void;
  /**
   * One labelled undo step: `recipe` edits an Immer draft of the whole
   * project (`ProjectDoc`: timeline fields, finishing, export settings,
   * colour management, timecode). Store actions called inside it — and
   * nested `transact` calls — join the same step. `coalesce` keeps the step
   * open for later calls with the same key.
   */
  transact: (label: string, recipe: (draft: ProjectDoc) => void, options?: { coalesce?: string }) => void;
  /** A pointer drag / held key / focused field: everything recorded inside is one step. */
  beginHistoryGesture: () => number;
  endHistoryGesture: (token: number) => void;
  undo: () => void;
  redo: () => void;
  /** Undo or redo until `position` steps are applied (History panel). */
  jumpToHistory: (position: number) => void;
  /** Every step, oldest first (History panel). */
  historyRows: () => HistoryRow[];
  /** Replace editing state and clear undo/redo stacks (e.g. after project load). */
  resetHistory: (snapshot: EditSnapshot) => void;
  /** Replace the whole finishing stack as one undo step (finishing presets). */
  applyFinishing: (next: FinishingSettings, label?: string) => void;
  /**
   * Replace any of the project's editable fields in one undo step — a
   * scripted batch (`window.clipStacker.project.apply`) or an import —
   * optionally with project settings in the same step.
   */
  commitProjectEdit: (next: ProjectEditState, options?: ProjectEditOptions) => void;
}

/** Settings a `commitProjectEdit` step changes with the timeline fields. */
export interface ProjectEditOptions {
  finishing?: FinishingSettings;
  exportSettings?: ExportSettings;
  colorManagement?: ColorManagementSettings;
  timecode?: ProjectTimecode;
  label?: string;
  /** Join an open step with this key (a drag of automation keys). */
  coalesce?: string;
}

/** The fields `commitProjectEdit` can replace together. */
export type ProjectEditState = Partial<
  Pick<
    EditorState,
    | 'clips'
    | 'tracks'
    | 'clipGroups'
    | 'transitions'
    | 'textOverlays'
    | 'captions'
    | 'captionStyle'
    | 'masterAudioMarkers'
    | 'masterBus'
    | 'selectedClipId'
  >
>;


export const editorStore = createStore<EditorState>()((set, get) => {
  const history = () => historyBinding.history();
  const pushHistory = (label?: string) => history().checkpoint(label);

  return {
    sequences: [],
    sequencePath: [],
    rootStash: null,
    ...createEditorSequenceActions(get, set, pushHistory),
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
    masterBus: undefined,
    undoDepth: 0,
    redoDepth: 0,
    undoLabel: null,
    redoLabel: null,
    historyVersion: 0,
    historyBytes: 0,

    setClips: (action) => set((s) => ({ clips: sanitizeClips(resolveUpdater(action, s.clips)) })),
    setTracks: (action) => set((s) => ({ tracks: resolveUpdater(action, s.tracks) })),

    addTrack: (kind) => {
      pushHistory(`Add ${kind} lane`);
      set((s) => ({ tracks: addTrackToList(s.tracks, kind) }));
    },
    removeTrack: (trackId) => {
      const next = removeTrackFromList(get().tracks, trackId);
      if (next === get().tracks) return;
      pushHistory('Remove lane');
      set({ tracks: next });
    },
    toggleTrackMuted: (trackId) => {
      const current = get().tracks.find((t) => t.id === trackId);
      if (!current) return;
      pushHistory(`${current.muted ? 'Unmute' : 'Mute'} ${current.label ?? 'lane'}`);
      set((s) => ({ tracks: setTrackMutedInList(s.tracks, trackId, !current.muted) }));
    },
    toggleTrackLocked: (trackId) => {
      const current = get().tracks.find((t) => t.id === trackId);
      if (!current) return;
      pushHistory(`${current.locked ? 'Unlock' : 'Lock'} ${current.label ?? 'lane'}`);
      set((s) => ({ tracks: setTrackLockedInList(s.tracks, trackId, !current.locked) }));
    },
    setTrackHeight: (trackId, height) => {
      set((s) => ({ tracks: setTrackHeightInList(s.tracks, trackId, height) }));
    },
    renameTrack: (trackId, label) => {
      pushHistory(`Rename lane to ${label}`);
      set((s) => ({ tracks: renameTrackInList(s.tracks, trackId, label) }));
    },
    setTrackAudioFx: (trackId, fx, coalesce) => {
      const next = setTrackAudioFxInList(get().tracks, trackId, fx);
      if (next === get().tracks) return;
      if (coalesce) get().pushHistoryDebounced(coalesce, 'Edit lane FX');
      else pushHistory('Edit lane FX');
      set({ tracks: next });
    },
    setTrackDuck: (trackId, duck, coalesce) => {
      const next = setTrackDuckInList(get().tracks, trackId, duck);
      if (next === get().tracks) return;
      if (coalesce) get().pushHistoryDebounced(coalesce, 'Edit ducking');
      else pushHistory('Edit ducking');
      set({ tracks: next });
    },
    setMasterBus: (raw, coalesce) => {
      const next = normalizeMasterBus(raw);
      if (JSON.stringify(next ?? null) === JSON.stringify(get().masterBus ?? null)) return;
      if (coalesce) get().pushHistoryDebounced(coalesce, 'Edit master bus');
      else pushHistory('Edit master bus');
      set({ masterBus: next });
    },
    commitEdit: (next, label) => {
      history().transact(label ?? 'Edit timeline', () => set((s) => {
        const ids = new Set(next.clips.map((c) => c.id));
        return {
          tracks: next.tracks,
          clips: sanitizeClips(next.clips),
          transitions: next.transitions,
          clipGroups: syncClipGroups(s.clipGroups, next.clips)
            .map((group) => ({
              ...group,
              variants: {
                A: group.variants.A && ids.has(group.variants.A.id) ? group.variants.A : null,
                B: group.variants.B && ids.has(group.variants.B.id) ? group.variants.B : null,
              },
            }))
            .filter((group) => group.variants.A !== null || group.variants.B !== null),
          selectedClipId:
            s.selectedClipId && !ids.has(s.selectedClipId) ? null : s.selectedClipId,
        };
      }));
    },
    addClip: (clip) => {
      set((s) => {
        const plan = planAddClip(s.clips, s.tracks, s.clipGroups, clip);
        return {
          clips: plan.clips,
          ...(plan.tracks ? { tracks: plan.tracks } : {}),
          ...(plan.clipGroups ? { clipGroups: plan.clipGroups } : {}),
        };
      });
    },
    setClipGroups: (action) =>
      set((s) => ({ clipGroups: resolveUpdater(action, s.clipGroups) })),
    setTransitions: (action) =>
      set((s) => ({ transitions: resolveUpdater(action, s.transitions) })),
    setTextOverlays: (action) =>
      set((s) => ({ textOverlays: resolveUpdater(action, s.textOverlays) })),
    setCaptions: (action) =>
      set((s) => ({ captions: normalizeCaptions(resolveUpdater(action, s.captions)) })),
    setCaptionStyle: (action) =>
      set((s) => ({ captionStyle: resolveUpdater(action, s.captionStyle) })),
    setMasterAudioMarkers: (action) =>
      set((s) => ({ masterAudioMarkers: resolveUpdater(action, s.masterAudioMarkers) })),
    setSelectedClipId: (action) =>
      set((s) => ({ selectedClipId: resolveUpdater(action, s.selectedClipId) })),
    setMasterAudio: (action) =>
      set((s) => ({ masterAudio: resolveUpdater(action, s.masterAudio) })),

    pushHistory,

    pushHistoryDebounced: (group, label) => history().checkpoint(label, group),
    transact: (label, recipe, options) => {
      history().transact(label, () => historyBinding.produce(recipe), options);
    },
    beginHistoryGesture: () => history().beginGesture(),
    endHistoryGesture: (token) => history().endGesture(token),
    undo: () => {
      history().undo();
    },
    redo: () => {
      history().redo();
    },
    jumpToHistory: (position) => {
      history().jumpTo(position);
    },
    historyRows: () => history().rows(),

    applyFinishing: (next, label = 'Apply finishing preset') => {
      history().transact(label, () => settingsStore.getState().setFinishing(next));
    },

    commitProjectEdit: (next, options = {}) => {
      const { finishing, exportSettings, colorManagement, timecode, label = 'Edit project', coalesce } = options;
      history().transact(
        label,
        () => {
          set((s) => {
            const clips = next.clips ? sanitizeClips(next.clips) : s.clips;
            const ids = new Set(clips.map((clip) => clip.id));
            const selected = next.selectedClipId !== undefined ? next.selectedClipId : s.selectedClipId;
            return {
              ...next,
              clips,
              clipGroups: syncClipGroups(next.clipGroups ?? s.clipGroups, clips),
              ...(next.captions ? { captions: normalizeCaptions(next.captions) } : {}),
              ...(next.masterBus !== undefined || 'masterBus' in next ? { masterBus: normalizeMasterBus(next.masterBus) } : {}),
              selectedClipId: selected && ids.has(selected) ? selected : null,
            };
          });
          const settings = settingsStore.getState();
          if (finishing) settings.setFinishing(finishing);
          if (exportSettings) settings.setExportSettings(exportSettings);
          if (colorManagement) settings.setColorManagement(colorManagement);
          if (timecode) settings.setTimecode(timecode);
        },
        coalesce !== undefined ? { coalesce } : {},
      );
    },

    resetHistory: (snapshot) => {
      historyBinding.reset(() => {
        const clips = snapshot.clips.map(ensureObjectUrl);
        const rootStash = snapshot.rootStash && (snapshot.sequencePath?.length ?? 0) > 0 ? snapshot.rootStash : null;
        set({
          sequences: snapshot.sequences ?? [],
          sequencePath: rootStash ? (snapshot.sequencePath ?? []) : [],
          rootStash,
          clips,
          tracks: snapshot.tracks,
          clipGroups: syncClipGroups(snapshot.clipGroups, clips),
          transitions: snapshot.transitions,
          textOverlays: snapshot.textOverlays,
          captions: snapshot.captions ?? [],
          captionStyle: snapshot.captionStyle ?? {},
          masterAudioMarkers: snapshot.masterAudioMarkers ?? [],
          selectedClipId: snapshot.selectedClipId,
          masterAudio: snapshot.masterAudio,
          masterBus: snapshot.masterBus,
        });
        const settings = settingsStore.getState();
        if (snapshot.finishing) settings.setFinishing(snapshot.finishing);
        if (snapshot.exportSettings) settings.setExportSettings(snapshot.exportSettings);
        if (snapshot.colorManagement) settings.setColorManagement(snapshot.colorManagement);
        if (snapshot.timecode) settings.setTimecode(snapshot.timecode);
      });
    },
  };
});

/** Every history action goes through it (the store's actions read it lazily). */
const historyBinding: EditorHistoryBinding = createEditorHistory(editorStore);

// --- Granular selector hooks -------------------------------------------------
// Components subscribe to only the slice they render, so unrelated edits do not
// re-render them (the core #144 win). `useEditHistory` remains for the App shell.

export const useEditorClips = () =>
  useStore(editorStore, useShallow((s) => s.clips));
export const useEditorTracks = () =>
  useStore(editorStore, useShallow((s) => s.tracks));
/** One lane by id — re-renders a lane header only when that lane changes. */
export const useEditorTrack = (trackId: string) =>
  useStore(editorStore, (s) => s.tracks.find((t) => t.id === trackId) ?? null);
export const useEditorClipGroups = () =>
  useStore(editorStore, useShallow((s) => s.clipGroups));
export const useEditorTransitions = () =>
  useStore(editorStore, useShallow((s) => s.transitions));
export const useEditorTextOverlays = () =>
  useStore(editorStore, useShallow((s) => s.textOverlays));
/**
 * Text overlays that should be drawn — titles on a muted `text` lane are
 * excluded (#168 Phase C). Overlays with no lane placement are always visible.
 */
export const useEditorVisibleTextOverlays = () =>
  useStore(editorStore, useShallow((s) => visibleTextOverlays(s.tracks, s.textOverlays)));
export const useEditorCaptions = () =>
  useStore(editorStore, useShallow((s) => s.captions));
export const useEditorCaptionStyle = () =>
  useStore(editorStore, useShallow((s) => s.captionStyle));
export const useEditorMasterAudioMarkers = () =>
  useStore(editorStore, useShallow((s) => s.masterAudioMarkers));
export const useSelectedClipId = () => useStore(editorStore, (s) => s.selectedClipId);
export const useEditorMasterAudio = () => useStore(editorStore, (s) => s.masterAudio);

/** Clips on the timeline (active A/B variant per group, track-aware order). */
export const useEditorTimelineClips = () =>
  useStore(
    editorStore,
    useShallow(selectTimelineClips),
  );

/** Undo/redo availability — re-renders only when a stack transitions empty/non-empty. */
export const useCanUndo = () => useStore(editorStore, (s) => s.undoDepth > 0);
export const useCanRedo = () => useStore(editorStore, (s) => s.redoDepth > 0);
/** What Undo / Redo would do ("Ripple delete"), or null. */
export const useUndoLabel = () => useStore(editorStore, (s) => s.undoLabel);
export const useRedoLabel = () => useStore(editorStore, (s) => s.redoLabel);
/** Changes whenever the step list does (the History panel re-reads `historyRows()`). */
export const useHistoryVersion = () => useStore(editorStore, (s) => s.historyVersion);

/** Total timeline duration, accounting for transition overlaps. */
export const useEditorTotalDuration = () =>
  useStore(editorStore, (s) =>
    computeTotalDuration(selectTimelineClips(s), s.transitions),
  );

/** The master bus settings (FX chain + loudness target). */
export const useEditorMasterBus = () => useStore(editorStore, (s) => s.masterBus);

/** Per-row selection subscription — only re-renders when this clip's selected state toggles. */
export const useIsClipSelected = (clipId: string) =>
  useStore(editorStore, (s) => s.selectedClipId === clipId);

/**
 * Look up a single clip by id. Equality-stable across unrelated edits: the
 * store's `setClips` updaters replace only the touched element (`.map`), so
 * every other clip keeps its previous object reference and this selector's
 * result only changes when the looked-up clip itself changes.
 */
export const useEditorClip = (id: string | null) =>
  useStore(editorStore, (s) => (id ? (s.clips.find((c) => c.id === id) ?? null) : null));

/** The open sequence path (`[]` = the main timeline). */
export const useSequencePath = () => useStore(editorStore, useShallow((s) => s.sequencePath));

/** Every nested sequence, the open one's live edits included. */
export const useEditorSequences = () =>
  useStore(editorStore, (s: SequenceEditorState) => committedSequences(s));

// The export premix reads the lanes and master bus from here when a caller
// does not pass them, without the export layer importing a store.
registerExportStateSource({
  audioBus: () => {
    const { tracks, masterBus } = editorStore.getState();
    return { tracks, ...(masterBus ? { masterBus } : {}) };
  },
});

/**
 * Stable action references. These functions are created once when the store
 * is instantiated and never replaced by `set`, so they can be imported and
 * called directly without a hook (no subscription needed).
 */
export const editorActions: Pick<
  EditorState,
  | 'setClips'
  | 'setTracks'
  | 'addTrack'
  | 'removeTrack'
  | 'toggleTrackMuted'
  | 'toggleTrackLocked'
  | 'setTrackHeight'
  | 'renameTrack'
  | 'setTrackAudioFx'
  | 'setTrackDuck'
  | 'setMasterBus'
  | 'commitEdit'
  | 'addClip'
  | 'setClipGroups'
  | 'setTransitions'
  | 'setTextOverlays'
  | 'setCaptions'
  | 'setCaptionStyle'
  | 'setMasterAudioMarkers'
  | 'setSelectedClipId'
  | 'setMasterAudio'
  | 'pushHistory'
  | 'pushHistoryDebounced'
  | 'transact'
  | 'beginHistoryGesture'
  | 'endHistoryGesture'
  | 'undo'
  | 'redo'
  | 'jumpToHistory'
  | 'historyRows'
  | 'resetHistory'
  | 'applyFinishing'
  | 'commitProjectEdit'
  | 'enterSequence'
  | 'exitSequence'
  | 'exitToRootSequence'
  | 'nestClips'
  | 'placeSequence'
  | 'createSequence'
  | 'renameSequence'
  | 'deleteSequence'
> = editorStore.getState();

/** Test-only reset so specs start from a clean store and empty history. */
export function __resetEditorStoreForTests(): void {
  editorStore.setState({
    sequences: [],
    sequencePath: [],
    rootStash: null,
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
    masterBus: undefined,
  });
  historyBinding.recreate();
}
