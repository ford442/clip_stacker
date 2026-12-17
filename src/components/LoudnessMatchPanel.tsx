import { memo, useMemo, useState } from 'react';
import { useEditorTimelineClips, useSelectedClipId } from '../store';
import { renderJobStore } from '../store/renderJobStore';
import { matchClipLoudness, type LoudnessMatchResult } from '../actions/audioRestorationActions';

/** Common delivery targets (integrated LUFS). */
const TARGETS = [
  { lufs: -23, label: 'EBU R128 (−23)' },
  { lufs: -24, label: 'ATSC A/85 (−24)' },
  { lufs: -16, label: 'Podcast / online (−16)' },
  { lufs: -14, label: 'Streaming (−14)' },
] as const;

function describe(result: LoudnessMatchResult): string {
  if (result.skipped) return `${result.name}: skipped (${result.skipped})`;
  const gainDb = 20 * Math.log10(result.volume ?? 1);
  const speech = result.voicedShare !== undefined ? `, ${Math.round(result.voicedShare * 100)}% speech` : '';
  const capped = result.clamped ? ' — capped at +6 dB' : '';
  return `${result.name}: ${result.measuredLufs!.toFixed(1)} LUFS${speech} → ${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(1)} dB${capped}`;
}

/**
 * Library section: set the ticked clips' gain so each plays at a loudness
 * target (BS.1770 integrated loudness of the restored trim window, measured by
 * the media engine), optionally counting only what RNNoise hears as speech.
 * One undo step for the batch.
 */
function LoudnessMatchPanelImpl() {
  const timelineClips = useEditorTimelineClips();
  const selectedClipId = useSelectedClipId();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [target, setTarget] = useState<number>(-23);
  const [dialogueOnly, setDialogueOnly] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<LoudnessMatchResult[]>([]);

  const candidates = useMemo(
    () =>
      timelineClips.filter(
        (clip) =>
          (clip.kind === 'video' || clip.kind === 'audio') &&
          clip.hasAudio !== false &&
          !clip.stillImage &&
          !clip.offline &&
          clip.source?.type !== 'sequence',
      ),
    [timelineClips],
  );
  const chosen = picked.filter((id) => candidates.some((clip) => clip.id === id));
  const effectivePick =
    chosen.length > 0 ? chosen : selectedClipId && candidates.some((c) => c.id === selectedClipId) ? [selectedClipId] : [];

  const toggle = (id: string) =>
    setPicked(effectivePick.includes(id) ? effectivePick.filter((other) => other !== id) : [...effectivePick, id]);

  const run = async () => {
    setBusy('Loading…');
    setResults([]);
    try {
      const done = await matchClipLoudness(effectivePick, target, {
        dialogueOnly,
        onProgress: (n, total) => setBusy(`Measured ${n} of ${total}…`),
      });
      setResults(done);
      const applied = done.filter((r) => r.volume !== undefined).length;
      renderJobStore
        .getState()
        .setStatus(
          applied > 0
            ? `Matched ${applied} clip${applied === 1 ? '' : 's'} to ${target} LUFS (one undo step).`
            : 'No clip could be measured.',
        );
    } catch (error) {
      renderJobStore.getState().setStatus(`Match loudness failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="sequences-panel loudness-match-panel">
      <button
        type="button"
        className="btn-secondary sequences-toggle"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        title="Set clip gain so each clip reaches a loudness target"
      >
        🔊 Match loudness
      </button>
      {open && (
        <div className="sequences-body">
          <fieldset className="sequences-pick">
            <legend>Clips</legend>
            {candidates.length === 0 && <p className="muted sequences-hint">No clips with audio on this timeline.</p>}
            {candidates.map((clip) => (
              <label key={clip.id} className="sequences-pick-item">
                <input type="checkbox" checked={effectivePick.includes(clip.id)} onChange={() => toggle(clip.id)} />
                {clip.title}
              </label>
            ))}
          </fieldset>
          <label className="loudness-match-field">
            Target (LUFS)
            <select value={target} onChange={(e) => setTarget(Number(e.target.value))}>
              {TARGETS.map((t) => (
                <option key={t.lufs} value={t.lufs}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          <label className="sequences-pick-item" title="Measure only the 10 ms hops RNNoise hears as speech (voice probability ≥ 0.5), so music beds, room tone and pauses do not pull the reading down.">
            <input type="checkbox" checked={dialogueOnly} onChange={(e) => setDialogueOnly(e.target.checked)} />
            Measure dialogue only
          </label>
          <div className="sequences-actions">
            <button type="button" className="btn-secondary" disabled={busy !== null || effectivePick.length === 0} onClick={() => void run()}>
              {busy ?? `Match ${effectivePick.length} clip${effectivePick.length === 1 ? '' : 's'}`}
            </button>
          </div>
          {results.length > 0 && (
            <ul className="sequences-list" aria-label="Loudness match results">
              {results.map((r) => (
                <li key={r.clipId} className="sequences-item">
                  {describe(r)}
                </li>
              ))}
            </ul>
          )}
          <p className="muted sequences-hint">
            Measured after the clip&apos;s restoration and before its volume, inserts and lane buses. Clips with volume
            automation are skipped.
          </p>
        </div>
      )}
    </div>
  );
}

export const LoudnessMatchPanel = memo(LoudnessMatchPanelImpl);
