import { PROJECT_SCHEMA_VERSION, type Project } from '../../types';

/**
 * Project schema migrations: one pure `vN → vN+1` function per version step,
 * run in order before `applyProjectData` coerces anything. A migration takes
 * the saved JSON of version N and returns the JSON of version N + 1 — never
 * mutating its input — so coercion only ever sees the current shape.
 *
 * Adding a schema version: bump `PROJECT_SCHEMA_VERSION`, append its step
 * here, and add a fixture of a project saved at the old version under
 * `fixtures/` with a test that it loads (`migrations.test.ts`).
 */
type ProjectMigration = (project: Project) => Project;

/** A step whose only change is the version stamp (additive schema versions). */
function stampVersion(to: number): ProjectMigration {
  return (project) => ({ ...project, schemaVersion: to });
}

/** `MIGRATIONS[n - 1]` turns a version-n project into a version-(n + 1) one. */
const MIGRATIONS: readonly ProjectMigration[] = [
  // v1 → v2: layout became fractions of the output. The pixel → fraction
  // conversion needs each clip's resolved layout, so coercion still does it,
  // keyed on the file's original version (`MigratedProject.sourceVersion`).
  stampVersion(2),
  // v2 → v3: nested sequences (`sequences`, sequence clips) — additive.
  stampVersion(3),
];

export interface MigratedProject {
  project: Project;
  /** The version the file was saved at (missing = 1). */
  sourceVersion: number;
}

/** The version a saved project declares: missing, zero or malformed = 1. */
export function projectSchemaVersion(project: Pick<Project, 'schemaVersion'>): number {
  const version = project.schemaVersion;
  return typeof version === 'number' && Number.isInteger(version) && version >= 1 ? version : 1;
}

/**
 * Run the migration chain from the project's version up to the current one.
 * A project newer than this build is returned as it is (loaded best-effort,
 * as before); one already current is returned without copying.
 */
export function migrateProject(project: Project): MigratedProject {
  const sourceVersion = projectSchemaVersion(project);
  let migrated = project;
  for (let version = sourceVersion; version < PROJECT_SCHEMA_VERSION; version++) {
    const step = MIGRATIONS[version - 1];
    if (!step) throw new Error(`No project migration from schema version ${version}.`);
    migrated = step(migrated);
  }
  return { project: migrated, sourceVersion };
}
