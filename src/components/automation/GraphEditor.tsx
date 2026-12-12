import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { editorStore, useEditorTotalDuration } from '../../store/editorStore';
import { settingsStore } from '../../store/settingsStore';
import { playbackStore } from '../../store/playbackStore';
import { renderJobStore } from '../../store/renderJobStore';
import type { Keyframe } from '../../automation/curve';
import { formatParamValue } from '../../automation/params';
import type { AutomationOwners } from '../../automation/paramAccess';
import { graphScopes, type GraphLaneInfo, type GraphScope, type LaneFocus } from '../../automation/graphLanes';
import {
  applyInterpCommand,
  curvePath,
  fitValueRange,
  frameReadout,
  GRAPH_PAD,
  handlePoint,
  hitKey,
  keyRefId,
  keysInBox,
  moveKeys,
  setHandle,
  snapGraphTime,
  timeToX,
  valueToY,
  xToTime,
  yToValue,
  type GraphSnap,
  type GraphValueMode,
  type GraphView,
  type InterpCommand,
  type KeyRef,
} from '../../automation/graphEditorModel';
import { upsertKeyframe } from '../../timeline/keyframes';
import { automationFrameRate, automationSession, automationSnap, setParamKeyframes } from '../../actions/automationActions';

const WIDTH = 760;
const HEIGHT = 300;
/** Past this many keys the plot draws on a canvas instead of SVG elements. */
const CANVAS_KEY_THRESHOLD = 2000;
const HANDLE_HIT_PX = 6;
const COLORS = ['#4fc3f7', '#ffb74d', '#81c784', '#e57373', '#ba68c8', '#fff176', '#4db6ac', '#f06292'];
const COMMANDS: { id: InterpCommand; label: string; title: string }[] = [
  { id: 'linear', label: 'Linear', title: 'Straight segments out of the selected keys' },
  { id: 'hold', label: 'Hold', title: 'Step: hold each selected key until the next one' },
  { id: 'ease', label: 'Ease', title: 'Bezier with flat handles a third of the way to each neighbour' },
  { id: 'flatten', label: 'Flatten', title: 'Flat tangents through the selected keys (handle times kept)' },
];

type Drag =
  | { kind: 'keys'; x: number; y: number; start: Map<string, readonly Keyframe[]>; primary: KeyRef; session: string }
  | { kind: 'handle'; lane: string; index: number; side: 'in' | 'out'; session: string }
  | { kind: 'box'; x0: number; y0: number; x1: number; y1: number; additive: boolean };

function useOwners(): AutomationOwners {
  const editor = useStore(
    editorStore,
    useShallow((s) => ({
      clips: s.clips,
      textOverlays: s.textOverlays,
      tracks: s.tracks,
      transitions: s.transitions,
      masterBus: s.masterBus,
    })),
  );
  const finishing = useStore(settingsStore, (s) => s.finishing);
  return useMemo(() => ({ ...editor, finishing }), [editor, finishing]);
}

function commit(lane: GraphLaneInfo, keys: readonly Keyframe[], session?: string): void {
  const refused = setParamKeyframes(lane.paramId, lane.target, keys, session);
  if (refused) renderJobStore.getState().setStatus(`Automation: ${refused}.`);
}

function selectedIndices(selected: ReadonlySet<string>, lane: string): Set<number> {
  const out = new Set<number>();
  for (const id of selected) {
    const hash = id.lastIndexOf('#');
    if (id.slice(0, hash) === lane) out.add(Number(id.slice(hash + 1)));
  }
  return out;
}

function snapFor(scope: GraphScope): GraphSnap {
  // Beats are output times; a clip's or a transition's clock snaps to its grid only.
  if (scope.progress) return { fps: 100 };
  if (scope.id !== 'output') return { fps: automationSnap(1).fps };
  return automationSnap(WIDTH / Math.max(scope.duration, 1));
}

function Frame({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const overlayRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div
      className="bus-fx-overlay"
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label="Automation graph editor"
      onMouseDown={(e) => {
        if (e.target === overlayRef.current) onClose();
      }}
    >
      <div className="bus-fx-popup graph-editor">{children}</div>
    </div>,
    document.body,
  );
}

/**
 * The automation graph editor (#369): every keyed lane of one clock scope on
 * a shared time axis, in units or normalized 0 … 1; box select, key and
 * tangent drags (snapped to frames, and to beats with the magnet on),
 * linear / hold / ease / flatten, a frame-accurate readout. SVG up to
 * {@link CANVAS_KEY_THRESHOLD} keys, a canvas beyond. Each drag or command is
 * one undo step.
 */
export function GraphEditor({ focus, onClose }: { focus: LaneFocus | null; onClose: () => void }) {
  const owners = useOwners();
  const total = useEditorTotalDuration();
  const scopes = useMemo(() => graphScopes(owners, total, focus), [owners, total, focus]);
  const focusScope = scopes.find((s) => s.lanes.some((l) => l.paramId === focus?.paramId && l.target.trackId === focus?.target.trackId))?.id;
  const [scopeId, setScopeId] = useState<string | null>(focusScope ?? null);
  const scope = scopes.find((s) => s.id === scopeId) ?? scopes[0];
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [mode, setMode] = useState<GraphValueMode>('normalized');
  const [valueRange, setValueRange] = useState<[number, number] | null>(null);
  const [zoom, setZoom] = useState<[number, number] | null>(null);
  const [box, setBox] = useState<Drag & { kind: 'box' } | null>(null);
  const [readout, setReadout] = useState('');
  const drag = useRef<Drag | null>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const playhead = useStore(playbackStore, (s) => (scope?.id === 'output' ? Math.max(0, s.playheadTime ?? 0) : null));

  const lanes = useMemo(() => (scope ? scope.lanes.filter((l) => !hidden.has(l.id)) : []), [scope, hidden]);
  const colorOf = (id: string) => COLORS[(scope?.lanes.findIndex((l) => l.id === id) ?? 0) % COLORS.length]!;
  const activeLane = lanes.find((l) => l.id === active) ?? lanes[0];
  const view: GraphView = useMemo(() => {
    const [t0, t1] = zoom ?? [0, scope?.duration ?? 1];
    const [v0, v1] =
      valueRange ??
      (lanes.length > 0
        ? [Math.min(...lanes.map((l) => l.param.range[0])), Math.max(...lanes.map((l) => l.param.range[1]))]
        : [0, 1]);
    return { t0, t1, width: WIDTH, height: HEIGHT, mode, v0, v1 };
  }, [zoom, scope, valueRange, lanes, mode]);
  const keyCount = lanes.reduce((n, l) => n + l.keyframes.length, 0);
  const useCanvas = keyCount > CANVAS_KEY_THRESHOLD;
  const rate = automationFrameRate();

  const describe = (lane: GraphLaneInfo, t: number, value: number) =>
    `${lane.label}: ${formatParamValue(lane.param, value)} at ${scope?.progress ? `${(t * 100).toFixed(1)} %` : frameReadout(t, rate)}`;

  const local = (e: { clientX: number; clientY: number }) => {
    const rect = plotRef.current?.getBoundingClientRect();
    const sx = rect && rect.width > 0 ? WIDTH / rect.width : 1;
    const sy = rect && rect.height > 0 ? HEIGHT / rect.height : 1;
    return { x: (e.clientX - (rect?.left ?? 0)) * sx, y: (e.clientY - (rect?.top ?? 0)) * sy };
  };

  const hitHandle = (x: number, y: number) => {
    for (const lane of lanes) {
      for (const index of selectedIndices(selected, lane.id)) {
        for (const side of ['in', 'out'] as const) {
          const p = handlePoint(lane.keyframes, index, side);
          if (p && Math.hypot(timeToX(view, p.t) - x, valueToY(view, lane.param, p.value) - y) <= HANDLE_HIT_PX) {
            return { lane: lane.id, index, side };
          }
        }
      }
    }
    return null;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !scope) return;
    plotRef.current?.focus();
    const { x, y } = local(e);
    const session = automationSession('graph');
    const handle = hitHandle(x, y);
    if (handle) {
      drag.current = { kind: 'handle', ...handle, session };
    } else {
      const hit = hitKey(view, lanes, x, y);
      if (hit) {
        const id = keyRefId(hit);
        let next = new Set(selected);
        if (e.shiftKey) {
          if (next.has(id)) next.delete(id);
          else next.add(id);
        } else if (!next.has(id)) {
          next = new Set([id]);
        }
        setSelected(next);
        setActive(hit.lane);
        drag.current = { kind: 'keys', x, y, primary: hit, session, start: new Map(lanes.map((l) => [l.id, l.keyframes])) };
      } else {
        drag.current = { kind: 'box', x0: x, y0: y, x1: x, y1: y, additive: e.shiftKey };
        setBox(drag.current);
      }
    }
    plotRef.current?.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    const { x, y } = local(e);
    if (!state || !scope) {
      const hit = hitKey(view, lanes, x, y);
      const lane = hit ? lanes.find((l) => l.id === hit.lane) : undefined;
      const key = hit ? lane?.keyframes[hit.index] : undefined;
      setReadout(lane && key ? describe(lane, key.t, key.value) : scope?.progress ? '' : frameReadout(Math.max(0, xToTime(view, x)), rate));
      return;
    }
    if (state.kind === 'box') {
      drag.current = { ...state, x1: x, y1: y };
      setBox(drag.current);
      return;
    }
    if (state.kind === 'handle') {
      const lane = lanes.find((l) => l.id === state.lane);
      if (!lane) return;
      const t = xToTime(view, x);
      const value = yToValue(view, lane.param, y);
      commit(lane, setHandle(lane.keyframes, state.index, state.side, t, value), state.session);
      setReadout(describe(lane, t, value));
      return;
    }
    const primaryLane = lanes.find((l) => l.id === state.primary.lane);
    const primary = state.start.get(state.primary.lane)?.[state.primary.index];
    if (!primaryLane || !primary) return;
    const snapped = snapGraphTime(Math.max(0, primary.t + xToTime(view, x) - xToTime(view, state.x)), snapFor(scope));
    const dt = snapped - primary.t;
    for (const lane of lanes) {
      const indices = selectedIndices(selected, lane.id);
      const start = state.start.get(lane.id);
      if (indices.size === 0 || !start) continue;
      const dv = yToValue(view, lane.param, y) - yToValue(view, lane.param, state.y);
      commit(lane, moveKeys(start, indices, dt, dv, lane.param, 0), state.session);
    }
    setReadout(describe(primaryLane, snapped, primary.value + yToValue(view, primaryLane.param, y) - yToValue(view, primaryLane.param, state.y)));
  };

  const onPointerUp = () => {
    const state = drag.current;
    drag.current = null;
    if (state?.kind === 'box') {
      const hits = keysInBox(view, lanes, { x0: state.x0, y0: state.y0, x1: state.x1, y1: state.y1 });
      setSelected(new Set([...(state.additive ? selected : []), ...hits.map(keyRefId)]));
      setBox(null);
    }
  };

  const onDoubleClick = (e: { clientX: number; clientY: number }) => {
    if (!scope) return;
    const { x, y } = local(e);
    const hit = hitKey(view, lanes, x, y);
    if (hit) {
      const lane = lanes.find((l) => l.id === hit.lane);
      if (lane) commit(lane, lane.keyframes.filter((_, i) => i !== hit.index));
      setSelected(new Set());
      return;
    }
    if (!activeLane) return;
    const t = snapGraphTime(Math.max(0, xToTime(view, x)), snapFor(scope));
    commit(activeLane, upsertKeyframe([...activeLane.keyframes], t, yToValue(view, activeLane.param, y), 1e-6));
  };

  const editSelected = (edit: (keys: readonly Keyframe[], indices: Set<number>, lane: GraphLaneInfo) => Keyframe[]) => {
    const session = automationSession('graphcmd');
    for (const lane of lanes) {
      const indices = selectedIndices(selected, lane.id);
      if (indices.size > 0) commit(lane, edit(lane.keyframes, indices, lane), session);
    }
  };
  const deleteSelected = () => {
    editSelected((keys, indices) => keys.filter((_, i) => !indices.has(i)));
    setSelected(new Set());
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      deleteSelected();
    } else if ((e.key === 'a' || e.key === 'A') && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      setSelected(new Set(lanes.flatMap((l) => l.keyframes.map((_, index) => keyRefId({ lane: l.id, index })))));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const frame = scope?.progress ? 0.01 : rate.den / rate.num;
      const dt = e.key === 'ArrowLeft' ? -frame : e.key === 'ArrowRight' ? frame : 0;
      const step = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
      editSelected((keys, indices, lane) =>
        moveKeys(keys, indices, dt, (step * (lane.param.range[1] - lane.param.range[0])) / (e.shiftKey ? 10 : 100), lane.param, 0),
      );
    }
  };

  const zoomBy = (factor: number) => {
    const center = playhead ?? (view.t0 + view.t1) / 2;
    const span = Math.max(0.01, (view.t1 - view.t0) * factor);
    const t0 = Math.max(0, center - span / 2);
    setZoom([t0, t0 + span]);
  };

  useEffect(() => {
    if (!useCanvas) return;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    for (const lane of lanes) {
      const color = COLORS[(scope?.lanes.indexOf(lane) ?? 0) % COLORS.length]!;
      ctx.strokeStyle = color;
      ctx.lineWidth = lane.id === activeLane?.id ? 2 : 1.25;
      ctx.stroke(new Path2D(curvePath(view, lane.param, lane.keyframes, 2)));
      ctx.fillStyle = color;
      const indices = selectedIndices(selected, lane.id);
      lane.keyframes.forEach((k, i) => {
        const size = indices.has(i) ? 6 : 3;
        ctx.fillRect(timeToX(view, k.t) - size / 2, valueToY(view, lane.param, k.value) - size / 2, size, size);
      });
    }
  }, [useCanvas, lanes, view, selected, scope, activeLane]);

  if (!scope) {
    return (
      <Frame onClose={onClose}>
        <GraphHeader onClose={onClose} />
        <p className="inspector-hint">
          Nothing is automated yet. Use ◇ beside a bus FX field, a finishing parameter or a transition parameter, or show
          a lane bus&apos;s automation row (A on the lane), then open this editor again.
        </p>
      </Frame>
    );
  }

  const selectionCount = selected.size;
  return (
    <Frame onClose={onClose}>
      <GraphHeader onClose={onClose} />
      <div className="graph-editor-toolbar" role="toolbar" aria-label="Graph editor tools">
        <select
          aria-label="Clock scope"
          value={scope.id}
          onChange={(e) => {
            setScopeId(e.target.value);
            setSelected(new Set());
            setZoom(null);
            setValueRange(null);
          }}
        >
          {scopes.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label} ({s.lanes.length})
            </option>
          ))}
        </select>
        <button type="button" className="btn-secondary kf-btn" aria-pressed={mode === 'units'} onClick={() => setMode(mode === 'units' ? 'normalized' : 'units')} title="Show values in their units (shared axis) or each lane normalized to its range">
          {mode === 'units' ? 'Units' : 'Normalized'}
        </button>
        <button type="button" className="btn-secondary kf-btn" title="Zoom in (around the playhead)" onClick={() => zoomBy(0.5)}>
          +
        </button>
        <button type="button" className="btn-secondary kf-btn" title="Zoom out" onClick={() => zoomBy(2)}>
          −
        </button>
        <button
          type="button"
          className="btn-secondary kf-btn"
          title="Fit the view to the keys"
          onClick={() => {
            setZoom(null);
            setValueRange(mode === 'units' ? fitValueRange(lanes) : null);
          }}
        >
          Fit
        </button>
        <span className="graph-editor-sep" aria-hidden="true" />
        {COMMANDS.map((c) => (
          <button
            key={c.id}
            type="button"
            className="btn-secondary kf-btn"
            title={c.title}
            disabled={selectionCount === 0}
            onClick={() => editSelected((keys, indices) => applyInterpCommand(keys, indices, c.id))}
          >
            {c.label}
          </button>
        ))}
        <button type="button" className="btn-secondary kf-btn" disabled={selectionCount === 0} onClick={deleteSelected} title="Delete the selected keys (Delete)">
          Delete
        </button>
      </div>
      <div className="graph-editor-body">
        <ul className="graph-editor-lanes" aria-label="Lanes">
          {scope.lanes.map((lane) => (
            <li key={lane.id} className={lane.id === activeLane?.id ? 'is-active' : undefined}>
              <input
                type="checkbox"
                checked={!hidden.has(lane.id)}
                aria-label={`Show ${lane.label}`}
                onChange={(e) => {
                  const next = new Set(hidden);
                  if (e.target.checked) next.delete(lane.id);
                  else next.add(lane.id);
                  setHidden(next);
                }}
              />
              <button type="button" className="graph-editor-lane" style={{ borderLeftColor: colorOf(lane.id) }} onClick={() => setActive(lane.id)} title="New keys (double-click on empty space) go on the active lane">
                {lane.label} <span className="muted">({lane.keyframes.length})</span>
              </button>
            </li>
          ))}
        </ul>
        <div
          ref={plotRef}
          className="graph-editor-plot"
          tabIndex={0}
          role="application"
          aria-label={`Graph of ${lanes.length} lane${lanes.length === 1 ? '' : 's'}, ${selectionCount} key${selectionCount === 1 ? '' : 's'} selected`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={onDoubleClick}
          onKeyDown={onKeyDown}
        >
          {useCanvas ? (
            <canvas ref={canvasRef} width={WIDTH} height={HEIGHT} className="graph-editor-surface" />
          ) : (
            <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="graph-editor-surface" aria-hidden="true">
              <GraphGrid view={view} progress={scope.progress} />
              {lanes.map((lane) => (
                <GraphLaneSvg
                  key={lane.id}
                  lane={lane}
                  view={view}
                  color={colorOf(lane.id)}
                  active={lane.id === activeLane?.id}
                  selected={selectedIndices(selected, lane.id)}
                />
              ))}
              {playhead !== null && <line className="graph-editor-playhead" x1={timeToX(view, playhead)} x2={timeToX(view, playhead)} y1={0} y2={HEIGHT} />}
              {box && (
                <rect
                  className="graph-editor-box"
                  x={Math.min(box.x0, box.x1)}
                  y={Math.min(box.y0, box.y1)}
                  width={Math.abs(box.x1 - box.x0)}
                  height={Math.abs(box.y1 - box.y0)}
                />
              )}
            </svg>
          )}
        </div>
      </div>
      <p className="graph-editor-readout" aria-live="polite">
        {readout || 'Click a key to select (Shift adds), drag to move, drag empty space to box-select; double-click adds or deletes a key; arrows nudge by a frame.'}
      </p>
    </Frame>
  );
}

function GraphHeader({ onClose }: { onClose: () => void }) {
  return (
    <div className="bus-fx-popup-header">
      <h3>Automation graph editor</h3>
      <button type="button" className="btn-secondary kf-btn" onClick={onClose} aria-label="Close">
        ✕
      </button>
    </div>
  );
}

function GraphGrid({ view, progress }: { view: GraphView; progress: boolean }) {
  const span = view.t1 - view.t0;
  const step = progress ? 0.1 : [0.1, 0.5, 1, 2, 5, 10, 30, 60, 300].find((s) => span / s <= 12) ?? 600;
  const ticks: number[] = [];
  for (let t = Math.ceil(view.t0 / step) * step; t <= view.t1 + 1e-9; t += step) ticks.push(t);
  return (
    <g className="graph-editor-grid">
      {ticks.map((t) => (
        <g key={t.toFixed(4)}>
          <line x1={timeToX(view, t)} x2={timeToX(view, t)} y1={GRAPH_PAD} y2={view.height - GRAPH_PAD} />
          <text x={timeToX(view, t) + 2} y={view.height - 2}>
            {progress ? `${Math.round(t * 100)}%` : `${Number(t.toFixed(2))}s`}
          </text>
        </g>
      ))}
    </g>
  );
}

function GraphLaneSvg({
  lane,
  view,
  color,
  active,
  selected,
}: {
  lane: GraphLaneInfo;
  view: GraphView;
  color: string;
  active: boolean;
  selected: ReadonlySet<number>;
}) {
  const path = useMemo(() => curvePath(view, lane.param, lane.keyframes, 2), [view, lane]);
  return (
    <g className={`graph-editor-lane-g${active ? ' is-active' : ''}`} style={{ color }}>
      <path className="graph-editor-curve" d={path} />
      {lane.keyframes.map((key, index) => {
        const x = timeToX(view, key.t);
        const y = valueToY(view, lane.param, key.value);
        const isSelected = selected.has(index);
        return (
          <g key={index}>
            {isSelected &&
              (['in', 'out'] as const).map((side) => {
                const p = handlePoint(lane.keyframes, index, side);
                if (!p) return null;
                const hx = timeToX(view, p.t);
                const hy = valueToY(view, lane.param, p.value);
                return (
                  <g key={side} className="graph-editor-handle">
                    <line x1={x} y1={y} x2={hx} y2={hy} />
                    <rect x={hx - 3} y={hy - 3} width={6} height={6} />
                  </g>
                );
              })}
            <rect
              className={`graph-editor-key${isSelected ? ' is-selected' : ''}`}
              x={x - (isSelected ? 4.5 : 3.5)}
              y={y - (isSelected ? 4.5 : 3.5)}
              width={isSelected ? 9 : 7}
              height={isSelected ? 9 : 7}
              transform={`rotate(45 ${x} ${y})`}
            />
          </g>
        );
      })}
    </g>
  );
}
