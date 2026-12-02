/**
 * Files the browser cannot hand back as one `ArrayBuffer`.
 *
 * Video is streamed (the demuxer reads slices of the `File`), so a clip of
 * any size imports, previews and renders its picture. Three things still read
 * a source whole: audio decode (`OfflineAudioContext.decodeAudioData` takes
 * the entire file), FFmpeg (`fetchFile` copies the file into the wasm heap,
 * which is itself 32-bit) and the FFmpeg audio mux. Chromium's `FileReader` /
 * `Blob.arrayBuffer()` rejects above 2 GiB — with the opaque "File could not
 * be read! Code=-1" from `@ffmpeg/util` — and a render that reached it had
 * already spent minutes encoding the picture.
 *
 * `MAX_WHOLE_FILE_BYTES` is that ceiling. `assertWholeFileReadable` turns the
 * opaque failure into a `FileTooLargeError` that names the clip and what to
 * do; `project/oversizedMedia.ts` asks the same question before a render
 * starts.
 */

import { formatBytes } from '../utils/memory';

/** The largest file read whole: 2 GiB − 1, the `FileReader` / wasm32 ceiling. */
export const MAX_WHOLE_FILE_BYTES = 2 * 1024 ** 3 - 1;

/** A source too big to read whole, for the purpose that needed it. */
export class FileTooLargeError extends Error {
  readonly fileName: string;
  readonly size: number;
  readonly purpose: string;

  constructor(fileName: string, size: number, purpose: string) {
    super(
      `"${fileName}" is ${formatBytes(size)}; ${purpose} needs to read the whole file, ` +
        `and a browser reads at most ${formatBytes(MAX_WHOLE_FILE_BYTES + 1)}. ` +
        'Trim or transcode it to a smaller file, or mute it to render the picture only.',
    );
    this.name = 'FileTooLargeError';
    this.fileName = fileName;
    this.size = size;
    this.purpose = purpose;
  }
}

export function isFileTooLargeToRead(file: Pick<Blob, 'size'>): boolean {
  return file.size > MAX_WHOLE_FILE_BYTES;
}

/** Throws `FileTooLargeError` for a file over the whole-read ceiling. */
export function assertWholeFileReadable(file: Blob & { name?: string }, purpose: string): void {
  if (isFileTooLargeToRead(file)) {
    throw new FileTooLargeError(file.name || 'this file', file.size, purpose);
  }
}
