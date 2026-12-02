/**
 * Recent times a layer or clip left the WebCodecs decoder for the
 * `<video>`-element path (Copy Debug lists them).
 *
 * That fallback is by design — a codec or container the decoder cannot open —
 * but it is slower, and where the element cannot play the media (or draws
 * black, as under SwiftShader) it is the difference between a picture and
 * none, with nothing else on screen to say why.
 */

export interface DecoderFallbackRecord {
  /** The layer key or clip the decoder could not serve. */
  where: string;
  message: string;
  timestamp: number;
}

const LIMIT = 10;
const log: DecoderFallbackRecord[] = [];

/** Record a fallback (and log it: it is the only trace the console gets). */
export function recordDecoderFallback(where: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  log.push({ where, message, timestamp: Date.now() });
  if (log.length > LIMIT) log.splice(0, log.length - LIMIT);
  console.warn(`[decoder] ${where} fell back to <video>:`, error);
}

/** Recent fallbacks in this realm, oldest first. */
export function getDecoderFallbackLog(): readonly DecoderFallbackRecord[] {
  return log;
}

/** Test-only. */
export function __clearDecoderFallbackLogForTests(): void {
  log.length = 0;
}
