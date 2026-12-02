import { readInputFile } from "./inputFile";
import { buildMuxAudioGraph } from "./muxAudioGraph";
import type {
  Clip,
  ClipGroup,
  ExportSettings,
  ClipTransition,
} from "../types";
import { getClipDuration } from "../timeline/clipTiming";
import {
  renderTimelineAudioMixWav,
  timelineNeedsAudioPremix,
} from "../export/webcodecsAudio";
import type { IFfmpegRuntime } from "./ffmpegRuntime";
import type { MasterAudio } from "../types";
import {
  emitProgress,
  safeExec,
  safeWriteFile,
  safeReadFile,
  getSafeExtension,
  ensureFfmpeg,
  OUTPUT_WIDTH,
  OUTPUT_HEIGHT,
  isNoVideoStreamError,
  StatusCallback,
  ProgressCallback,
} from "./core";

const PREMIX_WAV_NAME = "mux_premix.wav";

/**
 * Replace the audio track on a video already in the FFmpeg VFS with a premixed WAV.
 * Video stream is copied; audio is AAC-encoded from the offline mix.
 */
export async function remuxVideoWithPremixWav(
  ffmpeg: IFfmpegRuntime,
  videoVfsName: string,
  wavBytes: Uint8Array,
  outputName: string,
  totalDuration: number,
  onStatus: StatusCallback,
  onProgress?: ProgressCallback,
  progressRange: { start: number; end: number } = { start: 0.91, end: 0.995 },
): Promise<void> {
  onStatus("Writing premixed automation audio...");
  await safeWriteFile(ffmpeg, PREMIX_WAV_NAME, wavBytes, "mux write premix wav");

  onStatus("Muxing premixed audio with video...");
  const copyMuxArgs = [
    "-i",
    videoVfsName,
    "-i",
    PREMIX_WAV_NAME,
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-shortest",
    "-movflags",
    "+faststart",
    outputName,
  ];
  const synthVideoMuxArgs = [
    "-f",
    "lavfi",
    "-i",
    `color=c=black:s=${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}:r=30:d=${totalDuration},format=yuv420p`,
    "-i",
    PREMIX_WAV_NAME,
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx264",
    "-crf",
    "18",
    "-preset",
    "fast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-shortest",
    "-movflags",
    "+faststart",
    outputName,
  ];
  const progressOpts = {
    stage: "Muxing premixed audio with video",
    totalDuration,
    rangeStart: progressRange.start,
    rangeEnd: progressRange.end,
    onProgress,
  };
  try {
    await safeExec(
      ffmpeg,
      copyMuxArgs,
      progressOpts,
      "Premix WAV + video mux exec",
    );
  } catch (err) {
    if (!isNoVideoStreamError(err)) throw err;
    onStatus(
      "Source has no video stream — muxing premix with synthesized black video…",
    );
    await safeExec(
      ffmpeg,
      synthVideoMuxArgs,
      progressOpts,
      "Premix WAV + synthesized video mux exec",
    );
  }

  try {
    await ffmpeg.deleteFile(PREMIX_WAV_NAME);
  } catch {
    /* ignore */
  }
}

const MASTER_AUDIO_VFS = "master_audio_ref";

/**
 * Replace the video's audio with the external master music track (scratch reference).
 * Video stream is copied; master audio is trimmed to project duration and AAC-encoded.
 */
export async function remuxVideoWithMasterAudio(
  ffmpeg: IFfmpegRuntime,
  videoVfsName: string,
  masterAudio: MasterAudio,
  outputName: string,
  totalDuration: number,
  onStatus: StatusCallback,
  onProgress?: ProgressCallback,
  progressRange: { start: number; end: number } = { start: 0.985, end: 0.998 },
): Promise<void> {
  const ext = getSafeExtension(masterAudio.fileName, "mp3");
  onStatus("Writing master audio reference for export...");
  await safeWriteFile(
    ffmpeg,
    `${MASTER_AUDIO_VFS}.${ext}`,
    await readInputFile(masterAudio.file, "the master audio track"),
    "mux write master audio",
  );

  const audioStart = Math.max(0, masterAudio.startTime);
  onStatus("Muxing master audio reference with video...");
  const copyMuxArgs = [
    "-i",
    videoVfsName,
    "-i",
    `${MASTER_AUDIO_VFS}.${ext}`,
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ss",
    String(audioStart),
    "-t",
    String(totalDuration),
    "-shortest",
    "-movflags",
    "+faststart",
    outputName,
  ];
  const synthVideoMuxArgs = [
    "-f",
    "lavfi",
    "-i",
    `color=c=black:s=${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}:r=30:d=${totalDuration},format=yuv420p`,
    "-i",
    `${MASTER_AUDIO_VFS}.${ext}`,
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx264",
    "-crf",
    "18",
    "-preset",
    "fast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ss",
    String(audioStart),
    "-t",
    String(totalDuration),
    "-shortest",
    "-movflags",
    "+faststart",
    outputName,
  ];
  const progressOpts = {
    stage: "Muxing master audio reference",
    totalDuration,
    rangeStart: progressRange.start,
    rangeEnd: progressRange.end,
    onProgress,
  };
  try {
    await safeExec(
      ffmpeg,
      copyMuxArgs,
      progressOpts,
      "Master audio + video mux exec",
    );
  } catch (err) {
    if (!isNoVideoStreamError(err)) throw err;
    onStatus(
      "Source has no video stream — muxing master audio with synthesized black video…",
    );
    await safeExec(
      ffmpeg,
      synthVideoMuxArgs,
      progressOpts,
      "Master audio + synthesized video mux exec",
    );
  }

  try {
    await ffmpeg.deleteFile(`${MASTER_AUDIO_VFS}.${ext}`);
  } catch {
    /* ignore */
  }
}

export async function muxVideoWithAudio(
  videoBlob: Blob,
  clips: Clip[],
  settings: ExportSettings,
  onStatus: StatusCallback,
  onProgress?: ProgressCallback,
  clipGroups: ClipGroup[] = [],
  transitions: ClipTransition[] = [],
): Promise<Blob> {
  if (clips.length === 0)
    throw new Error("No clips provided for audio muxing.");

  const ffmpeg = await ensureFfmpeg(onStatus, onProgress);
  onStatus("Preparing audio mux...");
  emitProgress(onProgress, "Audio mux preparation", 0.86, false);

  // Clean up any leftover files from a previous mux run.
  for (const entry of await ffmpeg.listDir("/")) {
    if (entry.isDir) continue;
    if (
      entry.name.startsWith("mux_audio_") ||
      entry.name === "mux_canvas_video.mp4" ||
      entry.name === "mux_canvas_video.webm" ||
      entry.name === "mux_output.mp4" ||
      entry.name === PREMIX_WAV_NAME
    ) {
      await ffmpeg.deleteFile(entry.name);
    }
  }

  // Write the canvas-captured video to the virtual filesystem.
  const videoExt = videoBlob.type.includes("mp4") ? "mp4" : "webm";
  const videoVfsName = `mux_canvas_video.${videoExt}`;
  onStatus("Writing canvas video to FFmpeg...");
  await safeWriteFile(
    ffmpeg,
    videoVfsName,
    new Uint8Array(await videoBlob.arrayBuffer()),
    "mux write canvas video",
  );

  const totalDuration = clips.reduce(
    (sum, clip) => sum + getClipDuration(clip),
    0,
  );

  // Volume/pan automation, insert effects, lane buses, audio lanes and the bus
  // limiter are not FFmpeg filters — offline-mix in the browser and mux the
  // premixed WAV.
  if (timelineNeedsAudioPremix(clips)) {
    onStatus("Rendering automated audio mix...");
    emitProgress(onProgress, "Premixing automated audio", 0.88, true);
    const wavBytes = await renderTimelineAudioMixWav(
      clips,
      clipGroups,
      transitions,
    );
    if (!wavBytes) {
      throw new Error("Automated audio premix produced no audio.");
    }
    await remuxVideoWithPremixWav(
      ffmpeg,
      videoVfsName,
      wavBytes,
      "mux_output.mp4",
      totalDuration,
      onStatus,
      onProgress,
    );

    const premixOutput = await safeReadFile(
      ffmpeg,
      "mux_output.mp4",
      "mux premix final read",
    );
    const premixPlain = new Uint8Array(premixOutput).buffer as ArrayBuffer;
    try {
      await ffmpeg.deleteFile(videoVfsName);
    } catch {
      /* ignore */
    }
    try {
      await ffmpeg.deleteFile("mux_output.mp4");
    } catch {
      /* ignore */
    }
    onStatus("Audio mux complete (premix).");
    emitProgress(onProgress, "Audio mux complete", 1, false);
    return new Blob([premixPlain], { type: "video/mp4" });
  }

  // Only clips that make sound are read: a muted or silent clip is a stretch
  // of silence in the graph, so its file never enters the wasm heap.
  const { filterComplex, sourceClipIndexes } = buildMuxAudioGraph(clips);
  const audioVfsNames: string[] = [];
  for (const [n, i] of sourceClipIndexes.entries()) {
    const clip = clips[i]!;
    const ext = getSafeExtension(
      clip.file.name,
      clip.kind === "video" ? "mp4" : "mp3",
    );
    const name = `mux_audio_${i}.${ext}`;
    await safeWriteFile(
      ffmpeg,
      name,
      await readInputFile(clip.file, "the FFmpeg audio mux"),
      `mux write audio ${i}`,
    );
    audioVfsNames.push(name);
    const prepProgress = 0.87 + ((n + 1) / Math.max(1, sourceClipIndexes.length)) * 0.04;
    emitProgress(onProgress, "Audio mux preparation", prepProgress, false);
  }

  // Build the ffmpeg argument list.
  const inputArgs: string[] = ["-i", videoVfsName];
  for (const name of audioVfsNames) {
    inputArgs.push("-i", name);
  }

  onStatus("Muxing audio with canvas video...");
  await safeExec(
    ffmpeg,
    [
      ...inputArgs,
      "-filter_complex",
      filterComplex,
      "-map",
      "0:v",
      "-map",
      "[aout]",
      "-c:v",
      "copy", // preserve the canvas-captured video as-is
      "-c:a",
      "aac",
      "-b:a",
      "192k", // ExportSettings has no audioBitrate field; 192 kbps matches the existing FFmpeg path
      "-movflags",
      "+faststart",
      "mux_output.mp4",
    ],
    {
      stage: "Muxing audio with canvas video",
      totalDuration,
      rangeStart: 0.91,
      rangeEnd: 0.995,
      onProgress,
    },
    "Canvas video + audio mux exec",
  );

  const output = await safeReadFile(ffmpeg, "mux_output.mp4", "mux final read");
  const plain = new Uint8Array(output).buffer as ArrayBuffer;

  // Clean up.
  try {
    await ffmpeg.deleteFile(videoVfsName);
  } catch {
    /* ignore */
  }
  for (const name of audioVfsNames) {
    try {
      await ffmpeg.deleteFile(name);
    } catch {
      /* ignore */
    }
  }
  try {
    await ffmpeg.deleteFile("mux_output.mp4");
  } catch {
    /* ignore */
  }

  onStatus("Audio mux complete.");
  emitProgress(onProgress, "Audio mux complete", 1, false);
  return new Blob([plain], { type: "video/mp4" });
}

// ---------------------------------------------------------------------------
// Memory management and cleanup
// ---------------------------------------------------------------------------

/**
 * Aggressively clean up the FFmpeg virtual filesystem.
 * Lists all files in the VFS and deletes them.
 * Called after successful render to reclaim memory.
 */
