import { useEffect, useRef, useState, forwardRef } from 'react';
import { RenderPlanAudioNotes } from './audio/RenderPlanAudioNotes';
import type { BrowserCapabilities } from '../export/featureDetector';
import { detectCapabilities } from '../export/featureDetector';
import { fetchDemoClips } from '../media/demoClips';
import { importFromDrive } from '../actions/segments/driveImport';
import { describeEncoderBadge } from '../export/encoderPathLabel';
import { ProgressBar } from './ProgressBar';
import { FileMenu } from './interchange/FileMenu';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { settingsActions, settingsStore, useCanRedo, useCanUndo, useRedoLabel, useUndoLabel } from '../store';
import { renderJobStore } from '../store/renderJobStore';
import { renderCacheStore } from '../store/renderCacheStore';

interface Props {
  onAddClips: (files: File[]) => void | Promise<void>;
  onMerge: () => void;
  /** Offload resolution-normalization + concat to the HuggingFace GPU space. */
  onGpuStitch?: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onSaveProject: () => void;
  onLoadProject: (file: File) => void;
  onTriggerLoadDialog?: () => void;
  onShowKeyboardShortcuts?: () => void;
  onDebugResetFFmpeg?: () => void;
  /** Called when the user clicks "Retry FFmpeg load" after a failed/stuck load. */
  onRetryFfmpegLoad?: () => void;
  /** Optional: copy last FFmpeg logs + context for support / bug reports. */
  onCopyDebugInfo?: () => void;
}

export const Toolbar = forwardRef<{ triggerLoadDialog: () => void }, Props>(function Toolbar(
  {
    onAddClips,
    onMerge,
    onGpuStitch,
    onUndo,
    onRedo,
    onSaveProject,
    onLoadProject,
    onShowKeyboardShortcuts,
    onDebugResetFFmpeg,
    onRetryFfmpegLoad,
    onCopyDebugInfo,
  },
  ref,
) {
  const canUndo = useCanUndo();
  const canRedo = useCanRedo();
  const undoLabel = useUndoLabel();
  const redoLabel = useRedoLabel();
  const { forceFFmpeg, useCanvasRenderer, audioReactive, forceReencode } = useStore(
    settingsStore,
    useShallow((s) => ({
      forceFFmpeg: s.forceFFmpeg,
      useCanvasRenderer: s.useCanvasRenderer,
      audioReactive: s.audioReactive,
      forceReencode: s.forceReencode,
    })),
  );
  const {
    ffmpegLoading,
    ffmpegLoadFailed,
    status,
    progressStage,
    progressValue,
    progressIndeterminate,
    isRendering,
    renderPlan,
  } = useStore(
    renderJobStore,
    useShallow((s) => ({
      ffmpegLoading: s.ffmpegLoading,
      ffmpegLoadFailed: s.ffmpegFailed,
      status: s.status,
      progressStage: s.progressStage,
      progressValue: s.progressValue,
      progressIndeterminate: s.progressIndeterminate,
      isRendering: s.isRendering,
      renderPlan: s.renderPlan,
    })),
  );
  const onToggleCanvasRenderer = settingsActions.setUseCanvasRenderer;
  const onToggleAudioReactive = settingsActions.setAudioReactive;
  const onToggleForceReencode = settingsActions.setForceReencode;
  const clipInputRef = useRef<HTMLInputElement>(null);
  const projectFileInputRef = useRef<HTMLInputElement>(null);
  const [caps, setCaps] = useState<BrowserCapabilities | null>(null);

  // Expose triggerLoadDialog via imperative ref
  useEffect(() => {
    if (ref) {
      if (typeof ref === 'function') {
        ref({ triggerLoadDialog: () => projectFileInputRef.current?.click() });
      } else {
        ref.current = { triggerLoadDialog: () => projectFileInputRef.current?.click() };
      }
    }
  }, [ref]);

  useEffect(() => {
    detectCapabilities().then(setCaps).catch(() => {});
  }, []);

  const handleClipChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length > 0) void onAddClips(files);
    e.target.value = '';
  };

  const handleLoadDemo = async () => {
    const { setStatus } = renderJobStore.getState();
    setStatus('Loading demo clips...');
    try {
      await onAddClips(await fetchDemoClips());
    } catch (err) {
      setStatus(`Could not load the demo clips: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleImportFromDrive = async () => {
    const { setStatus } = renderJobStore.getState();
    setStatus('Opening Google Drive…');
    try {
      setStatus(await importFromDrive());
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const handleProjectFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) onLoadProject(file);
    e.target.value = '';
  };

  const mediaRecorderAvailable = caps?.mediaRecorderMp4 ?? typeof MediaRecorder !== 'undefined';

  const encoderBadge = describeEncoderBadge(caps, { useCanvasRenderer, forceFFmpeg });

  const gpuTitle = caps
    ? `Rescaling exports auto-use hardware H.264 when available (WebCodecs/WebGPU), with FFmpeg audio mux and CPU fallback. WebCodecs: ${caps.webcodecs ? 'yes' : 'no'} · Hardware H.264: ${caps.hardwareH264 ? 'yes' : 'no'} · WebGPU: ${caps.webgpu ? 'yes' : 'no'} · MediaRecorder: ${caps.mediaRecorderMp4 ? 'yes' : 'no'}`
    : 'Detecting capabilities...';

  return (
    <>
      <div className="toolbar">
        <label className="button-like">
          Add clips (MP4 / WAV / MP3 / JPG / PNG / WEBP)
          <input
            ref={clipInputRef}
            type="file"
            accept="video/mp4,video/quicktime,video/webm,video/x-matroska,audio/wav,audio/x-wav,audio/mpeg,image/jpeg,image/png,image/webp,.mp4,.mov,.webm,.mkv,.wav,.mp3,.jpg,.jpeg,.png,.webp"
            multiple
            onChange={handleClipChange}
          />
        </label>
        <button
          type="button"
          className="btn-secondary"
          onClick={handleImportFromDrive}
          title="Pick video or audio from Google Drive. Only a reference is kept; nothing is downloaded into the browser."
        >
          Import from Drive
        </button>
        <button
          type="button"
          className="btn-secondary"
          onClick={handleLoadDemo}
          title="Add two short built-in clips to try trimming, splitting, transitions and export without your own media"
        >
          Load demo clips
        </button>
        <button
          type="button"
          className="btn-primary"
          onClick={onMerge}
          aria-keyshortcuts="r"
          title="Render merge (R)"
        >
          ▶ Render
        </button>
        {onGpuStitch && (
          <button
            type="button"
            onClick={onGpuStitch}
            disabled={isRendering}
            title="Remote concat (ignores timeline compositing): sequences base-lane clips at one resolution on the HuggingFace GPU space via native FFmpeg. Refuses to run when the timeline has transitions, PiP/overlay lanes, finishing, keys, captions, or text overlays — use Render for those."
          >
            ☁ Remote Concat
          </button>
        )}
        {onUndo && (
          <button
            type="button"
            onClick={onUndo}
            disabled={!canUndo}
            aria-keyshortcuts="ctrl+z"
            title={`${undoLabel ? `Undo ${undoLabel}` : 'Undo last edit'} (Ctrl/Cmd+Z)`}
          >
            ↩ Undo
          </button>
        )}
        {onRedo && (
          <button
            type="button"
            onClick={onRedo}
            disabled={!canRedo}
            aria-keyshortcuts="ctrl+shift+z"
            title={`${redoLabel ? `Redo ${redoLabel}` : 'Redo last edit'} (Ctrl/Cmd+Shift+Z)`}
          >
            ↪ Redo
          </button>
        )}
        <button
          type="button"
          onClick={onSaveProject}
          aria-keyshortcuts="ctrl+s"
          title="Save local project (Ctrl/Cmd+S)"
        >
          Save project
        </button>
        <button
          type="button"
          onClick={() => projectFileInputRef.current?.click()}
          aria-keyshortcuts="l"
          title="Load local project (L)"
        >
          Load project
        </button>
        <input
          ref={projectFileInputRef}
          type="file"
          accept="application/json"
          hidden
          onChange={handleProjectFileChange}
        />
        <FileMenu />
        <button
          type="button"
          onClick={onShowKeyboardShortcuts}
          aria-keyshortcuts="?"
          title="Show keyboard shortcuts (?)"
        >
          ⌨️ Help
        </button>

        {/* Reset FFmpeg — frees VFS memory and resets the engine for recovery */}
        {onDebugResetFFmpeg && (
          <button
            type="button"
            onClick={onDebugResetFFmpeg}
            title="Reset FFmpeg engine and free VFS memory (use if renders hang or after repeated failures)"
          >
            🔄 Reset FFmpeg
          </button>
        )}

        {/* Retry FFmpeg load — shown prominently when the last load failed, or during loading */}
        {onRetryFfmpegLoad && (ffmpegLoadFailed || ffmpegLoading) && (
          <button
            type="button"
            onClick={onRetryFfmpegLoad}
            disabled={ffmpegLoading}
            title={ffmpegLoadFailed ? 'FFmpeg failed to load — click to retry' : 'FFmpeg is loading…'}
            style={{
              background: ffmpegLoadFailed ? 'var(--danger, #c0392b)' : undefined,
              color: ffmpegLoadFailed ? '#fff' : undefined,
              fontWeight: 'bold',
            }}
          >
            {ffmpegLoading ? '⏳ Loading FFmpeg…' : '⚠️ Retry FFmpeg load'}
          </button>
        )}
        {onCopyDebugInfo && (
          <button
            type="button"
            onClick={onCopyDebugInfo}
            title="Copy last FFmpeg logs + render plan + browser context (great for bug reports)"
          >
            📋 Copy Debug
          </button>
        )}
        {onCopyDebugInfo && (
          <button
            type="button"
            onClick={() => {
              void renderCacheStore
                .getState()
                .clear()
                .then(
                  () => renderJobStore.getState().setStatus('Render cache cleared.'),
                  (err: unknown) =>
                    renderJobStore
                      .getState()
                      .setStatus(`Could not clear the render cache: ${err instanceof Error ? err.message : String(err)}`),
                );
            }}
            title="Remove every cached render segment (the next export renders everything again)"
          >
            🗑 Clear render cache
          </button>
        )}

        {/* Encoder / renderer controls */}
        <div className="encoder-badge" title={gpuTitle}>
          <span className="encoder-indicator">{encoderBadge.label}</span>
          {encoderBadge.webgpuUnavailable && (
            <span
              className="encoder-indicator encoder-indicator--warn"
              title="WebGPU could not be initialised, so the GPU preview and compositor export are unavailable."
            >
              WebGPU unavailable
            </span>
          )}

          {/* Canvas renderer toggle (requires MediaRecorder) */}
          {mediaRecorderAvailable && (
            <label className="encoder-toggle-label" title="Use canvas compositor with audio-reactive effects">
              <input
                type="checkbox"
                checked={useCanvasRenderer}
                onChange={(e) => onToggleCanvasRenderer(e.target.checked)}
              />
              Canvas
            </label>
          )}

          {/* Audio-reactive sub-toggle (only shown when canvas is active) */}
          {useCanvasRenderer && (
            <label className="encoder-toggle-label" title="Enable audio-reactive visual effects (bass-driven glow)">
              <input
                type="checkbox"
                checked={audioReactive}
                onChange={(e) => onToggleAudioReactive(e.target.checked)}
              />
              Audio FX
            </label>
          )}

          {/* Force re-encode toggle */}
          <label className="encoder-toggle-label" title="Force re-encoding even when lossless concat is available">
            <input
              type="checkbox"
              checked={forceReencode}
              onChange={(e) => onToggleForceReencode(e.target.checked)}
            />
            Force re-encode
          </label>
        </div>
      </div>
      {isRendering && (
        <ProgressBar
          stage={progressStage}
          progress={progressValue}
          indeterminate={progressIndeterminate}
        />
      )}
      {renderPlan && !isRendering && (
        <>
          <p className="render-plan-info">
            Render plan: {renderPlan.description} ({renderPlan.reason})
          </p>
          {renderPlan.overlayKeying === 'gpu' && (
            <p className="render-plan-info">
              Chroma / luma key applied on the GPU compositor — matches the preview.
            </p>
          )}
          {renderPlan.overlayKeying === 'ffmpeg' && (
            <p className="render-plan-info">
              Chroma / luma key applied via the FFmpeg <code>chromakey</code> fallback.
            </p>
          )}
          {renderPlan.overlayKeying === 'unsupported' && (
            <p className="render-plan-warning" role="alert">
              ⚠ Chroma / luma key skipped — the Canvas (MediaRecorder) renderer plays
              clips back rather than compositing, so it has no keying step. Turn off the
              Canvas renderer to key on the GPU, or use Force FFmpeg.
            </p>
          )}
          {renderPlan.pictureTransform === 'gpu' && (
            <p className="render-plan-info">
              Rotation / scale applied on the GPU compositor — matches the preview, transitions
              included.
            </p>
          )}
          {renderPlan.pictureTransform === 'ffmpeg' && (
            <p
              className={renderPlan.pictureTransformGaps ? 'render-plan-warning' : 'render-plan-info'}
              role={renderPlan.pictureTransformGaps ? 'alert' : undefined}
            >
              {renderPlan.pictureTransformGaps ? '⚠ ' : ''}Rotation / scale applied via the FFmpeg{' '}
              <code>scale</code> + <code>rotate</code> fallback.
              {renderPlan.pictureTransformGaps &&
                ` Not reproduced: ${renderPlan.pictureTransformGaps.join('; ')}. Turn off Force FFmpeg to render it as previewed.`}
            </p>
          )}
          {renderPlan.wideColor === 'ignored' && (
            <p className="render-plan-warning" role="alert">
              ⚠ Display P3 and HDR10 are GPU-only. This encode is Rec.709 SDR — turn off
              Force FFmpeg and the Canvas renderer to keep the chosen output.
            </p>
          )}
          {renderPlan.shaderTextFallbackApplied && renderPlan.shaderTextOverlays && (
            <p className="render-plan-warning" role="alert">
              ⚠ Shader-filled text overlay{renderPlan.shaderTextOverlays.length > 1 ? 's' : ''}{' '}
              {renderPlan.shaderTextOverlays.map((o) => `"${o.text}"`).join(', ')} rendered as
              solid color — FFmpeg export doesn't support shader fills. Switch Fill to Solid on{' '}
              {renderPlan.shaderTextOverlays.length > 1 ? 'these overlays' : 'this overlay'}, or
              use the GPU render path (avoid Force FFmpeg / Canvas renderer) to preserve the
              shader look.
            </p>
          )}
          {!renderPlan.shaderTextFallbackApplied &&
            renderPlan.shaderTextFallbackRisk &&
            renderPlan.shaderTextOverlays && (
              <p className="render-plan-warning" role="alert">
                ⚠ This render is expected to fall back to solid color for shader-filled text
                overlay{renderPlan.shaderTextOverlays.length > 1 ? 's' : ''}{' '}
                {renderPlan.shaderTextOverlays.map((o) => `"${o.text}"`).join(', ')} — avoid
                Force FFmpeg / Canvas renderer to preserve the shader look.
              </p>
            )}
          {renderPlan.refusal && (
            <p className="render-plan-warning" role="alert">
              ⚠ {renderPlan.refusal}
            </p>
          )}
          <RenderPlanAudioNotes plan={renderPlan} />
          {renderPlan.ffmpegFinishingGaps && renderPlan.ffmpegFinishingGaps.length > 0 && (
            <p className="render-plan-warning" role="alert">
              ⚠ {renderPlan.ffmpegFinishingGaps.join(' and ')}{' '}
              {renderPlan.ffmpegFinishingGaps.length > 1 ? 'are' : 'is'} WebGPU-only — the FFmpeg
              render path skips {renderPlan.ffmpegFinishingGaps.length > 1 ? 'them' : 'it'}. Avoid
              Force FFmpeg to keep this finishing.
            </p>
          )}
        </>
      )}
      <p aria-live="polite" style={{ minHeight: '1.4rem', color: 'var(--muted)', margin: '0.5rem 0 0' }}>
        {status}
      </p>
    </>
  );
});
