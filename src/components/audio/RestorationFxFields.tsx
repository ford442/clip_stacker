import { DEHUM_LIMITS, DENOISE_LATENCY_FRAMES, DENOISE_LIMITS, DEPLOSIVE_LIMITS } from '../../audio/audioRestoration';
import type { BusDeHumEffect, BusDenoiseEffect, BusDePlosiveEffect } from '../../audio/audioBus';
import { AutomatedFxField } from './AutomatedFxField';
import { FxNumberField } from './FxNumberField';

/**
 * Parameter fields of the restoration bus effects (noise reduction, de-hum,
 * de-plosive). The `tail` ids are the registry's (`bus.denoise.amount`, …),
 * so a ◆ appears beside each automatable field inside a bus dialog.
 */
interface FieldsProps<T> {
  effect: T;
  disabled: boolean;
  onChange: (next: T, coalesce: boolean) => void;
}

export function DenoiseFields({ effect, disabled, onChange }: FieldsProps<BusDenoiseEffect>) {
  const set = (patch: Partial<BusDenoiseEffect>) => onChange({ ...effect, ...patch }, true);
  return (
    <div className="inspector-fx-row">
      <AutomatedFxField tail="denoise.amount" effectId={effect.id} label="Amount (%)" value={effect.amount} {...DENOISE_LIMITS.amount} step={0.01} scale={100} disabled={disabled} title="Share of the denoised signal (the rest is the delayed dry signal)." onCommit={(amount) => set({ amount })} />
      <AutomatedFxField tail="denoise.reductionDb" effectId={effect.id} label="Reduction limit (dB)" value={effect.reductionDb} {...DENOISE_LIMITS.reductionDb} step={1} disabled={disabled} title="The most any band is turned down; 100 = no limit. Lower keeps more room tone." onCommit={(reductionDb) => set({ reductionDb })} />
      <p className="inspector-hint">
        RNNoise adds {Math.round(DENOISE_LATENCY_FRAMES / 48)} ms of delay (at 48 kHz); every lane is compensated.
      </p>
    </div>
  );
}

export function DeHumFields({ effect, disabled, onChange }: FieldsProps<BusDeHumEffect>) {
  const set = (patch: Partial<BusDeHumEffect>, coalesce = true) => onChange({ ...effect, ...patch }, coalesce);
  return (
    <div className="inspector-fx-row">
      <AutomatedFxField tail="dehum.frequency" effectId={effect.id} label="Mains (Hz)" value={effect.frequency} {...DEHUM_LIMITS.frequency} step={0.01} disabled={disabled} title="Mains fundamental: 50 Hz (Europe, Asia, Africa) or 60 Hz (the Americas)." onCommit={(frequency) => set({ frequency })} />
      <AutomatedFxField tail="dehum.q" effectId={effect.id} label="Q" value={effect.q} {...DEHUM_LIMITS.q} step={1} disabled={disabled} title="Notch sharpness: higher takes less of the programme, lower follows a drifting hum." onCommit={(q) => set({ q })} />
      <FxNumberField label="Harmonics" value={effect.harmonics} {...DEHUM_LIMITS.harmonics} step={1} disabled={disabled} title="Notches at the fundamental and its multiples." onCommit={(harmonics) => set({ harmonics: Math.round(harmonics) }, false)} />
    </div>
  );
}

export function DePlosiveFields({ effect, disabled, onChange }: FieldsProps<BusDePlosiveEffect>) {
  const set = (patch: Partial<BusDePlosiveEffect>) => onChange({ ...effect, ...patch }, true);
  const l = DEPLOSIVE_LIMITS;
  return (
    <div className="inspector-fx-row">
      <AutomatedFxField tail="deplosive.frequency" effectId={effect.id} label="Frequency (Hz)" value={effect.frequency} {...l.frequency} step={1} disabled={disabled} title="Pops below this are detected; the cut's corner follows the pop up to here." onCommit={(frequency) => set({ frequency })} />
      <AutomatedFxField tail="deplosive.thresholdDb" effectId={effect.id} label="Threshold (dB)" value={effect.thresholdDb} {...l.thresholdDb} step={0.5} disabled={disabled} onCommit={(thresholdDb) => set({ thresholdDb })} />
      <AutomatedFxField tail="deplosive.ratio" effectId={effect.id} label="Ratio (:1)" value={effect.ratio} {...l.ratio} step={0.5} disabled={disabled} onCommit={(ratio) => set({ ratio })} />
      <AutomatedFxField tail="deplosive.rangeDb" effectId={effect.id} label="Range (dB)" value={effect.rangeDb} {...l.rangeDb} step={0.5} disabled={disabled} title="The most the low band is cut." onCommit={(rangeDb) => set({ rangeDb })} />
      <AutomatedFxField tail="deplosive.attack" effectId={effect.id} label="Attack (ms)" value={effect.attack} {...l.attack} step={0.001} scale={1000} disabled={disabled} onCommit={(attack) => set({ attack })} />
      <AutomatedFxField tail="deplosive.release" effectId={effect.id} label="Release (ms)" value={effect.release} {...l.release} step={0.001} scale={1000} disabled={disabled} onCommit={(release) => set({ release })} />
    </div>
  );
}
