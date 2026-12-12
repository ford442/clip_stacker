/**
 * Automation recording (Cubase-style read / write / touch / latch) as a
 * pure model: a *pass* runs while playback runs, collects the control's
 * values, and on stop merges what it wrote into the lane's keys. The caller
 * commits the merged lane once, so a pass is one undo step whatever it
 * recorded.
 *
 * - **read**: plays the lane back; never writes.
 * - **write**: writes from the start of the pass to its end, touched or not.
 * - **touch**: writes while the control is held; on release the lane ramps
 *   back to its old values over `TOUCH_RETURN_SEC`.
 * - **latch**: starts writing at the first touch and keeps the last value
 *   until the pass ends.
 *
 * Written spans replace the keys inside them. Recorded points are thinned
 * (Ramer–Douglas–Peucker at `THIN_TOLERANCE` of the parameter's range), so
 * holding a fader still adds a couple of keys, not one per frame.
 */

import { sampleKeyframes, type Keyframe } from './curve';

export type AutomationMode = 'read' | 'write' | 'touch' | 'latch';

export const AUTOMATION_MODES: readonly AutomationMode[] = ['read', 'write', 'touch', 'latch'];

/** Ramp back to the old curve after a touch (and at a pass's end). */
export const TOUCH_RETURN_SEC = 0.1;

/** Thinning tolerance, as a fraction of the parameter's range. */
export const THIN_TOLERANCE = 0.002;

interface Span {
  start: number;
  end: number;
  points: Keyframe[];
}

export interface RecordingPass {
  readonly mode: AutomationMode;
  /** Finished spans, in time order. */
  spans: Span[];
  /** The span being written, if any. */
  open: Span | null;
  /** Latch: a touch has happened, so writing continues to the end. */
  latched: boolean;
  lastTime: number;
}

export function startRecordingPass(mode: AutomationMode, time: number): RecordingPass {
  return { mode, spans: [], open: null, latched: false, lastTime: time };
}

function writing(pass: RecordingPass, touching: boolean): boolean {
  switch (pass.mode) {
    case 'read':
      return false;
    case 'write':
      return true;
    case 'touch':
      return touching;
    case 'latch':
      return touching || pass.latched;
  }
}

function closeSpan(pass: RecordingPass, time: number): void {
  const span = pass.open;
  if (!span) return;
  span.end = Math.max(span.start, time);
  pass.spans.push(span);
  pass.open = null;
}

/**
 * Feed one control reading at playback `time`. A time earlier than the last
 * one (a seek or a loop back) closes the open span; recording resumes from
 * there on the next sample.
 */
export function recordSample(pass: RecordingPass, time: number, value: number, touching: boolean): void {
  if (!Number.isFinite(time) || !Number.isFinite(value)) return;
  if (time < pass.lastTime) closeSpan(pass, pass.lastTime);
  if (pass.mode === 'latch' && touching) pass.latched = true;
  if (writing(pass, touching)) {
    if (!pass.open) pass.open = { start: time, end: time, points: [] };
    pass.open.points.push({ t: time, value });
    pass.open.end = time;
  } else {
    closeSpan(pass, time);
  }
  pass.lastTime = time;
}

/** Whether the pass has written anything (so far). */
export function passHasWritten(pass: RecordingPass): boolean {
  return pass.spans.length > 0 || (pass.open !== null && pass.open.points.length > 0);
}

/** Ramer–Douglas–Peucker on (t, value), value scaled by `range`. */
export function thinPoints(points: readonly Keyframe[], range: number, tolerance = THIN_TOLERANCE): Keyframe[] {
  if (points.length <= 2) return [...points];
  const scale = range > 0 ? 1 / range : 1;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    const pa = points[a]!;
    const pb = points[b]!;
    const span = pb.t - pa.t;
    let worst = -1;
    let worstIndex = -1;
    for (let i = a + 1; i < b; i++) {
      const p = points[i]!;
      const expected = span > 0 ? pa.value + ((pb.value - pa.value) * (p.t - pa.t)) / span : pa.value;
      const error = Math.abs(p.value - expected) * scale;
      if (error > worst) {
        worst = error;
        worstIndex = i;
      }
    }
    if (worst > tolerance && worstIndex > a) {
      keep[worstIndex] = 1;
      stack.push([a, worstIndex], [worstIndex, b]);
    }
  }
  return points.filter((_, i) => keep[i] === 1);
}

/**
 * End the pass at `time` and merge it into `existing`. Returns the new lane,
 * or null when the pass wrote nothing (nothing to commit). `range` is the
 * parameter's value span (for thinning); `defaultValue` is what an empty
 * lane plays.
 */
export function finishRecordingPass(
  pass: RecordingPass,
  time: number,
  existing: readonly Keyframe[] | undefined,
  range: number,
  defaultValue: number,
): Keyframe[] | null {
  closeSpan(pass, Math.max(time, pass.lastTime));
  const spans = pass.spans.filter((s) => s.points.length > 0);
  if (spans.length === 0) return null;
  let keys: Keyframe[] = [...(existing ?? [])];
  // Spans merge in the order they were written; each returns to the lane as
  // it stands by then (an earlier span of the same pass included).
  for (const span of spans) {
    const current = keys.length > 0 ? keys : undefined;
    const returnAt = span.end + TOUCH_RETURN_SEC;
    const returnValue = sampleKeyframes(current, returnAt, defaultValue);
    const startValue = sampleKeyframes(current, span.start, defaultValue);
    const written = thinPoints(span.points, range);
    // Keys inside the span and its return ramp give way.
    keys = keys.filter((k) => k.t < span.start || k.t >= returnAt);
    const added: Keyframe[] = [];
    // Keep the curve exactly up to the punch-in (a step there, as heard). An
    // empty lane plays its static value up to there, so it is anchored too —
    // unless the span starts at 0, where nothing precedes it.
    if (current || span.start > 0) added.push({ t: span.start, value: startValue });
    added.push(...written, { t: returnAt, value: returnValue });
    // Stable sort, new keys first: at a tie the return key comes before the
    // key it returns to, and the punch-in before the first written point.
    keys = [...added, ...keys].sort((a, b) => a.t - b.t);
  }
  return keys;
}
