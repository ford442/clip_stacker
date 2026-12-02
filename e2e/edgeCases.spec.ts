/**
 * Hostile and oversized media through the real UI (#384). Files are written
 * to a temp dir at run time (sparse, so a "2.5 GB" source costs no disk):
 *
 *  - files that are not media import as a message, never a crash;
 *  - a valid video over the 2 GiB the browser can read whole imports and
 *    plays (the demuxer streams it), but Render refuses before encoding
 *    while its audio would be heard — naming the clip — and renders the
 *    picture once its lane is muted. docs/hardening.md has the matrix.
 */
import { expect, test, type Page } from '@playwright/test';
import { copyFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openHarness } from './harness';

const IMPORT_FAILED = /No media files could be imported/;
const DEMO_A = path.join(process.cwd(), 'public', 'demo', 'demo-clip-a.mp4');
const HUGE_BYTES = 2.5 * 1024 ** 3;

let dir = '';
test.beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'clip-stacker-edge-'));
});
test.afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function clipCount(page: Page): Promise<number> {
  return page.evaluate(() => window.clipStacker!.test!.timelineSummary().clipCount);
}

function importFile(page: Page, file: string): Promise<void> {
  return page.setInputFiles('input[type=file][accept*="video/mp4"]', file);
}

test('files that are not media import as a message, never a crash', async ({ page }) => {
  test.setTimeout(120_000);
  const hostile: Record<string, Buffer> = {
    'zero-byte.mp4': Buffer.alloc(0),
    'garbage.mp4': Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7919) % 251)),
    'text-as-video.mp4': Buffer.from('this is not a video\n'.repeat(5000)),
    // A real container header (ftyp) with no moov: nothing to play.
    'ftyp-only.mp4': Buffer.from('0000001866747970697336d00000000069736f6d69736f32', 'hex'),
  };
  await openHarness(page);
  for (const [name, bytes] of Object.entries(hostile)) {
    const file = path.join(dir, name);
    writeFileSync(file, bytes);
    await importFile(page, file);
    await expect(page.getByText(IMPORT_FAILED).first(), name).toBeVisible();
    expect(await clipCount(page), name).toBe(0);
    await expect(page.getByText(/Something went wrong/i), name).toHaveCount(0);
  }
  // The app is still usable afterwards.
  await page.getByRole('button', { name: /Load demo clips/ }).click();
  await expect.poll(() => clipCount(page)).toBe(2);
});

test('a >2 GiB source imports; audible Render refuses by name; a muted lane renders the picture', async ({ page }) => {
  test.setTimeout(300_000);
  // The demo clip with sparse zeros after its last box: a valid MP4 of 2.5 GiB.
  const huge = path.join(dir, 'huge-source.mp4');
  copyFileSync(DEMO_A, huge);
  truncateSync(huge, HUGE_BYTES);

  await openHarness(page);
  await importFile(page, huge);
  await expect.poll(() => clipCount(page), { timeout: 60_000 }).toBe(1);
  // Small output keeps the SwiftShader encode short; the source is what matters.
  await page.evaluate(() => {
    const { settingsStore } = window.clipStacker!.test!.stores;
    settingsStore.getState().setExportSettings({ ...settingsStore.getState().exportSettings, outputResolution: '320x180' });
  });

  const render = () =>
    page.evaluate(async () => {
      const h = window.clipStacker!.test!;
      try {
        const blob = await h.exportProject();
        return { ok: true, bytes: blob.size, error: '' };
      } catch (error) {
        return { ok: false, bytes: 0, error: String((error as Error)?.message ?? error) };
      }
    });

  // Audible: refused before any frame is encoded, naming the clip and the way out.
  const started = Date.now();
  const refused = await render();
  expect(refused.ok).toBe(false);
  expect(refused.error).toMatch(/Render refused: "huge-source\.mp4" \(2\.5 GB\) is over the 2\.0 GB/);
  expect(refused.error).toMatch(/mute its lane/);
  expect(Date.now() - started, 'refusal must not encode first').toBeLessThan(10_000);
  expect(await page.evaluate(() => document.body.innerText)).not.toMatch(/Something went wrong/i);

  // Muted: the picture streams through the demuxer; the source is never read whole.
  await page.evaluate(() => {
    const editor = window.clipStacker!.test!.stores.editorStore.getState();
    for (const track of editor.tracks) if (track.kind !== 'text') editor.toggleTrackMuted(track.id);
  });
  const muted = await render();
  // A browser whose WebGPU compositor draws black frames (the goldens fail the
  // same way there) falls back to FFmpeg, which cannot read this file. That is
  // the environment, not this guard: CI's pinned Chromium renders on the GPU.
  test.skip(/frame 0 of the export is black/.test(muted.error), 'GPU compositor unusable in this browser');
  expect(muted.error).toBe('');
  expect(muted.ok).toBe(true);
  expect(muted.bytes).toBeGreaterThan(1_000);
});
