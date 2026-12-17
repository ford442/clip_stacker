import type { Patch } from 'immer';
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
  SyncMarker,
  TextOverlay,
  TextOverlayStyle,
  Track,
} from '../types';
import type { MasterBusSettings } from '../audio/audioBus';
import type { FinishingSettings } from '../finishing/finishing';
import type { ColorManagementSettings } from '../finishing/colorManagement';
import { FINISHING_STACK_PASSES } from '../finishing/finishingStack';

/**
 * Everything undo can change, as one tree: the editor's timeline fields and
 * the settings a project saves. Selection, the playhead, view state and
 * per-browser preferences are not in it. History's patches are paths into
 * this shape (`['clips', 3, 'volume']`, `['finishing', 'bloom', 'amount']`).
 */
export interface ProjectDoc {
  clips: Clip[];
  tracks: Track[];
  clipGroups: ClipGroup[];
  transitions: ClipTransition[];
  textOverlays: TextOverlay[];
  captions: CaptionEntry[];
  captionStyle: Partial<TextOverlayStyle>;
  masterAudioMarkers: SyncMarker[];
  masterAudio: MasterAudio | null;
  masterBus: MasterBusSettings | undefined;
  sequences: Sequence[];
  sequencePath: string[];
  rootStash: SequenceBody | null;
  finishing: FinishingSettings;
  exportSettings: ExportSettings;
  colorManagement: ColorManagementSettings;
  timecode: ProjectTimecode;
}

/** `ProjectDoc` fields that live in `editorStore`. */
export const EDITOR_DOC_FIELDS = [
  'clips',
  'tracks',
  'clipGroups',
  'transitions',
  'textOverlays',
  'captions',
  'captionStyle',
  'masterAudioMarkers',
  'masterAudio',
  'masterBus',
  'sequences',
  'sequencePath',
  'rootStash',
] as const satisfies readonly (keyof ProjectDoc)[];

/** `ProjectDoc` fields that live in `settingsStore`. */
export const SETTINGS_DOC_FIELDS = [
  'finishing',
  'exportSettings',
  'colorManagement',
  'timecode',
] as const satisfies readonly (keyof ProjectDoc)[];

export type SettingsDocField = (typeof SETTINGS_DOC_FIELDS)[number];

const plural = (count: number, one: string, many = `${one}s`) => (count === 1 ? one : `${count} ${many}`);

const FIELD_NOUNS: Record<keyof ProjectDoc, [string, string]> = {
  clips: ['clip', 'clips'],
  tracks: ['lane', 'lanes'],
  clipGroups: ['A/B group', 'A/B groups'],
  transitions: ['transition', 'transitions'],
  textOverlays: ['title', 'titles'],
  captions: ['caption', 'captions'],
  captionStyle: ['caption style', 'caption style'],
  masterAudioMarkers: ['marker', 'markers'],
  masterAudio: ['master audio', 'master audio'],
  masterBus: ['master bus', 'master bus'],
  sequences: ['sequence', 'sequences'],
  sequencePath: ['open sequence', 'open sequence'],
  rootStash: ['main timeline', 'main timeline'],
  finishing: ['finishing', 'finishing'],
  exportSettings: ['export settings', 'export settings'],
  colorManagement: ['output colour', 'output colour'],
  timecode: ['timecode', 'timecode'],
};

/** Finishing pass label for a `['finishing', key, …]` path. */
export function finishingPassLabel(key: unknown): string {
  return FINISHING_STACK_PASSES.find((pass) => pass.key === key)?.label ?? 'finishing';
}

/** The label of a settings write the history records on its own. */
export function settingsChangeLabel(field: SettingsDocField, before: unknown, after: unknown): string {
  if (field === 'finishing' && before && after && typeof before === 'object' && typeof after === 'object') {
    const was = before as Record<string, unknown>;
    const now = after as Record<string, unknown>;
    // A whole-stack write (normalize, preset) replaces every pass object:
    // name the passes whose values changed.
    const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter(
      (key) => was[key] !== now[key] && JSON.stringify(was[key]) !== JSON.stringify(now[key]),
    );
    if (changed.length === 1) return `Adjust ${finishingPassLabel(changed[0])}`;
    return 'Adjust finishing';
  }
  if (field === 'exportSettings') return 'Change export settings';
  if (field === 'colorManagement') return 'Change output colour';
  return 'Change timecode';
}

/**
 * A label for a step nobody named, from what its patches touch: "Add clip",
 * "Remove 2 clips", "Edit lane", "Adjust Bloom & glow". The busiest field
 * names the step.
 */
export function describeProjectPatches(patches: readonly Patch[]): string {
  const byField = new Map<string, { add: number; remove: number; edit: Set<string> }>();
  for (const patch of patches) {
    const field = String(patch.path[0] ?? '');
    const entry = byField.get(field) ?? { add: 0, remove: 0, edit: new Set<string>() };
    byField.set(field, entry);
    const index = patch.path[1];
    if (patch.path.length === 2 && typeof index === 'number') {
      if (patch.op === 'add') entry.add++;
      else if (patch.op === 'remove') entry.remove++;
      else entry.edit.add(String(index));
    } else {
      entry.edit.add(String(index ?? ''));
    }
  }
  if (byField.size === 0) return 'Edit';
  if (byField.has('sequencePath')) return 'Open sequence';
  const [field, counts] = [...byField.entries()].sort(
    (a, b) => b[1].add + b[1].remove + b[1].edit.size - (a[1].add + a[1].remove + a[1].edit.size),
  )[0]!;
  const nouns = FIELD_NOUNS[field as keyof ProjectDoc];
  if (!nouns) return 'Edit';
  const [one, many] = nouns;
  if (field === 'finishing') return counts.edit.size === 1 ? `Adjust ${finishingPassLabel([...counts.edit][0])}` : 'Adjust finishing';
  if (field === 'exportSettings' || field === 'colorManagement' || field === 'timecode') return `Change ${one}`;
  if (counts.add > 0 && counts.remove === 0) return `Add ${plural(counts.add, one, many)}`;
  if (counts.remove > 0 && counts.add === 0) return `Remove ${plural(counts.remove, one, many)}`;
  const edited = Math.max(counts.edit.size, counts.add + counts.remove);
  return `Edit ${plural(edited, one, many)}`;
}
