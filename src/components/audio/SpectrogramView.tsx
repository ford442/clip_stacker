import { useEffect, useRef, useState } from 'react';
import { loadClipSpectrograms, type ClipSpectrograms } from '../../actions/audioRestorationActions';
import { SPECTROGRAM_RANGE_DB, spectrogramPeakDb, spectrogramRgba } from '../../audio/spectrogram';
import type { Clip } from '../../types';

/** Rows of the drawn image (log frequency); CSS scales it to the panel. */
const ROWS = 160;

const BACKEND_LABEL: Record<ClipSpectrograms['backend'], string> = {
  webgpu: 'GPU',
  wasm: 'worker',
  cpu: 'main thread',
};

function SpectrogramCanvas({
  label,
  db,
  spectra,
  sampleRate,
  referenceDb,
}: {
  label: string;
  db: Float32Array;
  spectra: number;
  sampleRate: number;
  referenceDb: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    const pixels = spectrogramRgba(db, spectra, sampleRate, ROWS, referenceDb);
    ctx.putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, spectra, ROWS), 0, 0);
  }, [db, spectra, sampleRate, referenceDb]);
  return (
    <figure className="spectrogram-figure">
      <figcaption className="inspector-hint">{label}</figcaption>
      <canvas
        ref={canvas}
        className="spectrogram-canvas"
        width={spectra}
        height={ROWS}
        role="img"
        aria-label={`${label} spectrogram, 30 Hz to ${Math.round(sampleRate / 2000)} kHz on a log scale`}
      />
    </figure>
  );
}

/**
 * The clip's trim window as a spectrogram, before and after its restoration
 * chain, on one colour scale (the loudest bin of either, 90 dB of range).
 * Computed on request: a long clip is a few hundred FFTs and a restoration
 * pass, so it never runs just because the Inspector opened.
 */
export function SpectrogramView({ clip }: { clip: Clip }) {
  const [state, setState] = useState<
    { status: 'idle' } | { status: 'loading' } | { status: 'ready'; data: ClipSpectrograms } | { status: 'error'; message: string }
  >({ status: 'idle' });
  const currentClip = useRef(clip.id);
  useEffect(() => {
    currentClip.current = clip.id;
  });
  // A different clip starts over (adjusted during render, not in an effect).
  const [shownFor, setShownFor] = useState(clip.id);
  if (shownFor !== clip.id) {
    setShownFor(clip.id);
    setState({ status: 'idle' });
  }

  const load = async () => {
    const clipId = clip.id;
    setState({ status: 'loading' });
    try {
      const data = await loadClipSpectrograms(clip);
      if (currentClip.current !== clipId) return;
      setState(data ? { status: 'ready', data } : { status: 'error', message: 'This clip has no audio long enough to show.' });
    } catch (error) {
      setState({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  const data = state.status === 'ready' ? state.data : null;
  const referenceDb = data ? Math.max(spectrogramPeakDb(data.before), data.after ? spectrogramPeakDb(data.after) : -Infinity) : 0;

  return (
    <div className="spectrogram-view">
      <div className="inspector-fx-band-header">
        <span className="inspector-group-label">Spectrogram</span>
        <button type="button" className="secondary-btn" disabled={state.status === 'loading'} onClick={() => void load()}>
          {state.status === 'loading' ? 'Analysing…' : data ? 'Update' : 'Show'}
        </button>
      </div>
      {state.status === 'error' && <p className="inspector-hint">{state.message}</p>}
      {data && (
        <>
          <SpectrogramCanvas label={data.after ? 'Before' : 'Trim window'} db={data.before} spectra={data.spectra} sampleRate={data.sampleRate} referenceDb={referenceDb} />
          {data.after && (
            <SpectrogramCanvas label="After restoration" db={data.after} spectra={data.spectra} sampleRate={data.sampleRate} referenceDb={referenceDb} />
          )}
          <p className="inspector-hint">
            {data.spectra} spectra, 2048-point Hann, every {(data.hopSeconds * 1000).toFixed(0)} ms; {SPECTROGRAM_RANGE_DB} dB
            shown; computed on the {BACKEND_LABEL[data.backend]}.
          </p>
        </>
      )}
    </div>
  );
}
