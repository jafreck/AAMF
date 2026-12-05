import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CheckpointCorruptionError,
  CheckpointManager,
  MigrationIdentityMismatchError,
  deriveCompletedPhases,
  deriveCurrentPhase,
} from '../../src/core/checkpoint.js';
import {
  MIGRATION_FLOW_ID,
  PHASE_BOUNDARY_NODE_IDS,
  nodeIdToPhase,
} from '../../src/flow/phase-registry.js';
import { createSilentLogger } from '../helpers/mocks.js';

let tempDir: string;
let manager: CheckpointManager;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'aamf-checkpoint-test-'));
  manager = new CheckpointManager(tempDir, createSilentLogger(tempDir));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('CheckpointManager (native-flow execution authority)', () => {
  it('initializes fresh state and derives phase progress solely from __flowCheckpoint', async () => {
    const state = await manager.load('test-project');
    expect(state.projectName).toBe('test-project');
    expect(state.version).toBe(2);
    expect(manager.getCompletedPhases()).toEqual([]);
    expect(manager.getCurrentPhase()).toBe(0);
    expect(manager.getResumePoint()).toEqual({ phase: 0, taskId: null });

    await manager.completePhase(0, '/out/kb.db');
    await manager.completePhase(1, '/out/tasks.json');
    expect(manager.getCompletedPhases()).toEqual([0, 1]);
    expect(manager.getCurrentPhase()).toBe(2);
    expect(deriveCompletedPhases(manager.getState().__flowCheckpoint)).toEqual([0, 1]);
    expect(deriveCurrentPhase(manager.getState().__flowCheckpoint)).toBe(2);
  });

  it('recovers from corrupt primary checkpoint using backup and prepares resume state', async () => {
    await manager.load('test-project');
    await manager.completePhase(0, '/out/0');
    await manager.failTask('task-1', 'transient error', 2, false);
    await manager.blockTask('task-2');
    await manager.setTerminalExhaustion({
      reasonCode: 'task-retries-exhausted',
      taskId: 'task-1',
      summary: 'failed',
    });

    // Corrupt primary file; backup holds prior valid checkpoint
    await writeFile(join(tempDir, 'state', 'checkpoint.json'), '{not-valid-json', 'utf-8');

    const resumedManager = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    const resumed = await resumedManager.load('test-project');
    expect(resumedManager.getCompletedPhases()).toEqual([0]);
    expect(resumed.resumeCount).toBe(1);
    expect(resumed.failedTasks).toEqual([]);
    expect(resumed.blockedTasks).toEqual([]);
    expect(resumed.terminalExhaustion).toBeUndefined();
  });

  it('supports read-only peek without mutating checkpoint files', async () => {
    expect(await manager.peek()).toBeUndefined();
    await manager.load('test-project');
    await manager.completePhase(0, '/out/0');

    const peeked = await manager.peek();
    expect(peeked?.projectName).toBe('test-project');
    expect(deriveCompletedPhases(peeked?.__flowCheckpoint)).toEqual([0]);
    expect(peeked?.resumeCount).toBe(0);
  });

  it('tracks task completion, parity results, and token accounting cleanly', async () => {
    await manager.load('test-project');
    await manager.setParityResult('task-1', { status: 'completed', parity: 'pass', issues: [] });
    expect(manager.getParityResult('task-1')?.parity).toBe('pass');

    await manager.failTask('task-1', 'err', 1, false);
    await manager.completeTask('task-1', 1200);

    const state = manager.getState();
    expect(state.completedTasks).toEqual(['task-1']);
    expect(state.completedTaskDurationsMs).toEqual([1200]);
    expect(state.failedTasks).toEqual([]);
    expect(manager.getParityResult('task-1')).toBeUndefined();

    await manager.addTokenUsage('code-migrator', 4, 5000);
    expect(manager.isBudgetExceeded(4000)).toBe(true);
    expect(manager.isBudgetExceeded(6000)).toBe(false);
  });

  it('preserves phase0Fingerprint on fresh start when reuseKb is true', async () => {
    const state = await manager.load('test-project');
    state.phase0Fingerprint = 'abc123';
    await manager.save(state);

    const freshReuse = await manager.load('test-project', { fresh: true, reuseKb: true });
    expect(freshReuse.phase0Fingerprint).toBe('abc123');

    const freshNoReuse = await manager.load('test-project', { fresh: true, reuseKb: false });
    expect(freshNoReuse.phase0Fingerprint).toBeUndefined();
  });

  it('invalidates only the rolled-back native subflow scope while keeping accepted sibling batches', async () => {
    const state = await manager.load('test-project');
    for (let p = 0; p <= 6; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }
    state.subflowCheckpoints = {
      'phase-6-e2e': {
        ownerPhase: 6,
        snapshot: {
          flowId: 'phase-6-e2e-suites',
          status: 'running',
          startedAt: state.startedAt,
          updatedAt: state.startedAt,
          completedExecutionIds: [
            'phase-6-e2e-suites/suite-batch-s1',
            'phase-6-e2e-suites/suite-batch-s2',
          ],
          outputs: {
            'suite-batch-s1': { suiteIds: ['s1'] },
            'suite-batch-s2': { suiteIds: ['s2'] },
          },
          executionOutputs: {
            'phase-6-e2e-suites/suite-batch-s1': { suiteIds: ['s1'] },
            'phase-6-e2e-suites/suite-batch-s2': { suiteIds: ['s2'] },
          },
        },
      },
      'phase-7-refactor:iter-0': {
        ownerPhase: 7,
        snapshot: {
          flowId: 'phase-7-idiomatic-batches',
          status: 'completed',
          startedAt: state.startedAt,
          updatedAt: state.startedAt,
          completedExecutionIds: ['phase-7-idiomatic-batches/batch-0-t1'],
          outputs: {},
          executionOutputs: {},
        },
      },
    };
    await manager.save(state);

    // Roll back only suite-batch-s2 in Phase 6
    await manager.invalidateExecutionScope({
      ownerPhase: 6,
      subflowKey: 'phase-6-e2e',
      executionPrefix: 'phase-6-e2e-suites/suite-batch-s2',
    }, nodeIdToPhase);

    const updated = manager.getState();
    // Phase 6 top-level is invalidated (so Phase 6 re-enters), Phases 0-5 stay complete
    expect(manager.getCompletedPhases()).toEqual([0, 1, 2, 3, 4, 5]);
    // Accepted sibling suite-batch-s1 stays completed; reverted suite-batch-s2 is cleared!
    expect(updated.subflowCheckpoints?.['phase-6-e2e']?.snapshot.completedExecutionIds).toEqual([
      'phase-6-e2e-suites/suite-batch-s1',
    ]);
    // Downstream Phase 7 subflow is cleared
    expect(updated.subflowCheckpoints?.['phase-7-refactor:iter-0']).toBeUndefined();
  });

  it('invalidates only phase-3-scaffold without discarding phase-3-strategy on scaffold rollback', async () => {
    const state = await manager.load('test-project');
    state.__flowCheckpoint = {
      flowId: MIGRATION_FLOW_ID,
      status: 'running',
      startedAt: state.startedAt,
      updatedAt: state.startedAt,
      completedExecutionIds: [
        `${MIGRATION_FLOW_ID}/kb-index`,
        `${MIGRATION_FLOW_ID}/task-graph-construction`,
        `${MIGRATION_FLOW_ID}/budget-check-2`,
        `${MIGRATION_FLOW_ID}/phase-3-strategy`,
        `${MIGRATION_FLOW_ID}/phase-3-reproject`,
        `${MIGRATION_FLOW_ID}/phase-3-scaffold`,
        `${MIGRATION_FLOW_ID}/budget-check-3`,
      ],
      outputs: {},
      executionOutputs: {},
    };
    await manager.save(state);

    await manager.invalidateExecutionScope({
      ownerPhase: 3,
      topLevelNodeId: 'phase-3-scaffold',
    }, nodeIdToPhase);

    const ids = manager.getState().__flowCheckpoint?.completedExecutionIds ?? [];
    expect(ids).toContain(`${MIGRATION_FLOW_ID}/phase-3-strategy`);
    expect(ids).toContain(`${MIGRATION_FLOW_ID}/phase-3-reproject`);
    expect(ids).not.toContain(`${MIGRATION_FLOW_ID}/phase-3-scaffold`);
    expect(ids).not.toContain(`${MIGRATION_FLOW_ID}/budget-check-3`);
  });

  it('resetFromPhase validates prerequisites, clears snapshots & subflows from fromPhase onward, and writes clean JSON without legacy cursor keys', async () => {
    const state = await manager.load('test-project');
    for (let p = 0; p <= 6; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }
    state.subflowCheckpoints = {
      'phase-4': {
        ownerPhase: 4,
        snapshot: {
          flowId: 'phase-4-per-task',
          status: 'completed',
          startedAt: state.startedAt,
          updatedAt: state.startedAt,
          completedExecutionIds: ['phase-4-per-task/t1/complete'],
          outputs: {},
          executionOutputs: {},
        },
      },
      'phase-6-e2e': {
        ownerPhase: 6,
        snapshot: {
          flowId: 'phase-6-e2e-suites',
          status: 'completed',
          startedAt: state.startedAt,
          updatedAt: state.startedAt,
          completedExecutionIds: ['phase-6-e2e-suites/suite-batch-s1'],
          outputs: {},
          executionOutputs: {},
        },
      },
    };
    await manager.save(state);

    await manager.resetFromPhase(5, nodeIdToPhase);
    expect(manager.getCompletedPhases()).toEqual([0, 1, 2, 3, 4]);
    expect(manager.getCurrentPhase()).toBe(5);
    expect(manager.getState().subflowCheckpoints?.['phase-4']).toBeDefined();
    expect(manager.getState().subflowCheckpoints?.['phase-6-e2e']).toBeUndefined();

    // Missing prerequisite error
    await expect(manager.resetFromPhase(7, nodeIdToPhase)).rejects.toThrow(/prerequisite phase/);

    // Verify no legacy cursor/derived fields exist on disk
    const raw = JSON.parse(await readFile(join(tempDir, 'state', 'checkpoint.json'), 'utf-8'));
    expect(raw).not.toHaveProperty('phaseCursors');
    expect(raw).not.toHaveProperty('phase3aComplete');
    expect(raw).not.toHaveProperty('scaffoldComplete');
    expect(raw).not.toHaveProperty('completedPhases');
    expect(raw).not.toHaveProperty('currentPhase');
    expect(PHASE_BOUNDARY_NODE_IDS).toHaveLength(9);
  });

  it('supports clearFailedTask, setCurrentTask, invalidatePhase4Tasks, and resetAll cleanly', async () => {
    await manager.load('test-project');
    await manager.setCurrentTask('task-1');
    expect(manager.getState().currentTask).toBe('task-1');

    await manager.failTask('task-1', 'first error', 1, false);
    await manager.failTask('task-1', 'second error', 2, true);
    expect(manager.getState().failedTasks[0]?.attempts).toBe(2);
    await manager.clearFailedTask('task-1');
    expect(manager.getState().failedTasks).toEqual([]);

    const state = manager.getState();
    state.subflowCheckpoints = {
      'phase-4': {
        ownerPhase: 4,
        snapshot: {
          flowId: 'phase-4-per-task',
          status: 'running',
          startedAt: state.startedAt,
          updatedAt: state.startedAt,
          completedExecutionIds: ['phase-4-per-task/task-1/migrate', 'phase-4-per-task/task-2/migrate'],
          outputs: {},
          executionOutputs: {},
        },
      },
    };
    await manager.completeTask('task-1', 100);
    await manager.completeTask('task-2', 200);

    await manager.invalidatePhase4Tasks(['task-1'], nodeIdToPhase);
    expect(manager.getState().completedTasks).toEqual(['task-2']);
    expect(manager.getState().subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds).toEqual([
      'phase-4-per-task/task-2/migrate',
    ]);

    await manager.invalidatePhase4Tasks([], nodeIdToPhase);
    expect(manager.getState().completedTasks).toEqual([]);

    await manager.completePhase(0, '/out/0');
    await manager.resetFromPhase(0, nodeIdToPhase);
    expect(manager.getCompletedPhases()).toEqual([]);
  });

  it('recovers from checkpoint.backup.json when primary checkpoint.json is missing on resume', async () => {
    await manager.load('test-project');
    await manager.completePhase(0, '/out/0');
    await manager.completePhase(1, '/out/1');

    // Remove primary checkpoint.json while checkpoint.backup.json still holds prior valid state
    await rm(join(tempDir, 'state', 'checkpoint.json'));

    const resumedManager = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    const resumed = await resumedManager.load('test-project');
    expect(resumedManager.getCompletedPhases()).toEqual([0]);
    expect(resumed.resumeCount).toBe(1);
  });

  it('fails closed with CheckpointCorruptionError when all existing checkpoint files are corrupt', async () => {
    await manager.load('test-project');
    await manager.completePhase(0, '/out/0');

    // Case 1: Both primary and backup are corrupt
    await writeFile(join(tempDir, 'state', 'checkpoint.json'), '{corrupt-primary', 'utf-8');
    await writeFile(join(tempDir, 'state', 'checkpoint.backup.json'), '{corrupt-backup', 'utf-8');

    const resumedBoth = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    await expect(resumedBoth.load('test-project')).rejects.toBeInstanceOf(CheckpointCorruptionError);

    // Case 2: Primary missing and backup is corrupt
    await rm(join(tempDir, 'state', 'checkpoint.json'));
    const resumedBackupOnly = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    await expect(resumedBackupOnly.load('test-project')).rejects.toBeInstanceOf(CheckpointCorruptionError);

    // Case 3: Primary is corrupt and backup is missing
    await writeFile(join(tempDir, 'state', 'checkpoint.json'), '{corrupt-primary', 'utf-8');
    await rm(join(tempDir, 'state', 'checkpoint.backup.json'));
    const resumedPrimaryOnly = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    await expect(resumedPrimaryOnly.load('test-project')).rejects.toBeInstanceOf(CheckpointCorruptionError);

    // Explicit fresh=true is still allowed to overwrite corrupt files
    const freshManager = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    const fresh = await freshManager.load('test-project', { fresh: true });
    expect(fresh.resumeCount).toBe(0);
    expect(freshManager.getCompletedPhases()).toEqual([]);
  });

  it('persists migrationIdentity and rejects resume when source, target, language, or executionMode differ', async () => {
    const baseIdentity = {
      sourcePath: '/canonical/src',
      targetOutputPath: '/canonical/out',
      targetLanguage: 'rust',
      executionMode: 'sync-epoch',
    };
    const initial = await manager.load('test-project', { fresh: true, expectedIdentity: baseIdentity });
    expect(initial.migrationIdentity).toEqual(baseIdentity);

    // Resuming with matching identity succeeds
    const matching = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    const resumed = await matching.load('test-project', { expectedIdentity: baseIdentity });
    expect(resumed.resumeCount).toBe(1);

    // Mismatched targetOutputPath fails fast (without silently falling back to backup)
    const wrongTarget = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    await expect(
      wrongTarget.load('test-project', {
        expectedIdentity: { ...baseIdentity, targetOutputPath: '/canonical/other-out' },
      }),
    ).rejects.toBeInstanceOf(MigrationIdentityMismatchError);

    // Mismatched sourcePath fails fast
    const wrongSource = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    await expect(
      wrongSource.load('test-project', {
        expectedIdentity: { ...baseIdentity, sourcePath: '/canonical/other-src' },
      }),
    ).rejects.toThrow(/sourcePath/);

    // Mismatched targetLanguage fails fast
    const wrongLang = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    await expect(
      wrongLang.load('test-project', {
        expectedIdentity: { ...baseIdentity, targetLanguage: 'typescript' },
      }),
    ).rejects.toThrow(/targetLanguage/);

    // Mismatched executionMode fails fast
    const wrongMode = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    await expect(
      wrongMode.load('test-project', {
        expectedIdentity: { ...baseIdentity, executionMode: 'per-task' },
      }),
    ).rejects.toThrow(/executionMode/);
  });

  it('reconciles completed execution IDs durably in top-level and subflow snapshots', async () => {
    await manager.load('test-project');
    const subflowRef = {
      executionId: 'phase-4-per-task/task-1/complete',
      flowId: 'phase-4-per-task',
      ownerPhase: 4,
      subflowKey: 'phase-4',
    };
    expect(manager.hasCompletedExecution(subflowRef)).toBe(false);

    await manager.recordCompletedExecution(subflowRef);
    expect(manager.hasCompletedExecution(subflowRef)).toBe(true);
    // Calling again is idempotent (no duplicates)
    await manager.recordCompletedExecution(subflowRef);
    expect(manager.getState().subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds).toEqual([
      'phase-4-per-task/task-1/complete',
    ]);

    const topLevelRef = {
      executionId: `${MIGRATION_FLOW_ID}/phase-3-scaffold`,
      flowId: MIGRATION_FLOW_ID,
      ownerPhase: 3,
    };
    await manager.recordCompletedExecution(topLevelRef);
    expect(manager.hasCompletedExecution(topLevelRef)).toBe(true);

    // Verify persistence across reload
    const reloaded = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    await reloaded.load('test-project', { readOnly: true });
    expect(reloaded.hasCompletedExecution(subflowRef)).toBe(true);
    expect(reloaded.hasCompletedExecution(topLevelRef)).toBe(true);
  });

  it('persists quarantinedTasks, preserves them across resume, and clears them on resetFromPhase(4)', async () => {
    await manager.load('test-project');
    await manager.setTerminalExhaustion({
      reasonCode: 'task-retries-exhausted',
      taskId: 'task-001',
      summary: 'exhausted retries',
    });
    await manager.quarantineTasks([
      {
        taskId: 'task-001',
        reason: 'exhausted',
        rootCauseTaskId: 'task-001',
        summary: 'code-migrator failed',
        quarantinedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        taskId: 'task-002',
        reason: 'upstream-quarantined',
        rootCauseTaskId: 'task-001',
        summary: 'Skipped because upstream dependency task-001 was quarantined',
        quarantinedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    // Never downgrade an 'exhausted' record to 'upstream-quarantined'
    await manager.quarantineTasks([
      {
        taskId: 'task-001',
        reason: 'upstream-quarantined',
        rootCauseTaskId: 'task-999',
        summary: 'should not overwrite root cause',
        quarantinedAt: '2026-01-01T00:01:00.000Z',
      },
    ]);

    expect(manager.isTaskQuarantined('task-001')).toBe(true);
    expect(manager.isTaskQuarantined('task-002')).toBe(true);
    expect(manager.isTaskQuarantined('task-003')).toBe(false);
    expect(manager.getState().terminalExhaustion).toBeUndefined();
    expect(manager.getState().blockedTasks).toEqual(['task-001', 'task-002']);
    expect(manager.getQuarantinedTasks()).toHaveLength(2);
    expect(manager.getQuarantinedTasks()[0]!.reason).toBe('exhausted');

    // Resume preserves quarantinedTasks and keeps quarantined task IDs in blockedTasks
    await manager.blockTask('task-non-quarantined');
    const resumed = new CheckpointManager(tempDir, createSilentLogger(tempDir));
    await resumed.load('test-project');
    expect(resumed.getQuarantinedTasks()).toHaveLength(2);
    expect(resumed.getState().blockedTasks).toEqual(['task-001', 'task-002']);

    // resetFromPhase(4) clears quarantinedTasks
    await resumed.resetFromPhase(4, undefined, { requirePrerequisites: false });
    expect(resumed.getQuarantinedTasks()).toEqual([]);
    expect(resumed.getState().blockedTasks).toEqual([]);
  });

  it('preserves prior-phase tokenUsage, cumulativeDurationMs, and metricsCount on resetFromPhase(N > 0)', async () => {
    await manager.load('test-project');
    await manager.completePhase(0, 'out/p0');
    await manager.completePhase(1, 'out/p1');
    await manager.completePhase(2, 'out/p2');
    await manager.completePhase(3, 'out/p3');
    await manager.completePhase(4, 'out/p4');

    await manager.addTokenUsage('knowledge-builder', 2, 1000);
    await manager.addTokenUsage('migration-planner', 3, 2000);
    await manager.addTokenUsage('code-migrator', 4, 5000);
    await manager.addTokenUsage('final-parity-checker', 5, 1500);
    const state = manager.getState();
    state.cumulativeDurationMs = 42_000;
    state.metricsCount = 12;
    await manager.save(state);

    await manager.resetFromPhase(4, nodeIdToPhase);
    const afterReset4 = manager.getState();
    expect(afterReset4.tokenUsage.byPhase).toEqual({ 2: 1000, 3: 2000 });
    expect(afterReset4.tokenUsage.total).toBe(3000);
    expect(afterReset4.cumulativeDurationMs).toBe(42_000);
    expect(afterReset4.metricsCount).toBe(12);

    // resetFromPhase(0) performs resetAll and zeroes everything
    await manager.resetFromPhase(0, nodeIdToPhase);
    const afterReset0 = manager.getState();
    expect(afterReset0.tokenUsage).toEqual({ total: 0, byPhase: {}, byAgent: {} });
    expect(afterReset0.cumulativeDurationMs).toBe(0);
    expect(afterReset0.metricsCount).toBe(0);
  });

  it('preserves idiomatic-refactor-loop when invalidating post-refactor-oracle-verify inside container node idiomatic-refactor-gate', async () => {
    await manager.load('test-proj');
    const state = manager.getState();
    state.__flowCheckpoint = {
      flowId: MIGRATION_FLOW_ID,
      status: 'completed',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        `${MIGRATION_FLOW_ID}/final-parity-loop`,
        `${MIGRATION_FLOW_ID}/oracle-verify`,
        `${MIGRATION_FLOW_ID}/documentation-writer`,
        `${MIGRATION_FLOW_ID}/idiomatic-refactor-gate/then/idiomatic-refactor-loop`,
        `${MIGRATION_FLOW_ID}/idiomatic-refactor-gate/then/post-refactor-oracle-verify/then/post-refactor-oracle-verify-run`,
        `${MIGRATION_FLOW_ID}/idiomatic-refactor-gate/then/post-refactor-oracle-verify`,
        `${MIGRATION_FLOW_ID}/idiomatic-refactor-gate`,
        `${MIGRATION_FLOW_ID}/completion`,
      ],
      outputs: {
        'idiomatic-refactor-loop': { done: true },
        'post-refactor-oracle-verify': { passed: true },
        'idiomatic-refactor-gate': { done: true },
        completion: { success: true },
      },
      executionOutputs: {
        [`${MIGRATION_FLOW_ID}/idiomatic-refactor-gate/then/idiomatic-refactor-loop`]: { done: true },
        [`${MIGRATION_FLOW_ID}/idiomatic-refactor-gate`]: { done: true },
      },
    };
    await manager.save(state);

    await manager.invalidateExecutionScope(
      { ownerPhase: 7, topLevelNodeId: 'post-refactor-oracle-verify' },
      nodeIdToPhase,
    );

    const updated = manager.getState().__flowCheckpoint!;
    expect(updated.completedExecutionIds).toContain(
      `${MIGRATION_FLOW_ID}/idiomatic-refactor-gate/then/idiomatic-refactor-loop`,
    );
    expect(updated.completedExecutionIds).toContain(`${MIGRATION_FLOW_ID}/documentation-writer`);
    expect(updated.completedExecutionIds).not.toContain(
      `${MIGRATION_FLOW_ID}/idiomatic-refactor-gate/then/post-refactor-oracle-verify`,
    );
    expect(updated.completedExecutionIds).not.toContain(
      `${MIGRATION_FLOW_ID}/idiomatic-refactor-gate/then/post-refactor-oracle-verify/then/post-refactor-oracle-verify-run`,
    );
    expect(updated.completedExecutionIds).not.toContain(`${MIGRATION_FLOW_ID}/idiomatic-refactor-gate`);
    expect(updated.completedExecutionIds).not.toContain(`${MIGRATION_FLOW_ID}/completion`);
    expect(updated.outputs).not.toHaveProperty('idiomatic-refactor-gate');
    expect(updated.outputs).toHaveProperty('idiomatic-refactor-loop');
  });
});
