import { memo, useCallback, useMemo, useRef, type CSSProperties, type DragEvent, type TouchEvent } from 'react';
import type { ClipAutomation, ClipTransition } from '../types';
import {
  editorActions,
  useEditorClipGroups,
  useEditorClips,
  useEditorMasterAudioMarkers,
  useEditorTransitions,
  useIsClipSelected,
} from '../store';
import { usePlayheadTime } from '../hooks/usePlayheadTime';
import { resolveClipLocalTimeAtGlobal } from '../composition/previewComposition';
import { WaveformCanvas } from './WaveformCanvas';
import { SpeedAutomationLane } from './SpeedAutomationLane';
import { SpeedCurveOverlay } from './SpeedCurveOverlay';
import SyncMarkerLane from './SyncMarkerLane';
import type { VirtualClipLayout } from '../timeline/timelineClipTypes';
import { normalizeClipAutomation } from '../timeline/clipAutomation';
import { remapWaveformPeaks } from '../timeline/automation';
import { clipHasRateAutomation, sampleRemapCurve } from '../timeline/timeRemap';
import { clipHasLoop, getClipLoopCount } from '../timeline/playbackRate';
import { isSequenceClip } from '../timeline/sequenceResolve';
import { renderJobStore } from '../store/renderJobStore';

const TRANSITION_COLORS: Record<string, string> = {
  none: 'var(--border)',
  dissolve: '#7c4dff',
  motion: '#f06292',
  morph: '#26c6da',
};

/** Horizontal distance (px) required to trigger a swipe-swap. */
const SWIPE_THRESHOLD_PX = 48;
/** Max vertical movement (px) allowed for a gesture to still count as horizontal swipe. */
const SWIPE_VERTICAL_TOLERANCE_PX = 36;
/** Hold duration (ms) before starting a drag-reorder (long-press). */
const LONG_PRESS_MS = 420;

interface Props {
  layout: VirtualClipLayout;
  style: CSSProperties;
  /** Whether this row's clip is the one currently being dragged (see `useIsClipSelected`). */
  isDragging: boolean;
  thumbs?: string[] | undefined;
  waves?: Float32Array | undefined;
  transition?: ClipTransition | undefined;
  showTransition: boolean;
  clipCount: number;
  /**
   * Holding lane is locked (#168 Phase A): drag, swipe-swap and delete are
   * disabled here as well as in the store, so the row never offers an edit that
   * would be refused.
   */
  locked?: boolean | undefined;
  onMoveUp: (index: number) => void;
  onMoveDown: (index: number) => void;
  onDelete: (id: string) => void;
  onEditTransition: (transition: ClipTransition) => void;
  onDragStart: (e: DragEvent, index: number) => void;
  onDragEnd: () => void;
  /** Called on long-press to begin full drag-reorder. */
  onTouchStart: (index: number) => void;
  /** When true, show the Cubase-style speed remapping lane under the clip. */
  showSpeedLane?: boolean | undefined;
  /** When true, draw audio waveform on video clips (lip-sync mode). */
  showVideoWaveform?: boolean | undefined;
}

function VirtualClipBlockImpl({
  layout,
  style,
  isDragging,
  thumbs,
  waves,
  transition,
  showTransition,
  clipCount,
  locked = false,
  onMoveUp,
  onMoveDown,
  onDelete,
  onEditTransition,
  onDragStart,
  onDragEnd,
  onTouchStart,
  showSpeedLane = false,
  showVideoWaveform = false,
}: Props) {
  const { clip, index, duration, start: clipOutputStart } = layout;
  const isSelected = useIsClipSelected(clip.id);
  const playheadTime = usePlayheadTime();
  const clips = useEditorClips();
  const clipGroups = useEditorClipGroups();
  const transitions = useEditorTransitions();
  const masterAudioMarkers = useEditorMasterAudioMarkers();
  const playheadLocal = useMemo(() => {
    if (!isSelected || playheadTime === null) return null;
    const resolved = resolveClipLocalTimeAtGlobal(
      clips,
      clipGroups,
      transitions,
      clip.id,
      playheadTime,
    );
    return resolved?.localTime ?? null;
  }, [clip.id, clipGroups, clips, isSelected, playheadTime, transitions]);
  const isSequence = isSequenceClip(clip);
  const isLoadingThumbs = clip.kind === 'video' && !isSequence && thumbs === undefined;
  const isLoadingWave = clip.kind === 'audio' && waves === undefined;
  const layerIndex = clip.layerIndex ?? 0;
  const isOverlay = layerIndex > 0;
  const speedOpen = showSpeedLane && isSelected;
  const hasRateCurve = clipHasRateAutomation(clip);

  const displayWaves = useMemo(() => {
    if (!waves) return undefined;
    if (!hasRateCurve) return waves;
    return remapWaveformPeaks(waves, clip, waves.length);
  }, [waves, clip, hasRateCurve]);

  const remapCurve = useMemo(
    () => (hasRateCurve ? sampleRemapCurve(clip, Math.max(32, Math.floor(layout.width / 4))) : undefined),
    [clip, hasRateCurve, layout.width],
  );

  const handleSpeedChange = useCallback(
    (automation: ClipAutomation | undefined) => {
      editorActions.pushHistoryDebounced(`speed-lane:${clip.id}`, `Edit speed of ${clip.title}`);
      const next = normalizeClipAutomation(automation);
      editorActions.setClips((prev) =>
        prev.map((c) => {
          if (c.id !== clip.id) return c;
          if (!next) {
            const { automation: _removed, ...rest } = c;
            return rest;
          }
          return { ...c, automation: next };
        }),
      );
    },
    [clip.id, clip.title],
  );

  const handleSyncMarkersChange = useCallback(
    (markers: import('../types').SyncMarker[]) => {
      editorActions.pushHistoryDebounced(`sync-markers:${clip.id}`, `Edit sync markers of ${clip.title}`);
      editorActions.setClips((prev) =>
        prev.map((c) => (c.id === clip.id ? { ...c, syncMarkers: markers } : c)),
      );
    },
    [clip.id, clip.title],
  );

  // Touch / swipe-swap state (kept in refs so the memoized component stays pure).
  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const didLongPressRef = useRef(false);
  const didSwipeRef = useRef(false);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const handleTouchStart = useCallback(
    (e: TouchEvent) => {
      const t = e.touches[0];
      if (e.touches.length !== 1 || !t) return;
      touchStartRef.current = { x: t.clientX, y: t.clientY, time: Date.now() };
      didLongPressRef.current = false;
      didSwipeRef.current = false;
      clearLongPress();
      longPressTimerRef.current = setTimeout(() => {
        didLongPressRef.current = true;
        onTouchStart(index); // start the parent drag-reorder
        // Optional haptic feedback when available
        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          try {
            navigator.vibrate(12);
          } catch {
            /* ignore */
          }
        }
      }, LONG_PRESS_MS);
    },
    [clearLongPress, index, onTouchStart],
  );

  const handleTouchMove = useCallback(
    (e: TouchEvent) => {
      const t = e.touches[0];
      if (!touchStartRef.current || e.touches.length !== 1 || !t) return;
      const dx = t.clientX - touchStartRef.current.x;
      const dy = t.clientY - touchStartRef.current.y;
      // Cancel long-press as soon as the finger moves meaningfully.
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
        clearLongPress();
      }
    },
    [clearLongPress],
  );

  const handleTouchEnd = useCallback(
    (e: TouchEvent) => {
      clearLongPress();
      const start = touchStartRef.current;
      touchStartRef.current = null;
      if (!start || didLongPressRef.current) {
        // Long-press already handed control to the parent drag system.
        return;
      }
      // Use the last known touch (or changedTouches[0]) for end position.
      const endTouch = e.changedTouches[0];
      if (!endTouch) return;
      const dx = endTouch.clientX - start.x;
      const dy = endTouch.clientY - start.y;
      const elapsed = Date.now() - start.time;

      // Quick horizontal swipe → adjacent swap.
      if (
        elapsed < 600 &&
        Math.abs(dx) >= SWIPE_THRESHOLD_PX &&
        Math.abs(dy) <= SWIPE_VERTICAL_TOLERANCE_PX
      ) {
        didSwipeRef.current = true;
        e.preventDefault(); // stop synthetic click
        if (dx < 0) {
          // Swipe left → move clip left (toward earlier position)
          if (index > 0) onMoveUp(index);
        } else {
          // Swipe right → move clip right (toward later position)
          if (index < clipCount - 1) onMoveDown(index);
        }
      }
    },
    [clearLongPress, clipCount, index, onMoveDown, onMoveUp],
  );

  const handleTouchCancel = useCallback(() => {
    clearLongPress();
    touchStartRef.current = null;
    didLongPressRef.current = false;
    didSwipeRef.current = false;
  }, [clearLongPress]);

  const handleClick = useCallback(() => {
    // Suppress the click that follows a swipe or long-press so we don't
    // accidentally change selection right after a reorder gesture.
    if (didSwipeRef.current || didLongPressRef.current) {
      didSwipeRef.current = false;
      didLongPressRef.current = false;
      return;
    }
    editorActions.setSelectedClipId(clip.id);
  }, [clip.id]);

  // Double-click a sequence clip to open its sequence (breadcrumb above the timeline).
  const handleDoubleClick = useCallback(() => {
    const sequenceId = clip.source?.sequenceId;
    if (!sequenceId) return;
    const refused = editorActions.enterSequence(sequenceId);
    if (refused) renderJobStore.getState().setStatus(refused);
  }, [clip.source?.sequenceId]);

  return (
    <>
      {showTransition && transition && (
        <button
          type="button"
          className={`transition-zone transition-zone--overlay${transition.type !== 'none' ? ' active' : ''}`}
          style={{
            left: layout.start - 12,
            '--tz-color': TRANSITION_COLORS[transition.type],
          } as CSSProperties}
          onClick={() => onEditTransition(transition)}
          title={`Transition: ${transition.type}${transition.type !== 'none' ? ` (${transition.duration}s)` : ''}`}
          aria-label={`Edit transition between clips ${index} and ${index + 1}`}
        >
          <span className="tz-icon">⬡</span>
          {transition.type !== 'none' && (
            <span className="tz-label">{transition.duration}s</span>
          )}
        </button>
      )}

      <div
        className={`timeline-clip-wrapper${isDragging ? ' is-dragging' : ''}`}
        style={style}
        data-clip-index={index}
        draggable={!locked}
        onDragStart={(e) => {
          if (locked) {
            e.preventDefault();
            return;
          }
          onDragStart(e, index);
        }}
        onDragEnd={onDragEnd}
        onTouchStart={locked ? undefined : handleTouchStart}
        onTouchMove={locked ? undefined : handleTouchMove}
        onTouchEnd={locked ? undefined : handleTouchEnd}
        onTouchCancel={locked ? undefined : handleTouchCancel}
      >
        <SyncMarkerLane
          markers={clip.syncMarkers ?? []}
          duration={duration}
          width={layout.width}
          laneType="video"
          clipId={clip.id}
          onUpdateMarkers={handleSyncMarkersChange}
        />
        <div
          className={`timeline-clip${clip.kind === 'audio' ? ' timeline-clip--audio' : ''}${
            isSelected ? ' selected' : ''
          }${isOverlay ? ' timeline-clip--pip' : ''}${locked ? ' timeline-clip--locked' : ''}${
            isSequence ? ' timeline-clip--sequence' : ''
          }${clip.offline ? ' timeline-clip--offline' : ''}`}
          onClick={handleClick}
          onDoubleClick={isSequence ? handleDoubleClick : undefined}
          title={
            clip.offline
              ? `${clip.title}\nMedia offline: ${clip.offline.fileName} — relink it with File → Relink media…`
              : isSequence
              ? `${clip.title}\nNested sequence — double-click to open it.${locked ? '\n🔒 This lane is locked.' : ''}`
              : locked
              ? `${clip.title}\n🔒 This lane is locked — unlock it in the lane header to trim, drag or delete.`
              : isOverlay
                ? `${clip.title}\nOverlay on video lane ${layerIndex} — composites above the lanes below it, at ${(clip.timelineStart ?? 0).toFixed(2)}s on the output.\n\nSwipe left/right to swap with neighbor, or long-press then drag to reorder.`
                : `${clip.title}\n\nSwipe left/right to swap with neighbor, or long-press then drag to reorder.`
          }
        >
          {clip.kind === 'video' ? (
            <div className={`timeline-thumbs${isLoadingThumbs ? ' is-loading' : ''}`}>
              {isSequence && <span className="timeline-sequence-icon" aria-hidden="true">▣</span>}
              {/* An offline clip has no media: the cached strips (keyed by id) would be stale. */}
              {clip.offline ? null : (thumbs?.map((src, ti) => <img key={ti} src={src} alt="" />) ?? null)}
              {!clip.offline && (showVideoWaveform || hasRateCurve) && displayWaves && (
                <div className="timeline-video-waveform">
                  <WaveformCanvas peaks={displayWaves} height={40} remapCurve={remapCurve} />
                </div>
              )}
              {hasRateCurve && (
                <SpeedCurveOverlay
                  clip={clip}
                  width={layout.width}
                  durationSec={duration}
                />
              )}
            </div>
          ) : (
            <div className={`timeline-waveform${isLoadingWave ? ' is-loading' : ''}`}>
              {displayWaves && !clip.offline ? (
                <WaveformCanvas peaks={displayWaves} height={54} remapCurve={remapCurve} />
              ) : (
                <span className="waveform-loading-icon">♫</span>
              )}
              {hasRateCurve && (
                <SpeedCurveOverlay
                  clip={clip}
                  width={layout.width}
                  durationSec={duration}
                />
              )}
            </div>
          )}

          <div className="timeline-clip-footer">
            <span
              className="timeline-drag-handle"
              role="img"
              aria-label="Drag handle — long-press then drag to reorder, or swipe left/right to swap"
              title="Long-press + drag to reorder · swipe ←/→ to swap"
            >
              ⠿
            </span>

            {isOverlay && (
              <span
                className="timeline-clip-badge"
                title={`Overlay on video lane ${layerIndex}. Stacking order is lane order; this clip appears at ${(clip.timelineStart ?? 0).toFixed(2)}s on the output.`}
              >
                PiP · L{layerIndex}
              </span>
            )}

            {clip.offline && (
              <span className="timeline-clip-badge timeline-clip-badge--offline" title={`Media offline: ${clip.offline.fileName}`}>
                OFFLINE
              </span>
            )}

            {isSequence && (
              <span
                className="timeline-clip-badge timeline-clip-badge--sequence"
                title="Nested sequence — double-click to open it"
              >
                SEQ
              </span>
            )}

            {clipHasRateAutomation(clip) && (
              <span className="timeline-clip-badge timeline-clip-badge--speed" title="Speed remapping automation">
                Speed
              </span>
            )}

            {clipHasLoop(clip) && (
              <span
                className="timeline-clip-badge timeline-clip-badge--loop"
                title={`Plays the trimmed + sped-up window ${getClipLoopCount(clip)} times`}
              >
                ×{getClipLoopCount(clip)}
              </span>
            )}

            <span className="timeline-clip-label">
              {index + 1}. {clip.title}
            </span>

            <span className="timeline-clip-dur">{duration.toFixed(1)}s</span>

            <span className="timeline-clip-btns">
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onMoveUp(index); }}
                disabled={locked || index === 0}
                aria-label="Move clip left"
              >
                ←
              </button>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onMoveDown(index); }}
                disabled={locked || index === clipCount - 1}
                aria-label="Move clip right"
              >
                →
              </button>
              <button
                type="button"
                className="project-delete-btn"
                onClick={(e) => { e.stopPropagation(); onDelete(clip.id); }}
                disabled={locked}
                title={locked ? 'Track is locked' : 'Delete clip'}
                aria-label="Delete clip"
              >
                ×
              </button>
            </span>
          </div>
        </div>
        {speedOpen && (
          <div
            className="timeline-speed-lane-wrap"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <SpeedAutomationLane
              clip={clip}
              width={layout.width}
              durationSec={duration}
              playheadLocal={playheadLocal}
              clipOutputStart={clipOutputStart}
              masterMarkers={masterAudioMarkers}
              onChange={handleSpeedChange}
            />
          </div>
        )}
      </div>
    </>
  );
}

/**
 * Memoized so that selecting a different clip (or editing one clip's data)
 * only re-renders the affected row(s), not every row in the timeline —
 * critical once timelines have hundreds of clips (#150).
 */
export const VirtualClipBlock = memo(VirtualClipBlockImpl);
