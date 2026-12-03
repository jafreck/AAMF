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

  it('preserves prior committed Phase 4 epochs when Epoch 1 is rolled back and Cadre unwinds', async () => {
    const phase4Adapter = new Phase4CheckpointAdapter(cm);
    const flowId = 'phase-4-sync-epoch';

    // Epoch 0 committed and saved
    await phase4Adapter.save({
      ...makeSnapshot(flowId, [
        `${flowId}/epoch-0-start`,
        `${flowId}/epoch-0-tasks`,
        `${flowId}/epoch-0-commit`,
      ]),
      outputs: { 'epoch-0-commit': { ok: true } },
      executionOutputs: { [`${flowId}/epoch-0-commit`]: { ok: true } },
    });

    // Epoch 1 fails mid-way; rollback calls invalidateExecutionScope for epoch-1-
    await cm.invalidateExecutionScope({
      ownerPhase: 4,
      subflowKey: 'phase-4',
      executionPrefix: `${flowId}/epoch-1-`,
      taskIds: ['task-e1'],
    });
    expect(cm.getState().invalidatedFromPhase).toBeUndefined();
    expect(cm.getState().invalidatedSubflowPrefixes).toEqual({
      'phase-4': [`${flowId}/epoch-1-`],
    });

    // Simulate Cadre FlowRunner catch block unwinding with stale in-memory snapshot containing epoch-1 nodes
    await phase4Adapter.save({
      ...makeSnapshot(flowId, [
        `${flowId}/epoch-0-start`,
        `${flowId}/epoch-0-tasks`,
        `${flowId}/epoch-0-commit`,
        `${flowId}/epoch-1-start`,
        `${flowId}/epoch-1-tasks`,
      ]),
      status: 'failed',
      error: 'epoch 1 failed',
      outputs: { 'epoch-0-commit': { ok: true }, 'epoch-1-start': { started: true } },
      executionOutputs: {
        [`${flowId}/epoch-0-commit`]: { ok: true },
        [`${flowId}/epoch-1-start`]: { started: true },
      },
    });

    // On resume, load() returns Epoch 0 intact, Epoch 1 stripped (including bare outputs), and clears pending prefix
    const loaded = await phase4Adapter.load(flowId);
    expect(loaded).not.toBeNull();
    expect(loaded?.completedExecutionIds).toEqual([
      `${flowId}/epoch-0-start`,
      `${flowId}/epoch-0-tasks`,
      `${flowId}/epoch-0-commit`,
    ]);
    expect(loaded?.outputs).toEqual({ 'epoch-0-commit': { ok: true } });
    expect(loaded?.executionOutputs).toEqual({ [`${flowId}/epoch-0-commit`]: { ok: true } });
    expect(cm.getState().invalidatedSubflowPrefixes).toBeUndefined();
  });

  it('strips bare outputs and parallel branch outputs without colliding on sibling prefixes', async () => {
    const scopeKey = 'phase-3-contracts';
    const nestedFlowId = 'aamf-migration/phase-3-contracts/phase-3-contracts-run/phase-3-contracts';
    const adapter = new SubflowCheckpointAdapter(cm, scopeKey, 3);

    await adapter.save({
      ...makeSnapshot(nestedFlowId, [
        `${nestedFlowId}/contract-app-cli`,
        `${nestedFlowId}/contract-app`,
      ]),
      outputs: { 'contract-app-cli': { ok: true }, 'contract-app': { ok: false } },
      executionOutputs: {
        [`${nestedFlowId}/contract-app-cli`]: { ok: true },
        [`${nestedFlowId}/contract-app`]: { ok: false },
      },
    });

    await cm.invalidateExecutionScope({
      ownerPhase: 3,
      subflowKey: scopeKey,
      executionPrefix: 'phase-3-contracts/contract-app',
    });

    const loaded = await adapter.load(nestedFlowId);
    expect(loaded?.completedExecutionIds).toEqual([`${nestedFlowId}/contract-app-cli`]);
    expect(loaded?.outputs).toEqual({ 'contract-app-cli': { ok: true } });
    expect(loaded?.executionOutputs).toEqual({ [`${nestedFlowId}/contract-app-cli`]: { ok: true } });

    // Parallel branch outputs (e.g. 't2/migrate') are also stripped when their batch is invalidated
    const p4Adapter = new Phase4CheckpointAdapter(cm);
    const p4NestedFlowId = 'aamf-migration/iterative-migration/phase-4-sync-epoch';
    await p4Adapter.save({
      ...makeSnapshot(p4NestedFlowId, [
        `${p4NestedFlowId}/epoch-0-tasks-batch-0-accept`,
        `${p4NestedFlowId}/epoch-0-tasks-batch-1-begin`,
        `${p4NestedFlowId}/epoch-0-tasks-batch-1-run/t2/migrate`,
        `${p4NestedFlowId}/epoch-0-tasks-batch-10-begin`,
      ]),
      outputs: {
        'epoch-0-tasks-batch-0-accept': { ok: true },
        'epoch-0-tasks-batch-1-begin': { ok: true },
        't2/migrate': { durationMs: 10 },
        'epoch-0-tasks-batch-10-begin': { ok: true },
      },
      executionOutputs: {
        [`${p4NestedFlowId}/epoch-0-tasks-batch-0-accept`]: { ok: true },
        [`${p4NestedFlowId}/epoch-0-tasks-batch-1-run/t2/migrate`]: { durationMs: 10 },
        [`${p4NestedFlowId}/epoch-0-tasks-batch-10-begin`]: { ok: true },
      },
    });

    await cm.invalidateExecutionScope({
      ownerPhase: 4,
      subflowKey: 'phase-4',
      executionPrefix: 'phase-4-sync-epoch/epoch-0-tasks-batch-1-',
      taskIds: ['t2'],
    });

    const p4Loaded = await p4Adapter.load(p4NestedFlowId);
    expect(p4Loaded?.completedExecutionIds).toEqual([
      `${p4NestedFlowId}/epoch-0-tasks-batch-0-accept`,
      `${p4NestedFlowId}/epoch-0-tasks-batch-10-begin`,
    ]);
    expect(p4Loaded?.outputs).toEqual({
      'epoch-0-tasks-batch-0-accept': { ok: true },
      'epoch-0-tasks-batch-10-begin': { ok: true },
    });
  });

  it('preserves nested subflow snapshot flowId during recordCompletedExecution', async () => {
    const p4Adapter = new Phase4CheckpointAdapter(cm);
    const nestedFlowId = 'aamf-migration/iterative-migration/phase-4-sync-epoch';

    await p4Adapter.save(makeSnapshot(nestedFlowId, [
      `${nestedFlowId}/epoch-0-start`,
      `${nestedFlowId}/epoch-0-tasks-batch-0-begin`,
    ]));

    // Recording completion with either nested or short flowId must NOT wipe the existing nested snapshot
    await cm.recordCompletedExecution({
      executionId: 'phase-4-sync-epoch/epoch-0-tasks-batch-0-accept',
      flowId: 'phase-4-sync-epoch',
      ownerPhase: 4,
      subflowKey: 'phase-4',
    });

    const loaded = await p4Adapter.load(nestedFlowId);
    expect(loaded).not.toBeNull();
    expect(loaded?.flowId).toBe(nestedFlowId);
    expect(loaded?.completedExecutionIds).toEqual([
      `${nestedFlowId}/epoch-0-start`,
      `${nestedFlowId}/epoch-0-tasks-batch-0-begin`,
      `${nestedFlowId}/epoch-0-tasks-batch-0-accept`,
    ]);
  });

  it('preserves earlier same-phase top-level steps when topLevelNodeId is invalidated and Cadre unwinds', async () => {
    const adapter = new AamfFlowCheckpointAdapter(cm);
    await adapter.save(makeSnapshot('aamf-migration', [
      'aamf-migration/kb-index',
      'aamf-migration/phase-3-strategy',
      'aamf-migration/phase-3-reproject',
    ]));

    await cm.invalidateExecutionScope({
      ownerPhase: 3,
      topLevelNodeId: 'phase-3-scaffold',
    });

    // Simulate Cadre unwinding after phase-3-scaffold threw
    await adapter.save({
      ...makeSnapshot('aamf-migration', [
        'aamf-migration/kb-index',
        'aamf-migration/phase-3-strategy',
        'aamf-migration/phase-3-reproject',
      ]),
      status: 'failed',
      error: 'scaffold build failed',
    });

    const loaded = await adapter.load('aamf-migration');
    expect(loaded?.completedExecutionIds).toEqual([
      'aamf-migration/kb-index',
      'aamf-migration/phase-3-strategy',
      'aamf-migration/phase-3-reproject',
    ]);
  });

  it('preserves prior committed Phase 5/6/7 subflow batches on scoped batch rollback', async () => {
    const scopeKey = 'phase-5-fixes:aamf-migration/final-parity-loop[0]';
    const flowId = 'phase-5-fix-batches';
    const adapter = new SubflowCheckpointAdapter(cm, scopeKey, 5);

    await adapter.save({
      ...makeSnapshot(flowId, [`${flowId}/fix-batch-0`]),
      outputs: { 'fix-batch-0': { applied: 1 } },
      executionOutputs: { [`${flowId}/fix-batch-0`]: { applied: 1 } },
    });

    // Batch 1 fails and rolls back
    await cm.invalidateExecutionScope({
      ownerPhase: 5,
      subflowKey: scopeKey,
      executionPrefix: `${flowId}/fix-batch-1`,
    });

    // Cadre unwinds with both batch 0 and batch 1 in-memory
    await adapter.save({
      ...makeSnapshot(flowId, [`${flowId}/fix-batch-0`, `${flowId}/fix-batch-1`]),
      status: 'failed',
      outputs: { 'fix-batch-0': { applied: 1 }, 'fix-batch-1': { applied: 0 } },
      executionOutputs: {
        [`${flowId}/fix-batch-0`]: { applied: 1 },
        [`${flowId}/fix-batch-1`]: { applied: 0 },
      },
    });

    const loaded = await adapter.load(flowId);
    expect(loaded?.completedExecutionIds).toEqual([`${flowId}/fix-batch-0`]);
    expect(loaded?.outputs).toEqual({ 'fix-batch-0': { applied: 1 } });
    expect(loaded?.executionOutputs).toEqual({ [`${flowId}/fix-batch-0`]: { applied: 1 } });
    expect(cm.getState().invalidatedSubflowPrefixes).toBeUndefined();
  });
});
