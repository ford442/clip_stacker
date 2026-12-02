import { describe, expect, it } from 'vitest';
import {
  FileTooLargeError,
  MAX_WHOLE_FILE_BYTES,
  assertWholeFileReadable,
  isFileTooLargeToRead,
} from './wholeFileLimit';

/** A File that claims `size` bytes without holding them (a sparse multi-GB capture). */
function fileOfSize(name: string, size: number): File {
  const file = new File([], name, { type: 'video/mp4' });
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

describe('whole-file read ceiling', () => {
  it('is 2 GiB minus a byte: the largest file FileReader hands back', () => {
    expect(MAX_WHOLE_FILE_BYTES).toBe(2_147_483_647);
  });

  it('accepts a file at the ceiling and refuses one byte over', () => {
    expect(isFileTooLargeToRead(fileOfSize('edge.mp4', MAX_WHOLE_FILE_BYTES))).toBe(false);
    expect(isFileTooLargeToRead(fileOfSize('over.mp4', MAX_WHOLE_FILE_BYTES + 1))).toBe(true);
    expect(isFileTooLargeToRead(new Blob([]))).toBe(false);
  });

  it('assertWholeFileReadable names the file, its size and the purpose', () => {
    const file = fileOfSize('wedding.mp4', 3 * 1024 ** 3);
    expect(() => assertWholeFileReadable(file, 'the FFmpeg render')).toThrow(FileTooLargeError);
    try {
      assertWholeFileReadable(file, 'the FFmpeg render');
    } catch (error) {
      const err = error as FileTooLargeError;
      expect(err.name).toBe('FileTooLargeError');
      expect(err.fileName).toBe('wedding.mp4');
      expect(err.size).toBe(3 * 1024 ** 3);
      expect(err.purpose).toBe('the FFmpeg render');
      expect(err.message).toContain('"wedding.mp4" is 3.0 GB');
      expect(err.message).toContain('the FFmpeg render needs to read the whole file');
      expect(err.message).toContain('2.0 GB');
    }
  });

  it('does nothing for a file it can read', () => {
    expect(() => assertWholeFileReadable(fileOfSize('ok.mp4', 5_000_000), 'x')).not.toThrow();
  });

  it('copes with an unnamed Blob', () => {
    const blob = new Blob([]);
    Object.defineProperty(blob, 'size', { value: MAX_WHOLE_FILE_BYTES + 10 });
    expect(() => assertWholeFileReadable(blob, 'decoding')).toThrow(/"this file"/);
  });
});
