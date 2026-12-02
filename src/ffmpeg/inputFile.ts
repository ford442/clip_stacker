import { fetchFile } from '@ffmpeg/util';
import { assertWholeFileReadable } from '../media/wholeFileLimit';

/**
 * A source file's bytes for the FFmpeg VFS. `fetchFile` reads the whole `File`,
 * which fails above 2 GiB with an error that names nothing, so the size is
 * checked first and the failure says which file and why.
 */
export async function readInputFile(file: File | Blob, purpose: string): Promise<Uint8Array> {
  assertWholeFileReadable(file, purpose);
  return fetchFile(file);
}
