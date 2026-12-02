import type { Clip } from "../types";
import { getClipDuration } from "../timeline/clipTiming";
import { audioVolumeFilterSegment, getClipVolume } from "../audio/audioVolume";
import { audioTempoFilterSegment, getClipPlaybackRate } from "../timeline/playbackRate";
import { audioReversePrefix } from "../timeline/reverseClip";
import { clipHasSourceAudio } from "./clipFilters";

/** What `muxVideoWithAudio` hands FFmpeg: the graph and the clips that need a file input. */
export interface MuxAudioGraph {
  filterComplex: string;
  /**
   * Indexes into the clip list whose source file is an input, in input order
   * (input 0 is the video). Every other clip is a silent segment, so its file
   * never enters the 32-bit wasm heap.
   */
  sourceClipIndexes: number[];
}

/**
 * True when a clip contributes no sound to the FFmpeg audio mux: a muted
 * lane, volume 0, or a source with no audio stream. (Volume curves, effects
 * and buses take the premix path before this graph is built.)
 */
export function muxClipIsSilent(clip: Clip): boolean {
  return Boolean(clip.trackMuted) || getClipVolume(clip) === 0 || !clipHasSourceAudio(clip);
}

const SILENCE_RATE = 48_000;

/**
 * One audio segment per clip, concatenated into `[aout]`: the clip's trimmed,
 * faded, tempo-matched source — or, for a silent clip, exactly its output
 * duration of silence (`anullsrc`), so the concat keeps one stream per clip
 * and the audio stays the length of the picture.
 */
export function buildMuxAudioGraph(clips: Clip[]): MuxAudioGraph {
  const parts: string[] = [];
  const labels: string[] = [];
  const sourceClipIndexes: number[] = [];

  for (const [i, clip] of clips.entries()) {
    const duration = getClipDuration(clip);
    const label = `[amux${i}]`;
    labels.push(label);

    if (muxClipIsSilent(clip)) {
      parts.push(
        `anullsrc=r=${SILENCE_RATE}:cl=stereo,atrim=duration=${duration},asetpts=PTS-STARTPTS${label}`,
      );
      continue;
    }

    sourceClipIndexes.push(i);
    const inputIdx = sourceClipIndexes.length; // 0 = canvas video
    const trimStart = clip.trimStart;
    const end = Number.isFinite(clip.trimEnd) ? clip.trimEnd : clip.duration;
    const safeAudioOut = Math.max(0, duration - clip.audioFadeOut);
    const atempo = audioTempoFilterSegment(getClipPlaybackRate(clip));

    let af = `[${inputIdx}:a]atrim=start=${trimStart}:end=${end},${audioReversePrefix(clip)}asetpts=PTS-STARTPTS${atempo}`;
    if (clip.audioFadeIn > 0) af += `,afade=t=in:st=0:d=${clip.audioFadeIn}`;
    if (clip.audioFadeOut > 0) af += `,afade=t=out:st=${safeAudioOut}:d=${clip.audioFadeOut}`;
    af += audioVolumeFilterSegment(clip.volume ?? 1);
    parts.push(af + label);
  }

  parts.push(`${labels.join("")}concat=n=${labels.length}:v=0:a=1[aout]`);
  return { filterComplex: parts.join(";"), sourceClipIndexes };
}
