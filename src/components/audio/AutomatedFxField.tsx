import { createContext, useContext } from 'react';
import { useStore } from 'zustand';
import { editorStore } from '../../store/editorStore';
import { playbackStore } from '../../store/playbackStore';
import { sampleKeyframes, type Keyframe } from '../../automation/curve';
import { automationKey } from '../../automation/params';
import { setParamKeyframes } from '../../actions/automationActions';
import { removeKeyframeAt, upsertKeyframe } from '../../timeline/keyframes';
import { renderJobStore } from '../../store/renderJobStore';
import { FxNumberField, type FxNumberFieldProps } from './FxNumberField';
import { KeyToggle } from '../automation/KeyToggle';

/** Which bus the fields below edit: a lane's (by id) or the master. */
export interface BusAutomationScopeValue {
  scope: 'bus' | 'master';
  trackId?: string | undefined;
}

/** Set by the bus dialogs; without it an {@link AutomatedFxField} is a plain field (clip inserts). */
export const BusAutomationScope = createContext<BusAutomationScopeValue | null>(null);

/** Half a 30 fps frame: a key this close to the playhead is "at" it. */
const KEY_AT_PLAYHEAD_SEC = 1 / 60;

const EMPTY: readonly Keyframe[] = [];

function playhead(): number {
  return Math.max(0, playbackStore.getState().playheadTime ?? 0);
}

/**
 * A bus FX field with its ◆ keyframe toggle (`tail` is the registry id after
 * `bus.` / `master.`, e.g. `eq.0.gainDb`). While the lane has keys the field
 * shows the curve's value at the playhead and an edit sets the key there, as
 * a stopwatch does; the static value underneath is what plays without keys.
 */
export function AutomatedFxField({ tail, effectId, ...field }: FxNumberFieldProps & { tail: string; effectId?: string | undefined }) {
  const scope = useContext(BusAutomationScope);
  if (!scope) return <FxNumberField {...field} />;
  return <ScopedField scope={scope} paramId={`${scope.scope}.${tail}`} effectId={effectId} field={field} />;
}

function ScopedField({
  scope,
  paramId,
  effectId,
  field,
}: {
  scope: BusAutomationScopeValue;
  paramId: string;
  effectId: string | undefined;
  field: FxNumberFieldProps;
}) {
  const key = automationKey(paramId, effectId);
  const keys =
    useStore(editorStore, (s) =>
      scope.scope === 'master' ? s.masterBus?.automation?.[key] : s.tracks.find((t) => t.id === scope.trackId)?.automation?.[key],
    ) ?? EMPTY;
  const keyed = keys.length > 0;
  // Only a keyed field follows the playhead (an unkeyed one never re-renders on it).
  const shown = useStore(playbackStore, (s) => (keyed ? sampleKeyframes(keys, Math.max(0, s.playheadTime ?? 0), field.value) : field.value));
  const onKey = useStore(playbackStore, (s) => keyed && keys.some((k) => Math.abs(k.t - Math.max(0, s.playheadTime ?? 0)) <= KEY_AT_PLAYHEAD_SEC));
  const target = { trackId: scope.trackId, effectId };
  const write = (next: readonly Keyframe[], coalesce?: string) => {
    const refused = setParamKeyframes(paramId, target, next, coalesce);
    if (refused) renderJobStore.getState().setStatus(`Automation: ${refused}.`);
  };
  return (
    <span className="automated-field">
      <FxNumberField
        {...field}
        value={shown}
        onCommit={(value) => {
          if (!keyed) field.onCommit(value);
          else write(upsertKeyframe([...keys], playhead(), value, KEY_AT_PLAYHEAD_SEC), `kf:${scope.trackId ?? 'master'}:${key}`);
        }}
      />
      <KeyToggle
        keyed={keyed}
        onKey={onKey}
        label={field.label}
        disabled={field.disabled}
        onClick={() => {
          const t = playhead();
          if (onKey) write(removeKeyframeAt([...keys], t, KEY_AT_PLAYHEAD_SEC) ?? []);
          else write(upsertKeyframe([...keys], t, shown, KEY_AT_PLAYHEAD_SEC));
        }}
      />
    </span>
  );
}
