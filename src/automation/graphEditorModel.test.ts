import { describe, expect, it } from 'vitest';
import {
  applyInterpCommand,
  curvePath,
  fitValueRange,
  frameReadout,
  GRAPH_PAD,
  handlePoint,
  hitKey,
  keyRefId,
  keysInBox,
  moveKeys,
  setHandle,
  snapGraphTime,
  timeToX,
  valueToY,
  xToTime,
  yToValue,
  type GraphView,
} from './graphEditorModel';
import { getAutomatableParam } from './params';
import { sampleKeyframes, type Keyframe } from './curve';
import { timecodeRate } from '../interchange/timecode';

const gain = getAutomatableParam('bus.eq.0.gainDb')!;
const opacity = getAutomatableParam('clip.opacity')!;
const view: GraphView = { t0: 0, t1: 10, width: 516, height: 216, mode: 'units', v0: -12, v1: 12 };
const keys: Keyframe[] = [
  { t: 0, value: 0 },
  { t: 2, value: 6 },
  { t: 5, value: -6 },
  { t: 8, value: 0 },
];

describe('automation/graphEditorModel: mapping', () => {
  it('maps time and value both ways, in units and normalized', () => {
    expect(timeToX(view, 0)).toBe(GRAPH_PAD);
    expect(timeToX(view, 10)).toBe(view.width - GRAPH_PAD);
    expect(xToTime(view, timeToX(view, 3.3))).toBeCloseTo(3.3);
    expect(valueToY(view, gain, 12)).toBe(GRAPH_PAD);
    expect(yToValue(view, gain, valueToY(view, gain, -4.5))).toBeCloseTo(-4.5);
    const normalized: GraphView = { ...view, mode: 'normalized' };
    expect(valueToY(normalized, opacity, 1)).toBe(GRAPH_PAD);
    expect(valueToY(normalized, opacity, 0)).toBe(view.height - GRAPH_PAD);
    expect(yToValue(normalized, gain, valueToY(normalized, gain, 3))).toBeCloseTo(3);
  });

  it('fits a units range around keys and handles', () => {
    expect(fitValueRange([{ param: gain, keyframes: keys }])).toEqual([-7.2, 7.2]);
    const [lo, hi] = fitValueRange([{ param: gain, keyframes: [{ t: 0, value: 1, interp: 'bezier', outV: 9 }] }]);
    expect(lo).toBeLessThan(1);
    expect(hi).toBeGreaterThan(10);
    expect(fitValueRange([{ param: opacity, keyframes: [] }])).toEqual([0, 2]);
    expect(fitValueRange([])).toEqual([0, 1]);
  });

  it('draws the curve: lines for linear segments, steps for holds, vertices along curves', () => {
    const vertices = (path: string) =>
      path.split(/[ML]/).filter(Boolean).map((p) => p.trim().split(' ').map(Number) as [number, number]);
    const linear = vertices(curvePath(view, gain, keys, 2));
    // Start, one vertex per key inside the view, end.
    expect(linear).toHaveLength(2 + keys.length - 1);
    expect(linear[0]![0]).toBe(GRAPH_PAD);
    expect(linear.at(-1)![0]).toBe(view.width - GRAPH_PAD);
    for (const [x, y] of linear) {
      expect(y).toBeCloseTo(valueToY(view, gain, sampleKeyframes(keys, xToTime(view, x), 0)), 0);
    }
    const held = vertices(curvePath(view, gain, [{ t: 2, value: 6, interp: 'hold' }, { t: 5, value: -6 }], 2));
    const x5 = timeToX(view, 5);
    expect(held.filter(([x]) => Math.abs(x - x5) < 0.06).map(([, y]) => y)).toEqual([
      Number(valueToY(view, gain, 6).toFixed(1)),
      Number(valueToY(view, gain, -6).toFixed(1)),
    ]);
    const eased = vertices(curvePath(view, gain, [{ t: 2, value: 6, interp: 'bezier' }, { t: 5, value: -6 }], 2));
    expect(eased.length).toBeGreaterThan((x5 - timeToX(view, 2)) / 2 - 2);
    for (const [x, y] of eased) {
      expect(y).toBeCloseTo(valueToY(view, gain, sampleKeyframes([{ t: 2, value: 6, interp: 'bezier' }, { t: 5, value: -6 }], xToTime(view, x), 0)), 0);
    }
    expect(curvePath(view, gain, [], 250)).toContain(`${valueToY(view, gain, 0).toFixed(1)}`);
  });
});

describe('automation/graphEditorModel: selection', () => {
  const lanes = [
    { id: 'g', param: gain, keyframes: keys },
    { id: 'o', param: opacity, keyframes: [{ t: 2, value: 12 }] },
  ];

  it('box-selects keys on every lane, whichever way the box is drawn', () => {
    const box = { x0: timeToX(view, 5.5), y0: 0, x1: timeToX(view, 1.5), y1: view.height };
    expect(keysInBox(view, lanes, box).map(keyRefId)).toEqual(['g#1', 'g#2', 'o#0']);
  });

  it('hits the nearest key within the radius', () => {
    expect(hitKey(view, lanes, timeToX(view, 5) + 3, valueToY(view, gain, -6) - 2)).toEqual({ lane: 'g', index: 2 });
    expect(hitKey(view, lanes, 3, 3)).toBeNull();
  });
});

describe('automation/graphEditorModel: edits', () => {
  it('applies linear, hold, ease and flatten to the selected keys', () => {
    const sel = new Set([1]);
    expect(applyInterpCommand(keys, sel, 'hold')[1]).toEqual({ t: 2, value: 6, interp: 'hold' });
    expect(applyInterpCommand([{ ...keys[1]!, easing: { type: 'bezier' } }], new Set([0]), 'linear')[0]).toEqual({ t: 2, value: 6, interp: 'linear' });
    expect(applyInterpCommand(keys, sel, 'ease')[1]).toEqual({ t: 2, value: 6, interp: 'bezier', outT: 1, outV: 0, inT: -2 / 3, inV: 0 });
    const flattened = applyInterpCommand([keys[0]!, { ...keys[1]!, interp: 'bezier', outT: 0.5, outV: 4, inT: -0.25, inV: 2 }, keys[2]!], sel, 'flatten')[1];
    expect(flattened).toEqual({ t: 2, value: 6, interp: 'bezier', outT: 0.5, outV: 0, inT: -0.25, inV: 0 });
    // A hold key holds until the next.
    expect(sampleKeyframes(applyInterpCommand(keys, sel, 'hold'), 4.9, 0)).toBe(6);
  });

  it('moves selected keys together, never past an unselected neighbour, values clamped', () => {
    const moved = moveKeys(keys, new Set([1, 2]), 10, 100, gain);
    expect(moved.map((k) => k.t)).toEqual([0, 5, 8, 8]);
    expect(moved[1]!.value).toBe(gain.range[1]);
    expect(moveKeys(keys, new Set([1]), -5, 0, gain)[1]!.t).toBe(0);
    expect(moveKeys(keys, new Set([0]), -5, 0, gain, 0)[0]!.t).toBe(0);
  });

  it('drags tangent handles, keeping each on its side of the key', () => {
    const out = setHandle(keys, 1, 'out', 1, 9);
    expect(out[1]).toEqual({ t: 2, value: 6, interp: 'bezier', outT: 0, outV: 3 });
    expect(handlePoint(out, 1, 'out')).toEqual({ t: 2, value: 9 });
    const inn = setHandle(keys, 2, 'in', 4, -8);
    expect(inn[2]).toMatchObject({ inT: -1, inV: -2 });
    // The arriving segment becomes a bezier so the in handle shapes it.
    expect(inn[1]!.interp).toBe('bezier');
    expect(handlePoint(inn, 2, 'in')).toEqual({ t: 4, value: -8 });
    expect(handlePoint(keys, 1, 'out')).toBeNull();
    expect(handlePoint(keys, 0, 'in')).toBeNull();
    expect(setHandle(keys, 9, 'out', 0, 0)).toEqual(keys);
  });

  it('snaps to a nearby beat first, else to the frame grid', () => {
    expect(snapGraphTime(1.02, { fps: 30, beats: [1], thresholdSec: 0.05 })).toBe(1);
    expect(snapGraphTime(1.2, { fps: 30, beats: [1], thresholdSec: 0.05 })).toBeCloseTo(36 / 30);
    expect(snapGraphTime(1.234, {})).toBe(1.234);
  });

  it('reads out frames as timecode', () => {
    expect(frameReadout(1.5, timecodeRate('30'))).toBe('00:00:01:15 (1.500 s)');
    expect(frameReadout(-1, timecodeRate('25'))).toBe('00:00:00:00 (-1.000 s)');
  });
});
