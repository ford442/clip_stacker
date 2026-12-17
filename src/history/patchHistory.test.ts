import { describe, expect, it, vi } from 'vitest';
import type { Patch } from 'immer';
import { PatchHistory, historyImmer } from './patchHistory';
import { measurePatches } from './patchMeasure';

interface Item {
  id: string;
  v: number;
  objectUrl?: string;
}
interface Root {
  items: Item[];
  grade: { gain: number };
  height: number;
}

function makeHost(initial: Root, options: ConstructorParameters<typeof PatchHistory>[1] = {}) {
  let state = initial;
  let selection: string | null = null;
  const released: string[] = [];
  const host = {
    read: () => state,
    write: (next: Root) => {
      state = next;
    },
    readSelection: () => selection,
    writeSelection: (next: string | null) => {
      selection = next;
    },
    describe: (patches: readonly Patch[]) => `edit ${String(patches[0]?.path[0])}`,
    release: (urls: ReadonlySet<string>) => {
      released.push(...urls);
    },
    changed: vi.fn(),
  };
  const history = new PatchHistory<Root, string | null>(host, options);
  return {
    history,
    host,
    released,
    get: () => state,
    /** Store-style immutable update. */
    set: (recipe: (draft: Root) => void) => {
      const before = state;
      state = historyImmer.produce(state, recipe);
      history.noteChange();
      return before;
    },
    select: (id: string | null) => {
      selection = id;
    },
  };
}

const initial = (): Root => ({ items: [{ id: 'a', v: 1 }], grade: { gain: 1 }, height: 50 });

describe('PatchHistory', () => {
  it('transact records one labelled entry that undo and redo replay', () => {
    const t = makeHost(initial());
    t.history.transact('Add b', () => {
      t.set((d) => {
        d.items.push({ id: 'b', v: 2 });
      });
      t.set((d) => {
        d.items[0]!.v = 5;
      });
    });
    expect(t.history.undoDepth).toBe(1);
    expect(t.history.undoLabel()).toBe('Add b');
    const after = t.get();
    t.history.undo();
    expect(t.get()).toEqual(initial());
    expect(t.history.redoLabel()).toBe('Add b');
    t.history.redo();
    expect(t.get()).toEqual(after);
  });

  it('nested transactions join the outer one', () => {
    const t = makeHost(initial());
    t.history.transact('Outer', () => {
      t.set((d) => void (d.grade.gain = 2));
      t.history.transact('Inner', () => t.set((d) => void (d.height = 9)));
      t.history.checkpoint('Ignored');
    });
    expect(t.history.rows().map((r) => r.label)).toEqual(['Outer']);
    t.history.undo();
    expect(t.get()).toEqual(initial());
  });

  it('a transaction that changes nothing records nothing', () => {
    const t = makeHost(initial());
    t.history.transact('Refused', () => undefined);
    expect(t.history.undoDepth).toBe(0);
    expect(t.history.entries()).toHaveLength(0);
  });

  it('a checkpoint stays open until the next boundary (async work lands in it)', () => {
    const t = makeHost(initial());
    t.history.checkpoint('Import');
    t.set((d) => void d.items.push({ id: 'b', v: 2 }));
    // An awaited decode finishes later and adds another clip.
    t.set((d) => void d.items.push({ id: 'c', v: 3 }));
    expect(t.history.undoDepth).toBe(1);
    t.history.checkpoint('Next');
    expect(t.history.entries().map((e) => e.label)).toEqual(['Import']);
    t.history.undo();
    expect(t.get().items.map((i) => i.id)).toEqual(['a']);
  });

  it('checkpoints with the same coalesce key join; a different key starts a step', () => {
    const t = makeHost(initial());
    t.history.checkpoint('Volume', 'inspector:a');
    t.set((d) => void (d.items[0]!.v = 2));
    t.history.checkpoint('Volume', 'inspector:a');
    t.set((d) => void (d.items[0]!.v = 3));
    t.history.checkpoint('Gain', 'grade');
    t.set((d) => void (d.grade.gain = 4));
    expect(t.history.rows().map((r) => r.label)).toEqual(['Volume', 'Gain']);
  });

  it('a gesture is one step; a gesture that records nothing is not a step', () => {
    const t = makeHost(initial());
    const token = t.history.beginGesture();
    for (let i = 0; i < 10; i++) {
      const before = t.set((d) => void (d.grade.gain = i));
      t.history.recordExternal('Adjust gain', before);
    }
    t.history.endGesture(token);
    expect(t.history.rows().map((r) => r.label)).toEqual(['Adjust gain']);

    // A lane-height drag (no checkpoint, no recorded change) adds no step.
    const drag = t.history.beginGesture();
    t.set((d) => void (d.height = 80));
    t.history.endGesture(drag);
    expect(t.history.undoDepth).toBe(1);
    t.history.undo();
    expect(t.get().grade.gain).toBe(1);
    // The field-only drift survived the undo.
    expect(t.get().height).toBe(80);
  });

  it('recorded changes outside a gesture are one step each', () => {
    const t = makeHost(initial());
    let before = t.set((d) => void (d.grade.gain = 2));
    t.history.recordExternal('Gain', before);
    before = t.set((d) => void (d.height = 3));
    t.history.recordExternal('Height', before);
    expect(t.history.rows().map((r) => r.label)).toEqual(['Gain', 'Height']);
  });

  it('a recorded change seals an open checkpoint at the state just before it', () => {
    const t = makeHost(initial());
    t.history.checkpoint('Edit item');
    t.set((d) => void (d.items[0]!.v = 7));
    const before = t.set((d) => void (d.grade.gain = 3));
    t.history.recordExternal('Gain', before);
    expect(t.history.rows().map((r) => r.label)).toEqual(['Edit item', 'Gain']);
    t.history.undo();
    expect(t.get()).toMatchObject({ grade: { gain: 1 }, items: [{ v: 7 }] });
  });

  it('restores selection before on undo and after on redo', () => {
    const t = makeHost(initial());
    t.select('a');
    t.history.transact('Add', () => {
      t.set((d) => void d.items.push({ id: 'b', v: 1 }));
      t.select('b');
    });
    t.history.undo();
    expect(t.host.readSelection()).toBe('a');
    t.history.redo();
    expect(t.host.readSelection()).toBe('b');
  });

  it('jumpTo moves several steps at once', () => {
    const t = makeHost(initial());
    for (let i = 2; i <= 5; i++) t.history.transact(`v${i}`, () => t.set((d) => void (d.items[0]!.v = i)));
    t.history.jumpTo(1);
    expect(t.get().items[0]!.v).toBe(2);
    expect(t.history.rows().map((r) => r.state)).toEqual(['done', 'undone', 'undone', 'undone']);
    t.history.jumpTo(4);
    expect(t.get().items[0]!.v).toBe(5);
    t.history.jumpTo(0);
    expect(t.get()).toEqual(initial());
  });

  it('a new step discards redo and releases the URLs only redo held', () => {
    const t = makeHost(initial());
    t.history.transact('Import', () => t.set((d) => void d.items.push({ id: 'b', v: 1, objectUrl: 'blob:b' })));
    t.history.undo();
    expect(t.released).toEqual([]);
    t.history.transact('Other', () => t.set((d) => void (d.height = 1)));
    expect(t.released).toEqual(['blob:b']);
  });

  it('reshaping drift folds into the newest step and discards redo', () => {
    const t = makeHost(initial());
    t.history.transact('One', () => t.set((d) => void (d.items[0]!.v = 2)));
    t.history.transact('Two', () => t.set((d) => void (d.items[0]!.v = 3)));
    t.history.undo();
    // An untracked insert at the front shifts every index.
    t.set((d) => void d.items.unshift({ id: 'z', v: 0 }));
    expect(t.history.redo()).toBe(false);
    t.history.undo();
    expect(t.get()).toEqual(initial());
  });

  it('keeps at least minSteps and trims the oldest past the budget', () => {
    const t = makeHost(initial(), { budgetBytes: 2000, minSteps: 3 });
    for (let i = 0; i < 20; i++) {
      t.history.transact(`s${i}`, () => t.set((d) => void (d.items[0]!.v = i + 10)));
    }
    const rows = t.history.rows();
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(t.history.bytes).toBeLessThanOrEqual(2000 + Math.max(...t.history.entries().map((e) => e.bytes)));
    expect(rows.at(-1)!.label).toBe('s19');
    const sizes = t.history.entries().map((e) => measurePatches(e.patches, e.inversePatches).bytes);
    expect(t.history.bytes).toBe(sizes.reduce((a, b) => a + b, 0));
  });

  it('undo during a gesture ends it; a late endGesture is harmless', () => {
    const t = makeHost(initial());
    const token = t.history.beginGesture();
    t.history.checkpoint('Drag');
    t.set((d) => void (d.items[0]!.v = 9));
    t.history.undo();
    expect(t.get()).toEqual(initial());
    expect(t.history.inGesture).toBe(false);
    t.history.endGesture(token);
    expect(t.history.redoDepth).toBe(1);
  });

  it('reset forgets every step and releases their URLs', () => {
    const t = makeHost(initial());
    t.history.transact('Add', () => t.set((d) => void d.items.push({ id: 'b', v: 1, objectUrl: 'blob:b' })));
    t.history.reset(() => t.host.write(initial()));
    expect(t.history.undoDepth).toBe(0);
    expect(t.released).toEqual(['blob:b']);
  });

  it('referencedUrls includes an open entry’s starting state', () => {
    const t = makeHost({ ...initial(), items: [{ id: 'a', v: 1, objectUrl: 'blob:a' }] });
    t.history.checkpoint('Delete');
    t.set((d) => void d.items.splice(0, 1));
    expect(t.history.referencedUrls().has('blob:a')).toBe(true);
  });

  it('clears history when a step no longer applies', () => {
    const t = makeHost(initial());
    t.history.transact('Edit', () => t.set((d) => void (d.items[0]!.v = 2)));
    // Corrupt the step on purpose.
    (t.history.entries()[0]!.inversePatches as Patch[]).push({ op: 'replace', path: ['missing', 'deep'], value: 1 });
    expect(() => t.history.undo()).toThrow(/cleared/);
    expect(t.history.undoDepth).toBe(0);
  });
});
