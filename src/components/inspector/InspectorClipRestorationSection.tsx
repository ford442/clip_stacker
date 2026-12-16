import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DECLICK_LIMITS,
  DEHUM_LIMITS,
  DENOISE_LIMITS,
  DEPLOSIVE_LIMITS,
  RESTORATION_LABELS,
  RESTORATION_ORDER,
  withRestorationBlock,
  type ClipAudioRestoration,
  type RestorationKind,
} from '../../audio/audioRestoration';
import { detectClipMainsHum, setClipAudioRestoration } from '../../actions/audioRestorationActions';
import { getMediaEngineLoadFailure, isMediaEngineMixEnabled } from '../../wasm/mediaEngine';
import type { Clip } from '../../types';
import { FxNumberField as Field } from '../audio/FxNumberField';
import { InspectorSection } from './InspectorSection';
import { LazyBoundary, lazyNamed } from '../LazyBoundary';

const SpectrogramView = lazyNamed(() => import('../audio/SpectrogramView'), 'SpectrogramView');

/**
 * Each edit re-runs the clip's restoration pass over the whole source in the
 * DSP worker, so number edits commit after this much idle time.
 */
const RESTORATION_COMMIT_DEBOUNCE_MS = 400;

const BLOCK_HINTS: Record<RestorationKind, string> = {
  declick: 'Finds clicks and crackle with a 32nd-order LPC model and rebuilds them from the audio around them.',
  dehum: 'Notches the mains hum and its harmonics.',
  deplosive: 'Cuts the low band only while a plosive (“p”, “b”) pop is in it.',
  denoise: 'RNNoise: removes steady and non-steady background noise under speech.',
};

/**
 * The clip's restoration chain (de-click → de-hum → de-plosive → noise
 * reduction), applied offline to its decoded audio so preview and export hear
 * the same restored samples, with a before / after spectrogram.
 */
export function InspectorClipRestorationSection({ clip }: { clip: Clip }) {
  return (
    <InspectorSection id="clip.restoration" title="Audio restoration" defaultOpen={false}>
      <RestorationForm key={clip.id} clip={clip} />
    </InspectorSection>
  );
}

function RestorationForm({ clip }: { clip: Clip }) {
  const stored = clip.audioRestoration;
  const [draft, setDraft] = useState<ClipAudioRestoration | undefined>(stored);
  const [error, setError] = useState<string | null>(null);
  const [humStatus, setHumStatus] = useState<string | null>(null);
  const [detecting, setDetecting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<ClipAudioRestoration | undefined | null>(null);
  const [hasPending, setHasPending] = useState(false);

  const flush = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    const next = pending.current;
    pending.current = null;
    setHasPending(false);
    if (next !== null) setError(setClipAudioRestoration(clip.id, next));
  }, [clip.id]);
  useEffect(() => flush, [flush]);

  // Mirror store changes (undo, load) unless an edit is waiting to commit.
  const [mirrored, setMirrored] = useState(stored);
  if (mirrored !== stored) {
    setMirrored(stored);
    if (!hasPending) setDraft(stored);
  }

  const commit = (next: ClipAudioRestoration | undefined, immediate = false) => {
    setDraft(next);
    pending.current = next;
    setHasPending(true);
    if (timer.current !== null) clearTimeout(timer.current);
    if (immediate) flush();
    else timer.current = setTimeout(flush, RESTORATION_COMMIT_DEBOUNCE_MS);
  };
  const patch = <K extends RestorationKind>(kind: K, fields: Partial<NonNullable<ClipAudioRestoration[K]>>) => {
    const base = draft?.[kind] ? draft : withRestorationBlock(draft, kind, true);
    commit({ ...base, [kind]: { ...base?.[kind], ...fields } });
  };

  const detectHum = async () => {
    setDetecting(true);
    setHumStatus('Listening for mains hum…');
    const found = await detectClipMainsHum(clip.id);
    setDetecting(false);
    if (found.status === 'found') {
      const { frequency, prominenceDb } = found.hum;
      setHumStatus(`Found ${frequency.toFixed(2)} Hz hum, ${prominenceDb.toFixed(0)} dB over its surroundings.`);
      const base = draft?.dehum ? draft : withRestorationBlock(draft, 'dehum', true);
      commit({ ...base, dehum: { ...base!.dehum!, frequency, enabled: true } }, true);
    } else {
      setHumStatus(found.status === 'none' ? 'No mains hum found.' : `Could not analyse: ${found.reason}.`);
    }
  };

  const engineOff = !isMediaEngineMixEnabled();
  const failure = getMediaEngineLoadFailure();
  const disabled = engineOff;

  return (
    <div className="inspector-fx-panel">
      {RESTORATION_ORDER.map((kind) => {
        const block = draft?.[kind];
        return (
          <div className="inspector-fx-band" key={kind}>
            <div className="inspector-fx-band-header">
              <label className="inspector-checkbox-label" title={BLOCK_HINTS[kind]}>
                <input
                  type="checkbox"
                  checked={block?.enabled === true}
                  disabled={disabled}
                  onChange={(e) => commit(withRestorationBlock(draft, kind, e.target.checked), true)}
                />
                {RESTORATION_LABELS[kind]}
              </label>
              {kind === 'dehum' && (
                <button type="button" className="secondary-btn" disabled={disabled || detecting} onClick={() => void detectHum()}>
                  {detecting ? 'Detecting…' : 'Detect mains'}
                </button>
              )}
            </div>
            {block?.enabled && kind === 'declick' && draft?.declick && (
              <div className="inspector-fx-row">
                <Field label="Threshold (dB)" value={draft.declick.thresholdDb} {...DECLICK_LIMITS.thresholdDb} step={0.5} disabled={disabled} title="How far over the predicted signal a click must rise. Lower catches more (and quieter) clicks." onCommit={(thresholdDb) => patch('declick', { thresholdDb })} />
                <Field label="Longest click (ms)" value={draft.declick.longestMs} {...DECLICK_LIMITS.longestMs} step={0.1} disabled={disabled} title="Gaps longer than this are left alone." onCommit={(longestMs) => patch('declick', { longestMs })} />
              </div>
            )}
            {block?.enabled && kind === 'dehum' && draft?.dehum && (
              <div className="inspector-fx-row">
                <Field label="Mains (Hz)" value={draft.dehum.frequency} {...DEHUM_LIMITS.frequency} step={0.01} disabled={disabled} title="50 Hz (Europe, Asia, Africa) or 60 Hz (the Americas); Detect mains measures it." onCommit={(frequency) => patch('dehum', { frequency })} />
                <Field label="Q" value={draft.dehum.q} {...DEHUM_LIMITS.q} step={1} disabled={disabled} onCommit={(q) => patch('dehum', { q })} />
                <Field label="Harmonics" value={draft.dehum.harmonics} {...DEHUM_LIMITS.harmonics} step={1} disabled={disabled} onCommit={(harmonics) => patch('dehum', { harmonics: Math.round(harmonics) })} />
              </div>
            )}
            {kind === 'dehum' && humStatus && <p className="inspector-hint" role="status">{humStatus}</p>}
            {block?.enabled && kind === 'deplosive' && draft?.deplosive && (
              <div className="inspector-fx-row">
                <Field label="Frequency (Hz)" value={draft.deplosive.frequency} {...DEPLOSIVE_LIMITS.frequency} step={1} disabled={disabled} title="Pops below this are detected; the cut's corner follows the pop up to here." onCommit={(frequency) => patch('deplosive', { frequency })} />
                <Field label="Threshold (dB)" value={draft.deplosive.thresholdDb} {...DEPLOSIVE_LIMITS.thresholdDb} step={0.5} disabled={disabled} onCommit={(thresholdDb) => patch('deplosive', { thresholdDb })} />
                <Field label="Range (dB)" value={draft.deplosive.rangeDb} {...DEPLOSIVE_LIMITS.rangeDb} step={0.5} disabled={disabled} onCommit={(rangeDb) => patch('deplosive', { rangeDb })} />
                <Field label="Release (ms)" value={draft.deplosive.release} {...DEPLOSIVE_LIMITS.release} step={0.001} scale={1000} disabled={disabled} onCommit={(release) => patch('deplosive', { release })} />
              </div>
            )}
            {block?.enabled && kind === 'denoise' && draft?.denoise && (
              <div className="inspector-fx-row">
                <Field label="Amount (%)" value={draft.denoise.amount} {...DENOISE_LIMITS.amount} step={0.01} scale={100} disabled={disabled} onCommit={(amount) => patch('denoise', { amount })} />
                <Field label="Reduction limit (dB)" value={draft.denoise.reductionDb} {...DENOISE_LIMITS.reductionDb} step={1} disabled={disabled} title="The most any band is turned down; 100 = no limit. Lower keeps more room tone." onCommit={(reductionDb) => patch('denoise', { reductionDb })} />
              </div>
            )}
          </div>
        );
      })}
      {engineOff && (
        <p className="inspector-hint">
          Restoration needs the media engine{failure ? ` (${failure})` : ''}; the clip plays unrestored.
        </p>
      )}
      {error && <p className="inspector-hint inspector-hint-warning" role="alert">{error}</p>}
      <LazyBoundary label="Spectrogram">
        <SpectrogramView clip={clip} />
      </LazyBoundary>
    </div>
  );
}
