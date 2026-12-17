import type { StoreApi } from 'zustand/vanilla';
import type { Clip, ClipGroup } from '../types';
import { historyImmer, PatchHistory, type HistoryRow } from '../history/patchHistory';
import {
  EDITOR_DOC_FIELDS,
  SETTINGS_DOC_FIELDS,
  describeProjectPatches,
  settingsChangeLabel,
  type ProjectDoc,
} from '../history/projectDoc';
import { allSequenceClips, type SequenceEditorState } from '../timeline/sequenceModel';
import { settingsStore, type SettingsState } from './settingsStore';

/**
 * The editor's undo history: a `PatchHistory` (`history/patchHistory.ts`)
 * over the `ProjectDoc` the editor and settings stores hold together, so
 * finishing, export settings and colour management undo like any timeline
 * edit. Writes to those four settings record themselves (`recordExternal`),
 * so a finishing slider is undoable without its component knowing; a slider
 * drag is one step because it is one gesture (`hooks/useHistoryGestures.ts`).
 *
 * Object URLs: a clip's `blob:` URL is revoked only once neither the live
 * state nor any step references it (`release`), so redo never brings back a
 * revoked URL.
 */

/** The editor fields this binding reads and writes, plus its published history fields. */
export interface HistoryBoundState extends SequenceEditorState {
  captions: ProjectDoc['captions'];
  captionStyle: ProjectDoc['captionStyle'];
  masterAudioMarkers: ProjectDoc['masterAudioMarkers'];
  masterAudio: ProjectDoc['masterAudio'];
  masterBus: ProjectDoc['masterBus'];
  selectedClipId: string | null;
  undoDepth: number;
  redoDepth: number;
  /** "Ripple delete" — what Undo would undo, for menus and tooltips. */
  undoLabel: string | null;
  redoLabel: string | null;
  /** Bumped whenever the step list changes (the history panel re-reads `historyRows()`). */
  historyVersion: number;
  /** Estimated bytes the steps retain (budget: `HISTORY_BUDGET_BYTES`). */
  historyBytes: number;
}

export type EditorHistory = PatchHistory<ProjectDoc, string | null>;

function liveUrls(state: HistoryBoundState): Set<string> {
  const urls = new Set<string>();
  for (const clip of allSequenceClips(state)) if (clip.objectUrl) urls.add(clip.objectUrl);
  for (const group of state.clipGroups) {
    if (group.variants.A?.objectUrl) urls.add(group.variants.A.objectUrl);
    if (group.variants.B?.objectUrl) urls.add(group.variants.B.objectUrl);
  }
  if (state.masterAudio?.objectUrl) urls.add(state.masterAudio.objectUrl);
  return urls;
}

/**
 * Point A/B variants at the canonical clip objects after an undo (patches
 * clone what they bring back). Keeps every reference that already matches.
 */
function syncGroupVariants(groups: ClipGroup[], clips: Clip[]): ClipGroup[] {
  if (groups.length === 0) return groups;
  const byId = new Map(clips.map((clip) => [clip.id, clip]));
  let changed = false;
  const next = groups.map((group) => {
    const a = group.variants.A ? (byId.get(group.variants.A.id) ?? group.variants.A) : null;
    const b = group.variants.B ? (byId.get(group.variants.B.id) ?? group.variants.B) : null;
    if (a === group.variants.A && b === group.variants.B) return group;
    changed = true;
    return { ...group, variants: { A: a, B: b } };
  });
  return changed ? next : groups;
}

export interface EditorHistoryBinding {
  readonly history: () => EditorHistory;
  read(): ProjectDoc;
  write(next: ProjectDoc, previous: ProjectDoc): void;
  /** Draft `ProjectDoc` with Immer and write the result. */
  produce(recipe: (draft: ProjectDoc) => void): void;
  rows(): HistoryRow[];
  /** Replace everything (a load) and forget every step; revokes what nothing reaches. */
  reset(apply: () => void): void;
  /** Tests: a fresh, empty history over the current state. */
  recreate(): void;
}

export function createEditorHistory<T extends HistoryBoundState>(store: StoreApi<T>): EditorHistoryBinding {
  const get = () => store.getState();

  const read = (): ProjectDoc => {
    const editor = get();
    const settings = settingsStore.getState();
    return {
      clips: editor.clips,
      tracks: editor.tracks,
      clipGroups: editor.clipGroups,
      transitions: editor.transitions,
      textOverlays: editor.textOverlays,
      captions: editor.captions,
      captionStyle: editor.captionStyle,
      masterAudioMarkers: editor.masterAudioMarkers,
      masterAudio: editor.masterAudio,
      masterBus: editor.masterBus,
      sequences: editor.sequences,
      sequencePath: editor.sequencePath,
      rootStash: editor.rootStash,
      finishing: settings.finishing,
      exportSettings: settings.exportSettings,
      colorManagement: settings.colorManagement,
      timecode: settings.timecode,
    };
  };

  const write = (next: ProjectDoc, previous: ProjectDoc) => {
    const editorPatch: Partial<HistoryBoundState> = {};
    for (const field of EDITOR_DOC_FIELDS) {
      if (next[field] !== previous[field]) (editorPatch as Record<string, unknown>)[field] = next[field];
    }
    if (editorPatch.clips || editorPatch.clipGroups) {
      editorPatch.clipGroups = syncGroupVariants(next.clipGroups, next.clips);
    }
    const settingsPatch: Partial<SettingsState> = {};
    for (const field of SETTINGS_DOC_FIELDS) {
      if (next[field] !== previous[field]) (settingsPatch as Record<string, unknown>)[field] = next[field];
    }
    if (Object.keys(editorPatch).length > 0) store.setState(editorPatch as Partial<T>);
    if (Object.keys(settingsPatch).length > 0) settingsStore.setState(settingsPatch);
  };

  let version = 0;
  const publish = () => {
    const h = history;
    version += 1;
    store.setState({
      undoDepth: h.undoDepth,
      redoDepth: h.redoDepth,
      undoLabel: h.undoLabel(),
      redoLabel: h.redoLabel(),
      historyVersion: version,
      historyBytes: h.bytes,
    } as Partial<T>);
  };

  const release = (urls: ReadonlySet<string>) => {
    const live = liveUrls(get());
    const referenced = history.referencedUrls();
    for (const url of urls) {
      if (!live.has(url) && !referenced.has(url)) URL.revokeObjectURL(url);
    }
  };

  const create = (): EditorHistory =>
    new PatchHistory<ProjectDoc, string | null>({
      read,
      write,
      readSelection: () => get().selectedClipId,
      writeSelection: (id) => {
        const present = id !== null && get().clips.some((clip) => clip.id === id);
        store.setState({ selectedClipId: present ? id : null } as Partial<T>);
      },
      describe: describeProjectPatches,
      release,
      changed: () => publish(),
    });

  let history = create();

  store.subscribe(() => history.noteChange());
  settingsStore.subscribe((state, previous) => {
    if (history.applying) return;
    const field = SETTINGS_DOC_FIELDS.find((key) => state[key] !== previous[key]);
    if (!field) return;
    const before: ProjectDoc = {
      ...read(),
      finishing: previous.finishing,
      exportSettings: previous.exportSettings,
      colorManagement: previous.colorManagement,
      timecode: previous.timecode,
    };
    history.recordExternal(settingsChangeLabel(field, previous[field], state[field]), before);
  });

  return {
    history: () => history,
    read,
    write,
    produce: (recipe) => {
      const base = read();
      const next = historyImmer.produce(base, recipe);
      if (next !== base) write(next, base);
    },
    rows: () => history.rows(),
    reset: (apply) => {
      const outgoing = liveUrls(get());
      history.reset(apply);
      release(outgoing);
    },
    recreate: () => {
      history = create();
      publish();
    },
  };
}
