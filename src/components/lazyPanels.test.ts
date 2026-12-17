import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every `lazyNamed` panel must render inside a `<LazyBoundary>`: a chunk that
 * fails to load (offline, or a deploy replaced the hashed file this tab still
 * references) rejects inside React, and without a boundary that unmounts the
 * whole editor. LazyBoundary.test.tsx covers the boundary; this covers its use.
 */
const ROOT = join(process.cwd(), 'src', 'components');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

describe('lazy panels', () => {
  const lazyDeclarations = sourceFiles(ROOT).flatMap((file) => {
    const source = readFileSync(file, 'utf8');
    return [...source.matchAll(/const\s+(\w+)\s*=\s*lazyNamed\(/g)].map((match) => ({ file, name: match[1]!, source }));
  });

  it('finds the panels the app splits out', () => {
    expect(lazyDeclarations.map((d) => d.name).sort()).toEqual([
      'BusAutomationLane',
      'CaptionsPanel',
      'ExportStemsDialog',
      'GraphEditor',
      'HistoryPanel',
      'InspectorClipRestorationSection',
      'InspectorExportTab',
      'IntercutModal',
      'LaneFxDialog',
      'LoudnessMatchPanel',
      'MasterBusDialog',
      'RelinkMediaDialog',
      'RenderFailurePanel',
      'SpectrogramView',
    ]);
  });

  for (const { file, name, source } of lazyDeclarations) {
    it(`${name} is only rendered inside a LazyBoundary`, () => {
      const uses = [...source.matchAll(new RegExp(`<${name}[\\s/>]`, 'g'))];
      expect(uses.length, `${name} is declared but never rendered in ${file}`).toBeGreaterThan(0);
      for (const use of uses) {
        const before = source.slice(0, use.index);
        const open = (before.match(/<LazyBoundary[\s>]/g) ?? []).length;
        const closed = (before.match(/<\/LazyBoundary>/g) ?? []).length;
        expect(open - closed, `<${name}> at offset ${use.index} of ${file} is outside <LazyBoundary>`).toBeGreaterThan(0);
      }
    });
  }
});
