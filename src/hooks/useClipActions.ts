import { selectTimelineClips } from '../store/selectors';
import { useCallback } from "react";
import type { Clip } from "../types";
import { getMediaInfo, createClipId, isImageFile, MIN_CLIP_DURATION } from "../media/media";
import { duplicateClip, splitClipAt } from "../timeline/clipOperations";
import { snapSplitTimeToBeat } from "../timeline/beatSnap";
import {
  removeClipFromGroups,
} from "../timeline/clipOperations";
import {
  findClipTrack,
  isClipLocked,
  replaceClipOnTrackAfterSplit,
} from "../timeline/trackModel";
import { downloadRemoteMedia, type MediaLibraryItem } from "../project";
import { editorStore, playbackStore, setPlayheadTime } from "../store";
import { baseLaneOrder, duplicateItem, remapBaseTransitions } from "../timeline/editModes";
import { resolveClipOutputWindow } from "../composition/previewComposition";
import {
  outputLocalAtSourceOffset,
  sourceTimeAtOutputLocal,
  wrapOutputLocalToCycle,
} from "../timeline/timeRemap";
import { uiStore } from "../store/uiStore";
import type { UseEditHistoryResult } from "./useEditHistory";

import { renderJobStore } from '../store/renderJobStore';

type ClipActionsDeps = Pick<
  UseEditHistoryResult,
  | "clips"
  | "selectedClipId"
  | "setClips"
  | "setTracks"
  | "setClipGroups"
  | "setTransitions"
  | "setSelectedClipId"
  | "pushHistory"
>;

export function useClipActions({
  clips,
  selectedClipId,
  setClips,
  setTracks,
  setClipGroups,
  setTransitions,
  setSelectedClipId,
  pushHistory,
}: ClipActionsDeps) {
  const handleDuplicateClip = useCallback(() => {
    const { setStatus, setOutputUrl } = renderJobStore.getState();
    if (!selectedClipId) {
      setStatus("Select a clip to duplicate.");
      return;
    }

    const { tracks, clips: pool, transitions } = editorStore.getState();
    const source = pool.find((clip) => clip.id === selectedClipId);
    if (!source) return;

    // The pure edit places the copy on the source's lane (and refuses a
    // locked one); `commitEdit` makes it a single undo step.
    const copy = duplicateClip(source);
    const { dropEditMode, linkedRipple } = uiStore.getState();
    const result = duplicateItem(
      { tracks, clips: pool, transitions },
      source.id,
      copy,
      dropEditMode,
      { linked: linkedRipple },
    );
    if (!result.ok) {
      setStatus(result.reason);
      return;
    }
    editorStore.getState().commitEdit(result.state, `Duplicate ${source.title}`);
    setSelectedClipId(copy.id);
    // Park the playhead on the copy's output position (the timeline clock).
    const placed = findClipTrack(result.state.tracks, copy.id);
    const placedItem = placed?.track.items[placed.itemIndex];
    if (placedItem) setPlayheadTime(placedItem.startTime);
    setOutputUrl(null);
    setStatus(`Duplicated "${source.title}".`);
  }, [selectedClipId, setSelectedClipId]);

  const handleSplitClip = useCallback(() => {
    const { setStatus, setOutputUrl } = renderJobStore.getState();
    if (!selectedClipId) {
      setStatus("Select a clip to split.");
      return;
    }
    const currentPlayheadTime = playbackStore.getState().playheadTime;
    if (currentPlayheadTime === null) {
      setStatus("Click the timeline ruler to place the playhead before splitting.");
      return;
    }

    const index = clips.findIndex((clip) => clip.id === selectedClipId);
    const source = clips[index];
    if (!source) return;

    // A split retimes the lane's items, so a locked lane refuses it (#168 Phase A).
    const state = editorStore.getState();
    if (isClipLocked(state.tracks, selectedClipId)) {
      setStatus("Track is locked — unlock the lane to split this clip.");
      return;
    }

    // The playhead is output (timeline) time; the cut is made in source time.
    const placed = resolveClipOutputWindow(
      selectTimelineClips(state),
      state.clipGroups,
      state.transitions,
      selectedClipId,
    );
    if (!placed || currentPlayheadTime < placed.start || currentPlayheadTime >= placed.end) {
      setStatus("Move the playhead over the selected clip to split it.");
      return;
    }
    const sourcePlayhead = sourceTimeAtOutputLocal(
      source,
      wrapOutputLocalToCycle(source, currentPlayheadTime - placed.start).cycleLocalT,
    );
    const snappedTime = snapSplitTimeToBeat(source, sourcePlayhead);
    const split = splitClipAt(source, snappedTime);
    if (!split) {
      setStatus(
        "Cannot split here — place the playhead at least 0.1s inside the trimmed region.",
      );
      return;
    }

    pushHistory(`Split ${source.title}`);
    const [left, right] = split;
    const rightOutputStart =
      placed.start + outputLocalAtSourceOffset(source, snappedTime - source.trimStart);
    const prevBaseOrder = baseLaneOrder(state.tracks);
    const nextTracks = replaceClipOnTrackAfterSplit(
      state.tracks,
      source.id,
      left.id,
      right.id,
      rightOutputStart,
    );
    setClips((prev) => {
      const next = [...prev];
      next.splice(index, 1, left, right);
      return next;
    });
    setTracks(nextTracks);
    // Base xfades are keyed by lane slot: the one out of the source now
    // leaves the right half (aliased to the source, like an overwrite tail).
    setTransitions((prev) =>
      remapBaseTransitions(
        prevBaseOrder,
        baseLaneOrder(nextTracks),
        prev,
        new Map([[right.id, source.id]]),
      ),
    );
    if (source.groupId) {
      setClipGroups((prev) => removeClipFromGroups(prev, source));
    }
    setSelectedClipId(right.id);
    setPlayheadTime(rightOutputStart);
    setOutputUrl(null);
    setStatus(
      `Split "${source.title}" at ${snappedTime.toFixed(2)}s${
        snappedTime !== sourcePlayhead ? " (snapped to beat)" : ""
      }.`,
    );
  }, [
    clips,
    selectedClipId,
    pushHistory,
    setClipGroups,
    setSelectedClipId,
    setClips,
    setTracks,
    setTransitions,
  ]);

  const handleAddClips = useCallback(
    async (files: File[]) => {
      const { setStatus, setOutputUrl } = renderJobStore.getState();
      setStatus("Importing clips...");
      let added = 0;
      let pushedHistory = false;

      for (const file of files) {
        const isVideo =
          file.type.startsWith("video/") ||
          // MKV often arrives with no MIME type; the demuxer reads it.
          /\.(mp4|mov|webm|mkv)$/i.test(file.name);
        const isAudio =
          file.type.startsWith("audio/") || /\.(wav|mp3)$/i.test(file.name);
        const isImage = isImageFile(file);
        if (!isVideo && !isAudio && !isImage) continue;

        try {
          const { duration, objectUrl, videoWidth, videoHeight, hasAudio } =
            await getMediaInfo(file);
          const hasVideoTrack =
            videoWidth != null &&
            videoWidth > 0 &&
            videoHeight != null &&
            videoHeight > 0;
          const newClip: Clip = {
            id: createClipId(),
            file,
            objectUrl,
            title: file.name,
            kind: isAudio || (!isImage && !hasVideoTrack) ? "audio" : "video",
            duration: Math.max(MIN_CLIP_DURATION, duration),
            videoWidth,
            videoHeight,
            ...(hasAudio !== undefined ? { hasAudio } : {}),
            trimStart: 0,
            trimEnd: NaN,
            videoFadeIn: 0,
            videoFadeOut: 0,
            audioFadeIn: 0,
            audioFadeOut: 0,
            ...(isImage ? { stillImage: true } : {}),
          };
          if (!pushedHistory) {
            pushHistory(files.length === 1 ? `Import ${file.name}` : `Import ${files.length} files`);
            pushedHistory = true;
          }
          editorStore.getState().addClip(newClip);
          setSelectedClipId(newClip.id);
          added++;
        } catch (error) {
          setStatus(
            `Failed to import ${file.name}: ${(error as Error).message}`,
          );
        }
      }

      if (added > 0) {
        setOutputUrl(null);
        setStatus(`${added} clip(s) imported.`);
      } else {
        setStatus(
          "No media files could be imported. Check that files are valid MP4/WAV/MP3/JPEG/PNG.",
        );
      }
    },
    [pushHistory, setSelectedClipId],
  );

  const handleAddLibraryClip = useCallback(
    async (item: MediaLibraryItem) => {
      const { setStatus, setOutputUrl } = renderJobStore.getState();
      setStatus(`Downloading ${item.name} from media library...`);
      try {
        const blob = await downloadRemoteMedia(item.url);
        const file = new File([blob], item.name, { type: blob.type });
        const isAudio =
          file.type.startsWith("audio/") || /\.(wav|mp3)$/i.test(file.name);
        const isImage = isImageFile(file);
        const { duration, objectUrl, videoWidth, videoHeight, hasAudio } =
          await getMediaInfo(file);
        const hasVideoTrack =
          videoWidth != null &&
          videoWidth > 0 &&
          videoHeight != null &&
          videoHeight > 0;
        const newClip: Clip = {
          id: createClipId(),
          file,
          objectUrl,
          title: file.name,
          kind: isAudio || (!isImage && !hasVideoTrack) ? "audio" : "video",
          duration: Math.max(MIN_CLIP_DURATION, duration),
          videoWidth,
          videoHeight,
          ...(hasAudio !== undefined ? { hasAudio } : {}),
          trimStart: 0,
          trimEnd: NaN,
          videoFadeIn: 0,
          videoFadeOut: 0,
          audioFadeIn: 0,
          audioFadeOut: 0,
          remoteSourceUrl: item.url,
          ...(isImage ? { stillImage: true } : {}),
        };
        pushHistory(`Add ${item.name}`);
        editorStore.getState().addClip(newClip);
        setSelectedClipId(newClip.id);
        setOutputUrl(null);
        setStatus(`Added "${item.name}" from media library.`);
      } catch (error) {
        setStatus(
          `Could not add "${item.name}" from media library: ${(error as Error).message}`,
        );
      }
    },
    [pushHistory, setSelectedClipId],
  );

  const handleToggleVariant = useCallback(
    (groupId: string, variant: "A" | "B") => {
      pushHistory(`Switch to variant ${variant}`);
      setClipGroups((prev) =>
        prev.map((g) =>
          g.id === groupId ? { ...g, activeVariant: variant } : g,
        ),
      );
      setClips((prevClips) => {
        // Find the group
        // We need the latest groups state — use functional update pattern
        // The newly selected variant clip becomes the one on the timeline
        return prevClips.map((c) => {
          if (c.groupId !== groupId) return c;
          // The clip that matches the chosen variant stays, the other is "background"
          return c;
        });
      });
    },
    [pushHistory, setClipGroups, setClips],
  );

  return {
    handleDuplicateClip,
    handleSplitClip,
    handleAddClips,
    handleAddLibraryClip,
    handleToggleVariant,
  };
}
