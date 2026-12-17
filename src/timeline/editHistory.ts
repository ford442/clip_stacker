import type {
  CaptionEntry,
  Clip,
  ClipGroup,
  ClipTransition,
  ExportSettings,
  MasterAudio,
  ProjectTimecode,
  Sequence,
  SequenceBody,
  TextOverlay,
  TextOverlayStyle,
  Track,
  SyncMarker,
} from '../types';
import type { FinishingSettings } from '../finishing/finishing';
import type { MasterBusSettings } from '../audio/audioBus';
import type { ColorManagementSettings } from '../finishing/colorManagement';

/**
 * A whole editing state handed to `editorStore.resetHistory` (a project load,
 * an autosave recovery, an import). Undo itself keeps patches, not snapshots
 * (`history/patchHistory.ts`); this is only the shape a load replaces
 * everything with.
 */
export interface EditSnapshot {
  clips: Clip[];
  tracks: Track[];
  clipGroups: ClipGroup[];
  transitions: ClipTransition[];
  textOverlays: TextOverlay[];
  captions: CaptionEntry[];
  captionStyle: Partial<TextOverlayStyle>;
  masterAudioMarkers: SyncMarker[];
  selectedClipId: string | null;
  masterAudio: MasterAudio | null;
  /**
   * Master bus FX and loudness target. Optional so snapshots built before
   * buses (and callers that never set it) restore "no master bus".
   */
  masterBus?: MasterBusSettings;
  /** Project settings the load sets in the same step (omitted = unchanged). */
  finishing?: FinishingSettings;
  exportSettings?: ExportSettings;
  colorManagement?: ColorManagementSettings;
  timecode?: ProjectTimecode;
  /** Nested sequences and which one is open (see `timeline/sequenceModel.ts`). */
  sequences?: Sequence[];
  sequencePath?: string[];
  rootStash?: SequenceBody | null;
}

/**
 * Point clip-group variants at the canonical clips array (a variant whose
 * clip is not in it keeps its own object).
 */
export function syncClipGroups(groups: ClipGroup[], clips: Clip[]): ClipGroup[] {
  const clipsById = new Map(clips.map((clip) => [clip.id, clip]));
  return groups.map((group) => ({
    ...group,
    variants: {
      A: group.variants.A ? (clipsById.get(group.variants.A.id) ?? group.variants.A) : null,
      B: group.variants.B ? (clipsById.get(group.variants.B.id) ?? group.variants.B) : null,
    },
  }));
}
