import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  CheckpointManager,
  deriveCompletedPhases,
  deriveCurrentPhase,
  derivePhase3aComplete,
  deriveScaffoldComplete,
  derivePhaseCursors,
} from '../../src/core/checkpoint.js';
import {
  MIGRATION_FLOW_ID,
  PHASE_BOUNDARY_NODE_IDS,
  PHASE_CURSOR_OUTPUT_KEYS,
  PHASE4_TASKS_OUTPUT_KEY,
  nodeIdToPhase as registryNodeIdToPhase,
} from '../../src/flow/phase-registry.js';
import { Logger } from '../../src/logging/logger.js';
import { ensureDir, fileExists, readJson } from '../../src/util/fs.js';

describe('CheckpointManager', () => {
  let tempDir: string;
  let logger: Logger;
  let manager: CheckpointManager;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-test-'));
    logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    manager = new CheckpointManager(tempDir, logger);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('should create initial state on first load', async () => {
    const state = await manager.load('test-project');
    expect(state.projectName).toBe('test-project');
    expect(state.currentPhase).toBe(0);
    expect(state.completedPhases).toEqual([]);
    expect(state.completedTasks).toEqual([]);
    expect(state.version).toBe(1);
    expect(state.resumeCount).toBe(0);
  });

  it('should persist and reload state', async () => {
    await manager.load('test-project');
    await manager.completePhase(1, '/output/phase1.md');
    
    // Create new manager, reload
    const manager2 = new CheckpointManager(tempDir, logger);
    const reloaded = await manager2.load('test-project');
    expect(reloaded.completedPhases).toContain(1);
    expect(reloaded.currentPhase).toBe(2);
    expect(reloaded.resumeCount).toBe(1); // incremented on reload
  });

  it('should track task completion', async () => {
    await manager.load('test-project');
    await manager.completeTask('task-001');
    await manager.completeTask('task-002');
    
    const state = manager.getState();
    expect(state.completedTasks).toContain('task-001');
    expect(state.completedTasks).toContain('task-002');
  });

  it('should track failed tasks', async () => {
    await manager.load('test-project');
    await manager.failTask('task-001', 'parity check failed', 1, false);
    
    const state = manager.getState();
    expect(state.failedTasks).toHaveLength(1);
    expect(state.failedTasks[0]?.taskId).toBe('task-001');
    expect(state.failedTasks[0]?.lastError).toBe('parity check failed');
  });

  it('should remove task from failed when completed', async () => {
    await manager.load('test-project');
    await manager.failTask('task-001', 'error', 1, false);
    await manager.completeTask('task-001');
    
    const state = manager.getState();
    expect(state.failedTasks).toHaveLength(0);
    expect(state.completedTasks).toContain('task-001');
  });

  it('should block tasks', async () => {
    await manager.load('test-project');
    await manager.blockTask('task-001');
    
    const state = manager.getState();
    expect(state.blockedTasks).toContain('task-001');
  });

  it('should track token usage', async () => {
    await manager.load('test-project');
    await manager.addTokenUsage('code-migrator', 4, 5000);
    await manager.addTokenUsage('code-migrator', 4, 3000);
    await manager.addTokenUsage('parity-verifier', 4, 2000);
    
    const state = manager.getState();
    expect(state.tokenUsage.total).toBe(10000);
    expect(state.tokenUsage.byAgent['code-migrator']).toBe(8000);
    expect(state.tokenUsage.byPhase[4]).toBe(10000);
  });

  it('should detect budget exceeded', async () => {
    await manager.load('test-project');
    await manager.addTokenUsage('agent', 1, 10000);
    
    expect(manager.isBudgetExceeded(5000)).toBe(true);
    expect(manager.isBudgetExceeded(20000)).toBe(false);
    expect(manager.isBudgetExceeded(undefined)).toBe(false);
  });

  it('should return correct resume point', async () => {
    await manager.load('test-project');
    await manager.completePhase(1, '/out/1');
    await manager.completePhase(2, '/out/2');
    await manager.setCurrentTask('task-005');
    
    const resume = manager.getResumePoint();
    expect(resume.phase).toBe(3);
    expect(resume.taskId).toBe('task-005');
  });

  it('should persist terminal exhaustion metadata', async () => {
    await manager.load('test-project');
    await manager.setTerminalExhaustion({
      reasonCode: 'task-retries-exhausted',
      taskId: 'task-001',
      check: 'code-migrator',
      summary: 'code-migrator failed after max retries',
    });

    const state = manager.getState();
    expect(state.terminalExhaustion?.reasonCode).toBe('task-retries-exhausted');
    expect(state.terminalExhaustion?.taskId).toBe('task-001');

    // Verify the data was written to disk (read raw JSON, not via CheckpointManager
    // which clears terminalExhaustion via prepareForResume on reload).
    const raw = await readJson<Record<string, unknown>>(join(tempDir, 'state', 'checkpoint.json'));
    const te = raw.terminalExhaustion as Record<string, unknown>;
    expect(te.reasonCode).toBe('task-retries-exhausted');
    expect(te.check).toBe('code-migrator');
  });

  it('should default cumulativeDurationMs to 0 when field is absent in stored checkpoint (backward compat)', async () => {
    // Write a checkpoint without cumulativeDurationMs (simulating an old checkpoint)
    const { writeJson } = await import('../../src/util/fs.js');
    const oldState = {
      projectName: 'old-project',
      version: 1,
      currentPhase: 2,
      currentTask: null,
      completedPhases: [1],
      completedTasks: ['task-001'],
      failedTasks: [],
      blockedTasks: [],
      phaseOutputs: {},
      tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
      startedAt: new Date().toISOString(),
      lastCheckpoint: new Date().toISOString(),
      resumeCount: 1,
      // cumulativeDurationMs intentionally omitted
    };
    await ensureDir(join(tempDir, 'state'));
    await writeJson(join(tempDir, 'state', 'checkpoint.json'), oldState);

    const manager3 = new CheckpointManager(tempDir, logger);
    const loaded = await manager3.load('old-project');
    expect(loaded.cumulativeDurationMs).toBe(0);
    expect(loaded.terminalExhaustion).toBeUndefined();
  });

  it('should initialize cumulativeDurationMs to 0 on fresh state and preserve on reload', async () => {
    const state = await manager.load('test-project');
    expect(state.cumulativeDurationMs).toBe(0);

    // Simulate accumulation then reload
    state.cumulativeDurationMs = 5000;
    await manager.save(state);

    const manager2 = new CheckpointManager(tempDir, logger);
    const reloaded = await manager2.load('test-project');
    expect(reloaded.cumulativeDurationMs).toBe(5000);
  });

  it('should append durationMs to completedTaskDurationsMs when provided', async () => {
    await manager.load('test-project');
    await manager.completeTask('task-001', 1234);
    await manager.completeTask('task-002', 5678);

    const state = manager.getState();
    expect(state.completedTaskDurationsMs).toEqual([1234, 5678]);
  });

  it('should record a completed task and its duration exactly once', async () => {
    await manager.load('test-project');
    await manager.completeTask('task-001', 1234);
    await manager.completeTask('task-001', 9999);

    const state = manager.getState();
    expect(state.completedTasks).toEqual(['task-001']);
    expect(state.completedTaskDurationsMs).toEqual([1234]);
  });

  it('should not append to completedTaskDurationsMs when durationMs is omitted', async () => {
    await manager.load('test-project');
    await manager.completeTask('task-001');

    const state = manager.getState();
    expect(state.completedTaskDurationsMs).toEqual([]);
  });

  it('should round-trip task duration through save and reload', async () => {
    await manager.load('test-project');
    await manager.completeTask('task-001', 9999);

    const manager2 = new CheckpointManager(tempDir, logger);
    const reloaded = await manager2.load('test-project');
    expect(reloaded.completedTaskDurationsMs).toEqual([9999]);
  });

  it('should default completedTaskDurationsMs to [] when field is absent in stored checkpoint (backward compat)', async () => {
    const { writeJson } = await import('../../src/util/fs.js');
    const oldState = {
      projectName: 'old-project',
      version: 1,
      currentPhase: 2,
      currentTask: null,
      completedPhases: [1],
      completedTasks: ['task-001'],
      failedTasks: [],
      blockedTasks: [],
      phaseOutputs: {},
      tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
      startedAt: new Date().toISOString(),
      lastCheckpoint: new Date().toISOString(),
      resumeCount: 1,
      cumulativeDurationMs: 0,
      // completedTaskDurationsMs intentionally omitted
    };
    await ensureDir(join(tempDir, 'state'));
    await writeJson(join(tempDir, 'state', 'checkpoint.json'), oldState);

    const manager3 = new CheckpointManager(tempDir, logger);
    const loaded = await manager3.load('old-project');
    expect(loaded.completedTaskDurationsMs).toEqual([]);
  });

  it('should write checkpoint atomically', async () => {    await manager.load('test-project');
    
    // Verify checkpoint file exists
    const exists = await fileExists(join(tempDir, 'state', 'checkpoint.json'));
    expect(exists).toBe(true);
    
    // Verify it's valid JSON
    const data = await readJson(join(tempDir, 'state', 'checkpoint.json'));
    expect(data).toBeDefined();
  });

  it('should remove task from blocked when completed', async () => {
    await manager.load('test-project');
    await manager.blockTask('task-001');
    await manager.completeTask('task-001');

    const state = manager.getState();
    expect(state.blockedTasks).not.toContain('task-001');
    expect(state.completedTasks).toContain('task-001');
  });

  it('should remove task from both failed and blocked when completed', async () => {
    await manager.load('test-project');
    await manager.failTask('task-001', 'some error', 1, false);
    await manager.blockTask('task-001');
    await manager.completeTask('task-001');

    const state = manager.getState();
    expect(state.failedTasks).toHaveLength(0);
    expect(state.blockedTasks).not.toContain('task-001');
    expect(state.completedTasks).toContain('task-001');
  });

  it('should not affect other blocked tasks when completing one', async () => {
    await manager.load('test-project');
    await manager.blockTask('task-001');
    await manager.blockTask('task-002');
    await manager.completeTask('task-001');

    const state = manager.getState();
    expect(state.blockedTasks).not.toContain('task-001');
    expect(state.blockedTasks).toContain('task-002');
    expect(state.completedTasks).toContain('task-001');
  });

  it('should handle completing a task that was never blocked', async () => {
    await manager.load('test-project');
    await manager.completeTask('task-001');

    const state = manager.getState();
    expect(state.blockedTasks).toHaveLength(0);
    expect(state.completedTasks).toContain('task-001');
  });

  // ─── metricsCount ─────────────────────────────────────────────────

  it('should initialize metricsCount to 0 on fresh state', async () => {
    const state = await manager.load('test-project');
    expect(state.metricsCount).toBe(0);
  });

  it('should preserve metricsCount on reload', async () => {
    const state = await manager.load('test-project');
    state.metricsCount = 42;
    await manager.save(state);

    const manager2 = new CheckpointManager(tempDir, logger);
    const reloaded = await manager2.load('test-project');
    expect(reloaded.metricsCount).toBe(42);
  });

  it('should default metricsCount to 0 when field is absent in stored checkpoint (backward compat)', async () => {
    const { writeJson } = await import('../../src/util/fs.js');
    const oldState = {
      projectName: 'old-project',
      version: 1,
      currentPhase: 2,
      currentTask: null,
      completedPhases: [1],
      completedTasks: ['task-001'],
      failedTasks: [],
      blockedTasks: [],
      phaseOutputs: {},
      tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
      startedAt: new Date().toISOString(),
      lastCheckpoint: new Date().toISOString(),
      resumeCount: 1,
      cumulativeDurationMs: 0,
      completedTaskDurationsMs: [],
      // metricsCount intentionally omitted
    };
    await ensureDir(join(tempDir, 'state'));
    await writeJson(join(tempDir, 'state', 'checkpoint.json'), oldState);

    const manager3 = new CheckpointManager(tempDir, logger);
    const loaded = await manager3.load('old-project');
    expect(loaded.metricsCount).toBe(0);
  });

  it('should provide default phase cursors via getPhaseCursor when no flow snapshot cursors exist', async () => {
    const { writeJson } = await import('../../src/util/fs.js');
    const storedState = {
      projectName: 'old-project',
      version: 1,
      currentTask: 'task-001',
      completedTasks: [],
      failedTasks: [],
      blockedTasks: [],
      phaseOutputs: {},
      tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
      startedAt: new Date().toISOString(),
      lastCheckpoint: new Date().toISOString(),
      resumeCount: 1,
      cumulativeDurationMs: 0,
      completedTaskDurationsMs: [],
      metricsCount: 0,
    };
    await ensureDir(join(tempDir, 'state'));
    await writeJson(join(tempDir, 'state', 'checkpoint.json'), storedState);

    const manager3 = new CheckpointManager(tempDir, logger);
    const loaded = await manager3.load('old-project');
    expect(loaded.phaseCursors).toEqual({});
    expect(manager3.getPhaseCursor('4').tasks).toEqual({});
    expect(manager3.getPhaseCursor('5').iteration).toBe(0);
    expect(manager3.getPhaseCursor('6').completedAgents).toEqual([]);
    expect(manager3.getPhaseCursor('6').completedSuites).toEqual([]);
    expect(manager3.getPhaseCursor('7').issueIndex).toBe(0);
  });

  it('should default completedSuites to [] when Phase 6 cursor in flow snapshot omits it', async () => {
    const { writeJson } = await import('../../src/util/fs.js');
    const now = new Date().toISOString();
    const storedState = {
      projectName: 'old-project',
      version: 1,
      currentTask: null,
      completedTasks: [],
      failedTasks: [],
      blockedTasks: [],
      phaseOutputs: {},
      tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
      startedAt: now,
      lastCheckpoint: now,
      resumeCount: 1,
      cumulativeDurationMs: 0,
      completedTaskDurationsMs: [],
      metricsCount: 0,
      __flowCheckpoint: {
        flowId: MIGRATION_FLOW_ID,
        status: 'running',
        startedAt: now,
        updatedAt: now,
        completedExecutionIds: PHASE_BOUNDARY_NODE_IDS.slice(0, 6).map(id => `${MIGRATION_FLOW_ID}/${id}`),
        outputs: {
          [PHASE_CURSOR_OUTPUT_KEYS['6']]: { completedAgents: ['e2e-test-crafter'] },
        },
        executionOutputs: {},
      },
    };
    await ensureDir(join(tempDir, 'state'));
    await writeJson(join(tempDir, 'state', 'checkpoint.json'), storedState);

    const manager3 = new CheckpointManager(tempDir, logger);
    const loaded = await manager3.load('old-project');
    expect(loaded.phaseCursors['6']?.completedAgents).toEqual(['e2e-test-crafter']);
    expect(loaded.phaseCursors['6']?.completedSuites).toEqual([]);
  });

  it('peek should leave a populated stopped-run checkpoint byte-for-byte unchanged', async () => {
    const state = await manager.load('test-project');
    state.failedTasks = [{ taskId: 'failed', attempts: 3, lastError: 'boom', recoveryAttempted: true }];
    state.blockedTasks = ['blocked'];
    state.terminalExhaustion = { reasonCode: 'task-retries-exhausted', taskId: 'failed' };
    state.resumeCount = 7;
    state.__flowCheckpoint = {
      flowId: 'aamf-migration',
      status: 'failed',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['aamf-migration/kb-index'],
      outputs: {},
      executionOutputs: {},
    };
    await manager.save(state);
    const checkpointPath = join(tempDir, 'state', 'checkpoint.json');
    const before = await readFile(checkpointPath);

    const inspector = new CheckpointManager(tempDir, logger);
    const inspected = await inspector.peek();
    const after = await readFile(checkpointPath);

    expect(after.equals(before)).toBe(true);
    expect(inspected?.failedTasks).toEqual(state.failedTasks);
    expect(inspected?.blockedTasks).toEqual(['blocked']);
    expect(inspected?.terminalExhaustion).toEqual(state.terminalExhaustion);
    expect(inspected?.resumeCount).toBe(7);
    expect(inspected?.completedPhases).toEqual([0]);
    expect(inspected?.currentPhase).toBe(1);
    expect(inspected?.__flowCheckpoint).toEqual(state.__flowCheckpoint);
  });

  it('should ignore existing checkpoint state on fresh load', async () => {
    const initial = await manager.load('test-project');
    await manager.completePhase(5, '/out/5');
    initial.completedTasks = ['task-001'];
    await manager.save(initial);

    const fresh = await manager.load('test-project', { fresh: true });
    expect(fresh.currentPhase).toBe(0);
    expect(fresh.completedTasks).toEqual([]);
    expect(fresh.phaseCursors).toEqual({});
  });

  // ─── token persistence & resume merge ─────────────────────────────

  it('should persist token usage data across save and reload', async () => {
    const state = await manager.load('test-project');
    state.tokenUsage = {
      total: 15000,
      byPhase: { 1: 5000, 2: 10000 },
      byAgent: { 'code-migrator': 12000, 'parity-verifier': 3000 },
    };
    await manager.save(state);

    const manager2 = new CheckpointManager(tempDir, logger);
    const reloaded = await manager2.load('test-project');
    expect(reloaded.tokenUsage.total).toBe(15000);
    expect(reloaded.tokenUsage.byPhase[1]).toBe(5000);
    expect(reloaded.tokenUsage.byPhase[2]).toBe(10000);
    expect(reloaded.tokenUsage.byAgent['code-migrator']).toBe(12000);
    expect(reloaded.tokenUsage.byAgent['parity-verifier']).toBe(3000);
  });

  it('should round-trip TokenTracker data through checkpoint save and reload', async () => {
    const { TokenTracker } = await import('../../src/budget/token-tracker.js');

    // Build tracker state
    const tracker = new TokenTracker();
    tracker.record('agent-a', 1, 1000);
    tracker.record('agent-b', 2, 2000);
    tracker.record('agent-a', 2, 500);

    // Save to checkpoint
    const state = await manager.load('test-project');
    state.tokenUsage = tracker.toCheckpointData();
    await manager.save(state);

    // Reload and restore tracker
    const manager2 = new CheckpointManager(tempDir, logger);
    const reloaded = await manager2.load('test-project');

    const tracker2 = new TokenTracker();
    tracker2.loadFromCheckpoint(reloaded.tokenUsage);

    const data = tracker2.toCheckpointData();
    expect(data.total).toBe(3500);
    expect(data.byAgent['agent-a']).toBe(1500);
    expect(data.byAgent['agent-b']).toBe(2000);
    expect(data.byPhase[1]).toBe(1000);
    expect(data.byPhase[2]).toBe(2500);
  });

  // ─── phase0Fingerprint ───────────────────────────────────────────

  it('should initialize phase0Fingerprint to undefined on fresh state', async () => {
    const state = await manager.load('test-project');
    expect(state.phase0Fingerprint).toBeUndefined();
  });

  it('should preserve phase0Fingerprint on reload', async () => {
    const state = await manager.load('test-project');
    state.phase0Fingerprint = 'abc123';
    await manager.save(state);

    const manager2 = new CheckpointManager(tempDir, logger);
    const reloaded = await manager2.load('test-project');
    expect(reloaded.phase0Fingerprint).toBe('abc123');
  });

  it('should default phase0Fingerprint to undefined when field is absent in stored checkpoint (backward compat)', async () => {
    const { writeJson } = await import('../../src/util/fs.js');
    const oldState = {
      projectName: 'old-project',
      version: 1,
      currentPhase: 2,
      currentTask: null,
      completedPhases: [1],
      completedTasks: ['task-001'],
      failedTasks: [],
      blockedTasks: [],
      phaseOutputs: {},
      tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
      startedAt: new Date().toISOString(),
      lastCheckpoint: new Date().toISOString(),
      resumeCount: 1,
      cumulativeDurationMs: 0,
      completedTaskDurationsMs: [],
      metricsCount: 0,
      // phase0Fingerprint intentionally omitted
    };
    await ensureDir(join(tempDir, 'state'));
    await writeJson(join(tempDir, 'state', 'checkpoint.json'), oldState);

    const manager3 = new CheckpointManager(tempDir, logger);
    const loaded = await manager3.load('old-project');
    expect(loaded.phase0Fingerprint).toBeUndefined();
  });

  // ─── resetFromPhase ─────────────────────────────────────────────

  const testNodeIdToPhase = registryNodeIdToPhase;

  it('invalidates rolled-back phase execution while preserving accounting', async () => {
    const state = await manager.load('test-project');
    state.tokenUsage.total = 123;
    state.__flowCheckpoint = {
      flowId: 'aamf-migration', status: 'failed',
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        ...PHASE_BOUNDARY_NODE_IDS.slice(0, 5).map(id => `${MIGRATION_FLOW_ID}/${id}`),
        'aamf-migration/final-parity-loop/iteration-1/final-parity-iteration',
        'aamf-migration/final-parity-convergence-gate',
        'aamf-migration/finalization',
        'aamf-migration/phase-6-promote',
        'aamf-migration/idiomatic-refactor-gate',
      ],
      outputs: {
        [PHASE_CURSOR_OUTPUT_KEYS['5']]: { iteration: 2, fixIndex: 3 },
        [PHASE_CURSOR_OUTPUT_KEYS['6']]: { completedAgents: ['documentation-writer'] },
        [PHASE_CURSOR_OUTPUT_KEYS['7']]: { iteration: 0, issueIndex: 1, completedTaskIds: ['idiomatic-1'] },
      },
      executionOutputs: {},
    };
    await manager.save(state);

    await manager.invalidateExecutionFromPhase(5, testNodeIdToPhase);

    const invalidated = manager.getState();
    expect(invalidated.completedPhases).toEqual([0, 1, 2, 3, 4]);
    expect(invalidated.currentPhase).toBe(5);
    expect(invalidated.phaseCursors['5']).toBeUndefined();
    expect(invalidated.phaseCursors['6']).toBeUndefined();
    expect(invalidated.phaseCursors['7']).toBeUndefined();
    expect(manager.getPhaseCursor('5')).toEqual({ iteration: 0, fixIndex: 0, hadUnresolvedFixes: false });
    expect(manager.getPhaseCursor('6')).toEqual({ completedAgents: [], completedSuites: [] });
    expect(manager.getPhaseCursor('7')).toEqual({ iteration: 0, issueIndex: 0 });
    expect(invalidated.tokenUsage.total).toBe(123);
    expect(invalidated.invalidatedFromPhase).toBe(5);
    expect(invalidated.__flowCheckpoint?.completedExecutionIds)
      .toEqual(PHASE_BOUNDARY_NODE_IDS.slice(0, 5).map(id => `${MIGRATION_FLOW_ID}/${id}`));
  });

  it('selectively invalidates rolled-back Phase 4 tasks', async () => {
    const state = await manager.load('test-project');
    for (let p = 0; p <= 4; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }
    state.completedTasks = ['task-accepted', 'task-rolled-back'];
    state.__phase4FlowCheckpoint = {
      flowId: 'aamf-migration/iterative-migration/phase-4-per-task',
      status: 'completed', startedAt: '', updatedAt: '',
      completedExecutionIds: [
        'aamf-migration/iterative-migration/phase-4-per-task/task-accepted/complete',
        'aamf-migration/iterative-migration/phase-4-per-task/task-rolled-back/complete',
      ],
      outputs: {
        [PHASE4_TASKS_OUTPUT_KEY]: {
          'task-accepted': {
            scopeExecutionPrefix: 'aamf-migration/iterative-migration/phase-4-per-task/task-accepted/',
            executionIds: { complete: 'aamf-migration/iterative-migration/phase-4-per-task/task-accepted/complete' },
          },
          'task-rolled-back': {
            scopeExecutionPrefix: 'aamf-migration/iterative-migration/phase-4-per-task/task-rolled-back/',
            executionIds: { complete: 'aamf-migration/iterative-migration/phase-4-per-task/task-rolled-back/complete' },
          },
        },
      },
      executionOutputs: {},
    };
    await manager.save(state);

    await manager.invalidatePhase4Tasks(['task-rolled-back'], testNodeIdToPhase);

    expect(manager.getState().completedTasks).toEqual(['task-accepted']);
    expect(manager.getState().completedPhases).toEqual([0, 1, 2, 3]);
    expect(manager.getState().currentPhase).toBe(4);
    expect(manager.getState().phaseCursors['4']?.tasks['task-accepted']).toBeDefined();
    expect(manager.getState().phaseCursors['4']?.tasks['task-rolled-back']).toBeUndefined();
    expect(manager.getState().__phase4FlowCheckpoint?.completedExecutionIds)
      .toEqual([
        'aamf-migration/iterative-migration/phase-4-per-task/task-accepted/complete',
      ]);
  });

  it('resetFromPhase should clear phases >= N and preserve earlier', async () => {
    await manager.load('test-project');
    // Simulate phases 0-5 completed
    for (let p = 0; p <= 5; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }
    await manager.completeTask('task-001', 1000);
    await manager.completeTask('task-002', 2000);
    await manager.completePhase3a();
    await manager.completeScaffold();

    await manager.resetFromPhase(4, testNodeIdToPhase);

    const reset = manager.getState();
    expect(reset.currentPhase).toBe(4);
    expect(reset.completedPhases).toEqual([0, 1, 2, 3]);
    expect(reset.currentTask).toBeNull();
    expect(reset.completedTasks).toEqual([]);
    expect(reset.failedTasks).toEqual([]);
    expect(reset.blockedTasks).toEqual([]);
    expect(reset.completedTaskDurationsMs).toEqual([]);
    // Phase 3 state preserved since fromPhase=4
    expect(reset.phase3aComplete).toBe(true);
    expect(reset.scaffoldComplete).toBe(true);
    // Phase outputs for 4+ cleared
    expect(reset.phaseOutputs[3]).toBe('/out/3');
    expect(reset.phaseOutputs[4]).toBeUndefined();
    expect(reset.phaseOutputs[5]).toBeUndefined();
  });

  it('resetFromPhase(0) should clear everything like a fresh start', async () => {
    const state = await manager.load('test-project');
    for (let p = 0; p <= 3; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }
    state.phase0Fingerprint = 'abc123';
    await manager.completePhase3a();
    await manager.save(state);

    await manager.resetFromPhase(0, testNodeIdToPhase);

    const reset = manager.getState();
    expect(reset.currentPhase).toBe(0);
    expect(reset.completedPhases).toEqual([]);
    expect(reset.phase0Fingerprint).toBeUndefined();
    expect(reset.phase3aComplete).toBe(false);
    expect(reset.scaffoldComplete).toBe(false);
    const backup = await readJson<Record<string, unknown>>(join(tempDir, 'state', 'checkpoint.backup.json'));
    expect(backup.__flowCheckpoint).toBeUndefined();
    expect(backup.__phase4FlowCheckpoint).toBeUndefined();
    expect(backup.completedPhases).toBeUndefined();
    expect(deriveCompletedPhases(backup.__flowCheckpoint)).toEqual([]);
  });

  it('resetFromPhase should throw if prerequisite phases are missing', async () => {
    await manager.load('test-project');
    await manager.completePhase(0, '/out/0');
    // Phase 1 not completed — trying to start from phase 3 should fail

    await expect(manager.resetFromPhase(3, testNodeIdToPhase)).rejects.toThrow(
      /Cannot --from-phase 3.*prerequisite phase\(s\) 1, 2/,
    );
  });

  it('resetFromPhase should filter flow checkpoint completedExecutionIds', async () => {
    const state = await manager.load('test-project');
    // Simulate a flow checkpoint with namespaced completed execution IDs
    state.__flowCheckpoint = {
      flowId: 'aamf-migration',
      status: 'completed',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/kb-index',              // phase 0
        'aamf-migration/task-graph-construction', // phase 1
        'aamf-migration/kb-construction',       // phase 2
        'aamf-migration/budget-check-2',        // phase 2
        'aamf-migration/migration-planning',    // phase 3
        'aamf-migration/budget-check-3',        // phase 3
        'aamf-migration/iterative-migration',   // phase 4
        'aamf-migration/phase-4-teardown',       // phase 4
        'aamf-migration/budget-check-4',        // phase 4
        'aamf-migration/final-parity-loop',     // phase 5
      ],
      outputs: {},
      executionOutputs: {},
    };
    await manager.save(state);

    await manager.resetFromPhase(4, testNodeIdToPhase);

    const reset = manager.getState();
    const fc = reset.__flowCheckpoint;
    // Should keep phases 0-3 execution IDs, remove 4+
    expect(fc?.completedExecutionIds).toEqual([
      'aamf-migration/kb-index',
      'aamf-migration/task-graph-construction',
      'aamf-migration/kb-construction',
      'aamf-migration/budget-check-2',
      'aamf-migration/migration-planning',
      'aamf-migration/budget-check-3',
    ]);
    expect(reset.completedPhases).toEqual([0, 1, 2, 3]);
  });

  it('resetFromPhase should clear phase4FlowCheckpoint when resetting from phase <= 4', async () => {
    const state = await manager.load('test-project');
    for (let p = 0; p <= 4; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }
    state.__phase4FlowCheckpoint = {
      flowId: 'phase4',
      status: 'completed',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [],
      outputs: {},
      executionOutputs: {},
    };
    await manager.save(state);

    await manager.resetFromPhase(4, testNodeIdToPhase);

    const reset = manager.getState();
    expect(reset.__phase4FlowCheckpoint).toBeUndefined();
  });

  it('resetFromPhase should clear phase-specific cursors', async () => {
    await manager.load('test-project');
    for (let p = 0; p <= 6; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }
    await manager.markPhase4Substep('task-1', 'migrate', 'phase-4-per-task/task-1/migrate');
    await manager.markPhase4Substep('task-1', 'parity', 'phase-4-per-task/task-1/parity');
    await manager.setPhaseCursor('5', { iteration: 2, fixIndex: 3 });
    await manager.setPhaseCursor('6', { completedAgents: ['e2e-test-crafter'], completedSuites: ['suite-a'] });
    await manager.setPhaseCursor('7', { iteration: 1, issueIndex: 5 });

    await manager.resetFromPhase(5, testNodeIdToPhase);

    const reset = manager.getState();
    // Phase 4 cursor preserved (fromPhase=5 > 4)
    expect(reset.phaseCursors['4']?.tasks['task-1']).toBeDefined();
    // Phase 5+ cursors cleared from snapshot
    expect(reset.phaseCursors['5']).toBeUndefined();
    expect(reset.phaseCursors['6']).toBeUndefined();
    expect(reset.phaseCursors['7']).toBeUndefined();
    expect(manager.getPhaseCursor('5')).toEqual({ iteration: 0, fixIndex: 0, hadUnresolvedFixes: false });
    expect(manager.getPhaseCursor('6')).toEqual({ completedAgents: [], completedSuites: [] });
    expect(manager.getPhaseCursor('7')).toEqual({ iteration: 0, issueIndex: 0 });
  });

  it('resetFromPhase should persist the reset to disk', async () => {
    await manager.load('test-project');
    for (let p = 0; p <= 3; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }

    await manager.resetFromPhase(2, testNodeIdToPhase);

    // Reload from disk
    const manager2 = new CheckpointManager(tempDir, logger);
    const reloaded = await manager2.load('test-project');
    expect(reloaded.currentPhase).toBe(2);
    expect(reloaded.completedPhases).toContain(0);
    expect(reloaded.completedPhases).toContain(1);
    expect(reloaded.completedPhases).not.toContain(2);
    expect(reloaded.completedPhases).not.toContain(3);
  });

  it('resetFromPhase should clear parityResults and terminalExhaustion when resetting from phase <= 4', async () => {
    await manager.load('test-project');
    for (let p = 0; p <= 4; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }
    await manager.setParityResult('task-001', {
      status: 'completed',
      parity: 'partial',
      issues: [{ severity: 'major', description: 'mismatch', details: 'd', sourceLocation: 'a.py:1' }],
    });
    await manager.setTerminalExhaustion({
      reasonCode: 'task-retries-exhausted',
      taskId: 'task-001',
    });

    await manager.resetFromPhase(4, testNodeIdToPhase);

    const reset = manager.getState();
    expect(reset.parityResults).toBeUndefined();
    expect(manager.getParityResult('task-001')).toBeUndefined();
    expect(reset.terminalExhaustion).toBeUndefined();
  });

  it('resetFromPhase should reset executable state at every phase boundary from 0 through 8', async () => {
    for (let fromPhase = 0; fromPhase <= 8; fromPhase++) {
      const state = await manager.load('test-project', { fresh: true });
      const now = new Date().toISOString();
      state.phaseOutputs = Object.fromEntries(Array.from({ length: 9 }, (_, phase) => [phase, `/out/${phase}`]));
      state.completedTasks = ['task-001'];
      state.completedTaskDurationsMs = [123];
      state.failedTasks = [{ taskId: 'failed', attempts: 2, lastError: 'boom', recoveryAttempted: true }];
      state.blockedTasks = ['blocked'];
      state.phase0Fingerprint = 'fingerprint';
      state.metricsCount = 12;
      state.tokenUsage = { total: 100, byPhase: { 4: 100 }, byAgent: { agent: 100 } };
      state.cumulativeDurationMs = 500;
      state.__phase4FlowCheckpoint = {
        flowId: 'phase-4-per-task',
        status: 'completed',
        startedAt: now,
        updatedAt: now,
        completedExecutionIds: ['phase-4-per-task/task-001/migrate'],
        outputs: {},
        executionOutputs: {},
      };
      state.__flowCheckpoint = {
        flowId: MIGRATION_FLOW_ID,
        status: 'completed',
        startedAt: now,
        updatedAt: now,
        completedExecutionIds: [
          ...PHASE_BOUNDARY_NODE_IDS.map(id => `${MIGRATION_FLOW_ID}/${id}`),
          'aamf-migration/migration-planning/phase-3a',
          'aamf-migration/migration-planning/scaffold',
          'aamf-migration/final-parity-loop/0/final-parity-iteration',
          'aamf-migration/finalization/e2e/e2e-suite-writers',
          'aamf-migration/finalization/docs/documentation-writer',
          'aamf-migration/idiomatic-refactor-gate/then/idiomatic-refactor-pipeline',
        ],
        outputs: {
          'finalization/e2e/e2e-suite-writers': { stale: true },
          'migration-planning': { retained: true },
          [PHASE_CURSOR_OUTPUT_KEYS['5']]: { iteration: 2, fixIndex: 3 },
          [PHASE_CURSOR_OUTPUT_KEYS['6']]: { completedAgents: ['documentation-writer'], completedSuites: ['suite'] },
          [PHASE_CURSOR_OUTPUT_KEYS['7']]: { iteration: 2, issueIndex: 3 },
        },
        executionOutputs: {
          'aamf-migration/finalization/e2e/e2e-suite-writers': { stale: true },
        },
      };
      await manager.save(state);

      await manager.resetFromPhase(fromPhase, testNodeIdToPhase, { requirePrerequisites: false, maxPhase: 8 });
      const reset = manager.getState();

      expect(reset.currentPhase).toBe(fromPhase);
      expect(reset.completedPhases).toEqual(Array.from({ length: fromPhase }, (_, phase) => phase));
      expect(Object.keys(reset.phaseOutputs).map(Number).every(phase => phase < fromPhase)).toBe(true);
      expect(reset.metricsCount).toBe(0);
      expect(reset.tokenUsage).toEqual({ total: 0, byPhase: {}, byAgent: {} });
      expect(reset.cumulativeDurationMs).toBe(0);
      expect(reset.phase3aComplete).toBe(fromPhase > 3);
      expect(reset.scaffoldComplete).toBe(fromPhase > 3);
      if (fromPhase > 0) {
        const flowCheckpoint = reset.__flowCheckpoint!;
        if (fromPhase <= 6) {
          expect(flowCheckpoint.completedExecutionIds).not.toContain(
            'aamf-migration/finalization/e2e/e2e-suite-writers',
          );
          expect(flowCheckpoint.outputs).not.toHaveProperty('finalization/e2e/e2e-suite-writers');
        }
      }
      if (fromPhase <= 4) {
        expect(reset.completedTasks).toEqual([]);
        expect(reset.__phase4FlowCheckpoint).toBeUndefined();
        expect(reset.phaseCursors['4']).toBeUndefined();
      } else {
        expect(reset.completedTasks).toEqual(['task-001']);
        expect(reset.__phase4FlowCheckpoint).toBeDefined();
        expect(reset.phaseCursors['4']?.tasks['task-001']).toBeDefined();
      }
      if (fromPhase > 5) {
        expect(reset.phaseCursors['5']).toBeDefined();
      } else {
        expect(reset.phaseCursors['5']).toBeUndefined();
      }
      if (fromPhase > 6) {
        expect(reset.phaseCursors['6']).toBeDefined();
      } else {
        expect(reset.phaseCursors['6']).toBeUndefined();
      }
      if (fromPhase > 7) {
        expect(reset.phaseCursors['7']).toBeDefined();
      } else {
        expect(reset.phaseCursors['7']).toBeUndefined();
      }
      if (fromPhase === 0) {
        expect(reset.phase0Fingerprint).toBeUndefined();
        expect(reset.resumeCount).toBe(0);
      }
    }
  });

  it('resetFromPhase should reset flow checkpoint status and error', async () => {
    const state = await manager.load('test-project');
    state.__flowCheckpoint = {
      flowId: 'aamf-migration',
      status: 'failed',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/kb-index',
        'aamf-migration/task-graph-construction',
        'aamf-migration/budget-check-2',
        'aamf-migration/budget-check-3',
        'aamf-migration/iterative-migration',
        'aamf-migration/final-parity-loop',
      ],
      outputs: {},
      executionOutputs: {},
      error: 'Phase 5 terminal exhaustion',
    };
    await manager.save(state);

    await manager.resetFromPhase(4, testNodeIdToPhase);

    const reset = manager.getState();
    const fc = reset.__flowCheckpoint!;
    expect(fc.status).toBe('running');
    expect(fc.error).toBeUndefined();
    // Phase 4+ execution IDs removed, phases 0-3 kept
    expect(fc.completedExecutionIds).toEqual([
      'aamf-migration/kb-index',
      'aamf-migration/task-graph-construction',
      'aamf-migration/budget-check-2',
      'aamf-migration/budget-check-3',
    ]);
  });

  it('preserves only the KB fingerprint on a fresh start with reuseKb', async () => {
    const state = await manager.load('test-project');
    await manager.completePhase(0, '/out/kb.db');
    state.phase0Fingerprint = 'abc123';
    await manager.save(state);

    const manager2 = new CheckpointManager(tempDir, logger);
    const fresh = await manager2.load('test-project', { fresh: true, reuseKb: true });

    expect(fresh.completedPhases).toEqual([]);
    expect(fresh.currentPhase).toBe(0);
    expect(fresh.phase0Fingerprint).toBe('abc123');
  });

  it('fresh start without reuseKb should ignore prior state entirely', async () => {
    // Set up a prior run
    const state = await manager.load('test-project');
    for (let p = 0; p <= 2; p++) {
      await manager.completePhase(p, `/out/${p}`);
    }
    state.phase0Fingerprint = 'abc123';
    await manager.save(state);

    // Fresh start without reuseKb
    const manager2 = new CheckpointManager(tempDir, logger);
    const fresh = await manager2.load('test-project', { fresh: true });
    expect(fresh.completedPhases).toEqual([]);
    expect(fresh.currentPhase).toBe(0);
    expect(fresh.phase0Fingerprint).toBeUndefined();
  });

  it('falls back to the fresh backup rather than prior executable state', async () => {
    const state = await manager.load('test-project');
    await manager.completePhase(0, '/out/kb.db');
    state.phase0Fingerprint = 'old-fingerprint';
    await manager.save(state);

    const freshManager = new CheckpointManager(tempDir, logger);
    await freshManager.load('test-project', { fresh: true });
    await writeFile(join(tempDir, 'state', 'checkpoint.json'), '{corrupt');

    const fallbackManager = new CheckpointManager(tempDir, logger);
    const fallback = await fallbackManager.load('test-project');

    expect(fallback.completedPhases).toEqual([]);
    expect(fallback.currentPhase).toBe(0);
    expect(fallback.phase0Fingerprint).toBeUndefined();
  });

  // ─── resume preparation (prepareForResume) ────────────────────────

  it('should clear terminalExhaustion on resume', async () => {
    await manager.load('test-project');
    await manager.setTerminalExhaustion({
      reasonCode: 'parity-non-minor-exhausted',
      taskId: 'task-133-0',
      check: 'parity-verifier',
      summary: 'Parity still has non-minor issues after 7 attempt(s)',
    });
    const state = manager.getState();
    expect(state.terminalExhaustion).toBeDefined();

    // Resume: reload without fresh flag
    const manager2 = new CheckpointManager(tempDir, logger);
    const resumed = await manager2.load('test-project');
    expect(resumed.terminalExhaustion).toBeUndefined();
  });

  it('should reset failedTasks on resume so tasks get fresh retry budgets', async () => {
    await manager.load('test-project');
    await manager.failTask('task-197-0', 'Exit code: null', 3, false);
    await manager.failTask('task-133-0', 'parity exhaustion', 7, true);
    expect(manager.getState().failedTasks).toHaveLength(2);

    const manager2 = new CheckpointManager(tempDir, logger);
    const resumed = await manager2.load('test-project');
    expect(resumed.failedTasks).toEqual([]);
  });

  it('should reset flow checkpoint status from failed to running on resume', async () => {
    const { writeJson } = await import('../../src/util/fs.js');
    const checkpoint = {
      projectName: 'test-flow-resume',
      version: 1,
      currentPhase: 4,
      currentTask: null,
      completedPhases: [0, 1, 2, 3],
      completedTasks: ['task-ok-0'],
      failedTasks: [{ taskId: 'task-bad-0', attempts: 7, lastError: 'parity exhausted', recoveryAttempted: true }],
      blockedTasks: ['task-blocked-0'],
      phaseOutputs: {},
      tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
      startedAt: new Date().toISOString(),
      lastCheckpoint: new Date().toISOString(),
      resumeCount: 0,
      cumulativeDurationMs: 0,
      completedTaskDurationsMs: [],
      metricsCount: 0,
      phaseCursors: {
        '4': {
          tasks: {
            'task-ok-0': {
              completedSubsteps: ['migrate', 'commit', 'parity', 'parity-gate', 'minor-repass', 'complete'],
              executionIds: {
                migrate: 'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/migrate',
                commit: 'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/commit',
                parity: 'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/parity',
                'parity-gate': 'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/parity-gate',
                'minor-repass': 'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/minor-repass',
              },
            },
            'task-bad-0': {
              completedSubsteps: ['migrate', 'commit', 'parity'],
              executionIds: {
                migrate: 'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-bad-0/task-bad-0/migrate',
                commit: 'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-bad-0/task-bad-0/commit',
                parity: 'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-bad-0/task-bad-0/parity',
              },
            },
            'task-blocked-0': {
              completedSubsteps: ['migrate'],
              executionIds: {
                migrate: 'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-blocked-0/task-blocked-0/migrate',
              },
            },
          },
        },
      },
      __flowCheckpoint: {
        flowId: 'aamf-migration',
        status: 'failed',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedExecutionIds: ['aamf-migration/kb-index', 'aamf-migration/task-graph-construction'],
        outputs: {},
        executionOutputs: {},
        error: 'Phase 4 terminal exhaustion',
      },
      __phase4FlowCheckpoint: {
        flowId: 'phase-4-sync-epoch',
        status: 'failed',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedExecutionIds: [
          'phase-4-sync-epoch/epoch-0-start',
          // Completed task — all substeps present
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/migrate',
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/commit',
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/parity',
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/parity-gate',
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/minor-repass',
          // Failed task — only migrate/commit completed before parity-gate blew up
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-bad-0/task-bad-0/migrate',
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-bad-0/task-bad-0/commit',
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-bad-0/task-bad-0/parity',
          // Blocked task
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-blocked-0/task-blocked-0/migrate',
        ],
        outputs: {
          'task-ok-0/migrate': { durationMs: 100 },
          'task-bad-0/migrate': { durationMs: 200 },
        },
        executionOutputs: {
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/migrate': { durationMs: 100 },
          'phase-4-sync-epoch/epoch-0-tasks-batch-0/task-bad-0/task-bad-0/migrate': { durationMs: 200 },
        },
        error: 'terminal exhaustion',
      },
    };
    await ensureDir(join(tempDir, 'state'));
    await writeJson(join(tempDir, 'state', 'checkpoint.json'), checkpoint);

    const manager3 = new CheckpointManager(tempDir, logger);
    const resumed = await manager3.load('test-flow-resume');

    // Status should be reset to 'running', errors cleared
    const fc = resumed.__flowCheckpoint!;
    expect(fc.status).toBe('running');
    expect(fc.error).toBeUndefined();

    const p4fc = resumed.__phase4FlowCheckpoint!;
    expect(p4fc.status).toBe('running');
    expect(p4fc.error).toBeUndefined();

    // Top-level completedExecutionIds preserved
    expect(fc.completedExecutionIds).toEqual(['aamf-migration/kb-index', 'aamf-migration/task-graph-construction']);

    // Phase 4: only completed task substeps + non-task entries kept
    const p4Ids = p4fc.completedExecutionIds;
    expect(p4Ids).toContain('phase-4-sync-epoch/epoch-0-start');
    expect(p4Ids).toContain('phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/migrate');
    expect(p4Ids).toContain('phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/parity-gate');
    // Failed/blocked task entries removed
    expect(p4Ids).not.toContain('phase-4-sync-epoch/epoch-0-tasks-batch-0/task-bad-0/task-bad-0/migrate');
    expect(p4Ids).not.toContain('phase-4-sync-epoch/epoch-0-tasks-batch-0/task-blocked-0/task-blocked-0/migrate');

    // executionOutputs for non-completed tasks also cleaned
    const p4execOutputs = p4fc.executionOutputs;
    expect(p4execOutputs).toHaveProperty('phase-4-sync-epoch/epoch-0-tasks-batch-0/task-ok-0/task-ok-0/migrate');
    expect(p4execOutputs).not.toHaveProperty('phase-4-sync-epoch/epoch-0-tasks-batch-0/task-bad-0/task-bad-0/migrate');

    // failedTasks and blockedTasks cleared
    expect(resumed.failedTasks).toEqual([]);
    expect(resumed.blockedTasks).toEqual([]);
  });

  it('should not alter flow checkpoint when status is not failed', async () => {
    const { writeJson } = await import('../../src/util/fs.js');
    const now = new Date().toISOString();
    const checkpoint = {
      projectName: 'test-running-resume',
      version: 1,
      currentTask: null,
      completedTasks: [],
      failedTasks: [],
      blockedTasks: [],
      phaseOutputs: {},
      tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
      startedAt: now,
      lastCheckpoint: now,
      resumeCount: 0,
      cumulativeDurationMs: 0,
      completedTaskDurationsMs: [],
      metricsCount: 0,
      __flowCheckpoint: {
        flowId: 'aamf-migration',
        status: 'completed',
        startedAt: now,
        updatedAt: now,
        completedExecutionIds: ['aamf-migration/kb-index'],
        outputs: {},
        executionOutputs: {},
      },
    };
    await ensureDir(join(tempDir, 'state'));
    await writeJson(join(tempDir, 'state', 'checkpoint.json'), checkpoint);

    const manager3 = new CheckpointManager(tempDir, logger);
    const resumed = await manager3.load('test-running-resume');
    expect(resumed.__flowCheckpoint?.status).toBe('completed');
  });

  // ─── Single source of truth (Cadre snapshot derivation) ───────────

  describe('single source of truth in Cadre snapshots', () => {
    it('omits duplicated parallel execution fields from persisted checkpoint.json', async () => {
      await manager.load('test-project');
      await manager.completePhase(0, '/out/0');
      await manager.completePhase(1, '/out/1');
      await manager.completePhase3a();
      await manager.completeScaffold();
      await manager.markPhase4Substep('task-001', 'migrate', 'phase-4-per-task/task-001/migrate');
      await manager.setPhaseCursor('5', { iteration: 1, fixIndex: 2, lastSuccessfulStep: 'fix-applied' });
      await manager.setPhaseCursor('6', { completedAgents: ['e2e-test-crafter'], completedSuites: ['suite-1'] });
      await manager.setPhaseCursor('7', { iteration: 1, issueIndex: 3, completedTaskIds: ['idiomatic-1'] });

      const rawDisk = await readJson<Record<string, unknown>>(join(tempDir, 'state', 'checkpoint.json'));
      expect(rawDisk).not.toHaveProperty('completedPhases');
      expect(rawDisk).not.toHaveProperty('currentPhase');
      expect(rawDisk).not.toHaveProperty('phase3aComplete');
      expect(rawDisk).not.toHaveProperty('scaffoldComplete');
      expect(rawDisk).not.toHaveProperty('phaseCursors');
      expect(rawDisk).not.toHaveProperty('completedPhase2Groups');
      expect(rawDisk.__flowCheckpoint).toBeDefined();
      expect(rawDisk.__phase4FlowCheckpoint).toBeDefined();
    });

    it('faithfully derives completedPhases, phase3aComplete, scaffoldComplete, and phaseCursors across save/reload cycles', async () => {
      await manager.load('test-project');
      await manager.completePhase(0, '/out/0');
      await manager.completePhase(1, '/out/1');
      await manager.completePhase(2, '/out/2');
      await manager.completePhase3a();
      expect(manager.isPhase3aComplete()).toBe(true);
      expect(manager.isScaffoldComplete()).toBe(false);

      await manager.completeScaffold();
      await manager.completePhase(3, '/out/3');
      manager.registerPhase4TaskScope('task-1', 'phase-4-per-task/task-1/');
      await manager.markPhase4Substep('task-1', 'migrate', 'phase-4-per-task/task-1/migrate');
      await manager.completeTask('task-1', 250, 'phase-4-per-task/task-1/complete');
      await manager.setPhaseCursor('5', { iteration: 1, fixIndex: 2, lastSuccessfulStep: 'fix-applied' });
      await manager.setPhaseCursor('6', { completedAgents: ['e2e-test-crafter'], completedSuites: ['suite-1'] });
      await manager.setPhaseCursor('7', { iteration: 2, issueIndex: 1, completedTaskIds: ['id-1'] });

      // Reload into a brand-new manager from disk
      const manager2 = new CheckpointManager(tempDir, logger);
      const reloaded = await manager2.load('test-project');

      expect(reloaded.completedPhases).toEqual([0, 1, 2, 3]);
      expect(manager2.getCompletedPhases()).toEqual([0, 1, 2, 3]);
      expect(reloaded.currentPhase).toBe(4);
      expect(manager2.getCurrentPhase()).toBe(4);
      expect(reloaded.phase3aComplete).toBe(true);
      expect(manager2.isPhase3aComplete()).toBe(true);
      expect(reloaded.scaffoldComplete).toBe(true);
      expect(manager2.isScaffoldComplete()).toBe(true);
      expect(reloaded.phaseCursors['4']?.tasks['task-1']?.completedSubsteps).toEqual(['migrate', 'complete']);
      expect(reloaded.phaseCursors['4']?.tasks['task-1']?.scopeExecutionPrefix).toBe('phase-4-per-task/task-1/');
      expect(reloaded.phaseCursors['5']).toEqual({ iteration: 1, fixIndex: 2, lastSuccessfulStep: 'fix-applied' });
      expect(reloaded.phaseCursors['6']).toEqual({ completedAgents: ['e2e-test-crafter'], completedSuites: ['suite-1'] });
      expect(reloaded.phaseCursors['7']).toEqual({ iteration: 2, issueIndex: 1, completedTaskIds: ['id-1'] });

      // Pure derivation helpers agree with manager state
      expect(deriveCompletedPhases(reloaded.__flowCheckpoint)).toEqual([0, 1, 2, 3]);
      expect(deriveCurrentPhase(reloaded.__flowCheckpoint)).toBe(4);
      expect(derivePhase3aComplete(reloaded.__flowCheckpoint)).toBe(true);
      expect(deriveScaffoldComplete(reloaded.__flowCheckpoint)).toBe(true);
      expect(derivePhaseCursors(reloaded.__flowCheckpoint, reloaded.__phase4FlowCheckpoint))
        .toEqual(reloaded.phaseCursors);
    });

    it('ignores stale parallel fields on disk and derives solely from Cadre snapshots', async () => {
      const { writeJson } = await import('../../src/util/fs.js');
      const now = new Date().toISOString();
      // Simulate a drifted file where legacy top-level fields contradict __flowCheckpoint
      await ensureDir(join(tempDir, 'state'));
      await writeJson(join(tempDir, 'state', 'checkpoint.json'), {
        projectName: 'drifted-project',
        version: 1,
        currentPhase: 7,
        completedPhases: [0, 1, 2, 3, 4, 5, 6],
        phase3aComplete: true,
        scaffoldComplete: true,
        phaseCursors: {
          '5': { iteration: 9, fixIndex: 9 },
        },
        currentTask: null,
        completedTasks: [],
        failedTasks: [],
        blockedTasks: [],
        phaseOutputs: {},
        tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
        startedAt: now,
        lastCheckpoint: now,
        resumeCount: 0,
        cumulativeDurationMs: 0,
        completedTaskDurationsMs: [],
        metricsCount: 0,
        __flowCheckpoint: {
          flowId: MIGRATION_FLOW_ID,
          status: 'running',
          startedAt: now,
          updatedAt: now,
          completedExecutionIds: [
            `${MIGRATION_FLOW_ID}/kb-index`,
            `${MIGRATION_FLOW_ID}/task-graph-construction`,
          ],
          outputs: {},
          executionOutputs: {},
        },
      });

      const reloaded = await manager.load('drifted-project');
      expect(reloaded.completedPhases).toEqual([0, 1]);
      expect(reloaded.currentPhase).toBe(2);
      expect(reloaded.phase3aComplete).toBe(false);
      expect(reloaded.scaffoldComplete).toBe(false);
      expect(reloaded.phaseCursors).toEqual({});

      // Re-saving strips the stale parallel fields from disk permanently
      const cleanedDisk = await readJson<Record<string, unknown>>(join(tempDir, 'state', 'checkpoint.json'));
      expect(cleanedDisk).not.toHaveProperty('completedPhases');
      expect(cleanedDisk).not.toHaveProperty('phase3aComplete');
      expect(cleanedDisk).not.toHaveProperty('phaseCursors');
    });

    it('keeps all derived state in sync across rollback/reset and subsequent resume at every phase', async () => {
      await manager.load('test-project');
      for (let p = 0; p <= 7; p++) {
        await manager.completePhase(p, `/out/${p}`);
      }
      await manager.completePhase3a();
      await manager.completeScaffold();
      await manager.completeTask('task-001', 100, 'phase-4-per-task/task-001/complete');
      await manager.setPhaseCursor('5', { iteration: 2, fixIndex: 1 });
      await manager.setPhaseCursor('6', { completedAgents: ['e2e-test-crafter'], completedSuites: ['s1'] });
      await manager.setPhaseCursor('7', { iteration: 1, issueIndex: 2, completedTaskIds: ['id-1'] });

      // Roll back to Phase 3 — Phase 3a/scaffold and Phases 4-7 must all clear immediately
      await manager.resetFromPhase(3, testNodeIdToPhase);
      expect(manager.getCompletedPhases()).toEqual([0, 1, 2]);
      expect(manager.getCurrentPhase()).toBe(3);
      expect(manager.isPhase3aComplete()).toBe(false);
      expect(manager.isScaffoldComplete()).toBe(false);
      expect(manager.getState().phaseCursors).toEqual({});

      // Reloading for resume sees the exact same rolled-back state
      const resumedManager = new CheckpointManager(tempDir, logger);
      const resumed = await resumedManager.load('test-project');
      expect(resumed.completedPhases).toEqual([0, 1, 2]);
      expect(resumed.currentPhase).toBe(3);
      expect(resumed.phase3aComplete).toBe(false);
      expect(resumed.scaffoldComplete).toBe(false);
      expect(resumed.phaseCursors).toEqual({});
      expect(resumedManager.getResumePoint()).toEqual({ phase: 3, taskId: null });
    });

    it('preserves Phase 3a progress across partial crash/resume while clearing it on Phase 3 rollback', async () => {
      await manager.load('test-project');
      await manager.completePhase(0, '/out/0');
      await manager.completePhase(1, '/out/1');
      await manager.completePhase(2, '/out/2');
      await manager.completePhase3a();

      // Simulate crash after 3a, before scaffold completes — resume sees 3a complete, scaffold incomplete
      const resumedManager = new CheckpointManager(tempDir, logger);
      const resumed = await resumedManager.load('test-project');
      expect(resumed.completedPhases).toEqual([0, 1, 2]);
      expect(resumed.phase3aComplete).toBe(true);
      expect(resumed.scaffoldComplete).toBe(false);

      // Now simulate scaffold failure + Phase 3 rollback — both 3a and scaffold clear immediately
      await resumedManager.invalidateExecutionFromPhase(3, testNodeIdToPhase);
      expect(resumedManager.isPhase3aComplete()).toBe(false);
      expect(resumedManager.isScaffoldComplete()).toBe(false);
      expect(resumedManager.getCompletedPhases()).toEqual([0, 1, 2]);
    });
  });

  describe('concurrent save serialization', () => {
    it('serializes 20 concurrent markPhase4Substep and save calls without losing substeps or corrupting JSON', async () => {
      await manager.load('test-project');

      await Promise.all(
        Array.from({ length: 20 }, (_, i) => {
          const taskId = `task-${String(i + 1).padStart(3, '0')}`;
          return manager.markPhase4Substep(taskId, 'migrate', `phase-4-per-task/${taskId}/migrate`);
        }),
      );

      // Verify on-disk JSON is valid and contains all 20 substeps
      const raw = await readJson<Record<string, unknown>>(join(tempDir, 'state', 'checkpoint.json'));
      const p4 = raw.__phase4FlowCheckpoint as { completedExecutionIds: string[] };
      expect(p4.completedExecutionIds).toHaveLength(20);
      for (let i = 1; i <= 20; i++) {
        const taskId = `task-${String(i).padStart(3, '0')}`;
        expect(p4.completedExecutionIds).toContain(`phase-4-per-task/${taskId}/migrate`);
        expect(manager.getPhase4TaskState(taskId).completedSubsteps).toContain('migrate');
      }

      // Backup file should also be valid JSON
      const backupRaw = await readJson<Record<string, unknown>>(join(tempDir, 'state', 'checkpoint.backup.json'));
      expect(backupRaw.projectName).toBe('test-project');
    });

    it('does not poison subsequent saves after a failed save', async () => {
      await manager.load('test-project');
      const checkpointPath = join(tempDir, 'state', 'checkpoint.json');

      // Cause a save failure by replacing checkpoint.json with a directory (rename over non-empty dir fails)
      await rm(checkpointPath, { force: true });
      await ensureDir(join(checkpointPath, 'blocker'));
      await expect(manager.setCurrentTask('task-fail')).rejects.toThrow();

      // Restore normal path and verify subsequent save succeeds
      await rm(checkpointPath, { recursive: true, force: true });
      await manager.setCurrentTask('task-recovered');
      const reloaded = await new CheckpointManager(tempDir, logger).load('test-project');
      expect(reloaded.currentTask).toBe('task-recovered');
    });
  });

  describe('structured parityResults persistence', () => {
    it('persists structured parity results across reload and prunes them on task completion', async () => {
      await manager.load('test-project');
      const result1 = {
        status: 'completed' as const,
        parity: 'partial' as const,
        issues: [{
          severity: 'minor' as const,
          description: 'minor naming difference',
          details: 'camelCase vs snake_case',
          sourceLocation: 'src/a.py:10',
          targetLocation: 'src/a.ts:12',
        }],
      };
      const result2 = {
        status: 'completed' as const,
        parity: 'pass' as const,
        issues: [],
      };

      await manager.setParityResult('task-001', result1);
      await manager.setParityResult('task-002', result2);

      // Reload into a fresh manager — parity results must survive without any log files
      const reloadedManager = new CheckpointManager(tempDir, logger);
      await reloadedManager.load('test-project');
      expect(reloadedManager.getParityResult('task-001')).toEqual(result1);
      expect(reloadedManager.getParityResult('task-002')).toEqual(result2);

      // Completing task-001 prunes only task-001
      await reloadedManager.completeTask('task-001');
      expect(reloadedManager.getParityResult('task-001')).toBeUndefined();
      expect(reloadedManager.getParityResult('task-002')).toEqual(result2);

      // Completing task-002 prunes the last entry and omits empty parityResults on disk
      await reloadedManager.completeTask('task-002');
      expect(reloadedManager.getParityResult('task-002')).toBeUndefined();
      const rawDisk = await readJson<Record<string, unknown>>(join(tempDir, 'state', 'checkpoint.json'));
      expect(rawDisk).not.toHaveProperty('parityResults');
    });

    it('clears parityResults for invalidated Phase 4 tasks', async () => {
      await manager.load('test-project');
      await manager.setParityResult('task-001', { status: 'completed', parity: 'pass', issues: [] });
      await manager.setParityResult('task-002', { status: 'completed', parity: 'pass', issues: [] });

      await manager.invalidatePhase4Tasks(['task-001'], testNodeIdToPhase);
      expect(manager.getParityResult('task-001')).toBeUndefined();
      expect(manager.getParityResult('task-002')).toEqual({ status: 'completed', parity: 'pass', issues: [] });
    });
  });
});
