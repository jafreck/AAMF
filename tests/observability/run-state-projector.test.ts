import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProgressReporter,
  clearAgentMetaCache,
  createWaitingSnapshot,
  loadEntityInspection,
  loadHistoryPayload,
  loadTimelinePayload,
  projectRunState,
  projectRunStateWithAvailability,
  UnreadableLedgerError,
} from '../../src/observability/index.js';
import type { FrozenPlan, UnitCertificate } from '../../src/spec/contracts.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger, RunLock, UnsupportedLedgerSchemaError } from '../../src/workspace/index.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'observability-tests', 'run-state-projector');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearAgentMetaCache();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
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

function makeCert(unitId: string, generation = 0, status: 'certified' | 'provisional' = 'certified'): UnitCertificate {
  return {
    unitId,
    generation,
    planHash: 'p'.repeat(64),
    treeOid: 'b'.repeat(40),
    commitOid: 'a'.repeat(40),
    status,
    unitVersion: 1,
    dependencyVersions: {},
    evidenceClass: 'unit-tests-only',
    prerequisiteContracts: {},
    checks: [],
    certifiedAt: '2026-12-14T09:00:00.000Z',
  };
}

describe('observability/run-state-projector', () => {
  it('projects mixed-model receipts and distinguishes pending dispatches across a resumed lock', async () => {
    const dir = await makeTempDir('metering');
    const shared = {
      generation: 0, stage: 3, role: 'implementer' as const, model: 'auto', attempt: 1,
      inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0,
      transportRetries: 0, status: 'failed' as const, unitId: 'core',
    };
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({ runId: 'metered', generation: 0, status: 'running', planHash: 'p'.repeat(64), activeCommit: 'a'.repeat(40) });
      ledger.upsertUnit(0, { unitId: 'core', targetPath: 'core', status: 'in-progress' });
      ledger.recordInvocation({
        ...shared, id: 'mixed', status: 'ok', requestedModel: 'auto', model: 'mixed',
        usageStatus: 'partial', inputTokens: 120, cachedTokens: 60, cacheWriteTokens: 15,
        outputTokens: 20, costUsd: 0.3, durationMs: 1000, createdAt: '2026-01-01T10:00:00Z',
        usageByModel: {
          alpha: { input: 100, cachedInput: 60, cacheWriteInput: 5, output: 10, costUsd: 0.2 },
          beta: { input: 20, cacheWriteInput: 10, output: 10, costUsd: 0.1 },
        },
      });
      ledger.beginInvocation({ ...shared, id: 'interrupted', createdAt: '2026-01-01T11:00:00Z' });
      ledger.beginInvocation({ ...shared, id: 'in-flight', createdAt: '2026-01-02T11:00:00Z' });
    } finally {
      ledger.close();
    }
    await writeJson(join(dir, 'run.lock'), { pid: process.pid, acquiredAt: '2026-01-02T10:00:00Z' });
    const snapshot = await projectRunState(dir);
    expect(snapshot).toMatchObject({
      invocations: 3, costBasis: 'estimated', costUsd: 0.3, cacheWriteTokens: 15,
      usageCoverage: { complete: 0, unknown: 0, partial: 1, unavailable: 2 },
      activeAgents: [{ id: 'in-flight' }],
    });
    const timeline = await loadTimelinePayload(dir);
    expect(timeline.breakdownByModel).toEqual([
      expect.objectContaining({ key: 'alpha', inputTokens: 100, cacheWriteTokens: 5, costUsd: 0.2, durationMs: 0 }),
      expect.objectContaining({ key: 'beta', inputTokens: 20, cacheWriteTokens: 10, costUsd: 0.1, durationMs: 0 }),
      expect.objectContaining({ key: 'auto', invocations: 2, costUsd: 0 }),
    ]);
    expect(timeline.sessions).toEqual([]);
    expect(timeline.units[0]?.spans).toEqual([]);
    const history = await loadHistoryPayload(dir);
    expect(history.invocations).toMatchObject([
      { id: 'in-flight', status: 'running', pending: true },
      { id: 'interrupted', status: 'unsettled', pending: true },
      { id: 'mixed', status: 'ok', requestedModel: 'auto', cacheWriteTokens: 15, usageStatus: 'partial' },
    ]);
    expect(history.failures).toEqual([]);
  });

  it('computes active wall time vs calendar span vs paused time across multi-session resumes and crashed sessions', async () => {
    const dir = await makeTempDir('multi-session');
    const plan = makePlan();
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), plan);
    await mkdir(join(dir, 'logs', 'agents'), { recursive: true });
    await writeFile(join(dir, 'logs', 'agents', 'inv-1.log'), 'hello log\n', 'utf-8');

    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-multi-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });

      // Session 1: 08:00 -> 08:30 (30m) completed cleanly
      ledger.startSession({
        sessionId: 'ses-1',
        generation: 0,
        pid: 11111,
        hostname: 'test-host',
        command: 'run',
        startedAt: '2026-12-14T08:00:00.000Z',
      });
      ledger.endSession('ses-1', {
        status: 'stopped',
        reason: 'User paused',
        endedAt: '2026-12-14T08:30:00.000Z',
        mergeMetrics: { mergeQueueWaitMs: 1200, rebaseRetries: 1, discardedCandidates: 0 },
      });

      // 2-hour pause (08:30 -> 10:30)
      // Session 2: 10:30 -> 10:45 (15m) still marked 'running' in DB, but PID 22222 is dead -> projected 'crashed'
      ledger.startSession({
        sessionId: 'ses-2',
        generation: 0,
        pid: 22222,
        hostname: 'test-host',
        command: 'resume',
        startedAt: '2026-12-14T10:30:00.000Z',
      });
      ledger.heartbeatSession('ses-2', {
        now: '2026-12-14T10:45:00.000Z',
        mergeMetrics: { mergeQueueWaitMs: 800, rebaseRetries: 2, discardedCandidates: 1 },
      });

      // 1-hour pause (10:45 -> 11:45)
      // Session 3: 11:45 -> 12:00 (15m live at now=12:00)
      ledger.startSession({
        sessionId: 'ses-3',
        generation: 0,
        pid: 33333,
        hostname: 'test-host',
        command: 'resume',
        startedAt: '2026-12-14T11:45:00.000Z',
      });

      ledger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'certified', cert: makeCert('core') });
      ledger.upsertUnit(0, { unitId: 'app', targetPath: 'crates/app', status: 'in-progress' });
      ledger.upsertTask(0, { taskId: 't1', unitId: 'core', ownedPaths: ['crates/core/src/types.rs'], dependsOn: [], status: 'integrated', integratedCommit: 'a'.repeat(40) });
      ledger.upsertTask(0, { taskId: 't2', unitId: 'app', ownedPaths: ['crates/app/src/main.rs'], dependsOn: ['t1'], status: 'pending', wipCompleted: true });
      ledger.upsertTask(0, { taskId: 't3', unitId: 'app', ownedPaths: ['crates/app/src/cfg.rs'], dependsOn: ['t1'], status: 'failed' });

      ledger.recordSafePoint(0, { name: 'init', generation: 0, kind: 'stage', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [], createdAt: '2026-12-14T08:01:00.000Z' });
      ledger.recordSafePoint(0, { name: 'skeleton', generation: 0, kind: 'stage', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [], createdAt: '2026-12-14T08:10:00.000Z' });
      ledger.recordSafePoint(0, { name: 'cut-1', generation: 0, kind: 'cut', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [makeCert('core')], createdAt: '2026-12-14T08:25:00.000Z' });

      const spStage3 = ledger.startSpan({
        sessionId: 'ses-1',
        generation: 0,
        stage: 3,
        kind: 'stage',
        label: 'Stage 3',
        startedAt: '2026-12-14T08:11:00.000Z',
      });
      ledger.endSpan(spStage3, { status: 'ok', endedAt: '2026-12-14T08:26:00.000Z' });

      const spUnit = ledger.startSpan({
        sessionId: 'ses-1',
        generation: 0,
        stage: 3,
        kind: 'unit',
        unitId: 'core',
        startedAt: '2026-12-14T08:12:00.000Z',
      });
      ledger.endSpan(spUnit, { status: 'ok', endedAt: '2026-12-14T08:24:00.000Z' });

      ledger.recordInvocation({
        id: 'inv-1',
        generation: 0,
        stage: 1,
        role: 'architect',
        model: 'opus',
        attempt: 1,
        inputTokens: 2000,
        cachedTokens: 500,
        outputTokens: 600,
        costUsd: 0.4,
        durationMs: 30_000,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'ses-1',
        startedAt: '2026-12-14T08:02:00.000Z',
        createdAt: '2026-12-14T08:02:30.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-2',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 't1',
        unitId: 'core',
        model: 'sonnet',
        attempt: 1,
        inputTokens: 5000,
        cachedTokens: 4000,
        outputTokens: 1000,
        costUsd: 0.25,
        durationMs: 60_000,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'ses-1',
        startedAt: '2026-12-14T08:15:00.000Z',
        createdAt: '2026-12-14T08:16:00.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-3',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 't3',
        unitId: 'app',
        model: 'sonnet',
        attempt: 1,
        inputTokens: 3000,
        cachedTokens: 1000,
        outputTokens: 500,
        costUsd: 0.15,
        durationMs: 25_000,
        transportRetries: 0,
        status: 'failed',
        error: 'compile error',
        sessionId: 'ses-2',
        startedAt: '2026-12-14T10:35:00.000Z',
        createdAt: '2026-12-14T10:35:25.000Z',
      });

      ledger.recordGateResult(0, {
        id: 'g-1',
        scopeKind: 'task',
        scopeId: 't1',
        gateName: 'task-build:t1',
        treeOid: 'b'.repeat(40),
        passed: true,
        findings: [],
        durationMs: 4500,
        sessionId: 'ses-1',
        createdAt: '2026-12-14T08:16:10.000Z',
      });
      ledger.recordGateResult(0, {
        id: 'g-2',
        scopeKind: 'task',
        scopeId: 't3',
        gateName: 'task-build:t3',
        treeOid: 'b'.repeat(40),
        passed: false,
        findings: [{ id: 'f1', severity: 'critical', category: 'build', message: 'missing trait' }],
        durationMs: 3500,
        sessionId: 'ses-2',
        createdAt: '2026-12-14T10:35:30.000Z',
      });

      ledger.upsertObligation(0, { id: 'o1', kind: 'audit-debt', subject: 'debt 1', unitId: 'app', status: 'open' });
      ledger.upsertObligation(0, { id: 'o2', kind: 'source-file', subject: 'core.c', unitId: 'core', status: 'discharged' });
      ledger.upsertObligation(0, { id: 'o3', kind: 'entry-point', subject: 'main', unitId: 'app', status: 'waived', waiverReason: 'n/a' });
      ledger.upsertObligation(0, { id: 'o4', kind: 'build-profile', subject: 'release', unitId: 'app', status: 'unverified' });
    } finally {
      ledger.close();
    }

    // Active run.lock owned by session 3 (PID 33333)
    await writeJson(join(dir, 'run.lock'), {
      version: 1,
      projectName: 'multi-proj',
      runId: 'run-multi-1',
      pid: 33333,
      hostname: 'test-host',
      acquiredAt: '2026-12-14T11:45:00.000Z',
    });

    const nowMs = Date.parse('2026-12-14T12:00:00.000Z');
    const opts = {
      fallbackProjectName: 'multi-proj',
      hostname: 'test-host',
      isPidAlive: (pid: number) => pid === 33333,
      now: () => nowMs,
    };

    const snap = await projectRunState(dir, opts);
    expect(snap).toBeDefined();
    expect(snap!.runStatus).toBe('running');
    expect(snap!.sessionCount).toBe(3);
    expect(snap!.sessions!.map((s) => s.exitStatus)).toEqual(['stopped', 'crashed', 'running']);
    expect(snap!.sessions![1]!.endedAt).toBe('2026-12-14T10:45:00.000Z');
    expect(snap!.sessions![1]!.pauseBeforeMs).toBe(2 * 60 * 60 * 1000);
    expect(snap!.sessions![2]!.pauseBeforeMs).toBe(60 * 60 * 1000);

    // Active wall time = 30m + 15m + 15m = 60m = 3,600,000 ms
    expect(snap!.activeWallTimeMs).toBe(60 * 60 * 1000);
    expect(snap!.wallTimeMs).toBe(60 * 60 * 1000);
    // Calendar span >= 4h (08:00 -> 12:00)
    expect(snap!.calendarSpanMs).toBeGreaterThanOrEqual(4 * 60 * 60 * 1000);
    expect(snap!.pausedTimeMs).toBe(snap!.calendarSpanMs! - snap!.activeWallTimeMs!);

    // Cumulative merge metrics across sessions
    expect(snap!.mergeQueueWaitMs).toBe(2000);
    expect(snap!.rebaseRetries).toBe(3);
    expect(snap!.discardedCandidates).toBe(1);

    // Total compute & gate durations
    expect(snap!.totalComputeMs).toBe(115_000);
    expect(snap!.totalGateMs).toBe(8_000);

    // Published vs WIP-completed tasks counted cleanly
    expect(snap!.tasksTotal).toBe(3);
    expect(snap!.tasksPublished).toBe(1);
    expect(snap!.tasksWipCompleted).toBe(1);
    expect(snap!.tasksCompleted).toBe(2);
    expect(snap!.tasksFailed).toBe(1);
    expect(snap!.tasks.find((t) => t.taskId === 't2')?.wipCompleted).toBe(true);
    expect(snap!.unitTelemetry?.['app']?.wipCompletedTasks).toBe(1);
    expect(snap!.unitTelemetry?.['core']?.publishedTasks).toBe(1);
    expect(snap!.unitTelemetry?.['app']?.openDebtCount).toBe(1);
    expect(snap!.stages).toHaveLength(6);

    // Timeline payload
    const timeline = await loadTimelinePayload(dir, opts);
    expect(timeline.sessions).toHaveLength(3);
    expect(timeline.pauseGaps).toHaveLength(2);
    expect(timeline.pauseGaps[0]?.durationMs).toBe(2 * 60 * 60 * 1000);
    expect(timeline.units).toHaveLength(2);
    expect(timeline.breakdownByRole.map((b) => b.key)).toEqual(['implementer', 'architect']);
    expect(timeline.breakdownByModel.map((b) => b.key)).toEqual(['sonnet', 'opus']);
    expect(timeline.breakdownByStage.length).toBeGreaterThanOrEqual(2);

    // History payload
    const history = await loadHistoryPayload(dir, opts);
    expect(history.sessions).toHaveLength(3);
    expect(history.safePoints.every((sp) => sp.activeLine === true)).toBe(true);
    expect(history.invocations.map((i) => i.id)).toEqual(['inv-3', 'inv-2', 'inv-1']);
    expect(history.invocations.find((i) => i.id === 'inv-1')?.hasLogFile).toBe(true);
    expect(history.invocations.find((i) => i.id === 'inv-2')?.hasLogFile).toBe(false);
    expect(history.obligations.counts).toEqual({
      open: 1,
      discharged: 1,
      waived: 1,
      unverified: 1,
      total: 4,
    });
    expect(history.failures.map((f) => f.kind).sort()).toEqual(['gate', 'invocation', 'task']);
  });

  it('distinguishes an absent ledger from an uninitialized database and keeps read-only progress.json fallback', async () => {
    const dir = await makeTempDir('availability');
    const dbPath = join(dir, 'run.db');
    const progress = createWaitingSnapshot('fallback');
    await writeJson(join(dir, 'progress.json'), { ...progress, runId: 'json-run', currentStage: 2 });
    const opts = { fallbackProjectName: 'fallback' };
    expect(await projectRunStateWithAvailability(dir, opts)).toEqual({
      ledger: { state: 'absent', path: dbPath },
      snapshot: expect.objectContaining({ runId: 'json-run', currentStage: 2 }),
    });
    expect((await projectRunState(dir, opts))?.ledgerDegradation).toBeUndefined();
    expect((await loadTimelinePayload(dir, opts)).runId).toBe('json-run');
    expect((await loadHistoryPayload(dir, opts)).runId).toBe('json-run');
    await writeFile(dbPath, '');
    expect(await projectRunStateWithAvailability(dir, opts)).toMatchObject({
      ledger: { state: 'uninitialized', path: dbPath },
      degradation: { state: 'uninitialized', message: expect.stringContaining('not initialized') },
      snapshot: { runId: 'json-run', ledgerDegradation: { state: 'uninitialized' } },
    });
    expect((await stat(dbPath)).size).toBe(0);

    const emptyDb = new DatabaseSync(dbPath);
    emptyDb.exec('VACUUM');
    emptyDb.close();
    expect((await stat(dbPath)).size).toBeGreaterThan(0);
    expect((await projectRunStateWithAvailability(dir, opts)).ledger.state).toBe('uninitialized');
    expect((await projectRunState(dir, opts))?.runId).toBe('json-run');
    expect((await stat(dbPath)).size).toBeGreaterThan(0);

    const ledger = new RunLedger(dbPath);
    ledger.close();
    expect(await projectRunStateWithAvailability(dir, opts)).toMatchObject({
      ledger: { state: 'uninitialized', path: dbPath },
      snapshot: { runId: 'json-run' },
    });

    const initialized = new RunLedger(dbPath);
    initialized.initRun({ runId: 'db-run', planHash: 'p'.repeat(64), activeCommit: 'a'.repeat(40) });
    initialized.close();
    expect(await projectRunStateWithAvailability(dir, opts)).toMatchObject({
      ledger: { state: 'ready', path: dbPath },
      snapshot: { runId: 'db-run' },
    });
    expect((await projectRunState(dir, opts))?.ledgerDegradation).toBeUndefined();
    expect((await loadTimelinePayload(dir, opts)).runId).toBe('db-run');
    expect((await loadHistoryPayload(dir, opts)).runId).toBe('db-run');
  });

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
      state: 'unreadable', error: expect.objectContaining({ message: expect.stringContaining('no such table: run_meta') }),
    });
    await expect(projectRunState(dir)).rejects.toThrow(/no such table: run_meta/);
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

  it('filters orphaned .meta.json files and exposes authentic active agents + activePhase across all stages', async () => {
    const dir = await makeTempDir('orphan-and-active');
    const plan = makePlan();
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), plan);

    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-live-agents',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 1,
      });
      ledger.startSession({
        sessionId: 'ses-live',
        generation: 1,
        pid: 55555,
        hostname: 'work-host',
        command: 'resume',
        startedAt: '2026-12-14T12:00:00.000Z',
      });
      ledger.upsertUnit(1, { unitId: 'core', targetPath: 'crates/core', status: 'in-progress' });
      ledger.upsertUnit(1, { unitId: 'app', targetPath: 'crates/app', status: 'in-progress' });

      // Completed DB invocation (must not appear active even if stale meta says running)
      ledger.recordInvocation({
        id: 'inv-done',
        generation: 1,
        stage: 3,
        role: 'implementer',
        taskId: 't1',
        unitId: 'core',
        model: 'm',
        attempt: 1,
        inputTokens: 100,
        cachedTokens: 0,
        outputTokens: 50,
        costUsd: 0.01,
        durationMs: 1000,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'ses-live',
        createdAt: '2026-12-14T12:01:00.000Z',
      });

      // Live unit-audit-shard spans for core (2 done, 1 running -> "Audit 2/3")
      const s1 = ledger.startSpan({ sessionId: 'ses-live', generation: 1, stage: 3, kind: 'unit-audit-shard', unitId: 'core', label: 'shard 1', startedAt: '2026-12-14T12:02:00.000Z' });
      ledger.endSpan(s1, { status: 'ok', endedAt: '2026-12-14T12:02:10.000Z' });
      const s2 = ledger.startSpan({ sessionId: 'ses-live', generation: 1, stage: 3, kind: 'unit-audit-shard', unitId: 'core', label: 'shard 2', startedAt: '2026-12-14T12:02:00.000Z' });
      ledger.endSpan(s2, { status: 'ok', endedAt: '2026-12-14T12:02:15.000Z' });
      ledger.startSpan({ sessionId: 'ses-live', generation: 1, stage: 3, kind: 'unit-audit-shard', unitId: 'core', label: 'shard 3', invocationId: 'inv-audit-3', startedAt: '2026-12-14T12:02:00.000Z' });

      // Live unit-resolver span for app
      ledger.startSpan({ sessionId: 'ses-live', generation: 1, stage: 3, kind: 'unit-resolver', unitId: 'app', invocationId: 'inv-res-app', startedAt: '2026-12-14T12:02:30.000Z' });

      // Stale running span from older generation (must be ignored!)
      ledger.startSpan({ sessionId: 'ses-old', generation: 0, stage: 3, kind: 'unit-wip-health', unitId: 'app', startedAt: '2026-12-14T10:00:00.000Z' });
    } finally {
      ledger.close();
    }

    await writeJson(join(dir, 'run.lock'), {
      version: 1,
      projectName: 'agent-proj',
      runId: 'run-live-agents',
      pid: 55555,
      hostname: 'work-host',
      acquiredAt: '2026-12-14T12:00:00.000Z',
    });

    const agentsDir = join(dir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });

    // Orphan 1: dead PID
    await writeJson(join(agentsDir, 'orphan-dead-pid.meta.json'), {
      id: 'orphan-dead-pid', stage: 'stage3', role: 'implementer', taskId: 't2', unitId: 'app',
      model: 'm', attempt: 1, status: 'running', pid: 99999, hostname: 'work-host', sessionId: 'ses-live', generation: 1,
      startedAt: '2026-12-14T12:00:10.000Z',
    });
    // Orphan 2: mismatched sessionId
    await writeJson(join(agentsDir, 'orphan-session.meta.json'), {
      id: 'orphan-session', stage: 'stage3', role: 'implementer', taskId: 't2', unitId: 'app',
      model: 'm', attempt: 1, status: 'running', pid: 55555, hostname: 'work-host', sessionId: 'ses-prev', generation: 1,
      startedAt: '2026-12-14T12:00:10.000Z',
    });
    // Orphan 3: prior generation
    await writeJson(join(agentsDir, 'orphan-gen.meta.json'), {
      id: 'orphan-gen', stage: 'stage3', role: 'implementer', taskId: 't2', unitId: 'app',
      model: 'm', attempt: 1, status: 'running', pid: 55555, hostname: 'work-host', sessionId: 'ses-live', generation: 0,
      startedAt: '2026-12-14T12:00:10.000Z',
    });
    // Orphan 4: legacy meta predating lock.acquiredAt
    await writeJson(join(agentsDir, 'orphan-legacy.meta.json'), {
      id: 'orphan-legacy', stage: 'stage3', role: 'implementer', taskId: 't2', unitId: 'app',
      model: 'm', attempt: 1, status: 'running',
      startedAt: '2026-12-14T11:30:00.000Z',
    });
    // Orphan 5: already completed in run.db
    await writeJson(join(agentsDir, 'inv-done.meta.json'), {
      id: 'inv-done', stage: 'stage3', role: 'implementer', taskId: 't1', unitId: 'core',
      model: 'm', attempt: 1, status: 'running', pid: 55555, hostname: 'work-host', sessionId: 'ses-live', generation: 1,
      startedAt: '2026-12-14T12:00:10.000Z',
    });

    // Live 1: Stage 1 architect
    await writeJson(join(agentsDir, 'inv-arch.meta.json'), {
      id: 'inv-arch', stage: 1, role: 'architect', model: 'opus', attempt: 1, status: 'running',
      pid: 55555, hostname: 'work-host', sessionId: 'ses-live', generation: 1,
      startedAt: '2026-12-14T12:01:00.000Z',
    });
    await writeFile(join(agentsDir, 'inv-arch.log'), 'designing...\n', 'utf-8');

    // Live 2: Stage 3 unit-audit shard
    await writeJson(join(agentsDir, 'inv-audit-3.meta.json'), {
      id: 'inv-audit-3', stage: 'stage3', role: 'auditor', unitId: 'core', model: 'sonnet', attempt: 1, status: 'running',
      pid: 55555, hostname: 'work-host', sessionId: 'ses-live', generation: 1,
      startedAt: '2026-12-14T12:02:00.000Z',
    });
    // Live 3: Stage 3 unit resolver #2
    await writeJson(join(agentsDir, 'inv-res-app.meta.json'), {
      id: 'inv-res-app', stage: 'stage3', role: 'resolver', unitId: 'app', model: 'opus', attempt: 2, status: 'running',
      pid: 55555, hostname: 'work-host', sessionId: 'ses-live', generation: 1,
      startedAt: '2026-12-14T12:02:30.000Z',
    });
    // Live 4: Stage 4 e2e-tester
    await writeJson(join(agentsDir, 'inv-e2e.meta.json'), {
      id: 'inv-e2e', stage: 4, role: 'e2e-tester', model: 'sonnet', attempt: 1, status: 'running',
      pid: 55555, hostname: 'work-host', sessionId: 'ses-live', generation: 1,
      startedAt: '2026-12-14T12:03:00.000Z',
    });

    const snap = await projectRunState(dir, {
      fallbackProjectName: 'agent-proj',
      hostname: 'work-host',
      isPidAlive: (pid) => pid === 55555,
      now: () => Date.parse('2026-12-14T12:05:00.000Z'),
    });

    expect(snap).toBeDefined();
    expect(snap!.activeWorkers).toBe(4);
    expect(snap!.activeAgents!.map((a) => a.id).sort((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual([
      'inv-arch',
      'inv-audit-3',
      'inv-e2e',
      'inv-res-app',
    ]);
    expect(snap!.activeAgents!.find((a) => a.id === 'inv-arch')?.hasLogFile).toBe(true);
    expect(snap!.unitTelemetry?.['core']?.activePhase).toBe('Audit 2/3');
    expect(snap!.unitTelemetry?.['app']?.activePhase).toBe('Resolver #2');
  });

  it('handles generation rewind cleanly: ignores stale final/verified safe points and resets rewound tasks/units', async () => {
    const dir = await makeTempDir('rewind-gen');
    const plan = makePlan();
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), plan);

    const coreCert = makeCert('core', 0, 'certified');
    const appCert = makeCert('app', 0, 'certified');

    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-rewind-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'completed',
        generation: 0,
      });
      ledger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'certified', cert: coreCert });
      ledger.upsertUnit(0, { unitId: 'app', targetPath: 'crates/app', status: 'certified', cert: appCert });
      ledger.upsertTask(0, { taskId: 't1', unitId: 'core', ownedPaths: [], dependsOn: [], status: 'integrated', integratedCommit: 'a'.repeat(40) });
      ledger.upsertTask(0, { taskId: 't2', unitId: 'app', ownedPaths: [], dependsOn: ['t1'], status: 'integrated', integratedCommit: 'a'.repeat(40) });
      ledger.upsertTask(0, { taskId: 't3', unitId: 'app', ownedPaths: [], dependsOn: ['t1'], status: 'integrated', integratedCommit: 'a'.repeat(40) });

      ledger.recordSafePoint(0, { name: 'init', generation: 0, kind: 'stage', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [], createdAt: '2026-12-14T08:00:00.000Z' });
      ledger.recordSafePoint(0, { name: 'plan', generation: 0, kind: 'stage', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [], createdAt: '2026-12-14T08:05:00.000Z' });
      ledger.recordSafePoint(0, { name: 'skeleton', generation: 0, kind: 'stage', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [], createdAt: '2026-12-14T08:10:00.000Z' });
      ledger.recordSafePoint(0, { name: 'cut-1', generation: 0, kind: 'cut', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [coreCert], createdAt: '2026-12-14T08:20:00.000Z' });
      ledger.recordSafePoint(0, { name: 'cut-2', generation: 0, kind: 'cut', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [coreCert, appCert], createdAt: '2026-12-14T08:30:00.000Z' });
      ledger.recordSafePoint(0, { name: 'verified', generation: 0, kind: 'stage', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [coreCert, appCert], createdAt: '2026-12-14T08:40:00.000Z' });
      ledger.recordSafePoint(0, { name: 'final', generation: 0, kind: 'stage', commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), unitCerts: [coreCert, appCert], createdAt: '2026-12-14T08:50:00.000Z' });

      // Rewind back to cut-1 (preserving only coreCert, resetting app + t2 + t3 to pending in gen 1!)
      ledger.bumpGeneration('a'.repeat(40), 'retry from cut-1', { preservedUnitCerts: [coreCert] });
      ledger.updateRunStatus(1, 'running');
    } finally {
      ledger.close();
    }

    // Stale gen-0 progress.json still claiming everything is certified/integrated/completed!
    await writeJson(join(dir, 'progress.json'), {
      ...createWaitingSnapshot('rewind-proj', () => Date.parse('2026-12-14T08:50:00.000Z')),
      runId: 'run-rewind-1',
      generation: 0,
      runStatus: 'completed',
      currentStage: 4,
      tasksTotal: 3,
      tasksCompleted: 3,
      unitsTotal: 2,
      unitsCertified: 2,
      units: [
        { unitId: 'core', name: 'Core Library', dependsOn: [], status: 'certified', totalTasks: 1, completedTasks: 1 },
        { unitId: 'app', name: 'App Binary', dependsOn: ['core'], status: 'certified', totalTasks: 2, completedTasks: 2 },
      ],
      tasks: [
        { taskId: 't1', unitId: 'core', name: 'Core Types', dependsOn: [], status: 'integrated' },
        { taskId: 't2', unitId: 'app', name: 'CLI Main', dependsOn: ['t1'], status: 'integrated' },
        { taskId: 't3', unitId: 'app', name: 'CLI Config', dependsOn: ['t1'], status: 'integrated' },
      ],
    });

    const snap = await projectRunState(dir, { fallbackProjectName: 'rewind-proj' });
    expect(snap).toBeDefined();
    expect(snap!.generation).toBe(1);
    // Must NOT think it's completed or in Stage 4!
    expect(snap!.runStatus).toBe('stopped');
    expect(snap!.currentStage).toBe(3);
    expect(snap!.stage4).toBeUndefined();

    // Rewound unit 'app' & tasks 't2','t3' MUST be pending (never monotonically clamped!)
    expect(snap!.units.find((u) => u.unitId === 'core')?.status).toBe('certified');
    expect(snap!.units.find((u) => u.unitId === 'app')?.status).toBe('pending');
    expect(snap!.tasks.find((t) => t.taskId === 't1')?.status).toBe('integrated');
    expect(snap!.tasks.find((t) => t.taskId === 't2')?.status).toBe('pending');
    expect(snap!.tasks.find((t) => t.taskId === 't3')?.status).toBe('pending');
    expect(snap!.tasksCompleted).toBe(1);

    // Safe points tagged accurately with activeLine
    const byName = new Map(snap!.safePoints.map((sp) => [sp.name, sp]));
    expect(byName.get('init')?.activeLine).toBe(true);
    expect(byName.get('plan')?.activeLine).toBe(true);
    expect(byName.get('skeleton')?.activeLine).toBe(true);
    expect(byName.get('cut-1')?.activeLine).toBe(true);
    expect(byName.get('cut-2')?.activeLine).toBe(false);
    expect(byName.get('verified')?.activeLine).toBe(false);
    expect(byName.get('final')?.activeLine).toBe(false);
  });

  it('prevents synthetic spine:/integrate: tasks from polluting ProgressReporter tasksTotal while keeping activeWorkers driven by setActiveWorkers', () => {
    const reporter = new ProgressReporter({
      projectName: 'wide-proj',
      runId: 'run-wide-1',
    });
    reporter.setPlanSummary(makePlan());
    expect(reporter.getSnapshot().tasksTotal).toBe(3);

    reporter.onTaskStarted('spine:app', 'app');
    let snap = reporter.getSnapshot();
    expect(snap.tasksTotal).toBe(3);
    expect(snap.activeWorkers).toBe(0);
    expect(snap.lifecycleTasks?.['spine:app']).toBe('running');
    expect(snap.units.find((u) => u.unitId === 'app')?.status).toBe('in-progress');
    expect(snap.tasks.some((t) => t.taskId === 'spine:app')).toBe(false);

    reporter.setActiveWorkers(1);
    expect(reporter.getSnapshot().activeWorkers).toBe(1);

    reporter.onTaskCompleted('spine:app', 'app');
    reporter.setActiveWorkers(0);
    snap = reporter.getSnapshot();
    expect(snap.tasksTotal).toBe(3);
    expect(snap.lifecycleTasks?.['spine:app']).toBe('integrated');
    expect(snap.activeWorkers).toBe(0);

    reporter.onTaskStarted('integrate:app', 'app');
    expect(reporter.getSnapshot().lifecycleTasks?.['integrate:app']).toBe('running');
    reporter.onTaskFailed('integrate:app', 'app', 'seam mismatch');
    snap = reporter.getSnapshot();
    expect(snap.tasksTotal).toBe(3);
    expect(snap.tasksFailed).toBe(0);
    expect(snap.lifecycleTasks?.['integrate:app']).toBe('failed');
    expect(snap.tasks.some((t) => t.taskId === 'integrate:app')).toBe(false);

    // setRunStatus clears activeWorkers and running lifecycle tasks cleanly too
    reporter.onTaskStarted('spine:core', 'core');
    reporter.setActiveWorkers(2);
    expect(reporter.getSnapshot().activeWorkers).toBe(2);
    reporter.setRunStatus('stopped', 'halted');
    expect(reporter.getSnapshot().activeWorkers).toBe(0);
    expect(reporter.getSnapshot().lifecycleTasks?.['spine:core']).toBe('pending');
  });

  it('handles progress.json-only stateDir without run.db and empty timeline/history fallbacks', async () => {
    const dir = await makeTempDir('json-only');
    const plan = makePlan();
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), plan);

    await writeJson(join(dir, 'progress.json'), {
      ...createWaitingSnapshot('json-only-proj', () => Date.parse('2026-12-14T10:00:00.000Z')),
      runId: 'run-json-only',
      invocations: 2,
      usageCoverage: undefined,
      cacheWriteTokens: undefined,
      runStatus: 'running',
      currentStage: 3,
      wallTimeMs: 42_000,
      lifecycleTasks: { 'integrate:app': 'running' },
      tasks: [
        { taskId: 't1', unitId: 'core', name: 'Core Types', dependsOn: [], status: 'integrated' },
        { taskId: 'spine:app', unitId: 'app', name: 'Spine', dependsOn: [], status: 'running' },
        { taskId: 't2', unitId: 'app', name: 'CLI Main', dependsOn: ['t1'], status: 'running' },
      ],
      units: [
        { unitId: 'core', name: 'Core', dependsOn: [], status: 'certified', totalTasks: 1, completedTasks: 1 },
        { unitId: 'app', name: 'App', dependsOn: ['core'], status: 'in-progress', totalTasks: 2, completedTasks: 0 },
      ],
    });

    const lock = new RunLock({
      lockPath: join(dir, 'run.lock'),
      projectName: 'json-only-proj',
      runId: 'run-json-only',
    });
    await lock.acquire();
    try {
      const snap = await projectRunState(dir, { fallbackProjectName: 'json-only-proj' });
      expect(snap).toBeDefined();
      // Synthetic spine:app stripped, stale pre-lock running t2 reset to pending
      expect(snap!.tasks.some((t) => t.taskId === 'spine:app')).toBe(false);
      expect(snap!.lifecycleTasks).toEqual({ 'integrate:app': 'pending' });
      expect(snap!.tasksRunning).toBe(0);
      expect(snap!.activeWorkers).toBe(0);
      expect(snap!.tasksPublished).toBe(1);
      expect(snap!.usageCoverage).toEqual({ complete: 0, partial: 0, unavailable: 0, unknown: 2 });
    } finally {
      await lock.release();
    }

    const emptyTimeline = await loadTimelinePayload(dir);
    expect(emptyTimeline.runId).toBe('run-json-only');
    expect(emptyTimeline.units).toEqual([]);
    const emptyHistory = await loadHistoryPayload(dir);
    expect(emptyHistory.runId).toBe('run-json-only');
    expect(emptyHistory.invocations).toEqual([]);
  });

  it('derives all remaining unit activePhase variants (WIP Health, Unit Gates, Publishing, API Evolution, Spine, Integrate, Implementing)', async () => {
    const dir = await makeTempDir('active-phases');
    const ledger = new RunLedger(join(dir, 'run.db'));
    const unitIds = ['u-wip', 'u-det', 'u-pub', 'u-api', 'u-spine', 'u-int', 'u-impl'];
    try {
      ledger.initRun({
        runId: 'run-phases',
        planHash: 'p'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.startSession({
        sessionId: 'ses-p',
        generation: 0,
        pid: 77777,
        hostname: 'ph-host',
        command: 'run',
        startedAt: '2026-12-14T12:00:00.000Z',
      });
      for (const uid of unitIds) {
        ledger.upsertUnit(0, { unitId: uid, targetPath: `crates/${uid}`, status: 'in-progress' });
      }
      ledger.upsertTask(0, { taskId: 'impl-t1', unitId: 'u-impl', ownedPaths: [], dependsOn: [], status: 'pending' });
      ledger.upsertTask(0, { taskId: 'local-gate-t2', unitId: 'u-impl', ownedPaths: [], dependsOn: [], status: 'pending' });
      ledger.startSpan({ sessionId: 'ses-p', generation: 0, stage: 3, kind: 'unit-wip-health', unitId: 'u-wip', startedAt: '2026-12-14T12:01:00.000Z' });
      ledger.startSpan({ sessionId: 'ses-p', generation: 0, stage: 3, kind: 'unit-gate-det', unitId: 'u-det', startedAt: '2026-12-14T12:01:00.000Z' });
      ledger.startSpan({ sessionId: 'ses-p', generation: 0, stage: 3, kind: 'unit-publish', unitId: 'u-pub', startedAt: '2026-12-14T12:01:00.000Z' });
      ledger.startSpan({ sessionId: 'ses-p', generation: 0, stage: 3, kind: 'api-evolution', unitId: 'u-api', startedAt: '2026-12-14T12:01:00.000Z' });
    } finally {
      ledger.close();
    }

    await writeJson(join(dir, 'run.lock'), {
      version: 1,
      projectName: 'phases-proj',
      runId: 'run-phases',
      pid: 77777,
      hostname: 'ph-host',
      acquiredAt: '2026-12-14T12:00:00.000Z',
    });

    const agentsDir = join(dir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeJson(join(agentsDir, 'a-spine.meta.json'), {
      id: 'a-spine', stage: 3, role: 'implementer', unitId: 'u-spine', taskId: 'spine:u-spine',
      model: 'm', attempt: 1, status: 'running', pid: 77777, hostname: 'ph-host', sessionId: 'ses-p', generation: 0,
      startedAt: '2026-12-14T12:01:00.000Z',
    });
    await writeJson(join(agentsDir, 'a-int.meta.json'), {
      id: 'a-int', stage: 3, role: 'implementer', unitId: 'u-int', taskId: 'integrate:u-int',
      model: 'm', attempt: 1, status: 'running', pid: 77777, hostname: 'ph-host', sessionId: 'ses-p', generation: 0,
      startedAt: '2026-12-14T12:01:00.000Z',
    });
    await writeJson(join(agentsDir, 'a-impl.meta.json'), {
      id: 'a-impl', stage: 3, role: 'implementer', unitId: 'u-impl', taskId: 'impl-t1',
      model: 'm', attempt: 1, status: 'running', pid: 77777, hostname: 'ph-host', sessionId: 'ses-p', generation: 0,
      startedAt: '2026-12-14T12:01:00.000Z',
    });

    const snap = await projectRunState(dir, {
      fallbackProjectName: 'phases-proj',
      hostname: 'ph-host',
      isPidAlive: (pid) => pid === 77777,
      now: () => Date.parse('2026-12-14T12:02:00.000Z'),
    });

    expect(snap!.unitTelemetry?.['u-wip']?.activePhase).toBe('WIP Health');
    expect(snap!.unitTelemetry?.['u-det']?.activePhase).toBe('Unit Gates');
    expect(snap!.unitTelemetry?.['u-pub']?.activePhase).toBe('Publishing');
    expect(snap!.unitTelemetry?.['u-api']?.activePhase).toBe('API Evolution');
    expect(snap!.unitTelemetry?.['u-spine']?.activePhase).toBe('Spine');
    expect(snap!.unitTelemetry?.['u-int']?.activePhase).toBe('Integrate');
    expect(snap!.unitTelemetry?.['u-impl']?.activePhase).toBe('Implementing 1');
    // Deterministic/container spans (u-wip, u-det, u-pub, u-api) must NOT inflate activeAgents or activeWorkers
    expect(snap!.activeWorkers).toBe(3);
    expect(snap!.activeAgents?.map((a) => a.id).sort()).toEqual(['a-impl', 'a-int', 'a-spine']);

    // Running tasks in progress.json without live .meta.json (e.g. verifying locally) must NOT fabricate activeAgents
    await writeJson(join(dir, 'progress.json'), {
      ...createWaitingSnapshot('phases-proj', () => Date.parse('2026-12-14T12:01:30.000Z')),
      runId: 'run-phases',
      runStatus: 'running',
      currentStage: 3,
      activeWorkers: 3,
      tasks: [
        { taskId: 'impl-t1', unitId: 'u-impl', name: 'Impl T1', dependsOn: [], status: 'running' },
        { taskId: 'local-gate-t2', unitId: 'u-impl', name: 'Local Gate T2', dependsOn: [], status: 'running' },
      ],
    });
    const snapWithLocalGateTask = await projectRunState(dir, {
      fallbackProjectName: 'phases-proj',
      hostname: 'ph-host',
      isPidAlive: (pid) => pid === 77777,
      now: () => Date.parse('2026-12-14T12:02:00.000Z'),
    });
    expect(snapWithLocalGateTask!.activeWorkers).toBe(3);
    expect(snapWithLocalGateTask!.activeAgents?.map((a) => a.id).sort()).toEqual(['a-impl', 'a-int', 'a-spine']);
    expect(snapWithLocalGateTask!.tasksRunning).toBe(2);

    // ProgressReporter.hydrateFromLedger preserves wipCompleted and skips synthetic spine: tasks
    const wipDir = await makeTempDir('wip-fallback');
    const plan = makePlan();
    await mkdir(join(wipDir, 'plan'), { recursive: true });
    await writeJson(join(wipDir, 'plan', 'frozen-plan.json'), plan);
    const wipLedger = new RunLedger(join(wipDir, 'run.db'));
    try {
      wipLedger.initRun({
        runId: 'run-wip-fb',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      wipLedger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'in-progress' });
      wipLedger.upsertTask(0, { taskId: 't1', unitId: 'core', ownedPaths: [], dependsOn: [], status: 'pending', wipCompleted: true });
      wipLedger.upsertTask(0, { taskId: 'spine:core', unitId: 'core', ownedPaths: [], dependsOn: [], status: 'integrated' });

      const rep = new ProgressReporter({ projectName: 'wip', runId: 'run-wip-fb' });
      rep.hydrateFromLedger(wipLedger);
      const repSnap = rep.getSnapshot();
      expect(repSnap.tasks.map((t) => t.taskId)).toEqual(['t1']);
      expect(repSnap.tasks[0]?.wipCompleted).toBe(true);
      expect(repSnap.tasks[0]?.status).toBe('integrated');

      // Reset wip_completed=0 so progress.json WIP fallback is exercised for gen 0
      wipLedger.markTaskWipCompleted(0, 't1', 'core', false);
    } finally {
      wipLedger.close();
    }

    await writeJson(join(wipDir, 'progress.json'), {
      ...createWaitingSnapshot('wip-proj'),
      runId: 'run-wip-fb',
      tasks: [{ taskId: 't1', unitId: 'core', name: 'Core Types', dependsOn: [], status: 'integrated' }],
      units: [{ unitId: 'core', name: 'Core', dependsOn: [], status: 'in-progress', totalTasks: 1, completedTasks: 1 }],
    });
    const fbSnap = await projectRunState(wipDir, { fallbackProjectName: 'wip-proj' });
    expect(fbSnap?.tasksWipCompleted).toBe(1);
    expect(fbSnap?.tasks.find((t) => t.taskId === 't1')?.wipCompleted).toBe(true);
  });

  it('handles rewind status & un-versioned progress.json isolation, legacy safe-point stage windows, crashed substep spans, safe-point activeLine accuracy, and round-scoped audit shards', async () => {
    const plan = makePlan();

    // 1. Rewind from completed run (bumpGeneration without manual updateRunStatus) + un-versioned Gen-0 progress.json
    const rewindDir = await makeTempDir('rewind-isolation');
    await mkdir(join(rewindDir, 'plan'), { recursive: true });
    await writeJson(join(rewindDir, 'plan', 'frozen-plan.json'), plan);
    const certCoreGen0: UnitCertificate = {
      unitId: 'core',
      generation: 0,
      planHash: plan.planHash,
      treeOid: '1'.repeat(40),
      commitOid: 'a'.repeat(40),
      status: 'certified',
      unitVersion: 1,
      dependencyVersions: {},
      evidenceClass: 'unit-tests-only',
      prerequisiteContracts: {},
      checks: [],
      certifiedAt: '2026-12-14T10:05:00.000Z',
    };
    const certCoreGen1: UnitCertificate = {
      ...certCoreGen0,
      generation: 1,
      treeOid: '2'.repeat(40),
      commitOid: 'b'.repeat(40),
      unitVersion: 2,
      certifiedAt: '2026-12-14T11:05:00.000Z',
    };

    const rewindLedger = new RunLedger(join(rewindDir, 'run.db'));
    try {
      rewindLedger.initRun({
        runId: 'run-rw-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'completed',
        generation: 0,
      });
      rewindLedger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'certified' });
      rewindLedger.recordUnitCertificate(0, certCoreGen0);
      rewindLedger.upsertUnit(0, { unitId: 'app', targetPath: 'crates/app', status: 'certified' });
      rewindLedger.upsertTask(0, { taskId: 't1', unitId: 'core', ownedPaths: [], dependsOn: [], status: 'integrated', integratedCommit: 'a'.repeat(40) });
      rewindLedger.upsertTask(0, { taskId: 't2', unitId: 'app', ownedPaths: [], dependsOn: ['t1'], status: 'integrated', integratedCommit: 'a'.repeat(40) });
      for (const [name, kind, ts, certs] of [
        ['init', 'stage', '2026-12-14T10:00:30.000Z', []],
        ['plan', 'stage', '2026-12-14T10:01:30.000Z', []],
        ['skeleton', 'stage', '2026-12-14T10:02:30.000Z', []],
        ['cut-1', 'cut', '2026-12-14T10:05:00.000Z', [certCoreGen0]],
        ['verified', 'stage', '2026-12-14T10:09:00.000Z', []],
        ['final', 'stage', '2026-12-14T10:10:00.000Z', []],
      ] as const) {
        rewindLedger.recordSafePoint(0, {
          name,
          generation: 0,
          kind,
          commitOid: 'a'.repeat(40),
          treeOid: '1'.repeat(40),
          unitCerts: [...certs],
          createdAt: ts,
        });
      }

      // Rewind without calling updateRunStatus manually!
      rewindLedger.bumpGeneration('a'.repeat(40), 'rewind to init');
      rewindLedger.startSession({
        sessionId: 'ses-rw-gen1',
        generation: 1,
        pid: 88881,
        hostname: 'rw-host',
        command: 'resume',
        fromSafePoint: 'init',
        startedAt: '2026-12-14T11:00:00.000Z',
      });
      rewindLedger.endSession('ses-rw-gen1', { status: 'stopped', endedAt: '2026-12-14T11:06:00.000Z' });
      // Re-certify 'core' in Gen-1 with a DIFFERENT commit/tree OID than cut-1!
      rewindLedger.recordUnitCertificate(1, certCoreGen1);

      // ProgressReporter.hydrateFromLedger must mark Gen-0 final/verified inactive and NOT infer Stage 4
      const rep = new ProgressReporter({ projectName: 'rw-proj', runId: 'run-rw-1' });
      rep.hydrateFromLedger(rewindLedger);
      const repSnap = rep.getSnapshot();
      expect(repSnap.generation).toBe(1);
      expect(repSnap.currentStage).toBe(3); // NOT 4!
      expect(repSnap.safePoints.find((sp) => sp.name === 'final')?.activeLine).toBe(false);
      expect(repSnap.safePoints.find((sp) => sp.name === 'verified')?.activeLine).toBe(false);
      expect(repSnap.safePoints.find((sp) => sp.name === 'cut-1')?.activeLine).toBe(false);
    } finally {
      rewindLedger.close();
    }

    // Write un-versioned Gen-0 progress.json (no `generation` field) claiming completed + t2 integrated
    await writeJson(join(rewindDir, 'progress.json'), {
      ...createWaitingSnapshot('rw-proj'),
      runId: 'run-rw-1',
      runStatus: 'completed',
      currentStage: 5,
      updatedAt: '2026-12-14T12:00:00.000Z',
      tasks: [
        { taskId: 't1', unitId: 'core', name: 'Core Types', dependsOn: [], status: 'integrated' },
        { taskId: 't2', unitId: 'app', name: 'CLI Main', dependsOn: ['t1'], status: 'integrated' },
      ],
    });

    const rwSnap = await projectRunState(rewindDir, {
      fallbackProjectName: 'rw-proj',
      hostname: 'rw-host',
      isPidAlive: () => false,
    });
    expect(rwSnap).toBeDefined();
    expect(rwSnap!.generation).toBe(1);
    expect(rwSnap!.runStatus).toBe('stopped'); // NOT 'completed'!
    expect(rwSnap!.currentStage).toBe(3);
    expect(rwSnap!.stage5).toBeUndefined();
    // Un-versioned progress.json MUST NOT leak Gen-0 WIP for t2 into Gen-1
    expect(rwSnap!.tasks.find((t) => t.taskId === 't2')?.status).toBe('pending');
    expect(rwSnap!.tasks.find((t) => t.taskId === 't2')?.wipCompleted).toBeUndefined();
    // Gen-0 cut-1 commitOid/treeOid no longer matches re-certified Gen-1 core
    expect(rwSnap!.safePoints.find((sp) => sp.name === 'cut-1')?.activeLine).toBe(false);
    // Rewind from 'init' invalidates prior-gen 'plan' and 'skeleton', keeping 'init' active
    expect(rwSnap!.safePoints.find((sp) => sp.name === 'init')?.activeLine).toBe(true);
    expect(rwSnap!.safePoints.find((sp) => sp.name === 'plan')?.activeLine).toBe(false);
    expect(rwSnap!.safePoints.find((sp) => sp.name === 'skeleton')?.activeLine).toBe(false);

    // 2. Legacy run.db (zero activity_spans, zero run_sessions) derives Stage 0, 1, 2, 3 durations from safe points
    const legacyDir = await makeTempDir('legacy-stage-windows');
    await mkdir(join(legacyDir, 'plan'), { recursive: true });
    await writeJson(join(legacyDir, 'plan', 'frozen-plan.json'), plan);
    const legLedger = new RunLedger(join(legacyDir, 'run.db'));
    try {
      legLedger.initRun({
        runId: 'run-leg-win',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      // Pin run_meta.created_at cleanly via direct sqlite open after init
    } finally {
      legLedger.close();
    }
    const { DatabaseSync } = await import('node:sqlite');
    const rawLeg = new DatabaseSync(join(legacyDir, 'run.db'));
    try {
      rawLeg.prepare(`UPDATE run_meta SET created_at = ? WHERE run_id = 'run-leg-win'`).run('2026-12-14T10:00:00.000Z');
      rawLeg.prepare(
        `INSERT INTO safe_points (name, generation, kind, commit_oid, tree_oid, unit_certs_json, created_at)
         VALUES (?, 0, ?, ?, ?, '[]', ?)`,
      ).run('init', 'stage', 'a'.repeat(40), '1'.repeat(40), '2026-12-14T10:01:00.000Z');
      rawLeg.prepare(
        `INSERT INTO safe_points (name, generation, kind, commit_oid, tree_oid, unit_certs_json, created_at)
         VALUES (?, 0, ?, ?, ?, '[]', ?)`,
      ).run('plan', 'stage', 'a'.repeat(40), '1'.repeat(40), '2026-12-14T10:03:00.000Z');
      rawLeg.prepare(
        `INSERT INTO safe_points (name, generation, kind, commit_oid, tree_oid, unit_certs_json, created_at)
         VALUES (?, 0, ?, ?, ?, '[]', ?)`,
      ).run('skeleton', 'stage', 'a'.repeat(40), '1'.repeat(40), '2026-12-14T10:04:30.000Z');
      rawLeg.prepare(
        `INSERT INTO units (unit_id, generation, target_path, status, unit_version)
         VALUES ('core', 0, 'crates/core', 'in-progress', 0)`,
      ).run();
    } finally {
      rawLeg.close();
    }
    await writeJson(join(legacyDir, 'run.lock'), {
      version: 1,
      projectName: 'leg-win',
      runId: 'run-leg-win',
      pid: 44444,
      hostname: 'leg-host',
      acquiredAt: '2026-12-14T10:04:30.000Z',
    });

    const legSnap = await projectRunState(legacyDir, {
      fallbackProjectName: 'leg-win',
      hostname: 'leg-host',
      isPidAlive: (pid) => pid === 44444,
      now: () => Date.parse('2026-12-14T10:06:30.000Z'),
    });
    expect(legSnap?.stages?.find((s) => s.stage === 0)?.activeDurationMs).toBe(60_000);
    expect(legSnap?.stages?.find((s) => s.stage === 1)?.activeDurationMs).toBe(120_000);
    expect(legSnap?.stages?.find((s) => s.stage === 2)?.activeDurationMs).toBe(90_000);
    expect(legSnap?.stages?.find((s) => s.stage === 3)?.activeDurationMs).toBe(120_000);

    // 3. Crashed unreconciled 'running' substep span caps duration at session lastHeartbeatAt and projects 'interrupted'
    //    AND round-scoped audit shards ignore prior-gen & earlier-round shards
    const spanDir = await makeTempDir('crashed-spans-and-shards');
    await mkdir(join(spanDir, 'plan'), { recursive: true });
    await writeJson(join(spanDir, 'plan', 'frozen-plan.json'), plan);
    const spLedger = new RunLedger(join(spanDir, 'run.db'));
    try {
      spLedger.initRun({
        runId: 'run-sp-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      spLedger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'in-progress' });
      // Crashed dead session 1 (lastHeartbeatAt = 10:02:00Z, never ended in DB)
      spLedger.startSession({
        sessionId: 'ses-dead-1',
        generation: 0,
        pid: 99999,
        hostname: 'sp-host',
        command: 'run',
        startedAt: '2026-12-14T10:00:00.000Z',
      });
      spLedger.heartbeatSession('ses-dead-1', { now: '2026-12-14T10:02:00.000Z' });
      // Unreconciled running substep span in crashed session
      spLedger.startSpan({
        sessionId: 'ses-dead-1',
        generation: 0,
        stage: 3,
        kind: 'unit-gate-det',
        unitId: 'core',
        startedAt: '2026-12-14T10:01:00.000Z',
      });
      // Gen-0 old shard that must NOT be counted in Gen-1!
      const oldGenShard = spLedger.startSpan({
        sessionId: 'ses-dead-1',
        generation: 0,
        stage: 3,
        kind: 'unit-audit-shard',
        unitId: 'core',
        startedAt: '2026-12-14T10:01:10.000Z',
      });
      spLedger.endSpan(oldGenShard, { status: 'ok', endedAt: '2026-12-14T10:01:20.000Z' });

      // Stage 5 substep label check
      const s5E2e = spLedger.startSpan({
        sessionId: 'ses-dead-1',
        generation: 0,
        stage: 5,
        kind: 'stage5-e2e',
        startedAt: '2026-12-14T10:01:30.000Z',
      });
      spLedger.endSpan(s5E2e, { status: 'ok', endedAt: '2026-12-14T10:01:40.000Z' });

      // Bump to Gen-1, but keep the crashed span unreconciled in a separate test first?
      // Wait: bumpGeneration interrupts Gen-0 spans, so insert a dead Gen-1 session with unreconciled span!
      spLedger.bumpGeneration('a'.repeat(40), 'gen1');
      spLedger.upsertUnit(1, { unitId: 'core', targetPath: 'crates/core', status: 'in-progress' });
      spLedger.startSession({
        sessionId: 'ses-dead-g1',
        generation: 1,
        pid: 99998,
        hostname: 'sp-host',
        command: 'resume',
        startedAt: '2026-12-14T11:00:00.000Z',
      });
      spLedger.heartbeatSession('ses-dead-g1', { now: '2026-12-14T11:02:00.000Z' });
      spLedger.startSpan({
        sessionId: 'ses-dead-g1',
        generation: 1,
        stage: 3,
        kind: 'unit-wip-health',
        unitId: 'core',
        startedAt: '2026-12-14T11:01:30.000Z',
      });

      // Live session 2 in Gen-1 with Round 1 (completed) and Round 2 (active) audit spans
      spLedger.startSession({
        sessionId: 'ses-live-g1',
        generation: 1,
        pid: 55555,
        hostname: 'sp-host',
        command: 'resume',
        startedAt: '2026-12-14T12:00:00.000Z',
      });
      const r1Audit = spLedger.startSpan({
        sessionId: 'ses-live-g1',
        generation: 1,
        stage: 3,
        kind: 'unit-gate-audit',
        unitId: 'core',
        startedAt: '2026-12-14T12:00:10.000Z',
      });
      const r1Shard = spLedger.startSpan({
        sessionId: 'ses-live-g1',
        generation: 1,
        parentSpanId: r1Audit,
        stage: 3,
        kind: 'unit-audit-shard',
        unitId: 'core',
        startedAt: '2026-12-14T12:00:11.000Z',
      });
      spLedger.endSpan(r1Shard, { status: 'failed', endedAt: '2026-12-14T12:00:20.000Z' });
      spLedger.endSpan(r1Audit, { status: 'failed', endedAt: '2026-12-14T12:00:25.000Z' });

      // Active Round 2 audit with 1 done shard + 1 running shard
      const r2Audit = spLedger.startSpan({
        sessionId: 'ses-live-g1',
        generation: 1,
        stage: 3,
        kind: 'unit-gate-audit',
        unitId: 'core',
        startedAt: '2026-12-14T12:01:00.000Z',
      });
      const r2Shard1 = spLedger.startSpan({
        sessionId: 'ses-live-g1',
        generation: 1,
        parentSpanId: r2Audit,
        stage: 3,
        kind: 'unit-audit-shard',
        unitId: 'core',
        startedAt: '2026-12-14T12:01:01.000Z',
      });
      spLedger.endSpan(r2Shard1, { status: 'ok', endedAt: '2026-12-14T12:01:10.000Z' });
      spLedger.startSpan({
        sessionId: 'ses-live-g1',
        generation: 1,
        parentSpanId: r2Audit,
        stage: 3,
        kind: 'unit-audit-shard',
        unitId: 'core',
        startedAt: '2026-12-14T12:01:11.000Z',
      });
    } finally {
      spLedger.close();
    }
    await writeJson(join(spanDir, 'run.lock'), {
      version: 1,
      projectName: 'sp-proj',
      runId: 'run-sp-1',
      pid: 55555,
      hostname: 'sp-host',
      acquiredAt: '2026-12-14T12:00:00.000Z',
    });

    // Advance `now` to 18:00:00Z (6 hours later) — crashed substep must stay capped at 30_000ms & 'interrupted'!
    const spSnap = await projectRunState(spanDir, {
      fallbackProjectName: 'sp-proj',
      hostname: 'sp-host',
      isPidAlive: (pid) => pid === 55555,
      now: () => Date.parse('2026-12-14T18:00:00.000Z'),
    });
    const crashedSub = spSnap?.stages?.find((s) => s.stage === 3)?.substeps.find((sub) => sub.kind === 'unit-wip-health');
    expect(crashedSub).toMatchObject({ status: 'interrupted', durationMs: 30_000 });
    expect(spSnap?.stages?.find((s) => s.stage === 5)?.substeps.find((sub) => sub.kind === 'stage5-e2e')?.label).toBe('E2E Verification');
    // Round 2 audit has 1 done / 2 total (NOT 3/4 counting Gen-0 + Round 1!)
    expect(spSnap?.unitTelemetry?.['core']?.activePhase).toBe('Audit 1/2');

    // Timeline also projects the crashed span as 'interrupted' with 30_000ms duration
    const tl = await loadTimelinePayload(spanDir, {
      fallbackProjectName: 'sp-proj',
      hostname: 'sp-host',
      isPidAlive: (pid) => pid === 55555,
      now: () => Date.parse('2026-12-14T18:00:00.000Z'),
    });
    const tlCrashed = tl.units.find((u) => u.unitId === 'core')?.spans.find((s) => s.kind === 'unit-wip-health');
    expect(tlCrashed).toMatchObject({ status: 'interrupted', durationMs: 30_000 });
  });

  it('bounds unreconciled crashed unit/task spans in node telemetry both when a new session is active and offline', async () => {
    const dir = await makeTempDir('crashed-node-telemetry');
    const plan = makePlan();
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), plan);

    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-crashed-node',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 1,
      });
      ledger.upsertUnit(1, { unitId: 'core', targetPath: 'crates/core', status: 'in-progress' });
      ledger.upsertTask(1, { taskId: 't1', unitId: 'core', ownedPaths: ['crates/core/src/types.rs'], dependsOn: [], status: 'pending' });

      // Crashed session active for 60s (10:00:00Z -> 10:01:00Z)
      ledger.startSession({
        sessionId: 'ses-crashed',
        generation: 1,
        command: 'run',
        pid: 41111,
        hostname: 'node-host',
        startedAt: '2026-12-14T10:00:00.000Z',
      });
      ledger.endSession('ses-crashed', {
        status: 'crashed',
        endedAt: '2026-12-14T10:01:00.000Z',
      });

      // Unreconciled running unit span (started 10:00:10Z -> bounded to 50_000ms)
      ledger.startSpan({
        sessionId: 'ses-crashed',
        generation: 1,
        stage: 3,
        kind: 'unit',
        unitId: 'core',
        startedAt: '2026-12-14T10:00:10.000Z',
      });
      // Unreconciled running task span (started 10:00:15Z -> bounded to 45_000ms)
      ledger.startSpan({
        sessionId: 'ses-crashed',
        generation: 1,
        stage: 3,
        kind: 'task',
        unitId: 'core',
        taskId: 't1',
        startedAt: '2026-12-14T10:00:15.000Z',
      });

      // New resumed session starts 2 hours later (12:00:00Z)
      ledger.startSession({
        sessionId: 'ses-resumed',
        generation: 1,
        command: 'resume',
        pid: 42222,
        hostname: 'node-host',
        startedAt: '2026-12-14T12:00:00.000Z',
      });
    } finally {
      ledger.close();
    }

    const lockPath = join(dir, 'run.lock');
    await writeJson(lockPath, {
      version: 1,
      projectName: 'crashed-node-proj',
      runId: 'run-crashed-node',
      pid: 42222,
      hostname: 'node-host',
      acquiredAt: '2026-12-14T12:00:00.000Z',
    });

    // While new session is running 6 hours later (16:00:00Z), crashed spans must NOT inflate to 6 hours
    const liveSnap = await projectRunState(dir, {
      fallbackProjectName: 'crashed-node-proj',
      hostname: 'node-host',
      isPidAlive: (pid) => pid === 42222,
      now: () => Date.parse('2026-12-14T16:00:00.000Z'),
    });
    expect(liveSnap?.unitTelemetry?.['core']?.activeWallMs).toBe(50_000);
    expect(liveSnap?.taskTelemetry?.['t1']?.durationMs).toBe(45_000);

    // Offline (no lock), crashed spans still report their bounded active duration (not 0)
    await rm(lockPath, { force: true });
    const offlineSnap = await projectRunState(dir, {
      fallbackProjectName: 'crashed-node-proj',
      hostname: 'node-host',
      isPidAlive: () => false,
      now: () => Date.parse('2026-12-14T16:00:00.000Z'),
    });
    expect(offlineSnap?.unitTelemetry?.['core']?.activeWallMs).toBe(50_000);
    expect(offlineSnap?.taskTelemetry?.['t1']?.durationMs).toBe(45_000);
  });

  it('does not report completed in progress.json-only fallback when final safe point has activeLine: false', async () => {
    const dir = await makeTempDir('progress-only-inactive-final');
    await writeJson(join(dir, 'progress.json'), {
      projectName: 'fallback-proj',
      runId: 'run-fallback-1',
      generation: 2,
      currentStage: 3,
      stageLabel: 'Stage 3 — Unit Migration',
      startedAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:30:00.000Z',
      wallTimeMs: 1_800_000,
      activeWorkers: 0,
      tasksTotal: 2,
      tasksCompleted: 1,
      tasksFailed: 0,
      tasksRunning: 0,
      unitsTotal: 1,
      unitsCertified: 0,
      unitsProvisional: 0,
      effectiveParallelWidth: 1,
      serializationRatio: 1,
      invocations: 3,
      inputTokens: 1000,
      cachedTokens: 0,
      outputTokens: 200,
      cacheHitRate: 0,
      costUsd: 0.05,
      mergeQueueWaitMs: 0,
      rebaseRetries: 0,
      discardedCandidates: 0,
      safePoints: [
        {
          name: 'init',
          kind: 'milestone',
          recordedAt: '2026-12-14T10:00:00.000Z',
          generation: 1,
          activeLine: true,
        },
        {
          name: 'final',
          kind: 'milestone',
          recordedAt: '2026-12-14T10:20:00.000Z',
          generation: 1,
          activeLine: false,
        },
      ],
      units: [
        {
          unitId: 'core',
          name: 'Core Library',
          dependsOn: [],
          status: 'in-progress',
          totalTasks: 2,
          completedTasks: 1,
        },
      ],
      tasks: [
        { taskId: 't1', unitId: 'core', name: 'T1', dependsOn: [], status: 'integrated' },
        { taskId: 't2', unitId: 'core', name: 'T2', dependsOn: ['t1'], status: 'pending' },
      ],
    });

    const snap = await projectRunState(dir, {
      fallbackProjectName: 'fallback-proj',
      now: () => Date.parse('2026-12-14T11:00:00.000Z'),
    });
    expect(snap).toBeDefined();
    expect(snap?.runStatus).not.toBe('completed');
    expect(snap?.runStatus).toBe('stopped');
  });

  it('projects completed and running wide-unit spine:/integrate: lifecycle statuses without inflating tasksTotal', async () => {
    const dir = await makeTempDir('lifecycle-status');
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), {
      units: [
        { id: 'wide-u', name: 'Wide Unit', targetPath: 'crates/wide-u', sourceFiles: ['a.c'], dependsOn: [] },
        { id: 'wide-u2', name: 'Wide Unit 2', targetPath: 'crates/wide-u2', sourceFiles: ['b.c'], dependsOn: [] },
      ],
      tasks: [
        { id: 'w1', unitId: 'wide-u', name: 'W1', dependsOn: [], estimatedLines: 4000, ownedPaths: ['a1.rs'], sourceFiles: ['a.c'], symbolNames: [], acceptanceCriteria: [], description: '' },
        { id: 'w2', unitId: 'wide-u', name: 'W2', dependsOn: [], estimatedLines: 4000, ownedPaths: ['a2.rs'], sourceFiles: ['a.c'], symbolNames: [], acceptanceCriteria: [], description: '' },
        { id: 'w3', unitId: 'wide-u', name: 'W3', dependsOn: [], estimatedLines: 4000, ownedPaths: ['a3.rs'], sourceFiles: ['a.c'], symbolNames: [], acceptanceCriteria: [], description: '' },
        { id: 'w4', unitId: 'wide-u2', name: 'W4', dependsOn: [], estimatedLines: 4000, ownedPaths: ['b1.rs'], sourceFiles: ['b.c'], symbolNames: [], acceptanceCriteria: [], description: '' },
        { id: 'w5', unitId: 'wide-u2', name: 'W5', dependsOn: [], estimatedLines: 4000, ownedPaths: ['b2.rs'], sourceFiles: ['b.c'], symbolNames: [], acceptanceCriteria: [], description: '' },
        { id: 'w6', unitId: 'wide-u2', name: 'W6', dependsOn: [], estimatedLines: 4000, ownedPaths: ['b3.rs'], sourceFiles: ['b.c'], symbolNames: [], acceptanceCriteria: [], description: '' },
      ],
      effectiveParallelWidth: 3,
      serializationRatio: 0.2,
    });

    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({ runId: 'r-lc', planHash: 'ph', activeCommit: 'c0', status: 'running' });
      ledger.upsertUnit(0, { unitId: 'wide-u', targetPath: 'crates/wide-u', status: 'in-progress' });
      ledger.upsertUnit(0, { unitId: 'wide-u2', targetPath: 'crates/wide-u2', status: 'in-progress' });
      for (const [id, u] of [
        ['w1', 'wide-u'], ['w2', 'wide-u'], ['w3', 'wide-u'],
        ['w4', 'wide-u2'], ['w5', 'wide-u2'], ['w6', 'wide-u2'],
      ] as const) {
        ledger.upsertTask(0, { taskId: id, unitId: u, ownedPaths: [], dependsOn: [], status: 'pending' });
        ledger.markTaskWipCompleted(0, id, u, true);
      }
      // wide-u finished integration and entered Unit Gate audit before a span was recorded.
      ledger.recordInvocation({
        id: 'inv-int-1',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 'integrate:wide-u',
        unitId: 'wide-u',
        model: 'gpt-6.2-sol',
        attempt: 1,
        inputTokens: 1000,
        cachedTokens: 500,
        outputTokens: 200,
        costUsd: 0.42,
        durationMs: 90_000,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T10:10:00.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-unit-aud-1',
        generation: 0,
        stage: 3,
        role: 'auditor',
        unitId: 'wide-u',
        model: 'gpt-6.2-sol',
        attempt: 1,
        inputTokens: 800,
        cachedTokens: 400,
        outputTokens: 100,
        costUsd: 0.25,
        durationMs: 45_000,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T10:15:00.000Z',
      });
      // wide-u2 has an explicit ok integrate span
      const spId = ledger.startSpan({
        generation: 0,
        stage: 3,
        kind: 'integrate',
        unitId: 'wide-u2',
        taskId: 'integrate:wide-u2',
        startedAt: '2026-12-14T10:05:00.000Z',
      });
      ledger.endSpan(spId, { status: 'ok', endedAt: '2026-12-14T10:08:00.000Z' });
    } finally {
      ledger.close();
    }

    const snap = await projectRunState(dir, {
      fallbackProjectName: 'lc-proj',
      now: () => Date.parse('2026-12-14T10:20:00.000Z'),
    });
    expect(snap).toBeDefined();
    expect(snap!.tasksTotal).toBe(6);
    expect(snap!.lifecycleTasks?.['spine:wide-u']).toBe('integrated');
    expect(snap!.lifecycleTasks?.['integrate:wide-u']).toBe('integrated');
    expect(snap!.lifecycleTasks?.['integrate:wide-u2']).toBe('integrated');
    expect(snap!.taskTelemetry?.['integrate:wide-u']?.costUsd).toBe(0.42);
    expect(snap!.taskTelemetry?.['integrate:wide-u']?.durationMs).toBe(90_000);

    const { computeUnitScopedTaskGraphLayout, computeTaskGraphLayout } = await import(
      '../../src/observability/graph-layout.js'
    );
    const scoped = await computeUnitScopedTaskGraphLayout(snap!, 'wide-u', {
      telemetry: { tasks: snap!.taskTelemetry },
    });
    const integrateNode = scoped.nodes.find((n) => n.taskId === 'integrate:wide-u');
    expect(integrateNode?.state).toBe('integrated');
    expect(integrateNode?.costUsd).toBe(0.42);

    const compound = await computeTaskGraphLayout(snap!);
    expect(compound.nodes.find((n) => n.taskId === 'integrate:wide-u2')?.state).toBe('integrated');
    expect(compound.plannedStateCounts.integrated).toBe(6);
  });

  it('projects stage4-wave container, K parallel stage4-wave-worker children, and stage4-wave-merge span cleanly in activeAgents, substeps, and inspector trace', async () => {
    const dir = await makeTempDir('stage4-wave-telemetry');
    const agentsDir = join(dir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });
    const ledger = new RunLedger(join(dir, 'run.db'));
    let waveId = '';
    try {
      ledger.initRun({
        runId: 'run-s4-wave-tel',
        planHash: 'p'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.startSession({
        sessionId: 'ses-wave',
        generation: 0,
        pid: 61616,
        hostname: 'wave-host',
        command: 'run',
        startedAt: '2026-12-14T18:00:00.000Z',
      });
      waveId = ledger.startSpan({
        sessionId: 'ses-wave',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave',
        label: 'Stage 4 parallel wave round 1 (3 clusters)',
        startedAt: '2026-12-14T18:01:00.000Z',
        meta: { attempt: 1, clusterCount: 3 },
      });
      ledger.startSpan({
        sessionId: 'ses-wave',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: waveId,
        label: 'Cluster 1/3: alpha',
        startedAt: '2026-12-14T18:01:01.000Z',
        meta: { clusterId: 'cluster-1', clusterIndex: 0, label: 'alpha', families: ['alpha'], itemCount: 5 },
      });
      ledger.startSpan({
        sessionId: 'ses-wave',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: waveId,
        label: 'Cluster 2/3: beta',
        startedAt: '2026-12-14T18:01:02.000Z',
        meta: { clusterId: 'cluster-2', clusterIndex: 1, label: 'beta', families: ['beta'], itemCount: 4 },
      });
      const doneWorker = ledger.startSpan({
        sessionId: 'ses-wave',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: waveId,
        label: 'Cluster 3/3: gamma',
        startedAt: '2026-12-14T18:01:03.000Z',
        meta: { clusterId: 'cluster-3', clusterIndex: 2, label: 'gamma', families: ['gamma'], itemCount: 2 },
      });
      ledger.endSpan(doneWorker, {
        status: 'ok',
        endedAt: '2026-12-14T18:01:43.000Z',
        meta: { invocationId: 'inv-gamma', costUsd: 0.25, workerStatus: 'candidate' },
      });
      ledger.recordInvocation({
        id: 'inv-gamma',
        generation: 0,
        stage: 4,
        role: 'resolver',
        model: 'sonnet',
        attempt: 1,
        inputTokens: 1000,
        cachedTokens: 500,
        outputTokens: 200,
        costUsd: 0.25,
        durationMs: 40_000,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'ses-wave',
        startedAt: '2026-12-14T18:01:03.000Z',
        createdAt: '2026-12-14T18:01:43.000Z',
      });
      const mergeSpan = ledger.startSpan({
        sessionId: 'ses-wave',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-merge',
        parentSpanId: waveId,
        label: 'Serialized 3-way merge & verification',
        startedAt: '2026-12-14T18:01:45.000Z',
      });
      ledger.endSpan(mergeSpan, {
        status: 'ok',
        endedAt: '2026-12-14T18:01:55.000Z',
        meta: { promotedCount: 2, skippedCount: 1 },
      });
      // Deterministic running merge span must NOT be emitted as an LLM activeAgent
      ledger.startSpan({
        sessionId: 'ses-wave',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-merge',
        parentSpanId: waveId,
        label: 'Live deterministic merge check',
        startedAt: '2026-12-14T18:01:58.000Z',
      });
    } finally {
      ledger.close();
    }

    await writeJson(join(dir, 'run.lock'), {
      version: 1,
      projectName: 'wave-tel-proj',
      runId: 'run-s4-wave-tel',
      pid: 61616,
      hostname: 'wave-host',
      acquiredAt: '2026-12-14T18:00:00.000Z',
    });
    await writeJson(join(agentsDir, 'inv-alpha.meta.json'), {
      id: 'inv-alpha', stage: 4, role: 'resolver', model: 'sonnet', attempt: 1, status: 'running',
      pid: 61616, hostname: 'wave-host', sessionId: 'ses-wave', generation: 0,
      startedAt: '2026-12-14T18:01:01.200Z',
    });

    const snap = await projectRunState(dir, {
      fallbackProjectName: 'wave-tel-proj',
      hostname: 'wave-host',
      isPidAlive: (pid) => pid === 61616,
      now: () => Date.parse('2026-12-14T18:02:00.000Z'),
    });
    expect(snap).toBeDefined();
    // 1 live .meta.json matched to Cluster 1 + 1 live leaf span for Cluster 2
    // (stage4-wave container and deterministic stage4-wave-merge are NOT emitted as LLM activeAgents!)
    expect(snap!.activeWorkers).toBe(2);
    expect(snap!.activeAgents!.map((a) => a.label)).toEqual([
      'Cluster 1/3: alpha',
      'Cluster 2/3: beta',
    ]);

    const s4Substeps = snap!.stages!.find((s) => s.stage === 4)!.substeps;
    expect(s4Substeps.find((s) => s.kind === 'stage4-wave')?.label).toBe('Parallel Waves');
    expect(s4Substeps.find((s) => s.kind === 'stage4-wave-worker')?.label).toBe('Wave Cluster Workers');
    expect(s4Substeps.find((s) => s.kind === 'stage4-wave-merge')?.label).toBe('Wave 3-Way Merge');

    const stage4Detail = await loadEntityInspection(dir, 'stage', '4', {
      hostname: 'wave-host',
      isPidAlive: (pid) => pid === 61616,
    });
    const waveTrace = stage4Detail.trace.find((t) => t.id === waveId);
    expect(waveTrace?.subtitle).toBe('stage4-wave · 3 clusters');
    // No duplicate INV row alongside stage4-wave-worker SPAN for inv-gamma
    const gammaRows = stage4Detail.trace.filter((t) => t.invocationId === 'inv-gamma' || t.id === 'inv-gamma');
    expect(gammaRows).toHaveLength(1);
    expect(gammaRows[0]?.kind).toBe('span');
    const childTraces = stage4Detail.trace.filter((t) => t.parentSpanId === waveId);
    expect(childTraces).toHaveLength(5); // 3 worker children + 2 merge children
    expect(childTraces.find((t) => t.title.includes('gamma'))).toMatchObject({
      invocationId: 'inv-gamma',
      costUsd: 0.25,
      subtitle: 'gamma · 2 items · candidate',
    });
    expect(childTraces.find((t) => t.title.includes('3-way merge'))?.subtitle).toBe('2 promoted · 1 deferred');
  });

  it('projects exact activeAgents count for multi-shard Stage 4 audit without double-counting stage4-audit container or shadowing workspace-seam', async () => {
    const dir = await makeTempDir('stage4-audit-shards-active-agents');
    const agentsDir = join(dir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-s4-audit-tel',
        planHash: 'p'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.startSession({
        sessionId: 'ses-audit',
        generation: 0,
        pid: 62626,
        hostname: 'audit-host',
        command: 'run',
        startedAt: '2026-12-14T19:00:00.000Z',
      });
      const auditContainerId = ledger.startSpan({
        sessionId: 'ses-audit',
        generation: 0,
        stage: 5,
        kind: 'stage5-audit',
        label: 'Cross-unit audit (verified)',
        startedAt: '2026-12-14T19:01:00.000Z',
        meta: { scopeLabel: 'verified', attempt: 1, shardCount: 3 },
      });
      ledger.startSpan({
        sessionId: 'ses-audit',
        generation: 0,
        stage: 5,
        kind: 'stage5-audit-shard',
        parentSpanId: auditContainerId,
        unitId: 'api',
        label: 'Cross-unit audit shard: public-boundary:api',
        startedAt: '2026-12-14T19:01:01.000Z',
      });
      ledger.startSpan({
        sessionId: 'ses-audit',
        generation: 0,
        stage: 5,
        kind: 'stage5-audit-shard',
        parentSpanId: auditContainerId,
        unitId: 'engine',
        label: 'Cross-unit audit shard: integrator:engine',
        startedAt: '2026-12-14T19:01:02.000Z',
      });
      ledger.startSpan({
        sessionId: 'ses-audit',
        generation: 0,
        stage: 5,
        kind: 'stage5-audit-shard',
        parentSpanId: auditContainerId,
        label: 'Cross-unit audit shard: workspace-seam',
        startedAt: '2026-12-14T19:01:03.000Z',
      });
    } finally {
      ledger.close();
    }

    await writeJson(join(dir, 'run.lock'), {
      version: 1,
      projectName: 'audit-tel-proj',
      runId: 'run-s4-audit-tel',
      pid: 62626,
      hostname: 'audit-host',
      acquiredAt: '2026-12-14T19:00:00.000Z',
    });
    // Live `.meta.json` for `api` unit shard must deduplicate cleanly with its span,
    // while `engine` and `workspace-seam` (unitId: undefined) remain visible and unshadowed.
    await writeJson(join(agentsDir, 'inv-audit-api.meta.json'), {
      id: 'inv-audit-api',
      stage: 5,
      role: 'auditor',
      unitId: 'api',
      model: 'sonnet',
      attempt: 1,
      status: 'running',
      pid: 62626,
      hostname: 'audit-host',
      sessionId: 'ses-audit',
      generation: 0,
      startedAt: '2026-12-14T19:01:01.100Z',
    });

    const snap = await projectRunState(dir, {
      fallbackProjectName: 'audit-tel-proj',
      hostname: 'audit-host',
      isPidAlive: (pid) => pid === 62626,
      now: () => Date.parse('2026-12-14T19:02:00.000Z'),
    });
    expect(snap).toBeDefined();
    expect(snap!.activeWorkers).toBe(3);
    expect(snap!.activeAgents).toHaveLength(3);
    expect(snap!.activeAgents!.map((a) => a.unitId)).toEqual(['api', 'engine', undefined]);
    expect(snap!.activeAgents!.some((a) => a.label.includes('workspace-seam'))).toBe(true);
    expect(snap!.activeAgents!.some((a) => a.label.includes('Cross-unit audit (verified)'))).toBe(false);

    const s5Substeps = snap!.stages!.find((s) => s.stage === 5)!.substeps;
    expect(s5Substeps.find((s) => s.kind === 'stage5-audit')?.label).toBe('Cross-Unit Audit');
    expect(s5Substeps.find((s) => s.kind === 'stage5-audit-shard')?.label).toBe('Cross-Unit Audit Shards');
  });

  it('projects live stage4-diff-audit spans as Diff-Scoped Audit with auditor role', async () => {
    const dir = await makeTempDir('stage4-diff-audit-projector');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-s4-diff-audit',
        planHash: 'p'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.startSession({
        sessionId: 'ses-diff',
        generation: 0,
        pid: 63636,
        hostname: 'diff-host',
        command: 'run',
        startedAt: '2026-12-14T20:00:00.000Z',
      });
      ledger.startSpan({
        sessionId: 'ses-diff',
        generation: 0,
        stage: 4,
        kind: 'stage4-diff-audit',
        label: 'Diff-scoped parity audit (verified, round 1)',
        startedAt: '2026-12-14T20:01:00.000Z',
      });
    } finally {
      ledger.close();
    }

    await writeJson(join(dir, 'run.lock'), {
      version: 1,
      projectName: 'diff-proj',
      runId: 'run-s4-diff-audit',
      pid: 63636,
      hostname: 'diff-host',
      acquiredAt: '2026-12-14T20:00:00.000Z',
    });

    const snap = await projectRunState(dir, {
      fallbackProjectName: 'diff-proj',
      hostname: 'diff-host',
      isPidAlive: (pid) => pid === 63636,
      now: () => Date.parse('2026-12-14T20:02:00.000Z'),
    });
    expect(snap).toBeDefined();
    expect(snap!.activeWorkers).toBe(1);
    expect(snap!.activeAgents).toHaveLength(1);
    expect(snap!.activeAgents![0]).toMatchObject({
      role: 'auditor',
      label: 'Diff-scoped parity audit (verified, round 1)',
    });
    const s4Substeps = snap!.stages!.find((s) => s.stage === 4)!.substeps;
    expect(s4Substeps.find((s) => s.kind === 'stage4-diff-audit')?.label).toBe('Diff-Scoped Audit');
  });

  it('preserves activePhase for live spine/integrate/task spans during local verification without inflating activeAgents', async () => {
    const dir = await makeTempDir('span-local-verify-phases');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({ runId: 'run-v', planHash: 'p'.repeat(64), activeCommit: 'a'.repeat(40), status: 'running', generation: 0 });
      ledger.startSession({ sessionId: 'ses-v', generation: 0, pid: 88888, hostname: 'v-host', command: 'run', startedAt: '2026-12-14T12:00:00.000Z' });
      for (const uid of ['u-sp', 'u-in', 'u-tk']) {
        ledger.upsertUnit(0, { unitId: uid, targetPath: `crates/${uid}`, status: 'in-progress' });
      }
      ledger.startSpan({ sessionId: 'ses-v', generation: 0, stage: 3, kind: 'spine', unitId: 'u-sp', taskId: 'spine:u-sp', startedAt: '2026-12-14T12:01:00.000Z' });
      ledger.startSpan({ sessionId: 'ses-v', generation: 0, stage: 3, kind: 'integrate', unitId: 'u-in', taskId: 'integrate:u-in', startedAt: '2026-12-14T12:01:00.000Z' });
      ledger.startSpan({ sessionId: 'ses-v', generation: 0, stage: 3, kind: 'task', unitId: 'u-tk', taskId: 'u-tk-t1', startedAt: '2026-12-14T12:01:00.000Z' });
    } finally {
      ledger.close();
    }
    await writeJson(join(dir, 'run.lock'), {
      version: 1, projectName: 'v-proj', runId: 'run-v', pid: 88888, hostname: 'v-host', acquiredAt: '2026-12-14T12:00:00.000Z',
    });

    const snap = await projectRunState(dir, {
      fallbackProjectName: 'v-proj',
      hostname: 'v-host',
      isPidAlive: (pid) => pid === 88888,
      now: () => Date.parse('2026-12-14T12:02:00.000Z'),
    });
    expect(snap!.activeWorkers).toBe(0);
    expect(snap!.activeAgents).toEqual([]);
    expect(snap!.unitTelemetry?.['u-sp']?.activePhase).toBe('Spine');
    expect(snap!.unitTelemetry?.['u-in']?.activePhase).toBe('Integrate');
    expect(snap!.unitTelemetry?.['u-tk']?.activePhase).toBe('Verifying 1');
  });

  it('serializes ProgressReporter progress.json writes and preserves cached stage4 across writeJsonSnapshot', async () => {
    const dir = await makeTempDir('progress-json-ordering');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({ runId: 'run-ord', planHash: 'p'.repeat(64), activeCommit: 'a'.repeat(40), status: 'running', generation: 0 });
      ledger.recordGateResult(0, {
        id: 'stage4:oracle:oracle-build',
        scopeKind: 'stage',
        scopeId: 'oracle',
        gateName: 'oracle-build',
        passed: true,
        treeOid: 'b'.repeat(40),
        durationMs: 120,
        findings: [],
        createdAt: '2026-12-14T12:01:00.000Z',
      });
    } finally {
      ledger.close();
    }

    const reporter = new ProgressReporter({ projectName: 'ord-proj', runId: 'run-ord', maxWorkers: 4 });
    reporter.setStage(4, 'Stage 4: Finalize & Certify');
    reporter.setActiveWorkers(2);

    // Overlap a full writeSnapshot (which reconciles Stage 4 + renders HTML) with rapid activeWorkers transitions
    const fullWrite = reporter.writeSnapshot(dir);
    reporter.setActiveWorkers(1);
    const jsonWrite1 = reporter.writeJsonSnapshot(dir);
    reporter.setActiveWorkers(0);
    const jsonWrite2 = reporter.writeJsonSnapshot(dir);
    await Promise.all([fullWrite, jsonWrite1, jsonWrite2]);

    const { readJson } = await import('../../src/util/fs.js');
    const persisted = await readJson<{ activeWorkers: number; stage4?: { rounds: readonly unknown[] } }>(join(dir, 'progress.json'));
    expect(persisted.activeWorkers).toBe(0);
    expect(persisted.stage4?.rounds).toHaveLength(1);

    // Subsequent writeJsonSnapshot still preserves cached stage4, and rewinding stage < 4 clears it
    reporter.setActiveWorkers(1);
    await reporter.writeJsonSnapshot(dir);
    const persistedAgain = await readJson<{ activeWorkers: number; stage4?: { rounds: readonly unknown[] } }>(join(dir, 'progress.json'));
    expect(persistedAgain.activeWorkers).toBe(1);
    expect(persistedAgain.stage4?.rounds).toHaveLength(1);

    reporter.setStage(3, 'Stage 3');
    await reporter.writeJsonSnapshot(dir);
    const rewound = await readJson<{ stage4?: unknown }>(join(dir, 'progress.json'));
    expect(rewound.stage4).toBeUndefined();
  });
});
