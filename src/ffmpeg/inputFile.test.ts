import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_WHOLE_FILE_BYTES, FileTooLargeError } from '../media/wholeFileLimit';

const mocked = vi.hoisted(() => ({ fetchFile: vi.fn() }));
vi.mock('@ffmpeg/util', () => ({ fetchFile: mocked.fetchFile }));

import { readInputFile } from './inputFile';

function sizedFile(name: string, size: number): File {
  const file = new File([], name);
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

describe('readInputFile', () => {
  beforeEach(() => {
    mocked.fetchFile.mockReset();
  });

  it('hands a readable file to fetchFile', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    mocked.fetchFile.mockResolvedValue(bytes);
    const file = sizedFile('a.mp4', 1024);
    await expect(readInputFile(file, 'the FFmpeg render')).resolves.toBe(bytes);
    expect(mocked.fetchFile).toHaveBeenCalledWith(file);
  });

  it('refuses a file over the ceiling without reading it, naming it', async () => {
    const file = sizedFile('big.mp4', MAX_WHOLE_FILE_BYTES + 1);
    await expect(readInputFile(file, 'the FFmpeg audio mux')).rejects.toBeInstanceOf(FileTooLargeError);
    await expect(readInputFile(file, 'the FFmpeg audio mux')).rejects.toThrow(/"big\.mp4".*FFmpeg audio mux/);
    expect(mocked.fetchFile).not.toHaveBeenCalled();
  });
});
