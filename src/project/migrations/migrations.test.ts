import { describe, expect, it } from 'vitest';
import { PROJECT_SCHEMA_VERSION, type Project } from '../../types';
import { applyProjectData } from '../applyProjectData';
import { createTestClip } from '../project.test.helpers';
import { migrateProject, projectSchemaVersion } from './index';
import v1Fixture from './fixtures/v1.project.json';
import v2Fixture from './fixtures/v2.project.json';

const v1 = v1Fixture as unknown as Project;
const v2 = v2Fixture as unknown as Project;

describe('project schema migrations', () => {
  it('reads a missing, zero or malformed version as 1', () => {
    expect(projectSchemaVersion({})).toBe(1);
    expect(projectSchemaVersion({ schemaVersion: 0 })).toBe(1);
    expect(projectSchemaVersion({ schemaVersion: 2.5 })).toBe(1);
    expect(projectSchemaVersion({ schemaVersion: 2 })).toBe(2);
  });

  it('runs every step up to the current version without touching the input', () => {
    const input = structuredClone(v1);
    const { project, sourceVersion } = migrateProject(input);
    expect(sourceVersion).toBe(1);
    expect(project.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(input).toEqual(v1);
    // The stamp-only steps change nothing else.
    const { schemaVersion: _stamped, ...rest } = project;
    expect(rest).toEqual(v1);
  });

  it('returns a current project as it is, and a newer one unchanged', () => {
    const current: Project = { schemaVersion: PROJECT_SCHEMA_VERSION, clips: [] };
    expect(migrateProject(current).project).toBe(current);
    const newer: Project = { schemaVersion: PROJECT_SCHEMA_VERSION + 1, clips: [] };
    expect(migrateProject(newer)).toEqual({ project: newer, sourceVersion: PROJECT_SCHEMA_VERSION + 1 });
  });

  it('loads a v1 (unversioned, pixel layout) project through the chain', async () => {
    const media = [createTestClip('interview', 12), createTestClip('broll', 6)];
    const result = await applyProjectData(structuredClone(v1), media);
    expect(result.skippedClipCount).toBe(0);
    const [base, pip] = result.clips;
    expect(base?.title).toBe('Interview');
    expect(base?.trimStart).toBe(1);
    expect(base?.trimEnd).toBe(9);
    // v1 stored overlay layout in pixels of the layout reference.
    expect(pip?.layerIndex).toBe(1);
    expect(pip?.x).toBeCloseTo(960 / 1280);
    expect(pip?.width).toBeCloseTo(280 / 1280);
    expect(result.textOverlays[0]?.x).toBeCloseTo(64 / 1280);
    expect(result.textOverlays[0]?.y).toBeCloseTo(600 / 720);
    // The pre-track clip list became lanes.
    expect(result.tracks.some((track) => track.items.length > 0)).toBe(true);
  });

  it('loads a v2 project through the chain, layout untouched', async () => {
    const media = [createTestClip('a', 5), createTestClip('b', 4)];
    const result = await applyProjectData(structuredClone(v2), media);
    expect(result.clips.map((clip) => clip.title)).toEqual(['Shot A', 'Shot B']);
    expect(result.textOverlays[0]?.x).toBeCloseTo(0.05);
    expect(result.captions.map((cue) => cue.text)).toEqual(['Hello']);
    expect(result.tracks[0]?.items).toHaveLength(2);
  });

});
