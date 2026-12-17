import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MasterAudio } from '../types';
import { editorActions } from '../store';
import { WaveformCanvas } from './WaveformCanvas';
import { extractWaveformPeaks } from '../media/waveform';
import { getMediaInfo } from '../media/media';
import { buildMasterBeatMarkerLayouts } from '../timeline/beatMarkers';
import { useEditorMasterBus } from '../store';
import { activeBusEffectCount } from '../audio/audioBus';
import { LazyBoundary, lazyNamed } from './LazyBoundary';

const MasterBusDialog = lazyNamed(() => import('./audio/BusFxDialog'), 'MasterBusDialog');
import { LoudnessMeterReadout, LoudnessMeterToggle, useLoudnessMeterOpen } from './audio/LoudnessMeter';
import { AudioFxStatusNote } from './audio/AudioFxStatusNote';

interface Props {
  masterAudio: MasterAudio | null;
  totalDuration: number;
  pixelsPerSecond: number;
  contentWidth: number;
}

export function MasterAudioTrack({
  masterAudio,
  totalDuration,
  pixelsPerSecond,
  contentWidth,
}: Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** The last waveform loaded, and the file it belongs to. */
  const [waveform, setWaveform] = useState<{ url: string; peaks: Float32Array } | null>(null);
  const [masterFxOpen, setMasterFxOpen] = useState(false);
  const [meterOpen, toggleMeter] = useLoudnessMeterOpen();
  const masterFxCount = activeBusEffectCount(useEditorMasterBus()?.fx);

  const masterUrl = masterAudio?.objectUrl;
  // Removing the master track drops its waveform; a new file keeps showing the
  // previous one (dimmed) until its own peaks arrive.
  if (!masterUrl && waveform) setWaveform(null);
  const peaks = masterUrl ? (waveform?.peaks ?? null) : null;
  const loading = masterUrl !== undefined && waveform?.url !== masterUrl;

  useEffect(() => {
    if (!masterUrl) return;
    let cancelled = false;
    extractWaveformPeaks(masterUrl, 240)
      .then((data) => {
        if (!cancelled) setWaveform({ url: masterUrl, peaks: data });
      })
      .catch(() => {
        if (!cancelled) setWaveform({ url: masterUrl, peaks: new Float32Array(0) });
      });

    return () => {
      cancelled = true;
    };
  }, [masterUrl]);

  const handleFile = useCallback(async (file: File) => {
    if (!file.type.startsWith('audio/') && !/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(file.name)) {
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    try {
      const info = await getMediaInfo(file);
      editorActions.pushHistory('Set master audio');
      editorActions.setMasterAudio({
        file,
        objectUrl,
        fileName: file.name,
        duration: info.duration,
        startTime: 0,
      });
    } catch {
      URL.revokeObjectURL(objectUrl);
    }
  }, []);

  const handleInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (file) void handleFile(file);
      event.target.value = '';
    },
    [handleFile],
  );

  const handleRemove = useCallback(() => {
    editorActions.pushHistory('Remove master audio');
    // The URL is not revoked here: undo can bring this master track back.
    // `resetHistory` revokes it once no history entry can reference it.
    editorActions.setMasterAudio(null);
  }, []);

  const trackWidth = Math.max(contentWidth, (masterAudio?.duration ?? 0) * pixelsPerSecond);
  const displayPeaks = peaks ?? new Float32Array(0);
  const beatMarkers = useMemo(
    () => buildMasterBeatMarkerLayouts(masterAudio, pixelsPerSecond),
    [masterAudio, pixelsPerSecond],
  );

  return (
    <>
      <div className="timeline-track-row timeline-track-row--master-audio" data-track-id="master-audio">
        <div className="timeline-track-label timeline-master-label" title="External music reference for lip-sync timing, and the master bus">
          <span>Master</span>
          <button
            type="button"
            className={`timeline-lane-toggle timeline-lane-fx${masterFxCount > 0 ? ' has-fx' : ''}`}
            aria-haspopup="dialog"
            aria-label={`Master bus FX${masterFxCount > 0 ? ` (${masterFxCount})` : ''}`}
            title="Master bus: FX on the sum of every lane"
            onClick={() => setMasterFxOpen(true)}
          >
            FX
            {masterFxCount > 0 && <span className="timeline-lane-fx-count">{masterFxCount}</span>}
          </button>
          <LoudnessMeterToggle open={meterOpen} onToggle={toggleMeter} />
        </div>
        <div className="timeline-track timeline-track--master-audio" style={{ width: contentWidth }}>
          <div className="master-audio-track-inner" style={{ width: trackWidth }}>
            {masterAudio ? (
              <>
              <div
                className="master-audio-block"
                style={{
                  left: masterAudio.startTime * pixelsPerSecond,
                  width: masterAudio.duration * pixelsPerSecond,
                }}
              >
                <div className={`master-audio-waveform${loading ? ' is-loading' : ''}`}>
                  <WaveformCanvas peaks={displayPeaks} height={48} />
                </div>
                <div className="master-audio-footer">
                  <span className="master-audio-label" title={masterAudio.fileName}>
                    ♫ {masterAudio.fileName}
                  </span>
                  <span className="master-audio-dur">{masterAudio.duration.toFixed(1)}s</span>
                  {masterAudio.bpmEstimate != null && masterAudio.bpmEstimate > 0 && (
                    <span
                      className="master-audio-bpm"
                      title={`Detected tempo from ${beatMarkers.length} beats`}
                    >
                      {masterAudio.bpmEstimate.toFixed(1)} BPM
                    </span>
                  )}
                  <button
                    type="button"
                    className="master-audio-remove"
                    onClick={handleRemove}
                    title="Remove master audio"
                    aria-label="Remove master audio"
                  >
                    ×
                  </button>
                </div>
              </div>
              {beatMarkers.length > 0 && (
                <div className="master-audio-beats" aria-hidden="true">
                  {beatMarkers.map((m) => (
                    <span
                      key={m.sourceTime}
                      className="master-audio-beat-tick"
                      style={{ left: m.leftPx }}
                    />
                  ))}
                </div>
              )}
              </>
            ) : (
              <button
                type="button"
                className="master-audio-add"
                onClick={() => fileInputRef.current?.click()}
                title="Load external MP3/WAV for lip-sync reference"
              >
                + Load master audio (MP3)
              </button>
            )}
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.flac"
            className="sr-only"
            onChange={handleInputChange}
          />
        </div>
        {totalDuration > 0 && !masterAudio && (
          <span className="master-audio-hint muted">Visual sync anchor — not mixed in browser playback</span>
        )}
        {masterFxOpen && (
          <LazyBoundary label="Master bus" fallback={null}>
            <MasterBusDialog onClose={() => setMasterFxOpen(false)} />
          </LazyBoundary>
        )}
      </div>
      {/* Sticky to the left edge so it stays in view however far the timeline scrolls. */}
      <div className="master-bus-strip">
        <AudioFxStatusNote compact />
        {meterOpen && <LoudnessMeterReadout />}
      </div>
    </>
  );
}
