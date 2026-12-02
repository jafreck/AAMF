/**
 * Tests for flow checkpoint adapter and index re-exports.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { AamfFlowCheckpointAdapter, Phase4CheckpointAdapter } from '../../src/flow/checkpoint-adapter.js';
import { CheckpointManager } from '../../src/core/checkpoint.js';
import { Logger } from '../../src/logging/logger.js';
import {
  MigrationError,
  TerminalExhaustionError,
  classifyError,
  migrationFlow,
  buildFlowUpToPhase,
  nodeIdToPhase,
  PHASE_BOUNDARY_NODE_IDS,
} from '../../src/flow/index.js';

let tempDir: string;

afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

describe('AamfFlowCheckpointAdapter', () => {
  it('should return null when no checkpoint data exists', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new AamfFlowCheckpointAdapter(cm);

    const result = await adapter.load('aamf-migration');
    expect(result).toBeNull();
  });

  it('should round-trip save and load a flow checkpoint snapshot', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new AamfFlowCheckpointAdapter(cm);

    const snapshot = {
      flowId: 'aamf-migration',
      status: 'completed',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['kb-index', 'task-graph-construction'],
      outputs: { 'kb-index': { phase: 0 } },
      executionOutputs: {},
    };
    await adapter.save(snapshot as any);

    const loaded = await adapter.load('aamf-migration');
    expect(loaded).toBeDefined();
    expect(loaded!.flowId).toBe('aamf-migration');
    expect(loaded!.completedExecutionIds).toEqual(['kb-index', 'task-graph-construction']);
  });

  it('should sync completedPhases from flow execution IDs on save', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new AamfFlowCheckpointAdapter(cm);

    // Save a snapshot where phases 0-2 boundary nodes are completed
    const snapshot = {
      flowId: 'aamf-migration',
      status: 'running' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/kb-index',              // phase 0 boundary
        'aamf-migration/task-graph-construction', // phase 1 boundary
        'aamf-migration/kb-construction',        // phase 2 (not boundary)
        'aamf-migration/budget-check-2',         // phase 2 boundary
      ],
      outputs: {},
      executionOutputs: {},
    };
    await adapter.save(snapshot as any);

    const state = cm.getState();
    expect(state.completedPhases).toEqual([0, 1, 2]);
    expect(state.currentPhase).toBe(3);
  });

  it('should not mark a phase complete if its boundary node is missing', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new AamfFlowCheckpointAdapter(cm);

    // Phase 2 has kb-construction done but NOT budget-check-2 (boundary)
    const snapshot = {
      flowId: 'aamf-migration',
      status: 'running' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/kb-index',
        'aamf-migration/task-graph-construction',
        'aamf-migration/kb-construction',
        // budget-check-2 NOT completed yet
      ],
      outputs: {},
      executionOutputs: {},
    };
    await adapter.save(snapshot as any);

    const state = cm.getState();
    // Phase 2 should NOT be in completedPhases since its boundary node is missing
    expect(state.completedPhases).toEqual([0, 1]);
    expect(state.currentPhase).toBe(2);
  });

  it('should accumulate completedPhases across multiple saves', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new AamfFlowCheckpointAdapter(cm);

    // First save: phase 0 complete
    await adapter.save({
      flowId: 'aamf-migration',
      status: 'running' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['aamf-migration/kb-index'],
      outputs: {},
      executionOutputs: {},
    } as any);
    expect(cm.getState().completedPhases).toEqual([0]);

    // Second save: phases 0-1 complete
    await adapter.save({
      flowId: 'aamf-migration',
      status: 'running' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['aamf-migration/kb-index', 'aamf-migration/task-graph-construction'],
      outputs: {},
      executionOutputs: {},
    } as any);
    expect(cm.getState().completedPhases).toEqual([0, 1]);
  });

  it('returns null on mismatched flowId and filters invalidated phases on load and save', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new AamfFlowCheckpointAdapter(cm);

    await adapter.save({
      flowId: 'aamf-migration',
      status: 'running' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/kb-index',
        'aamf-migration/task-graph-construction',
        'aamf-migration/kb-construction',
      ],
      outputs: {},
      executionOutputs: {},
    } as any);

    expect(await adapter.load('different-flow')).toBeNull();

    const state = cm.getState();
    state.invalidatedFromPhase = 2;
    await cm.save(state);

    const filtered = await adapter.load('aamf-migration');
    expect(filtered?.completedExecutionIds).toEqual([
      'aamf-migration/kb-index',
      'aamf-migration/task-graph-construction',
    ]);
    expect(cm.getState().invalidatedFromPhase).toBeUndefined();

    // Save with invalidatedFromPhase active filters before persisting
    cm.getState().invalidatedFromPhase = 1;
    await adapter.save({
      flowId: 'aamf-migration',
      status: 'running' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/kb-index',
        'aamf-migration/task-graph-construction',
      ],
      outputs: {},
      executionOutputs: {},
    } as any);
    const saved = cm.getState().__flowCheckpoint as { completedExecutionIds: string[] };
    expect(saved.completedExecutionIds).toEqual(['aamf-migration/kb-index']);
  });

  it('preserves Phase 5-7 cursors and Phase 3 substeps across Cadre saves and strips cursors on load', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new AamfFlowCheckpointAdapter(cm);

    await cm.completePhase3a();
    await cm.setPhaseCursor('5', { iteration: 1, fixIndex: 2, lastSuccessfulStep: 'fix-applied' });
    await cm.setPhaseCursor('6', { completedAgents: ['e2e-test-crafter'], completedSuites: ['suite-1'] });

    // Cadre saves a snapshot that only knows about Cadre node completions/outputs
    await adapter.save({
      flowId: 'aamf-migration',
      status: 'running' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['aamf-migration/kb-index', 'aamf-migration/task-graph-construction'],
      outputs: { 'kb-index': { phase: 0 } },
      executionOutputs: {},
    } as any);

    // Derived views retain both Cadre progress and internal cursors/substeps
    expect(cm.getCompletedPhases()).toEqual([0, 1]);
    expect(cm.isPhase3aComplete()).toBe(true);
    expect(cm.isScaffoldComplete()).toBe(false);
    expect(cm.getPhaseCursor('5')).toMatchObject({ iteration: 1, fixIndex: 2, lastSuccessfulStep: 'fix-applied' });
    expect(cm.getPhaseCursor('6')).toMatchObject({ completedAgents: ['e2e-test-crafter'], completedSuites: ['suite-1'] });

    // Loaded Cadre snapshot keeps real step outputs while stripping internal cursor keys
    const loaded = await adapter.load('aamf-migration');
    expect(loaded?.outputs).toEqual({ 'kb-index': { phase: 0 } });
  });

  it('clears invalidated phases, Phase 3 substeps, and cursors on save after rollback', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new AamfFlowCheckpointAdapter(cm);

    await cm.completePhase3a();
    await cm.setPhaseCursor('5', { iteration: 2, fixIndex: 1 });
    await cm.invalidateExecutionFromPhase(3, nodeIdToPhase);

    // A trailing Cadre save on failure must still respect invalidatedFromPhase
    await adapter.save({
      flowId: 'aamf-migration',
      status: 'failed' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/kb-index',
        'aamf-migration/task-graph-construction',
        'aamf-migration/budget-check-2',
        'aamf-migration/migration-planning',
        'aamf-migration/budget-check-3',
      ],
      outputs: { 'migration-planning': { phase: 3 } },
      executionOutputs: {},
      error: 'Phase 3 failed',
    } as any);

    expect(cm.getCompletedPhases()).toEqual([0, 1, 2]);
    expect(cm.getCurrentPhase()).toBe(3);
    expect(cm.isPhase3aComplete()).toBe(false);
    expect(cm.isScaffoldComplete()).toBe(false);
    expect(cm.getState().phaseCursors).toEqual({});
  });
});

describe('Phase4CheckpointAdapter', () => {
  it('handles missing, mismatched, round-trip, and invalidated Phase 4 snapshots', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-p4-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new Phase4CheckpointAdapter(cm);

    expect(await adapter.load('phase-4-per-task')).toBeNull();

    await adapter.save({
      flowId: 'phase-4-per-task',
      status: 'completed' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['phase-4-per-task/task-1'],
      outputs: { 'task-1': { ok: true } },
      executionOutputs: {},
    } as any);

    expect(await adapter.load('other-flow')).toBeNull();
    const loaded = await adapter.load('phase-4-per-task');
    expect(loaded?.completedExecutionIds).toEqual(['phase-4-per-task/task-1']);

    // Invalidation at phase <= 4 resets the persisted Phase 4 snapshot
    cm.getState().invalidatedFromPhase = 4;
    await adapter.save({
      flowId: 'phase-4-per-task',
      status: 'failed' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['phase-4-per-task/task-1'],
      outputs: { 'task-1': { ok: true } },
      executionOutputs: { 'task-1': { ok: true } },
      error: 'boom',
    } as any);

    const reset = await adapter.load('phase-4-per-task');
    expect(reset?.completedExecutionIds).toEqual([]);
    expect(reset?.status).toBe('running');
    expect(reset?.error).toBeUndefined();
  });

  it('preserves Phase 4 task metadata across Cadre saves, strips it on load, and clears on invalidation', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aamf-ckpt-'));
    await mkdir(tempDir, { recursive: true });
    const logger = new Logger({ logDir: join(tempDir, 'logs'), level: 'error', console: false });
    const cm = new CheckpointManager(tempDir, logger);
    await cm.load('test');
    const adapter = new Phase4CheckpointAdapter(cm);

    cm.registerPhase4TaskScope('task-1', 'phase-4-per-task/task-1/');
    await cm.markPhase4Substep('task-1', 'migrate', 'phase-4-per-task/task-1/migrate');

    await adapter.save({
      flowId: 'phase-4-per-task',
      status: 'running' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['phase-4-per-task/task-1/migrate'],
      outputs: { 'task-1/migrate': { ok: true } },
      executionOutputs: {},
    } as any);

    expect(cm.getPhase4TaskState('task-1')).toMatchObject({
      completedSubsteps: ['migrate'],
      lastSuccessfulStep: 'migrate',
      scopeExecutionPrefix: 'phase-4-per-task/task-1/',
    });

    const loaded = await adapter.load('phase-4-per-task');
    expect(loaded?.outputs).toEqual({ 'task-1/migrate': { ok: true } });

    // Invalidate from Phase 4 and ensure trailing save clears Phase 4 state completely
    await cm.invalidateExecutionFromPhase(4, nodeIdToPhase);
    await adapter.save({
      flowId: 'phase-4-per-task',
      status: 'failed' as const,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: ['phase-4-per-task/task-1/migrate'],
      outputs: { 'task-1/migrate': { ok: true } },
      executionOutputs: {},
      error: 'rolled back',
    } as any);

    expect(cm.getPhaseCursor('4')).toEqual({ tasks: {} });
    expect(cm.getState().phaseCursors['4']).toBeUndefined();
  });
});

describe('flow/index re-exports', () => {
  it('should export MigrationError', () => {
    expect(MigrationError).toBeDefined();
    const err = new MigrationError(2, 'KB', { phase: 2, name: 'KB', success: false, duration: 0 });
    expect(err).toBeInstanceOf(Error);
  });

  it('should export TerminalExhaustionError', () => {
    expect(TerminalExhaustionError).toBeDefined();
  });

  it('should export classifyError', () => {
    expect(classifyError).toBeDefined();
    expect(classifyError('out of memory')).toBe('oom');
  });

  it('should export migrationFlow', () => {
    expect(migrationFlow).toBeDefined();
    expect(migrationFlow.id).toBe('aamf-migration');
  });

  it('should export buildFlowUpToPhase', () => {
    expect(buildFlowUpToPhase).toBeDefined();
    const flow = buildFlowUpToPhase(9);
    expect(flow).not.toBe(migrationFlow);
    expect(flow.nodes.map(node => node.id)).toEqual(migrationFlow.nodes.map(node => node.id));
  });

  it('should export nodeIdToPhase', () => {
    expect(nodeIdToPhase).toBeDefined();
    expect(nodeIdToPhase('kb-index')).toBe(0);
  });

  it('should export PHASE_BOUNDARY_NODE_IDS', () => {
    expect(PHASE_BOUNDARY_NODE_IDS).toBeDefined();
    expect(PHASE_BOUNDARY_NODE_IDS[0]).toBe('kb-index');
    expect(PHASE_BOUNDARY_NODE_IDS).toHaveLength(9);
  });
});
