import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createWaitingSnapshot,
  loadHistoryPayload,
  loadTimelinePayload,
  projectRunState,
  projectRunStateWithAvailability,
  UnreadableLedgerError,
} from '../../src/observability/index.js';
import { loadSnapshotFromPlanFile } from '../../src/observability/server-sse.js';
import type { FrozenPlan } from '../../src/spec/contracts.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger, UnsupportedLedgerSchemaError } from '../../src/workspace/index.js';
import { createTestResources } from '../helpers/test-resources.js';

const resources = createTestResources();

const makeTempDir = (label: string) =>
  resources.directory('disk', `run-state-projector-${label}`);

afterEach(async () => {
  await resources.cleanup();
});

it('projects stable plan previews without assigning timestamps to unrecorded runs', async () => {
  const dir = await makeTempDir('plan-preview');
  const path = join(dir, 'plan.json');
  const { createdAt, ...untimedPlan } = makePlan();
  await writeJson(path, untimedPlan);
  const preview = await loadSnapshotFromPlanFile(path, 'planned');
  expect(preview.startedAt).toBeUndefined();
  expect(preview.updatedAt).toBeUndefined();
  expect(preview.tasks.map(task => task.taskId)).toEqual(['t1', 't2', 't3']);
  expect(preview.units.map(unit => unit.unitId)).toEqual(['app', 'core']);
  await writeJson(path, { ...untimedPlan, tasks: [...untimedPlan.tasks].reverse(), units: [...untimedPlan.units].reverse() });
  expect(await loadSnapshotFromPlanFile(path, 'planned')).toEqual(preview);
  await writeJson(path, { ...untimedPlan, createdAt });
  const datedPreview = await loadSnapshotFromPlanFile(path, 'planned');
  expect(datedPreview.startedAt).toBeUndefined();
  expect(datedPreview.updatedAt).toBe(createdAt);
});

function makePlan(): FrozenPlan {
  return {
    planHash: 'p'.repeat(64),
    units: [
      { id: 'core', name: 'Core Library', targetPath: 'crates/core', sourceFiles: ['core.c'], dependsOn: [] },
      { id: 'app', name: 'App Binary', targetPath: 'crates/app', sourceFiles: ['main.c'], dependsOn: ['core'] },
    ],
    tasks: [
      {
        id: 't1',
        unitId: 'core',
        name: 'Core Types',
        description: 'Migrate core types',
        sourceFiles: ['core.c'],
        symbolNames: ['core_t'],
        ownedPaths: ['crates/core/src/types.rs'],
        dependsOn: [],
        difficulty: 'low',
        estimatedLines: 100,
        acceptanceCriteria: [],
      },
      {
        id: 't2',
        unitId: 'app',
        name: 'CLI Main',
        description: 'Migrate main entrypoint',
        sourceFiles: ['main.c'],
        symbolNames: ['main'],
        ownedPaths: ['crates/app/src/main.rs'],
        dependsOn: ['t1'],
        difficulty: 'medium',
        estimatedLines: 220,
        acceptanceCriteria: [],
      },
      {
        id: 't3',
        unitId: 'app',
        name: 'CLI Config',
        description: 'Migrate CLI config',
        sourceFiles: ['cfg.c'],
        symbolNames: ['cfg'],
        ownedPaths: ['crates/app/src/cfg.rs'],
        dependsOn: ['t1'],
        difficulty: 'low',
        estimatedLines: 80,
        acceptanceCriteria: [],
      },
    ],
    effectiveParallelWidth: 1.5,
    serializationRatio: 0.33,
    createdAt: '2026-12-14T08:00:00.000Z',
  };
}

describe('observability/run-state-projector', () => {
  it('reports an incompatible ledger instead of fabricating progress from other artifacts', async () => {
    const dir = await makeTempDir('incompatible');
    const dbPath = join(dir, 'run.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE invocations (id TEXT)');
    db.close();
    await writeJson(join(dir, 'progress.json'), { ...createWaitingSnapshot('fallback'), runId: 'json-run' });
    const result = await projectRunStateWithAvailability(dir);
    expect(result).toEqual({
      ledger: { state: 'unsupported', path: dbPath, error: expect.any(UnsupportedLedgerSchemaError) },
      degradation: { state: 'unsupported', message: expect.stringContaining('Unsupported run ledger schema') },
    });
    await expect(projectRunState(dir)).rejects.toBeInstanceOf(UnsupportedLedgerSchemaError);
    await expect(loadTimelinePayload(dir)).rejects.toThrow(/Unsupported run ledger schema/);
    await expect(loadHistoryPayload(dir)).rejects.toThrow(/Unsupported run ledger schema/);
  });

  it('surfaces present-but-unreadable and corrupt ledgers without returning ordinary preview data', async () => {
    const dir = await makeTempDir('corrupt');
    const dbPath = join(dir, 'run.db');
    await writeJson(join(dir, 'progress.json'), { ...createWaitingSnapshot('fallback'), runId: 'json-run' });
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), makePlan());
    const garbage = 'not a SQLite database';
    await writeFile(dbPath, garbage);
    const result = await projectRunStateWithAvailability(dir);
    expect(result).toEqual({
      ledger: { state: 'unreadable', path: dbPath, error: expect.any(UnreadableLedgerError) },
      degradation: { state: 'unreadable', message: expect.stringMatching(/Unable to read run ledger.*file is not a database/) },
    });
    if (result.ledger.state === 'unreadable') {
      expect(result.ledger.error.cause).toBeInstanceOf(Error);
      await expect(projectRunState(dir)).rejects.toThrow(result.ledger.error.message);
    }
    await expect(loadTimelinePayload(dir)).rejects.toThrow(/Unable to read run ledger/);
    await expect(loadHistoryPayload(dir)).rejects.toThrow(/Unable to read run ledger/);
    expect(await readFile(dbPath, 'utf-8')).toBe(garbage);

    await rm(dbPath);
    const ledger = new RunLedger(dbPath);
    ledger.initRun({ runId: 'db-run', planHash: 'p'.repeat(64), activeCommit: 'a'.repeat(40) });
    ledger.close();
    const db = new DatabaseSync(dbPath);
    db.exec('DROP TABLE run_meta');
    db.close();
    expect((await projectRunStateWithAvailability(dir)).ledger).toMatchObject({
      state: 'unsupported', error: expect.any(UnsupportedLedgerSchemaError),
    });
    await expect(projectRunState(dir)).rejects.toThrow(/Unsupported run ledger schema/);
  });

  it('classifies non-file and nonempty unversioned databases without modifying them', async () => {
    const dir = await makeTempDir('ledger-files');
    const dbPath = join(dir, 'run.db');
    await mkdir(dbPath);
    const nonFile = await projectRunStateWithAvailability(dir);
    expect(nonFile).toMatchObject({
      ledger: { state: 'unreadable', error: { message: expect.stringContaining('Not a regular file') } },
      degradation: { state: 'unreadable' },
    });
    await expect(projectRunState(dir)).rejects.toThrow(/Not a regular file/);
    await rm(dbPath, { recursive: true });

    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE unrelated (id TEXT); INSERT INTO unrelated VALUES (\'keep\')');
    db.close();
    const before = await readFile(dbPath);
    const unsupported = await projectRunStateWithAvailability(dir);
    expect(unsupported).toMatchObject({
      ledger: { state: 'unsupported', error: expect.any(UnsupportedLedgerSchemaError) },
      degradation: { state: 'unsupported' },
    });
    expect(await readFile(dbPath)).toEqual(before);
    await expect(projectRunState(dir)).rejects.toBeInstanceOf(UnsupportedLedgerSchemaError);
  });
});
