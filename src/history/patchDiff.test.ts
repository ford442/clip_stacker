import { describe, expect, it } from 'vitest';
import { diffToPatches, isShapePreserving } from './patchDiff';
import { historyImmer } from './patchHistory';

function roundTrip(a: unknown, b: unknown) {
  const forward = diffToPatches(a, b);
  const inverse = diffToPatches(b, a);
  expect(historyImmer.applyPatches(a as object, forward)).toEqual(b);
  expect(historyImmer.applyPatches(b as object, inverse)).toEqual(a);
  return forward;
}

/** Small seeded PRNG so the fuzz case is reproducible. */
function mulberry32(seed: number) {
  let t = seed;
  return () => {
    t = (t + 0x6d2b79f5) | 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

describe('diffToPatches', () => {
  it('returns nothing for the same tree, and skips shared subtrees', () => {
    const shared = { big: Array.from({ length: 1000 }, (_, i) => ({ id: `c${i}` })) };
    expect(diffToPatches(shared, shared)).toEqual([]);
    const before = { clips: shared, title: 'a' };
    const after = { clips: shared, title: 'b' };
    expect(roundTrip(before, after)).toEqual([{ op: 'replace', path: ['title'], value: 'b' }]);
  });

  it('writes one field change as one replace at its path', () => {
    const clips = [{ id: 'a', volume: 1 }, { id: 'b', volume: 1 }];
    const next = clips.map((clip) => (clip.id === 'b' ? { ...clip, volume: 0.5 } : clip));
    expect(roundTrip({ clips }, { clips: next })).toEqual([
      { op: 'replace', path: ['clips', 1, 'volume'], value: 0.5 },
    ]);
  });

  it('writes a keyed insert or delete in the middle as one add / remove', () => {
    const clips = Array.from({ length: 500 }, (_, i) => ({ id: `c${i}`, n: i }));
    const inserted = [...clips.slice(0, 10), { id: 'new', n: -1 }, ...clips.slice(10)];
    expect(roundTrip({ clips }, { clips: inserted })).toEqual([
      { op: 'add', path: ['clips', 10], value: { id: 'new', n: -1 } },
    ]);
    const removed = clips.filter((clip) => clip.id !== 'c3');
    expect(roundTrip({ clips }, { clips: removed })).toEqual([{ op: 'remove', path: ['clips', 3] }]);
  });

  it('keeps a ripple delete small: remove one item, shift the rest in place', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({ clipId: `c${i}`, startTime: i }));
    const rippled = items.filter((item) => item.clipId !== 'c2').map((item, i) => ({ ...item, startTime: i }));
    const patches = roundTrip({ items }, { items: rippled });
    expect(patches.filter((p) => p.op === 'remove')).toHaveLength(1);
    expect(patches.every((p) => p.op !== 'add')).toBe(true);
  });

  it('handles object keys added and removed, leaves and type changes', () => {
    const file = new Blob(['x']);
    roundTrip({ a: 1, b: { c: 2 } }, { a: 1, d: 3, b: { c: 2, e: [1, 2] } });
    roundTrip({ bus: undefined }, { bus: { fx: [] } });
    roundTrip({ f: file, list: [1, 2, 3] }, { f: new Blob(['y']), list: null });
  });

  it('reorders keyed elements correctly', () => {
    roundTrip({ l: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }, { l: [{ id: 'c' }, { id: 'a' }, { id: 'b' }] });
    roundTrip({ l: [{ id: 'a' }, { id: 'b' }] }, { l: [{ id: 'b' }, { id: 'x' }, { id: 'a' }] });
  });

  it('round-trips random array edits (keyed and unkeyed)', () => {
    const random = mulberry32(42);
    for (let run = 0; run < 300; run++) {
      const keyed = random() < 0.6;
      const make = (n: number) => (keyed ? { id: `e${n}`, v: n } : { v: n });
      let serial = 0;
      const a = Array.from({ length: Math.floor(random() * 8) }, () => make(serial++));
      const b = [...a];
      const edits = Math.floor(random() * 5);
      for (let e = 0; e < edits; e++) {
        const roll = random();
        const at = Math.floor(random() * (b.length + 1));
        if (roll < 0.3) b.splice(at, 0, make(serial++));
        else if (roll < 0.6 && b.length > 0) b.splice(Math.min(at, b.length - 1), 1);
        else if (roll < 0.8 && b.length > 0) {
          const index = Math.min(at, b.length - 1);
          b[index] = { ...b[index]!, v: -1 };
        } else if (b.length > 1) {
          const [moved] = b.splice(0, 1);
          b.splice(Math.min(at, b.length), 0, moved!);
        }
      }
      roundTrip({ list: a }, { list: b });
    }
  });
});

describe('isShapePreserving', () => {
  it('accepts field overwrites and refuses index edits', () => {
    const fields = diffToPatches({ c: [{ id: 'a', h: 1 }] }, { c: [{ id: 'a', h: 2 }] });
    expect(isShapePreserving(fields, fields)).toBe(true);
    const grow = diffToPatches({ c: [1] }, { c: [1, 2] });
    const shrink = diffToPatches({ c: [1, 2] }, { c: [1] });
    expect(isShapePreserving(grow, shrink)).toBe(false);
    const swapArray = diffToPatches({ c: undefined }, { c: [1] });
    expect(isShapePreserving(swapArray, diffToPatches({ c: [1] }, { c: undefined }))).toBe(false);
  });
});
