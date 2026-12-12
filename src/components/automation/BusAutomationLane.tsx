import { useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useStore } from 'zustand';
import { useEditorTrack } from '../../store';
import { playbackStore } from '../../store/playbackStore';
import { renderJobStore } from '../../store/renderJobStore';
import { automationViewActions, useAutomationMode } from '../../store/automationViewStore';
import { sampleKeyframes, type Keyframe } from '../../automation/curve';
import { formatParamValue, normalizeParamValue, denormalizeParamValue, type AutomatableParam } from '../../automation/params';
import { AUTOMATION_MODES, type AutomationMode } from '../../automation/recording';
import { busLaneParams } from '../../automation/busLaneParams';
import { lanePath, moveKeys, snapGraphTime, type CurveMapping } from '../../automation/graphEditorModel';
import { removeKeyframeAt, upsertKeyframe } from '../../timeline/keyframes';
import { automationPlayhead, automationSession, automationSnap, setParamKeyframes } from '../../actions/automationActions';
import { useAutomationRecorder } from '../../hooks/useAutomationRecorder';

const LANE_HEIGHT = 64;
const PAD = 7;
const KEY_RADIUS = 4;
/** A key this close to the playhead is replaced by a fader edit while stopped. */
const KEY_MERGE_SEC = 1 / 60;
const EMPTY: readonly Keyframe[] = [];

const MODE_LABEL: Record<AutomationMode, string> = {
  read: 'Read',
  write: 'Write',
  touch: 'Touch',
  latch: 'Latch',
};

const MODE_TITLE: Record<AutomationMode, string> = {
  read: 'Read: play the curve back; the fader follows it',
  write: 'Write: while playing, overwrite the curve with the fader from start to stop',
  touch: 'Touch: while playing, write only while the fader is held, then return to the curve',
  latch: 'Latch: while playing, write from the first touch until playback stops',
};

function laneMapping(param: AutomatableParam, pixelsPerSecond: number): CurveMapping {
  return {
    tToX: (t) => t * pixelsPerSecond,
    xToT: (x) => x / pixelsPerSecond,
    vToY: (v) => LANE_HEIGHT - PAD - normalizeParamValue(param, v) * (LANE_HEIGHT - 2 * PAD),
  };
}

function yToValue(param: AutomatableParam, y: number): number {
  return denormalizeParamValue(param, (LANE_HEIGHT - PAD - y) / (LANE_HEIGHT - 2 * PAD));
}

function report(refused: string | null): void {
  if (refused) renderJobStore.getState().setStatus(`Automation: ${refused}.`);
}

/**
 * A lane bus's automation row, under the lane (Cubase style): a parameter
 * picker over the bus's effects and duck, the read / write / touch / latch
 * mode, a fader that records while the preview plays, and the curve —
 * double-click adds or removes a key, drag moves one (snapped to frames,
 * and to beats with the magnet on). Each drag, add, delete or recording
 * pass is one undo step.
 */
export function BusAutomationLane({
  trackId,
  laneKey,
  contentWidth,
  pixelsPerSecond,
}: {
  trackId: string;
  /** The lane key to show; '' = the first keyed one, else the first. */
  laneKey: string;
  contentWidth: number;
  pixelsPerSecond: number;
}) {
  const track = useEditorTrack(trackId);
  const mode = useAutomationMode(trackId);
  const fx = track?.audioFx;
  const duck = track?.duck;
  const automation = track?.automation;
  const options = useMemo(() => busLaneParams('bus', fx, duck), [fx, duck]);
  const option =
    options.find((o) => o.key === laneKey) ??
    options.find((o) => (automation?.[o.key]?.length ?? 0) > 0) ??
    options[0];
  const keys = (option && automation?.[option.key]) ?? EMPTY;
  const recorder = useAutomationRecorder({
    mode,
    paramId: option?.paramId ?? null,
    trackId,
    effectId: option?.effectId,
    range: option ? option.param.range[1] - option.param.range[0] : 1,
    defaultValue: option?.staticValue ?? 0,
  });
  const sampled = useStore(playbackStore, (s) =>
    option ? sampleKeyframes(keys, Math.max(0, s.playheadTime ?? 0), option.staticValue) : 0,
  );

  if (!track) return null;
  const label = track.label ?? 'Lane';
  const locked = Boolean(track.locked);
  const shown = recorder.held ?? sampled;
  const write = (next: readonly Keyframe[], coalesce?: string) =>
    option && report(setParamKeyframes(option.paramId, { trackId, effectId: option.effectId }, next, coalesce));

  return (
    <div className="timeline-track-row timeline-automation-row" data-track-id={`${trackId}:automation`}>
      <div className="timeline-track-label timeline-automation-header">
        {!option ? (
          <span className="timeline-automation-empty" title="Add an effect or a sidechain duck with FX">
            No bus FX to automate
          </span>
        ) : (
          <>
            <select
              className="timeline-automation-param"
              aria-label={`${label} automated parameter`}
              value={option.key}
              onChange={(e) => automationViewActions.showParam(trackId, e.target.value)}
            >
              {options.map((o) => (
                <option key={o.key} value={o.key}>
                  {(automation?.[o.key]?.length ? '◆ ' : '') + o.label}
                </option>
              ))}
            </select>
            <span className="timeline-automation-controls">
              <select
                aria-label={`${label} automation mode`}
                title={MODE_TITLE[mode]}
                value={mode}
                onChange={(e) => automationViewActions.setMode(trackId, e.target.value as AutomationMode)}
              >
                {AUTOMATION_MODES.map((m) => (
                  <option key={m} value={m}>
                    {MODE_LABEL[m]}
                  </option>
                ))}
              </select>
              <input
                type="range"
                className={`timeline-automation-fader${recorder.recording ? ' is-recording' : ''}`}
                min={option.param.range[0]}
                max={option.param.range[1]}
                step={(option.param.range[1] - option.param.range[0]) / 1000}
                value={shown}
                disabled={locked}
                aria-label={`${option.label} fader`}
                aria-valuetext={formatParamValue(option.param, shown)}
                title={`${formatParamValue(option.param, shown)}${recorder.recording ? ' — recording' : ''}`}
                onPointerDown={() => recorder.touch(shown)}
                onPointerUp={() => recorder.release()}
                onPointerCancel={() => recorder.release()}
                onChange={(e) => {
                  const value = Number(e.target.value);
                  recorder.move(value);
                  // Stopped: the fader sets the key at the playhead (a drag is one undo step).
                  if (!recorder.recording) {
                    write(upsertKeyframe([...keys], automationPlayhead(), value, KEY_MERGE_SEC), `lanefader:${trackId}:${option.key}`);
                  }
                }}
              />
              <button
                type="button"
                className="btn-secondary kf-btn"
                title="Open this lane in the graph editor"
                aria-label={`${option.label}: graph editor`}
                onClick={() => automationViewActions.openGraph({ paramId: option.paramId, target: { trackId, effectId: option.effectId } })}
              >
                ⌗
              </button>
            </span>
          </>
        )}
      </div>
      <div
        className="timeline-track timeline-automation-track"
        style={{ width: contentWidth, height: LANE_HEIGHT, minHeight: LANE_HEIGHT }}
      >
        {option && (
          <LaneCurve
            param={option.param}
            keys={keys}
            defaultValue={option.staticValue}
            width={contentWidth}
            pixelsPerSecond={pixelsPerSecond}
            disabled={locked}
            label={option.label}
            onChange={write}
            coalesceKey={`lanedrag:${trackId}:${option.key}`}
          />
        )}
      </div>
    </div>
  );
}

function LaneCurve({
  param,
  keys,
  defaultValue,
  width,
  pixelsPerSecond,
  disabled,
  label,
  onChange,
  coalesceKey,
}: {
  param: AutomatableParam;
  keys: readonly Keyframe[];
  defaultValue: number;
  width: number;
  pixelsPerSecond: number;
  disabled: boolean;
  label: string;
  onChange: (next: readonly Keyframe[], coalesce?: string) => void;
  coalesceKey: string;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<{ index: number; x: number; y: number; start: readonly Keyframe[]; session: string } | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const map = laneMapping(param, pixelsPerSecond);
  const path = lanePath(map, keys, defaultValue, 0, width, 3);

  const local = (e: { clientX: number; clientY: number }) => {
    const rect = svgRef.current?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
  };
  const keyIndexOf = (target: EventTarget) => {
    const raw = (target as Element).getAttribute?.('data-key');
    return raw === null || raw === undefined ? -1 : Number(raw);
  };

  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    const index = keyIndexOf(e.target);
    if (disabled || index < 0 || e.button !== 0) return;
    const { x, y } = local(e);
    drag.current = { index, x, y, start: keys, session: automationSession(coalesceKey) };
    setDragging(index);
    svgRef.current?.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const state = drag.current;
    if (!state) return;
    const { x, y } = local(e);
    const key = state.start[state.index]!;
    const snapped = snapGraphTime(Math.max(0, key.t + (x - state.x) / pixelsPerSecond), automationSnap(pixelsPerSecond));
    const dv = yToValue(param, map.vToY(key.value) + (y - state.y)) - key.value;
    onChange(moveKeys(state.start, new Set([state.index]), snapped - key.t, dv, param, 0), state.session);
  };
  const onPointerUp = () => {
    drag.current = null;
    setDragging(null);
  };
  const onDoubleClick = (e: ReactMouseEvent<SVGSVGElement>) => {
    if (disabled) return;
    const index = keyIndexOf(e.target);
    if (index >= 0) {
      const key = keys[index];
      if (key) onChange(removeKeyframeAt([...keys], key.t, 1e-9) ?? []);
      return;
    }
    const { x, y } = local(e);
    const t = snapGraphTime(Math.max(0, x / pixelsPerSecond), automationSnap(pixelsPerSecond));
    onChange(upsertKeyframe([...keys], t, yToValue(param, y), KEY_MERGE_SEC));
  };

  return (
    <svg
      ref={svgRef}
      className="timeline-automation-svg"
      width={width}
      height={LANE_HEIGHT}
      role="img"
      aria-label={`${label} automation curve, ${keys.length} key${keys.length === 1 ? '' : 's'}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onDoubleClick}
    >
      <path className={`timeline-automation-curve${keys.length === 0 ? ' is-static' : ''}`} d={path} />
      {keys.map((key, index) => (
        <circle
          key={index}
          data-key={index}
          className={`timeline-automation-key${dragging === index ? ' is-dragging' : ''}`}
          cx={map.tToX(key.t)}
          cy={map.vToY(key.value)}
          r={KEY_RADIUS}
        >
          <title>{`${key.t.toFixed(3)} s · ${formatParamValue(param, key.value)}`}</title>
        </circle>
      ))}
    </svg>
  );
}
