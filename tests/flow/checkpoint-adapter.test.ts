import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AamfFlowCheckpointAdapter,
  Phase4CheckpointAdapter,
  SubflowCheckpointAdapter,
} from '../../src/flow/checkpoint-adapter.js';
import { CheckpointManager } from '../../src/core/checkpoint.js';
import { createSilentLogger } from '../helpers/mocks.js';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import type { FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';

let tempDir: string;
let cm: CheckpointManager;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'aamf-adapter-test-'));
  cm = new CheckpointManager(tempDir, createSilentLogger(tempDir));
  await cm.load('test-project');
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function makeSnapshot(flowId: string, completedExecutionIds: string[] = []): FlowCheckpointSnapshot<MigrationFlowContext> {
  const now = new Date().toISOString();
  return {
    flowId,
    status: 'running',
    startedAt: now,
    updatedAt: now,
    completedExecutionIds,
    outputs: { someStep: { ok: true } },
    executionOutputs: { [`${flowId}/someStep`]: { ok: true } },
  };
}

describe('AamfFlowCheckpointAdapter', () => {
  it('saves and loads native top-level snapshots without stripping or merging synthetic keys', async () => {
    const adapter = new AamfFlowCheckpointAdapter(cm);
    expect(await adapter.load('aamf-migration')).toBeNull();

    const snap = makeSnapshot('aamf-migration', ['aamf-migration/kb-index', 'aamf-migration/phase-3-strategy']);
    await adapter.save(snap);

    const loaded = await adapter.load('aamf-migration');
    expect(loaded?.completedExecutionIds).toEqual(['aamf-migration/kb-index', 'aamf-migration/phase-3-strategy']);
    expect(loaded?.outputs).toEqual({ someStep: { ok: true } });
    expect(await adapter.load('other-flow')).toBeNull();
  });

  it('applies pending phase invalidation on load and save', async () => {
    const adapter = new AamfFlowCheckpointAdapter(cm);
    await adapter.save(makeSnapshot('aamf-migration', [
      'aamf-migration/kb-index',
      'aamf-migration/phase-3-strategy',
      'aamf-migration/budget-check-3',
      'aamf-migration/iterative-migration',
    ]));

    await cm.invalidateExecutionFromPhase(4);
    const loaded = await adapter.load('aamf-migration');
    expect(loaded?.completedExecutionIds).toEqual([
      'aamf-migration/kb-index',
      'aamf-migration/phase-3-strategy',
      'aamf-migration/budget-check-3',
    ]);
  });
});

describe('SubflowCheckpointAdapter & Phase4CheckpointAdapter', () => {
  it('persists independent native snapshots per subflow scope key', async () => {
    const phase4Adapter = new Phase4CheckpointAdapter(cm);
    const phase6Adapter = new SubflowCheckpointAdapter(cm, 'phase-6-e2e', 6);

    await phase4Adapter.save(makeSnapshot('phase-4-per-task', ['phase-4-per-task/t1/migrate', 'phase-4-per-task/t1/complete']));
    await phase6Adapter.save(makeSnapshot('phase-6-e2e-suites', ['phase-6-e2e-suites/suite-batch-s1']));

    expect((await phase4Adapter.load('phase-4-per-task'))?.completedExecutionIds).toEqual([
      'phase-4-per-task/t1/migrate',
      'phase-4-per-task/t1/complete',
    ]);
    expect((await phase6Adapter.load('phase-6-e2e-suites'))?.completedExecutionIds).toEqual([
      'phase-6-e2e-suites/suite-batch-s1',
    ]);

    // Invalidating from Phase 5 clears Phase 6 subflow while preserving Phase 4 subflow
    await cm.invalidateExecutionFromPhase(5);
    expect(await phase6Adapter.load('phase-6-e2e-suites')).toBeNull();
    expect((await phase4Adapter.load('phase-4-per-task'))?.completedExecutionIds).toHaveLength(2);
  });
});
