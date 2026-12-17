import type { Patch } from 'immer';

/**
 * Structural diff between two immutable trees, written as Immer patches
 * (`applyPatches` replays them). The stores update immutably, so an unchanged
 * subtree keeps its reference: the diff skips it after one `Object.is` and
 * costs O(changed paths + length of the arrays it walks into).
 *
 * Arrays are matched by reference at both ends first. What is left in the
 * middle is aligned by entity key (`id`, else `clipId` for lane items) when
 * every element there has one, so inserting or deleting a clip is one `add` /
 * `remove` and not a replace of every element after it. Arrays without keys
 * (keyframes, beat times) pair positionally.
 *
 * Only plain objects and arrays are walked; anything else (a `File`, a typed
 * array, a `Map`) is a leaf replaced by reference.
 */

type PatchPath = (string | number)[];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The identity an array element is aligned by, or undefined. */
function entityKey(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  if (typeof value['id'] === 'string') return `id:${value['id']}`;
  if (typeof value['clipId'] === 'string') return `clip:${value['clipId']}`;
  return undefined;
}

export function diffToPatches(before: unknown, after: unknown): Patch[] {
  const out: Patch[] = [];
  diffValue(before, after, [], out);
  return out;
}

function diffValue(a: unknown, b: unknown, path: PatchPath, out: Patch[]): void {
  if (Object.is(a, b)) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    diffArray(a, b, path, out);
    return;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    diffObject(a, b, path, out);
    return;
  }
  out.push({ op: 'replace', path: [...path], value: b });
}

function diffObject(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  path: PatchPath,
  out: Patch[],
): void {
  for (const key of Object.keys(a)) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) {
      out.push({ op: 'remove', path: [...path, key] });
    } else {
      diffValue(a[key], b[key], [...path, key], out);
    }
  }
  for (const key of Object.keys(b)) {
    if (!Object.prototype.hasOwnProperty.call(a, key)) {
      out.push({ op: 'add', path: [...path, key], value: b[key] });
    }
  }
}

/** Two elements that are the same entity (or both keyless) diff in place. */
function diffElement(a: unknown, b: unknown, path: PatchPath, out: Patch[]): void {
  const keyA = entityKey(a);
  const keyB = entityKey(b);
  if (keyA !== keyB) {
    if (!Object.is(a, b)) out.push({ op: 'replace', path: [...path], value: b });
    return;
  }
  diffValue(a, b, path, out);
}

function diffArray(a: readonly unknown[], b: readonly unknown[], path: PatchPath, out: Patch[]): void {
  let start = 0;
  const shortest = Math.min(a.length, b.length);
  while (start < shortest && Object.is(a[start], b[start])) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && Object.is(a[endA - 1], b[endB - 1])) {
    endA--;
    endB--;
  }
  if (start === endA && start === endB) return;

  const keysA: (string | undefined)[] = [];
  const keysB: (string | undefined)[] = [];
  let keyed = true;
  for (let i = start; i < endA && keyed; i++) keyed = (keysA[i - start] = entityKey(a[i])) !== undefined;
  for (let j = start; j < endB && keyed; j++) keyed = (keysB[j - start] = entityKey(b[j])) !== undefined;

  if (!keyed) {
    const paired = Math.min(endA - start, endB - start);
    for (let k = 0; k < paired; k++) diffElement(a[start + k], b[start + k], [...path, start + k], out);
    for (let k = paired; k < endA - start; k++) out.push({ op: 'remove', path: [...path, start + paired] });
    for (let k = paired; k < endB - start; k++) out.push({ op: 'add', path: [...path, start + k], value: b[start + k] });
    return;
  }

  // Keyed: walk both middles, `index` tracking the position in the array as
  // the patches so far have left it. Whatever the alignment chooses, every
  // step consumes from `a`, `b` or both, so the result is exactly `b`.
  const inB = new Set(keysB);
  const inA = new Set(keysA);
  let i = start;
  let j = start;
  let index = start;
  while (i < endA || j < endB) {
    const keyA = i < endA ? keysA[i - start] : undefined;
    const keyB = j < endB ? keysB[j - start] : undefined;
    if (i < endA && j < endB && keyA === keyB) {
      diffValue(a[i], b[j], [...path, index], out);
      i++;
      j++;
      index++;
    } else if (i < endA && (j >= endB || !inB.has(keyA))) {
      out.push({ op: 'remove', path: [...path, index] });
      i++;
    } else if (j < endB && (i >= endA || !inA.has(keyB))) {
      out.push({ op: 'add', path: [...path, index], value: b[j] });
      j++;
      index++;
    } else {
      // Both keys live on, elsewhere: a reorder. Overwrite this slot.
      out.push({ op: 'replace', path: [...path, index], value: b[j] });
      i++;
      j++;
      index++;
    }
  }
}

/**
 * True when the patches only overwrite object fields — nothing is inserted,
 * removed or replaced at an array index, and no array is swapped whole — so
 * other patches recorded against the tree still address the same elements.
 */
export function isShapePreserving(patches: readonly Patch[], inverse: readonly Patch[]): boolean {
  const check = (list: readonly Patch[]) =>
    list.every(
      (patch) =>
        patch.op === 'replace' &&
        typeof patch.path[patch.path.length - 1] === 'string' &&
        !Array.isArray(patch.value),
    );
  return check(patches) && check(inverse);
}
