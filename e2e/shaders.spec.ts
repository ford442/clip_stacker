/**
 * Every WGSL module the app compiles, compiled on a real WebGPU device
 * (SwiftShader in CI): each file in `src/webgpu/shaders/` as its pass
 * assembles it (uniform structs spliced from `uniformSpecs.ts`, scene-linear
 * and shader-f16 variants) and every registered transition through the
 * shared template. Any compilation error or warning fails the run, so a
 * shader that only one pass or one colour mode builds can no longer break
 * unnoticed. The list comes from `window.clipStacker.test.listShaders()`
 * (`src/webgpu/shaderCatalog.ts`).
 */
import { expect, test } from '@playwright/test';
import { openHarness } from './harness';

interface CompileReport {
  compiled: string[];
  skipped: string[];
  problems: string[];
}

test('every assembled shader compiles without errors or warnings', async ({ page }) => {
  await openHarness(page);
  const report = await page.evaluate(async (): Promise<CompileReport> => {
    const shaders = window.clipStacker!.test!.listShaders();
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('no WebGPU adapter');
    const wanted: GPUFeatureName[] = adapter.features.has('shader-f16') ? ['shader-f16'] : [];
    const device = await adapter.requestDevice({ requiredFeatures: wanted });
    const out: CompileReport = { compiled: [], skipped: [], problems: [] };
    for (const shader of shaders) {
      if (shader.requires && !device.features.has(shader.requires)) {
        out.skipped.push(shader.name);
        continue;
      }
      device.pushErrorScope('validation');
      const module = device.createShaderModule({ label: shader.name, code: shader.code });
      const info = await module.getCompilationInfo();
      const scoped = await device.popErrorScope();
      for (const m of info.messages) {
        if (m.type === 'error' || m.type === 'warning') {
          out.problems.push(`${shader.name}:${m.lineNum}:${m.linePos} ${m.type}: ${m.message}`);
        }
      }
      if (scoped) out.problems.push(`${shader.name}: ${scoped.message}`);
      out.compiled.push(shader.name);
    }
    device.destroy();
    return out;
  });

  expect(report.problems, 'shader compilation messages').toEqual([]);
  // Fifteen shader files, six of them in two variants, plus the transitions.
  expect(report.compiled.length + report.skipped.length).toBeGreaterThan(30);
  for (const file of ['preview.wgsl', 'grain.wgsl', 'curves.wgsl (scene-linear)', 'transition:custom']) {
    expect(report.compiled).toContain(file);
  }
  test.info().annotations.push({
    type: 'shaders',
    description: `${report.compiled.length} compiled, skipped (missing feature): ${report.skipped.join(', ') || 'none'}`,
  });
});

test('the stft_magnitude compute shader matches the kiss_fft golden', async ({ page }) => {
  await openHarness(page);
  const report = await page.evaluate(() => window.clipStacker!.test!.stftMagnitudeParity());
  test.info().annotations.push({
    type: 'stft parity',
    description:
      `${report.spectra} spectra: worst ${report.inRange.toExponential(2)} dB within 50 dB of each peak ` +
      `(${(report.comparedShare * 100).toFixed(1)}% of bins), ${report.all.toExponential(2)} dB over all; ` +
      `the f64 reference ${report.referenceInRange.toExponential(2)} dB`,
  });
  // Both sides are f32 transforms; below 50 dB under a spectrum's peak the
  // golden's own rounding dominates, so every bin is bounded loosely.
  expect(report.comparedShare).toBeGreaterThan(0.9);
  expect(report.inRange).toBeLessThan(1e-3);
  expect(report.all).toBeLessThan(0.05);
});

test('the WGSL automation curve sampler matches the TS reference', async ({ page }) => {
  await openHarness(page);
  const reports = await page.evaluate(async () => {
    const probe = window.clipStacker!.test!.automationCurveParity;
    return [await probe(369), await probe(7), await probe(2024)];
  });
  const report = {
    curves: reports.reduce((n, r) => n + r.curves, 0),
    samples: reports.reduce((n, r) => n + r.samples, 0),
    worstRelative: Math.max(...reports.map((r) => r.worstRelative)),
    worstBeyondInput: Math.max(...reports.map((r) => r.worstBeyondInput)),
    exactFraction: reports.reduce((n, r) => n + r.exactFraction, 0) / reports.length,
    worstByKind: reports.reduce<Record<string, number>>((acc, r) => {
      for (const [kind, error] of Object.entries(r.worstByKind)) acc[kind] = Math.max(acc[kind] ?? 0, error);
      return acc;
    }, {}),
  };
  test.info().annotations.push({
    type: 'curve parity',
    description:
      `${report.samples} samples on ${report.curves} curves: worst ${report.worstRelative.toExponential(2)} of the value range ` +
      `(${report.worstBeyondInput.toExponential(2)} beyond input rounding), ` +
      `${(report.exactFraction * 100).toFixed(1)}% bit-identical in f32; by kind ${JSON.stringify(report.worstByKind)}`,
  });
  // Same f32 keys and times on both sides: the gap is f32 arithmetic. On a
  // steep bezier segment one ulp of segment position already moves the value
  // by more than 1e-6 of the range (5.7e-6 is the worst seen), so 1e-6 is
  // asserted beyond that, and the raw gap is bounded loosely.
  expect(report.worstBeyondInput).toBeLessThan(1e-6);
  expect(report.worstRelative).toBeLessThan(2e-5);
});
