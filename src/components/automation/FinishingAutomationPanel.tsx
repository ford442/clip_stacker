import { useMemo, useState } from 'react';
import { useStore } from 'zustand';
import type { FinishingSettings } from '../../finishing/finishing';
import { finishingStaticValue } from '../../finishing/finishingAutomation';
import { formatParamValue, getAutomatableParam, listAutomatableParams, type AutomatableParam } from '../../automation/params';
import type { Keyframe } from '../../automation/curve';
import { removeKeyframeAt, upsertKeyframe } from '../../timeline/keyframes';
import { useEditorTotalDuration } from '../../store/editorStore';
import { playbackStore } from '../../store/playbackStore';
import { renderJobStore } from '../../store/renderJobStore';
import { automationViewActions } from '../../store/automationViewStore';
import { setParamKeyframes } from '../../actions/automationActions';
import { KeyframeMiniEditor } from '../KeyframeMiniEditor';
import { KeyToggle } from './KeyToggle';

/** Half a 30 fps frame: a key this close to the playhead is "at" it. */
const KEY_AT_PLAYHEAD_SEC = 1 / 60;

function write(paramId: string, keys: readonly Keyframe[]): void {
  const refused = setParamKeyframes(paramId, {}, keys);
  if (refused) renderJobStore.getState().setStatus(`Automation: ${refused}.`);
}

/**
 * Finishing automation (#369): pick any finishing parameter from the
 * registry, key it at the playhead (◇ / ◆) and shape its curve over the
 * output timeline. Preview and export sample it per frame; a pass that is
 * off stays off.
 */
export function FinishingAutomationPanel({ settings }: { settings: FinishingSettings }) {
  const params = useMemo(() => listAutomatableParams('project'), []);
  const groups = useMemo(() => {
    const map = new Map<string, AutomatableParam[]>();
    for (const p of params) map.set(p.group, [...(map.get(p.group) ?? []), p]);
    return [...map];
  }, [params]);
  const automation = settings.automation;
  const keyed = Object.keys(automation ?? {}).filter((id) => (automation?.[id]?.length ?? 0) > 0 && getAutomatableParam(id));
  const [chosen, setChosen] = useState<string | null>(null);
  const param = getAutomatableParam(chosen ?? keyed[0] ?? '') ?? params[0];
  const total = useEditorTotalDuration();
  const playhead = useStore(playbackStore, (s) => Math.max(0, s.playheadTime ?? 0));
  if (!param) return null;
  const keys = automation?.[param.id];
  const staticValue = finishingStaticValue(settings, param.id);
  const onKey = Boolean(keys?.some((k) => Math.abs(k.t - playhead) <= KEY_AT_PLAYHEAD_SEC));
  const span = param.range[1] - param.range[0];

  return (
    <details className="inspector-details finishing-automation" open={keyed.length > 0}>
      <summary className="inspector-group-label">Automation{keyed.length > 0 ? ` (${keyed.length} keyed)` : ''}</summary>
      <p className="inspector-hint">
        Key any finishing parameter over the output timeline: preview and export sample it per frame. The pass itself
        must be on.
      </p>
      <div className="automated-field">
        <select aria-label="Finishing parameter to automate" value={param.id} onChange={(e) => setChosen(e.target.value)}>
          {groups.map(([group, list]) => (
            <optgroup key={group} label={group}>
              {list.map((p) => (
                <option key={p.id} value={p.id}>
                  {(keyed.includes(p.id) ? '◆ ' : '') + p.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <KeyToggle
          keyed={Boolean(keys?.length)}
          onKey={onKey}
          label={param.label}
          onClick={() => {
            const current = keys ? [...keys] : [];
            write(
              param.id,
              onKey
                ? (removeKeyframeAt(current, playhead, KEY_AT_PLAYHEAD_SEC) ?? [])
                : upsertKeyframe(current, playhead, staticValue, KEY_AT_PLAYHEAD_SEC),
            );
          }}
        />
        <button
          type="button"
          className="btn-secondary kf-btn"
          title="Open in the graph editor"
          aria-label={`${param.label}: graph editor`}
          onClick={() => automationViewActions.openGraph({ paramId: param.id, target: {} })}
        >
          ⌗
        </button>
      </div>
      {keys && keys.length > 0 && (
        <KeyframeMiniEditor
          label={`${param.group} · ${param.label}`}
          duration={Math.max(total, ...keys.map((k) => k.t), 1)}
          currentTime={playhead}
          keyframes={keys}
          defaultValue={staticValue}
          min={param.range[0]}
          max={param.range[1]}
          step={span > 0 ? span / 200 : 0.01}
          formatValue={(v) => formatParamValue(param, v)}
          onChange={(next) => write(param.id, next ?? [])}
        />
      )}
    </details>
  );
}
