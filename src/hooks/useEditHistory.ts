import { useStore } from 'zustand';
import type { Dispatch, SetStateAction } from 'react';
import type { Clip, ClipGroup, ClipTransition, MasterAudio, TextOverlay, Track } from '../types';
import type { EditSnapshot } from '../timeline/editHistory';
import { editorStore } from '../store/editorStore';

export interface UseEditHistoryResult {
  clips: Clip[];
  tracks: Track[];
  clipGroups: ClipGroup[];
  transitions: ClipTransition[];
  textOverlays: TextOverlay[];
  masterAudio: MasterAudio | null;
  selectedClipId: string | null;
  setClips: Dispatch<SetStateAction<Clip[]>>;
  setTracks: Dispatch<SetStateAction<Track[]>>;
  setClipGroups: Dispatch<SetStateAction<ClipGroup[]>>;
  setTransitions: Dispatch<SetStateAction<ClipTransition[]>>;
  setTextOverlays: Dispatch<SetStateAction<TextOverlay[]>>;
  setMasterAudio: Dispatch<SetStateAction<MasterAudio | null>>;
  setSelectedClipId: Dispatch<SetStateAction<string | null>>;
  /** Open an undo step before a discrete edit; `label` names it ("Split"). */
  pushHistory: (label?: string) => void;
  /**
   * Like `pushHistory`, but calls with the same `group` join one step
   * (an inspector field edited key by key).
   * @param group Stable key for the editing session (e.g. `inspector:${clipId}`).
   */
  pushHistoryDebounced: (group: string, label?: string) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  /** Replace editing state and clear undo/redo stacks (e.g. after project load). */
  resetHistory: (snapshot: EditSnapshot) => void;
}

/**
 * React binding over {@link editorStore}. The editing state and undo/redo logic
 * now live in a Zustand store (#144); this hook keeps the previous prop-drilling
 * API for the App shell. Components that only render a slice should prefer the
 * granular selectors (`useEditorClips`, `useSelectedClipId`, …) to avoid
 * re-rendering on unrelated edits.
 */
export function useEditHistory(): UseEditHistoryResult {
  const clips = useStore(editorStore, (s) => s.clips);
  const tracks = useStore(editorStore, (s) => s.tracks);
  const clipGroups = useStore(editorStore, (s) => s.clipGroups);
  const transitions = useStore(editorStore, (s) => s.transitions);
  const textOverlays = useStore(editorStore, (s) => s.textOverlays);
  const masterAudio = useStore(editorStore, (s) => s.masterAudio);
  const selectedClipId = useStore(editorStore, (s) => s.selectedClipId);
  const canUndo = useStore(editorStore, (s) => s.undoDepth > 0);
  const canRedo = useStore(editorStore, (s) => s.redoDepth > 0);

  // Actions are created once when the store is instantiated, so they are stable
  // across renders and safe to read directly from the store's snapshot.
  const {
    setClips,
    setTracks,
    setClipGroups,
    setTransitions,
    setTextOverlays,
    setMasterAudio,
    setSelectedClipId,
    pushHistory,
    pushHistoryDebounced,
    undo,
    redo,
    resetHistory,
  } = editorStore.getState();

  return {
    clips,
    tracks,
    clipGroups,
    transitions,
    textOverlays,
    masterAudio,
    selectedClipId,
    setClips,
    setTracks,
    setClipGroups,
    setTransitions,
    setTextOverlays,
    setMasterAudio,
    setSelectedClipId,
    pushHistory,
    pushHistoryDebounced,
    undo,
    redo,
    canUndo,
    canRedo,
    resetHistory,
  };
}
