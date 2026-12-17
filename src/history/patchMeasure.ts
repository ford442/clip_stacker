import type { Patch } from 'immer';

/**
 * What a history entry holds on to: an estimate of its retained bytes (the
 * budget that trims history) and the `blob:` object URLs its patch values
 * reference (a URL is never revoked while an entry can bring it back).
 *
 * The estimate is the JS-heap shape of the patch values: strings at two bytes
 * a character, typed arrays at their byte length, a fixed cost per object,
 * array slot and patch. An object reached twice in one entry counts once. A
 * `Blob` / `File` counts as a reference: its bytes are disk-backed or shared
 * with the live clip, not something an undo step allocates.
 */
export interface PatchMeasure {
  bytes: number;
  urls: Set<string>;
}

const PATCH_OVERHEAD = 48;
const OBJECT_OVERHEAD = 32;
const SLOT_BYTES = 8;

function stringBytes(value: string): number {
  return 16 + value.length * 2;
}

function measureValue(value: unknown, seen: WeakSet<object>, urls: Set<string>): number {
  switch (typeof value) {
    case 'string':
      return stringBytes(value);
    case 'number':
    case 'boolean':
    case 'undefined':
      return SLOT_BYTES;
    case 'bigint':
      return 16;
    case 'object':
      break;
    default:
      return SLOT_BYTES;
  }
  if (value === null) return SLOT_BYTES;
  if (seen.has(value)) return SLOT_BYTES;
  seen.add(value);
  if (typeof Blob !== 'undefined' && value instanceof Blob) return 64;
  if (ArrayBuffer.isView(value)) return OBJECT_OVERHEAD + value.byteLength;
  if (value instanceof ArrayBuffer) return OBJECT_OVERHEAD + value.byteLength;
  if (Array.isArray(value)) {
    let total = OBJECT_OVERHEAD + value.length * SLOT_BYTES;
    for (const item of value) total += measureValue(item, seen, urls);
    return total;
  }
  if (value instanceof Map) {
    let total = OBJECT_OVERHEAD;
    for (const [key, item] of value) total += measureValue(key, seen, urls) + measureValue(item, seen, urls);
    return total;
  }
  if (value instanceof Set) {
    let total = OBJECT_OVERHEAD;
    for (const item of value) total += measureValue(item, seen, urls);
    return total;
  }
  let total = OBJECT_OVERHEAD;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'objectUrl' && typeof item === 'string' && item.startsWith('blob:')) urls.add(item);
    total += stringBytes(key) + measureValue(item, seen, urls);
  }
  return total;
}

/** Measure one entry: its forward and inverse patches together. */
export function measurePatches(...lists: readonly (readonly Patch[])[]): PatchMeasure {
  const seen = new WeakSet<object>();
  const urls = new Set<string>();
  let bytes = 0;
  for (const list of lists) {
    for (const patch of list) {
      bytes += PATCH_OVERHEAD + patch.path.length * SLOT_BYTES;
      if (patch.value === undefined) continue;
      bytes += measureValue(patch.value, seen, urls);
      // A patch that sets the URL field itself (`…/objectUrl`).
      if (
        patch.path[patch.path.length - 1] === 'objectUrl' &&
        typeof patch.value === 'string' &&
        patch.value.startsWith('blob:')
      ) {
        urls.add(patch.value);
      }
    }
  }
  return { bytes, urls };
}
