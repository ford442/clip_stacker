import type {
  Clip,
  ClipGroup,
  ClipTransition,
  ExportSettings,
  RenderPlan,
  TextOverlay,
} from '../types';
import {
  getLastFfmpegCommand,
  getLastFfmpegError,
  getLastFfmpegFilterComplex,
  getLastFfmpegLogs,
  getFfmpegEnvironmentDiagnostics,
} from '../ffmpeg/ffmpegService';
import { getGpuErrorLog, peekGpuFeatures } from '../webgpu/gpuDevice';
import {
  formatGpuProfile,
  getGpuProfileSnapshot,
  isGpuProfilingRequested,
} from '../webgpu/gpuProfiler';
import { previewMetrics } from '../composition/previewMetrics';
import { getPublishedWebGpuProbe } from '../webgpu/webgpuProbe';
import { formatGpuChoreDiagnostics } from '../gpu-chores/diagnostics';
import { formatMediaEngineDiagnostics } from '../wasm/mediaEngine';
import { getLastEncoderColorSpace, getLastResolvedEncoderCodec } from '../export/webcodecsCodec';
import { getLastDecoderAcceleration } from '../export/webcodecsDecoder';
import { getColorDebugSnapshot, type ColorManagementSettings } from '../finishing/colorManagement';
import { getAudioPlaybackManager } from '../playback/playbackManager';
import { WorkerCrashedError, getWorkerCrashLog } from '../workers/workerRpc';
import { renderCacheStore } from '../store/renderCacheStore';
import { BUILD_ID, COMMIT_SHA } from '../utils/buildId';
import { formatBytes, getCurrentMemoryUsage, getMemoryLimit } from '../utils/memory';
import { storageEstimateLines, type StorageEstimateInfo } from '../utils/storageEstimate';
import { getDecoderFallbackLog } from '../media/decoderFallbackLog';

export interface DebugReportContext {
  status: string;
  renderPlan: RenderPlan | null;
  encoderPath: string;
  clips: Clip[];
  clipGroups: ClipGroup[];
  transitions: ClipTransition[];
  textOverlays: TextOverlay[];
  exportSettings: ExportSettings;
  colorManagement?: ColorManagementSettings;
  error?: unknown;
  /** `readStorageEstimate()`, awaited by the caller (the report itself is synchronous). */
  storage?: StorageEstimateInfo | null;
}

function formatClipSummary(clip: Clip, index: number): string {
  const trimEnd = Number.isFinite(clip.trimEnd) ? clip.trimEnd : clip.duration;
  const effects: string[] = [];
  if (clip.videoFadeIn > 0) effects.push(`vFadeIn=${clip.videoFadeIn}s`);
  if (clip.videoFadeOut > 0) effects.push(`vFadeOut=${clip.videoFadeOut}s`);
  if (clip.audioFadeIn > 0) effects.push(`aFadeIn=${clip.audioFadeIn}s`);
  if (clip.audioFadeOut > 0) effects.push(`aFadeOut=${clip.audioFadeOut}s`);
  if (clip.rifeProcessed) effects.push(`RIFE×${clip.rifeMultiplier ?? '?'}`);
  if ((clip.layerIndex ?? 0) > 0) effects.push(`layer=${clip.layerIndex}`);
  if (clip.volume !== undefined && clip.volume !== 1) {
    effects.push(`vol=${clip.volume}`);
  }
  if (clip.playbackRate !== undefined && clip.playbackRate !== 1) {
    effects.push(`speed=${clip.playbackRate}x`);
  }
  const effectStr = effects.length > 0 ? ` | effects: ${effects.join(', ')}` : '';
  return (
    `${index + 1}. "${clip.title}" (${clip.kind}) ` +
    `[${clip.trimStart.toFixed(2)}s – ${trimEnd.toFixed(2)}s]${effectStr}`
  );
}

function getEnvironmentInfo(): string[] {
  const lines: string[] = [];
  lines.push(`- User Agent: ${navigator.userAgent}`);
  lines.push(`- CrossOriginIsolated: ${window.crossOriginIsolated}`);
  lines.push(`- Hardware concurrency: ${navigator.hardwareConcurrency ?? 'unknown'}`);
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    userAgentData?: { platform?: string };
  };
  if (nav.deviceMemory) {
    lines.push(`- Device memory: ~${nav.deviceMemory} GB`);
  }
  lines.push(
    `- Screen: ${screen.width}×${screen.height} @${window.devicePixelRatio}x`,
  );
  if (nav.userAgentData?.platform) {
    lines.push(`- Platform: ${nav.userAgentData.platform}`);
  }
  // A render in a hidden tab (timers throttled) or after the network dropped
  // (FFmpeg core / RIFE / Drive fetches) fails differently from a foreground one.
  lines.push(`- Online: ${typeof navigator.onLine === 'boolean' ? navigator.onLine : 'unknown'}`);
  lines.push(`- Page visibility: ${typeof document === 'undefined' ? 'unknown' : document.visibilityState}`);
  const heapUsed = getCurrentMemoryUsage();
  const heapLimit = getMemoryLimit();
  if (heapUsed !== null) {
    lines.push(`- JS heap: ${formatBytes(heapUsed)}${heapLimit !== null ? ` of ${formatBytes(heapLimit)}` : ''}`);
  }
  return lines;
}

/** Produce a rich markdown debug report for bug reports and clipboard export. */
export function generateDebugReport(ctx: DebugReportContext): string {
  const lines: string[] = [];
  const now = new Date().toISOString();

  lines.push('# clip_stacker Debug Report');
  lines.push('');
  lines.push(`**Generated:** ${now}`);
  lines.push(`**Build:** ${BUILD_ID} (commit ${COMMIT_SHA})`);
  lines.push('');

  lines.push('## Environment');
  lines.push(...getEnvironmentInfo().map((l) => l.replace(/^- /, '- ')));
  lines.push('');

  lines.push('## Status');
  lines.push(ctx.status || '(empty)');
  lines.push('');

  if (ctx.renderPlan) {
    lines.push('## Render Plan');
    lines.push(`- **Path:** ${ctx.renderPlan.path}`);
    lines.push(`- **Description:** ${ctx.renderPlan.description}`);
    lines.push(`- **Reason:** ${ctx.renderPlan.reason}`);
    lines.push(`- **Will re-encode:** ${ctx.renderPlan.willReencode}`);
    if (ctx.renderPlan.encoderIntent) {
      lines.push(`- **Encoder:** ${ctx.renderPlan.encoderIntent}`);
    }
    if (ctx.renderPlan.encoderReasons?.length) {
      lines.push(`- **Why:** ${ctx.renderPlan.encoderReasons.join('; ')}`);
    }
    if (ctx.renderPlan.refusal) {
      lines.push(`- **Refused:** ${ctx.renderPlan.refusal}`);
    }
    const cache = ctx.renderPlan.renderCache;
    if (cache) {
      lines.push(
        `- **Render cache:** ${cache.hits}/${cache.segments} segments reused, ${cache.misses} rendered ` +
          `(${cache.uncacheable} uncacheable); frames encoded ${cache.framesEncoded}, reused ${cache.framesReused}, ` +
          `copied ${cache.framesCopied} (${cache.copies} spans); ${cache.bytesReused} B reused, ${cache.bytesStored} B stored; ` +
          `parameter sets ${cache.parameterSets}`,
      );
    }
    lines.push('');
  }

  {
    const { settings, usage } = renderCacheStore.getState();
    lines.push('## Render Cache');
    lines.push(
      `- Settings: cache ${settings.enabled ? 'on' : 'off'}, smart render ${settings.smartRender ? 'on' : 'off'}, ` +
        `budget ${settings.budgetBytes} B, preview cache ${settings.previewCache ? 'on' : 'off'}, ` +
        `background render ${settings.backgroundRender ? 'on' : 'off'}`,
    );
    lines.push(
      usage
        ? `- Holds ${usage.entries} segments, ${usage.bytes} B (${usage.backend}${usage.persistent ? ', persistent' : ', memory only'})`
        : '- Not opened yet this session',
    );
    lines.push('- Clear it with **🗑 Clear render cache** next to Copy Debug (or Export → Render cache).');
    lines.push('');
    lines.push('## Storage');
    lines.push(...storageEstimateLines(ctx.storage));
    lines.push('');
  }

  lines.push('## Export Settings');
  lines.push(`- Resolution: ${ctx.exportSettings.outputResolution}`);
  lines.push(`- Preset: ${ctx.exportSettings.resolutionPreset}`);
  lines.push(`- Quality (CRF): ${ctx.exportSettings.crf}`);
  lines.push(`- Encoder path used: ${ctx.encoderPath || 'n/a'}`);
  lines.push('');

  const timelineClips = ctx.clips.filter((c) => {
    if (!c.groupId) return true;
    const group = ctx.clipGroups.find((g) => g.id === c.groupId);
    return group ? c.groupVariant === group.activeVariant : true;
  });

  lines.push(`## Clips (${timelineClips.length} on timeline)`);
  if (timelineClips.length === 0) {
    lines.push('(none)');
  } else {
    timelineClips.forEach((clip, i) => lines.push(formatClipSummary(clip, i)));
  }
  lines.push('');

  if (ctx.transitions.length > 0) {
    lines.push('## Transitions');
    ctx.transitions.forEach((t) => {
      lines.push(
        `- After clip ${t.afterClipIndex}: ${t.type} (${t.duration}s)`,
      );
    });
    lines.push('');
  }

  if (ctx.textOverlays.length > 0) {
    lines.push(`## Text Overlays (${ctx.textOverlays.length})`);
    ctx.textOverlays.forEach((o, i) => {
      lines.push(`- ${i + 1}. "${o.text}" at (${o.x}, ${o.y})`);
    });
    lines.push('');
  }

  const lastCommand = getLastFfmpegCommand();
  if (lastCommand) {
    lines.push('## Last FFmpeg Command');
    lines.push('```');
    lines.push('ffmpeg ' + lastCommand.join(' '));
    lines.push('```');
    lines.push('');
  }

  const filterComplex = getLastFfmpegFilterComplex();
  if (filterComplex) {
    lines.push('## filter_complex');
    lines.push('```');
    lines.push(filterComplex);
    lines.push('```');
    lines.push('');
  }

  if (ctx.error !== undefined) {
    lines.push('## Error');
    if (typeof ctx.error === 'string') {
      lines.push(ctx.error);
    } else if (ctx.error instanceof Error) {
      if (ctx.error instanceof WorkerCrashedError) {
        lines.push(`- Worker: ${ctx.error.workerName} (${ctx.error.reason})`);
      }
      lines.push('```');
      lines.push(ctx.error.message);
      if (ctx.error.stack) {
        lines.push('');
        lines.push(ctx.error.stack);
      }
      lines.push('```');
    } else {
      lines.push(String(ctx.error));
    }
    lines.push('');
  }

  const lastErr = getLastFfmpegError();
  if (lastErr) {
    lines.push('## Last FFmpeg Error Log Line');
    lines.push('```');
    lines.push(lastErr);
    lines.push('```');
    lines.push('');
  }

  const logs = getLastFfmpegLogs(50);
  lines.push(`## FFmpeg Logs (last ${logs.length})`);
  if (logs.length === 0) {
    lines.push('(no logs captured in buffer)');
  } else {
    lines.push('```');
    lines.push(...logs);
    lines.push('```');
  }
  lines.push('');

  lines.push('## FFmpeg Environment Diagnostics');
  getFfmpegEnvironmentDiagnostics().forEach((d) => lines.push(`- ${d}`));
  lines.push('');

  lines.push('## gpu-chores');
  lines.push(`- ${formatGpuChoreDiagnostics()}`);
  const choreClips = ctx.clips.filter((c) => c.gpuChoreBackend || c.lumaHistogram);
  if (choreClips.length > 0) {
    choreClips.forEach((clip) => {
      lines.push(
        `- "${clip.title}": ${clip.gpuChoreBackend ?? 'n/a'} — ${clip.gpuChoreReason ?? 'no reason'}`,
      );
    });
  }
  lines.push('');

  lines.push('## media-engine');
  lines.push(`- ${formatMediaEngineDiagnostics()}`);
  lines.push('');

  const gpuErrors = getGpuErrorLog();
  lines.push('## WebGPU probe');
  lines.push('```json');
  lines.push(JSON.stringify(getPublishedWebGpuProbe(), null, 2));
  lines.push('```');
  lines.push('');

  lines.push(...gpuProfileReportLines());

  const colorDebug = getColorDebugSnapshot();
  const selected = ctx.colorManagement;
  lines.push('## Color');
  lines.push(
    `- Output: ${selected?.outputColor ?? colorDebug.outputColor}; working space: ${selected?.workingSpace ?? colorDebug.workingSpace}`,
  );
  lines.push(
    `- Canvas: colorSpace ${colorDebug.canvasColorSpace}, toneMapping ${colorDebug.toneMapping}, format ${colorDebug.canvasFormat || '(not configured)'}, present ${colorDebug.present}${colorDebug.presentFallback ? ' (fallback)' : ''}`,
  );
  const encoderColor = getLastEncoderColorSpace();
  lines.push(
    encoderColor
      ? `- Encoder colorSpace: ${JSON.stringify(encoderColor)}`
      : '- Encoder colorSpace: (no WebCodecs configure yet this session)',
  );
  const gpuFeaturesForColor = peekGpuFeatures();
  const adopted = (name: string) => (gpuFeaturesForColor?.has(name as GPUFeatureName) ? 'yes' : 'no');
  lines.push(`- shader-f16 adopted: ${adopted('shader-f16')}`);
  lines.push('');

  const gpuFeatures = peekGpuFeatures();
  lines.push('## WebGPU Optional Features');
  lines.push(
    gpuFeatures && gpuFeatures.size > 0
      ? [...gpuFeatures].sort().join(', ')
      : '(none adopted, or no device acquired yet)',
  );
  lines.push('');

  const lastCodec = getLastResolvedEncoderCodec();
  lines.push('## Export Encoder');
  lines.push(
    lastCodec
      ? `- Codec: \`${lastCodec.codec}\` (${lastCodec.muxerCodec}), acceleration: ${lastCodec.hardwareAcceleration ?? 'prefer-hardware'}`
      : '- (no WebCodecs export run yet this session)',
  );
  const decoderAcceleration = getLastDecoderAcceleration();
  lines.push(
    `- Decoder acceleration: ${decoderAcceleration ?? '(no WebCodecs decode yet this session)'}`,
  );
  lines.push('');

  const audioDiagnostics = getAudioPlaybackManager().getContextDiagnostics();
  lines.push('## Audio Context');
  lines.push(
    audioDiagnostics
      ? `- Sample rate: ${audioDiagnostics.sampleRate} Hz — Base latency: ${(audioDiagnostics.baseLatency * 1000).toFixed(2)} ms — Output latency: ${(audioDiagnostics.outputLatency * 1000).toFixed(1)} ms — Latency class: ${audioDiagnostics.latencyHint} — A/V offset: ${audioDiagnostics.syncOffsetMs} ms — State: ${audioDiagnostics.state}`
      : '- (no live AudioContext yet)',
  );
  lines.push('');

  lines.push(`## WebGPU Errors (last ${gpuErrors.length})`);
  if (gpuErrors.length === 0) {
    lines.push('(none captured)');
  } else {
    lines.push('```');
    gpuErrors.forEach((e) => {
      lines.push(
        `[${new Date(e.timestamp).toISOString()}] (${e.realm ?? 'main'}) ${e.type}: ${e.message}`,
      );
    });
    lines.push('```');
  }

  const workerCrashes = getWorkerCrashLog();
  lines.push('');
  lines.push(`## Worker crashes (last ${workerCrashes.length})`);
  if (workerCrashes.length === 0) {
    lines.push('(none)');
  } else {
    lines.push('```');
    for (const c of workerCrashes) {
      lines.push(`[${new Date(c.timestamp).toISOString()}] ${c.worker} (${c.reason}): ${c.message}`);
    }
    lines.push('```');
  }

  const decoderFallbacks = getDecoderFallbackLog();
  lines.push('');
  lines.push(`## Decoder fallbacks to <video> (last ${decoderFallbacks.length})`);
  if (decoderFallbacks.length === 0) {
    lines.push('(none)');
  } else {
    lines.push('```');
    for (const f of decoderFallbacks) {
      lines.push(`[${new Date(f.timestamp).toISOString()}] ${f.where}: ${f.message}`);
    }
    lines.push('```');
  }

  return lines.join('\n');
}

/** `## GPU profile`: per-pass GPU milliseconds under `?gpu_profile`. */
export function gpuProfileReportLines(): string[] {
  const lines = ['## GPU profile'];
  if (!isGpuProfilingRequested()) {
    lines.push('- off (open the page with `?gpu_profile` to time each GPU pass)');
  } else {
    const preview = previewMetrics.snapshot().gpuPassMs;
    const main = getGpuProfileSnapshot();
    lines.push(
      `- Preview: ${Object.keys(preview).length > 0 ? formatGpuProfile(preview) : '(no profiled frame yet)'}`,
    );
    lines.push(
      `- Main thread (export, text fill): ${Object.keys(main).length > 0 ? formatGpuProfile(main) : '(no profiled frame yet, or timestamp-query unavailable)'}`,
    );
  }
  lines.push('');
  return lines;
}
