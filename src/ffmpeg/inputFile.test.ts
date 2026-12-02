import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

describe('source files reach FFmpeg only through readInputFile', () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(path);
      return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
    });
  }

  it('imports fetchFile (a whole-file read with no size check) only in inputFile.ts and for core fonts', () => {
    const importers = sourceFiles(join(process.cwd(), 'src'))
      .filter((path) => /import\s*\{[^}]*\bfetchFile\b[^}]*\}\s*from\s*['"]@ffmpeg\/util['"]/.test(readFileSync(path, 'utf8')))
      .map((path) => path.slice(join(process.cwd(), 'src').length + 1).replaceAll('\\', '/'))
      .sort();
    // coreRuntime.ts fetches the bundled font URLs, never a user's file.
    expect(importers).toEqual(['ffmpeg/coreRuntime.ts', 'ffmpeg/inputFile.ts']);
  });
});
