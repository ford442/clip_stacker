import { Immer, enablePatches, type Patch } from 'immer';
import { diffToPatches, isShapePreserving } from './patchDiff';
import { measurePatches } from './patchMeasure';

/**
 * Patch-based undo history over one immutable root (see `docs/undo-history.md`).
 *
 * The host owns the state; this class only reads it, writes it back, and
 * keeps entries of `{ label, patches, inversePatches, selection, time }`.
 * An entry is the Immer-format diff between the root when the entry opened
 * and the root when it sealed, so it holds only what changed.
 *
 * How entries open and seal:
 *
 * - `transact(label, run)` — one entry around `run`; nested calls (and every
 *   checkpoint or recorded change inside) join the outermost one.
 * - `checkpoint(label, coalesce?)` — the legacy `pushHistory()`: opens an
 *   entry that stays open until the next history boundary, so the
 *   `pushHistory(); set…(); await …; set…()` call sites keep their meaning.
 *   A second checkpoint with the same `coalesce` key joins the open entry.
 * - `recordExternal(label, before)` — a change the host saw happen (a
 *   finishing or export-settings write): one entry from `before` to now.
 * - Gestures (`beginGesture` / `endGesture`, a pointer drag, a held key, a
 *   focused text field): every checkpoint, transaction and recorded change
 *   inside one gesture is one entry. A gesture with none of those records
 *   nothing, whatever it changed.
 *
 * State changes that happen while no entry is open are drift (analysis
 * results, lane heights). At the next boundary drift that only overwrites
 * object fields stays out of history, so the patches still address the same
 * elements; drift that inserts, removes or reorders array elements is folded
 * into the newest entry (undoing it reverts the drift too, as a snapshot
 * would have) and discards the redo stack.
 *
 * Budget: entries are measured (`patchMeasure.ts`); the oldest go once
 * history passes `budgetBytes`, but never below `minSteps` steps.
 */

enablePatches();

/**
 * The one Immer instance history uses. Auto-freeze is off: the stores hand
 * these trees to code that never expected frozen objects.
 */
export const historyImmer = new Immer({ autoFreeze: false });

/** History keeps at least this many steps, whatever their size. */
export const MIN_HISTORY_STEPS = 50;
/** Memory budget for history (undo + redo). */
export const HISTORY_BUDGET_BYTES = 32 * 1024 * 1024;
/** Hard cap on steps, so the history panel stays a list a person can read. */
export const MAX_HISTORY_STEPS = 1000;

export interface HistoryEntry<S> {
  readonly id: number;
  readonly label: string;
  patches: Patch[];
  inversePatches: Patch[];
  readonly selectionBefore: S;
  readonly selectionAfter: S;
  /** When the edit began (ms since the epoch). */
  readonly timestamp: number;
  bytes: number;
  /** `blob:` URLs the patch values reference. */
  urls: Set<string>;
}

export interface HistoryHost<R, S> {
  read(): R;
  /** Replace the state; `previous` is what `read()` returned before. */
  write(next: R, previous: R): void;
  readSelection(): S;
  writeSelection(selection: S): void;
  /** A label for an entry nobody named. */
  describe(patches: readonly Patch[]): string;
  /** Entries were discarded; these URLs may be unreachable now. */
  release(urls: ReadonlySet<string>): void;
  /** Stacks, labels or the pending entry changed. */
  changed(): void;
}

export interface HistoryOptions {
  budgetBytes?: number;
  minSteps?: number;
  maxSteps?: number;
  now?: () => number;
}

export interface HistoryRow {
  id: number;
  label: string;
  timestamp: number;
  /** `done` is on the undo stack, `pending` is the open entry, `undone` is redoable. */
  state: 'done' | 'pending' | 'undone';
}

interface OpenEntry<R, S> {
  id: number;
  base: R;
  label: string | null;
  selectionBefore: S;
  coalesce: string | null;
  /** The gesture this entry belongs to, or null once that gesture ended. */
  gesture: number | null;
  startedAt: number;
  /** The root has changed since `base`. */
  dirty: boolean;
  /**
   * A legacy checkpoint is in it: the entry stays open after its gesture
   * ends, so work the gesture started (an awaited decode) still lands in it.
   */
  keepOpen: boolean;
}

function shallowDiffers(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of Object.keys(left)) if (!Object.is(left[key], right[key])) return true;
  for (const key of Object.keys(right)) if (!(key in left)) return true;
  return false;
}

export class PatchHistory<R extends object, S> {
  private readonly undoStack: HistoryEntry<S>[] = [];
  private readonly redoStack: HistoryEntry<S>[] = [];
  private open: OpenEntry<R, S> | null = null;
  /** The root as history last left it: the after-state of the newest entry. */
  private lastKnown: R;
  private readonly gestureTokens = new Set<number>();
  private gesture: number | null = null;
  private tokenSerial = 0;
  private gestureSerial = 0;
  private entrySerial = 0;
  private txnDepth = 0;
  private applyingPatches = false;
  private totalBytes = 0;
  private readonly budgetBytes: number;
  private readonly minSteps: number;
  private readonly maxSteps: number;
  private readonly now: () => number;

  constructor(
    private readonly host: HistoryHost<R, S>,
    options: HistoryOptions = {},
  ) {
    this.lastKnown = host.read();
    this.budgetBytes = options.budgetBytes ?? HISTORY_BUDGET_BYTES;
    this.minSteps = options.minSteps ?? MIN_HISTORY_STEPS;
    this.maxSteps = Math.max(this.minSteps, options.maxSteps ?? MAX_HISTORY_STEPS);
    this.now = options.now ?? Date.now;
  }

  /** True while undo / redo writes the state back (hosts ignore those writes). */
  get applying(): boolean {
    return this.applyingPatches;
  }

  /** Steps undo can take: the undo stack plus an open entry that changed something. */
  get undoDepth(): number {
    return this.undoStack.length + (this.open?.dirty ? 1 : 0);
  }

  get redoDepth(): number {
    return this.redoStack.length;
  }

  /** Estimated bytes the sealed entries retain. */
  get bytes(): number {
    return this.totalBytes;
  }

  get inGesture(): boolean {
    return this.gesture !== null;
  }

  undoLabel(): string | null {
    if (this.open?.dirty) return this.openLabel(this.open);
    return this.undoStack.at(-1)?.label ?? null;
  }

  redoLabel(): string | null {
    return this.redoStack.at(-1)?.label ?? null;
  }

  /** Every step, oldest first: done, then the pending one, then the undone ones. */
  rows(): HistoryRow[] {
    const rows: HistoryRow[] = this.undoStack.map((entry) => ({
      id: entry.id,
      label: entry.label,
      timestamp: entry.timestamp,
      state: 'done',
    }));
    if (this.open?.dirty) {
      rows.push({ id: this.open.id, label: this.openLabel(this.open), timestamp: this.open.startedAt, state: 'pending' });
    }
    for (let i = this.redoStack.length - 1; i >= 0; i--) {
      const entry = this.redoStack[i]!;
      rows.push({ id: entry.id, label: entry.label, timestamp: entry.timestamp, state: 'undone' });
    }
    return rows;
  }

  /** Sealed entries, oldest first (tests and diagnostics). */
  entries(): readonly HistoryEntry<S>[] {
    return [...this.undoStack, ...[...this.redoStack].reverse()];
  }

  /** The legacy `pushHistory()`: see the module comment. */
  checkpoint(label?: string, coalesce?: string): void {
    if (this.applyingPatches) return;
    if (this.txnDepth > 0) {
      this.nameOpen(label);
      return;
    }
    if (this.gesture !== null) {
      this.joinGesture(this.host.read(), label);
      if (this.open) this.open.keepOpen = true;
    } else if (
      coalesce === undefined ||
      !this.open ||
      this.open.gesture !== null ||
      this.open.coalesce !== coalesce
    ) {
      this.startEntry(this.host.read(), label ?? null, coalesce ?? null, null);
    }
    // An explicit checkpoint means an edit follows: redo is gone, as before.
    this.clearRedo();
    this.host.changed();
  }

  /** Run `run` as one entry (or inside the open transaction / gesture). */
  transact<T>(label: string, run: () => T, options: { coalesce?: string } = {}): T {
    if (this.applyingPatches) return run();
    if (this.txnDepth > 0) {
      this.nameOpen(label);
      return this.runInside(run);
    }
    if (this.gesture !== null) {
      this.joinGesture(this.host.read(), label);
      return this.runInside(run);
    }
    const { coalesce } = options;
    const joining =
      coalesce !== undefined && this.open !== null && this.open.gesture === null && this.open.coalesce === coalesce;
    if (!joining) this.startEntry(this.host.read(), label, coalesce ?? null, null);
    try {
      return this.runInside(run);
    } finally {
      if (coalesce === undefined) this.seal();
      this.host.changed();
    }
  }

  /**
   * A change already made (the host saw it): `before` is the root just
   * before it. Outside a gesture or transaction it is one entry.
   */
  recordExternal(label: string, before: R): void {
    if (this.applyingPatches) return;
    if (this.txnDepth > 0) {
      this.nameOpen(label);
      return;
    }
    if (this.gesture !== null) {
      this.joinGesture(before, label);
      this.noteChange();
      return;
    }
    this.startEntry(before, label, null, null);
    this.seal();
    this.host.changed();
  }

  /** The host's state changed: an open entry that changed something counts as a step. */
  noteChange(): void {
    const open = this.open;
    if (!open || open.dirty || this.applyingPatches) return;
    if (!shallowDiffers(open.base, this.host.read())) return;
    open.dirty = true;
    this.clearRedo();
    this.host.changed();
  }

  beginGesture(): number {
    const token = ++this.tokenSerial;
    if (this.gestureTokens.size === 0) this.gesture = ++this.gestureSerial;
    this.gestureTokens.add(token);
    return token;
  }

  endGesture(token: number): void {
    if (!this.gestureTokens.delete(token) || this.gestureTokens.size > 0) return;
    const open = this.open;
    const own = open !== null && open.gesture === this.gesture;
    this.endAllGestures();
    // A gesture's step is done when the gesture is, unless a legacy
    // checkpoint inside it may still have work in flight.
    if (own && !open.keepOpen) this.seal();
    this.host.changed();
  }

  undo(): boolean {
    return this.jumpTo(this.sealedPosition() - 1);
  }

  redo(): boolean {
    return this.jumpTo(this.sealedPosition() + 1);
  }

  /** Undo or redo until `position` steps are applied (a history-panel click). */
  jumpTo(position: number): boolean {
    if (this.applyingPatches || this.txnDepth > 0) return false;
    this.sealForHistoryMove();
    const lists: Patch[][] = [];
    let selection: { value: S } | null = null;
    while (this.undoStack.length > Math.max(0, position)) {
      const entry = this.undoStack.pop()!;
      lists.push(entry.inversePatches);
      this.redoStack.push(entry);
      selection = { value: entry.selectionBefore };
    }
    while (this.undoStack.length < position && this.redoStack.length > 0) {
      const entry = this.redoStack.pop()!;
      lists.push(entry.patches);
      this.undoStack.push(entry);
      selection = { value: entry.selectionAfter };
    }
    if (lists.length === 0) {
      this.host.changed();
      return false;
    }
    this.applyPatchList(lists.flat());
    if (selection) this.host.writeSelection(selection.value);
    this.lastKnown = this.host.read();
    this.host.changed();
    return true;
  }

  /**
   * Replace the state and forget every step (a project load). `apply` writes
   * the new state; URLs the old steps held are released afterwards.
   */
  reset(apply: () => void): void {
    this.endAllGestures();
    const urls = this.referencedUrls();
    this.open = null;
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.totalBytes = 0;
    this.txnDepth = 0;
    this.applyingPatches = true;
    try {
      apply();
    } finally {
      this.applyingPatches = false;
    }
    this.lastKnown = this.host.read();
    if (urls.size > 0) this.host.release(urls);
    this.host.changed();
  }

  /** URLs any step (or the open entry's starting point) can bring back. */
  referencedUrls(): Set<string> {
    const urls = new Set<string>();
    for (const entry of [...this.undoStack, ...this.redoStack]) for (const url of entry.urls) urls.add(url);
    if (this.open) {
      for (const url of measurePatches([{ op: 'replace', path: [], value: this.open.base }]).urls) urls.add(url);
    }
    return urls;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private openLabel(open: OpenEntry<R, S>): string {
    return open.label ?? this.host.describe(diffToPatches(open.base, this.host.read()));
  }

  private sealedPosition(): number {
    this.sealForHistoryMove();
    return this.undoStack.length;
  }

  /** Undo / redo end any gesture and take the open entry and drift into account. */
  private sealForHistoryMove(): void {
    this.endAllGestures();
    this.seal();
    this.absorbDrift(this.host.read());
  }

  private endAllGestures(): void {
    this.gestureTokens.clear();
    if (this.open && this.open.gesture === this.gesture) this.open.gesture = null;
    this.gesture = null;
  }

  private nameOpen(label: string | undefined): void {
    if (label && this.open && this.open.label === null) this.open.label = label;
  }

  private joinGesture(base: R, label: string | undefined): void {
    if (this.open && this.open.gesture === this.gesture) {
      this.nameOpen(label);
      return;
    }
    this.startEntry(base, label ?? null, null, this.gesture);
  }

  private runInside<T>(run: () => T): T {
    this.txnDepth++;
    try {
      return run();
    } finally {
      this.txnDepth--;
      this.noteChange();
    }
  }

  private startEntry(base: R, label: string | null, coalesce: string | null, gesture: number | null): void {
    this.seal(base);
    this.absorbDrift(base);
    this.open = {
      id: ++this.entrySerial,
      base,
      label,
      selectionBefore: this.host.readSelection(),
      coalesce,
      gesture,
      startedAt: this.now(),
      dirty: false,
      keepOpen: false,
    };
  }

  /** Seal the open entry at `at` (now, unless a recorded change says otherwise). */
  private seal(at: R = this.host.read()): void {
    const open = this.open;
    if (!open) return;
    this.open = null;
    this.lastKnown = at;
    const patches = diffToPatches(open.base, at);
    if (patches.length === 0) return;
    const inversePatches = diffToPatches(at, open.base);
    const measure = measurePatches(patches, inversePatches);
    this.clearRedo();
    this.undoStack.push({
      id: open.id,
      label: open.label ?? this.host.describe(patches),
      patches,
      inversePatches,
      selectionBefore: open.selectionBefore,
      selectionAfter: this.host.readSelection(),
      timestamp: open.startedAt,
      bytes: measure.bytes,
      urls: measure.urls,
    });
    this.totalBytes += measure.bytes;
    this.trim();
  }

  /** See "drift" in the module comment. Only runs with no entry open. */
  private absorbDrift(at: R): void {
    if (this.open) return;
    const drift = diffToPatches(this.lastKnown, at);
    if (drift.length === 0) {
      this.lastKnown = at;
      return;
    }
    const inverse = diffToPatches(at, this.lastKnown);
    this.lastKnown = at;
    if (isShapePreserving(drift, inverse)) return;
    const top = this.undoStack.at(-1);
    if (top) {
      top.patches = [...top.patches, ...drift];
      top.inversePatches = [...inverse, ...top.inversePatches];
      const measure = measurePatches(top.patches, top.inversePatches);
      this.totalBytes += measure.bytes - top.bytes;
      top.bytes = measure.bytes;
      top.urls = measure.urls;
    }
    this.clearRedo();
  }

  private applyPatchList(patches: readonly Patch[]): void {
    this.applyingPatches = true;
    try {
      const current = this.host.read();
      const next = historyImmer.applyPatches(current, patches);
      this.host.write(next, current);
    } catch (error) {
      // A step that no longer fits the state cannot be trusted, nor can any
      // step recorded against it: start history over from here.
      this.discard([...this.undoStack.splice(0), ...this.redoStack.splice(0)]);
      this.lastKnown = this.host.read();
      this.host.changed();
      throw new Error(`Undo history could not be applied and was cleared: ${(error as Error).message}`, {
        cause: error,
      });
    } finally {
      this.applyingPatches = false;
    }
  }

  private clearRedo(): void {
    if (this.redoStack.length === 0) return;
    this.discard(this.redoStack.splice(0));
  }

  private trim(): void {
    const dropped: HistoryEntry<S>[] = [];
    while (
      this.undoStack.length > this.minSteps &&
      (this.totalBytes > this.budgetBytes || this.undoStack.length > this.maxSteps)
    ) {
      const entry = this.undoStack.shift()!;
      this.totalBytes -= entry.bytes;
      dropped.push(entry);
    }
    if (dropped.length > 0) this.discard(dropped, false);
  }

  private discard(entries: readonly HistoryEntry<S>[], subtract = true): void {
    const urls = new Set<string>();
    for (const entry of entries) {
      if (subtract) this.totalBytes -= entry.bytes;
      for (const url of entry.urls) urls.add(url);
    }
    if (urls.size > 0) this.host.release(urls);
  }
}
