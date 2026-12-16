/**
 * Audio restoration settings: noise suppression (RNNoise), mains de-hum,
 * de-plosive and de-click.
 *
 * Settings only. The DSP is C++ in `native/media_engine` (`src/fx/denoise.cpp`,
 * `dehum.cpp`, `deplosive.cpp`, `declick.cpp`, `restoration.cpp`):
 *
 * - **Clip restoration** (`Clip.audioRestoration`) is an offline pass over the
 *   clip's decoded source, in source time, before any rate remap, reverse,
 *   inserts or volume (`restoredAudioCache.ts`). Preview and export both read
 *   the restored buffer, so they hear the same samples; the de-clicker (LPC
 *   interpolation, a 2.5k-frame look-ahead) runs only here.
 * - **Bus restoration** (`BusEffect` kinds `denoise` / `dehum` / `deplosive`,
 *   `audioBus.ts`) runs live in the lane / master bus graph, in the preview
 *   worklet and the export premix alike. The denoiser delays its lane by
 *   `MIX_FX_DENOISE_LATENCY` frames, compensated across lanes like a limiter.
 *
 * Like the other effects there is no Web Audio fallback: without the media
 * engine, restoration is bypassed and the UI says so. Coercion follows the
 * captions policy: malformed blocks are dropped and fields clamped.
 */

export interface DenoiseSettings {
  enabled: boolean;
  /** Wet share 0..1 (RNNoise output mixed with the delayed dry signal). */
  amount: number;
  /** Attenuation limit (dB): the most RNNoise may take off any band; 100 = no limit. */
  reductionDb: number;
}

export interface DeHumSettings {
  enabled: boolean;
  /** Mains fundamental (Hz), 40..70; `detectMainsHum` finds it. */
  frequency: number;
  /** Q of each notch. */
  q: number;
  /** Harmonics notched, 1..8 (the fundamental counts). */
  harmonics: number;
}

export interface DePlosiveSettings {
  enabled: boolean;
  /** Detection split and the cut's highest corner (Hz); the corner follows the pop below it. */
  frequency: number;
  /** Low-band burst level that triggers the cut (dBFS). */
  thresholdDb: number;
  ratio: number;
  /** Most cut (dB). */
  rangeDb: number;
  /** Seconds. */
  attack: number;
  /** Seconds. */
  release: number;
}

export interface DeClickSettings {
  enabled: boolean;
  /** Detection threshold: dB over the LPC error's robust level (lower = more sensitive). */
  thresholdDb: number;
  /** Longest click repaired (ms). */
  longestMs: number;
}

/**
 * A clip's restoration chain. Fixed order: de-click → de-hum → de-plosive →
 * denoise (clicks would bend the hum notches and RNNoise's estimate; the
 * denoiser hears the cleaned signal last).
 */
export interface ClipAudioRestoration {
  declick?: DeClickSettings;
  dehum?: DeHumSettings;
  deplosive?: DePlosiveSettings;
  denoise?: DenoiseSettings;
}

/** Ranges mirror the clamps in native/media_engine (denoise / dehum / deplosive / declick.cpp). */
export const DENOISE_LIMITS = {
  amount: { min: 0, max: 1 },
  reductionDb: { min: 0, max: 100 },
} as const;

export const DEHUM_LIMITS = {
  frequency: { min: 40, max: 70 },
  q: { min: 1, max: 100 },
  harmonics: { min: 1, max: 8 },
} as const;

export const DEPLOSIVE_LIMITS = {
  frequency: { min: 40, max: 300 },
  thresholdDb: { min: -60, max: 0 },
  ratio: { min: 1, max: 20 },
  rangeDb: { min: 0, max: 40 },
  attack: { min: 0, max: 0.1 },
  release: { min: 0, max: 1 },
} as const;

export const DECLICK_LIMITS = {
  thresholdDb: { min: 6, max: 40 },
  longestMs: { min: 0.1, max: 4 },
} as const;

export const DEFAULT_DENOISE: DenoiseSettings = { enabled: true, amount: 1, reductionDb: 30 };
export const DEFAULT_DEHUM: DeHumSettings = { enabled: true, frequency: 50, q: 30, harmonics: 4 };
export const DEFAULT_DEPLOSIVE: DePlosiveSettings = {
  enabled: true,
  frequency: 150,
  thresholdDb: -24,
  ratio: 4,
  rangeDb: 18,
  attack: 0.002,
  release: 0.08,
};
export const DEFAULT_DECLICK: DeClickSettings = { enabled: true, thresholdDb: 18, longestMs: 2 };

/** RNNoise's delay through a denoiser stage (`MIX_FX_DENOISE_LATENCY` in audio_mix.h). */
export const DENOISE_LATENCY_FRAMES = 960;

export type RestorationKind = keyof ClipAudioRestoration;

/** The clip chain's processing order (`ClipAudioRestoration`). */
export const RESTORATION_ORDER: readonly RestorationKind[] = ['declick', 'dehum', 'deplosive', 'denoise'];

export const RESTORATION_LABELS: Record<RestorationKind, string> = {
  declick: 'De-click',
  dehum: 'De-hum',
  deplosive: 'De-plosive',
  denoise: 'Noise reduction',
};

export function clampNumber(value: unknown, range: { min: number; max: number }, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(range.max, Math.max(range.min, n));
}

function record(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
}

export function normalizeDenoise(raw: unknown): DenoiseSettings | undefined {
  const d = record(raw);
  if (!d) return undefined;
  return {
    enabled: d['enabled'] !== false,
    amount: clampNumber(d['amount'], DENOISE_LIMITS.amount, DEFAULT_DENOISE.amount),
    reductionDb: clampNumber(d['reductionDb'], DENOISE_LIMITS.reductionDb, DEFAULT_DENOISE.reductionDb),
  };
}

export function normalizeDeHum(raw: unknown): DeHumSettings | undefined {
  const d = record(raw);
  if (!d) return undefined;
  return {
    enabled: d['enabled'] !== false,
    frequency: clampNumber(d['frequency'], DEHUM_LIMITS.frequency, DEFAULT_DEHUM.frequency),
    q: clampNumber(d['q'], DEHUM_LIMITS.q, DEFAULT_DEHUM.q),
    harmonics: Math.round(clampNumber(d['harmonics'], DEHUM_LIMITS.harmonics, DEFAULT_DEHUM.harmonics)),
  };
}

export function normalizeDePlosive(raw: unknown): DePlosiveSettings | undefined {
  const d = record(raw);
  if (!d) return undefined;
  const l = DEPLOSIVE_LIMITS;
  const def = DEFAULT_DEPLOSIVE;
  return {
    enabled: d['enabled'] !== false,
    frequency: clampNumber(d['frequency'], l.frequency, def.frequency),
    thresholdDb: clampNumber(d['thresholdDb'], l.thresholdDb, def.thresholdDb),
    ratio: clampNumber(d['ratio'], l.ratio, def.ratio),
    rangeDb: clampNumber(d['rangeDb'], l.rangeDb, def.rangeDb),
    attack: clampNumber(d['attack'], l.attack, def.attack),
    release: clampNumber(d['release'], l.release, def.release),
  };
}

export function normalizeDeClick(raw: unknown): DeClickSettings | undefined {
  const d = record(raw);
  if (!d) return undefined;
  return {
    enabled: d['enabled'] !== false,
    thresholdDb: clampNumber(d['thresholdDb'], DECLICK_LIMITS.thresholdDb, DEFAULT_DECLICK.thresholdDb),
    longestMs: clampNumber(d['longestMs'], DECLICK_LIMITS.longestMs, DEFAULT_DECLICK.longestMs),
  };
}

/** Coerce a saved / edited chain; undefined when no block is left (bypassed blocks are kept). */
export function normalizeClipAudioRestoration(raw: unknown): ClipAudioRestoration | undefined {
  const r = record(raw);
  if (!r) return undefined;
  const out: ClipAudioRestoration = {};
  const declick = normalizeDeClick(r['declick']);
  const dehum = normalizeDeHum(r['dehum']);
  const deplosive = normalizeDePlosive(r['deplosive']);
  const denoise = normalizeDenoise(r['denoise']);
  if (declick) out.declick = declick;
  if (dehum) out.dehum = dehum;
  if (deplosive) out.deplosive = deplosive;
  if (denoise) out.denoise = denoise;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** True when any block would process audio. */
export function clipAudioRestorationActive(r: ClipAudioRestoration | undefined): boolean {
  if (!r) return false;
  return RESTORATION_ORDER.some((kind) => r[kind]?.enabled === true);
}

/**
 * Cache key of the active chain (empty = nothing to apply): the normalized
 * enabled blocks in processing order, so a bypassed block's settings or a
 * field order change never rebuild a buffer.
 */
export function restorationSignature(r: ClipAudioRestoration | undefined): string {
  if (!clipAudioRestorationActive(r)) return '';
  const normalized = normalizeClipAudioRestoration(r);
  if (!normalized) return '';
  const parts: string[] = [];
  for (const kind of RESTORATION_ORDER) {
    const block = normalized[kind];
    if (!block?.enabled) continue;
    const fields = Object.entries(block)
      .filter(([name]) => name !== 'enabled')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, value]) => `${name}=${String(value)}`);
    parts.push(`${kind}(${fields.join(',')})`);
  }
  return parts.join('>');
}

/** A chain with one block switched on at its defaults (the Inspector's toggles). */
export function withRestorationBlock(
  r: ClipAudioRestoration | undefined,
  kind: RestorationKind,
  enabled: boolean,
): ClipAudioRestoration | undefined {
  const next: ClipAudioRestoration = { ...r };
  const existing = r?.[kind];
  switch (kind) {
    case 'declick':
      next.declick = { ...(existing as DeClickSettings | undefined ?? DEFAULT_DECLICK), enabled };
      break;
    case 'dehum':
      next.dehum = { ...(existing as DeHumSettings | undefined ?? DEFAULT_DEHUM), enabled };
      break;
    case 'deplosive':
      next.deplosive = { ...(existing as DePlosiveSettings | undefined ?? DEFAULT_DEPLOSIVE), enabled };
      break;
    case 'denoise':
      next.denoise = { ...(existing as DenoiseSettings | undefined ?? DEFAULT_DENOISE), enabled };
      break;
  }
  return normalizeClipAudioRestoration(next);
}
