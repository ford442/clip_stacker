/**
 * Clips whose audio a render cannot read.
 *
 * A picture streams through the demuxer at any file size, but audio decode
 * (and the FFmpeg audio mux) read the source whole, which a browser refuses
 * above `MAX_WHOLE_FILE_BYTES` (`media/wholeFileLimit.ts`). Without this
 * check the render encodes the picture first and then fails at the audio with
 * an error that names no file. A clip on a muted lane, with its volume at 0
 * or with no audio track never reads its source for sound, so it renders.
 */

import type { Clip, Track } from '../types';
import { formatBytes } from '../utils/memory';
import { MAX_WHOLE_FILE_BYTES, isFileTooLargeToRead } from '../media/wholeFileLimit';

const MAX_NESTING = 8;

function hasAudibleSource(clip: Clip): boolean {
  if (clip.offline) return false;
  if (clip.kind !== 'audio' && (clip.stillImage === true || clip.hasAudio === false)) return false;
  return !(clip.volume === 0 && !clip.automation?.volume?.length);
}

/**
 * Clips over the whole-file ceiling that would be heard: on a lane that is
 * not muted, of this timeline or (through `timelineClips`' derived `nested`
 * contents) of a nested sequence it plays.
 */
export function oversizedAudibleClips(
  tracks: Track[],
  clips: Clip[],
  timelineClips: Clip[] = [],
  depth = 0,
): Clip[] {
  const oversized = new Map(
    clips.filter((clip) => isFileTooLargeToRead(clip.file) && hasAudibleSource(clip)).map((clip) => [clip.id, clip]),
  );
  const found = new Map<string, Clip>();
  if (oversized.size > 0) {
    for (const track of tracks) {
      if (track.kind === 'text' || track.muted) continue;
      for (const item of track.items) {
        const clip = oversized.get(item.clipId);
        if (clip) found.set(clip.id, clip);
      }
    }
  }
  if (depth < MAX_NESTING) {
    for (const clip of timelineClips) {
      const nested = clip.nested;
      if (!nested || clip.trackMuted) continue;
      for (const inner of oversizedAudibleClips(nested.tracks, nested.clips, nested.clips, depth + 1)) {
        found.set(inner.id, inner);
      }
    }
  }
  return [...found.values()];
}

/** The refusal a render gives while such a clip is audible, or null. */
export function oversizedExportRefusal(tracks: Track[], clips: Clip[], timelineClips: Clip[] = []): string | null {
  const blocking = oversizedAudibleClips(tracks, clips, timelineClips);
  const first = blocking[0];
  if (!first) return null;
  const names = blocking.slice(0, 3).map((clip) => `"${clip.title}" (${formatBytes(clip.file.size)})`);
  const more = blocking.length > 3 ? ` and ${blocking.length - 3} more` : '';
  return (
    `${names.join(', ')}${more} ${blocking.length === 1 ? 'is' : 'are'} over the ${formatBytes(MAX_WHOLE_FILE_BYTES + 1)} ` +
    'a browser can read to mix its audio — mute its lane or set its volume to 0 to render the picture only, ' +
    'or trim or transcode it to a smaller file.'
  );
}
