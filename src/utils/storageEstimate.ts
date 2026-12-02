/**
 * Browser storage headroom, for Copy Debug.
 *
 * A full disk shows up as autosave, the render cache or an embedded-media save
 * quietly failing (`safeSet` reports `quota`; OPFS writes throw); this is the
 * number that explains it. `navigator.storage` is absent in insecure contexts
 * and some embedded browsers, and `estimate()` can reject, so every read is
 * guarded and an unavailable answer is `null`, never a throw.
 */

import { formatBytes } from './memory';

export interface StorageEstimateInfo {
  usage?: number;
  quota?: number;
  /** Whether the origin's data is exempt from eviction under storage pressure. */
  persisted?: boolean;
}

export async function readStorageEstimate(): Promise<StorageEstimateInfo | null> {
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
  if (!storage || typeof storage.estimate !== 'function') return null;
  const info: StorageEstimateInfo = {};
  try {
    const estimate = await storage.estimate();
    if (typeof estimate.usage === 'number') info.usage = estimate.usage;
    if (typeof estimate.quota === 'number') info.quota = estimate.quota;
  } catch {
    return null;
  }
  try {
    if (typeof storage.persisted === 'function') info.persisted = await storage.persisted();
  } catch {
    /* persisted() is optional */
  }
  return info;
}

/** One Copy Debug line per fact; `null` says why there is nothing to report. */
export function storageEstimateLines(info: StorageEstimateInfo | null | undefined): string[] {
  if (!info) return ['- Not available in this browser (or not read for this report)'];
  const lines: string[] = [];
  if (info.usage !== undefined && info.quota !== undefined && info.quota > 0) {
    const percent = ((info.usage / info.quota) * 100).toFixed(1);
    lines.push(`- Origin usage: ${formatBytes(info.usage)} of ${formatBytes(info.quota)} (${percent}%)`);
  } else if (info.usage !== undefined) {
    lines.push(`- Origin usage: ${formatBytes(info.usage)}`);
  }
  if (info.persisted !== undefined) lines.push(`- Persistent (exempt from eviction): ${info.persisted ? 'yes' : 'no'}`);
  return lines.length > 0 ? lines : ['- The browser reported no figures'];
}
