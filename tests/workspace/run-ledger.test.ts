import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ActiveRunLockError,
  RunLedger,
  RunLock,
  RunLockSet,
  StaleGenerationError,
  canonicalizeTargetPath,
  resolveCanonicalTargetLockPath,
} from '../../src/workspace/index.js';
import type { PromotionReceipt, UnitCertificate } from '../../src/spec/contracts.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'workspace-tests', 'run-ledger');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

function makeReceipt(overrides: Partial<PromotionReceipt> = {}): PromotionReceipt {
  return {
    version: 1,
    opId: overrides.opId ?? `op-${randomUUID().slice(0, 8)}`,
    runId: overrides.runId ?? 'run-1',
    generation: overrides.generation ?? 0,
    planHash: overrides.planHash ?? 'plan-hash-abc',
    kind: overrides.kind ?? 'task',
    ...(overrides.taskId !== undefined ? { taskId: overrides.taskId } : { taskId: 'task-1' }),
    ...(overrides.unitId !== undefined ? { unitId: overrides.unitId } : { unitId: 'unit-a' }),
    expectedParentCommit: overrides.expectedParentCommit ?? '1'.repeat(40),
    resultTreeOid: overrides.resultTreeOid ?? '2'.repeat(40),
    prerequisiteReceipts: overrides.prerequisiteReceipts ?? [],
    authoredDelta: overrides.authoredDelta ?? { added: ['src/a.ts'], modified: [], deleted: [] },
    wiringPaths: overrides.wiringPaths ?? [],
    gateEvidence: overrides.gateEvidence ?? [],
    timestamp: overrides.timestamp ?? new Date().toISOString(),
  };
}

function makeCert(unitId: string, generation: number, commitOid: string, treeOid: string): UnitCertificate {
  return {
    unitId,
    generation,
    planHash: 'plan-hash-abc',
    treeOid,
    commitOid,
    status: 'certified',
    unitVersion: 1,
    dependencyVersions: {},
    evidenceClass: 'unit-tests-only',
    prerequisiteContracts: {},
    checks: [
      {
        gateName: 'unit-build',
        tier: 1,
        passed: true,
        treeOid,
        durationMs: 42,
        findings: [],
      },
    ],
    certifiedAt: new Date().toISOString(),
  };
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('RunLedger (node:sqlite WAL + generation fencing)', () => {
  it('reads legacy ledgers without writing, then migrates without inventing token coverage', async () => {
    const path = join(await makeTempDir('metering-migration'), 'run.db');
    const old = new DatabaseSync(path);
    try {
      old.exec(`CREATE TABLE invocations (
        id TEXT PRIMARY KEY, generation INTEGER, stage INTEGER, role TEXT, task_id TEXT,
        unit_id TEXT, model TEXT, attempt INTEGER, input_tokens INTEGER, cached_tokens INTEGER,
        output_tokens INTEGER, cost_usd REAL, duration_ms INTEGER, transport_retries INTEGER,
        status TEXT, error TEXT, created_at TEXT);
        INSERT INTO invocations VALUES (
          'legacy', 0, 3, 'implementer', NULL, NULL, 'old-model', 1, 100, 80, 20, 1, 250, 0,
          'ok', NULL, '2026-01-01');`);
    } finally {
      old.close();
    }

    for (const readOnly of [true, false, false, true]) {
      const ledger = new RunLedger(path, { readOnly });
      try {
        expect(ledger.getTokenBudgetUsage()).toEqual({ totalTokens: 120, incompleteInvocations: 1 });
        const [row] = ledger.listInvocations();
        expect(row).not.toHaveProperty('usageStatus');
        expect(row).not.toHaveProperty('cacheWriteTokens');
        expect(ledger.getCostSummary()).toMatchObject({
          usageCoverage: { complete: 0, partial: 0, unavailable: 0, unknown: 1 },
          byModel: { 'old-model': { inputTokens: 100, costUsd: 1 } },
        });
      } finally {
        ledger.close();
      }
    }
  });

  it('settles an interrupted receipt exactly once and attributes mixed models without inflating budget or spend', async () => {
    const path = join(await makeTempDir('metering-settlement'), 'run.db');
    const draft = {
      id: 'dispatch', generation: 0, stage: 3, role: 'implementer', attempt: 1, model: 'requested',
      inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0,
      transportRetries: 0, status: 'failed', error: 'Process interrupted before usage was settled',
    } as const;
    const launch = new RunLedger(path);
    try {
      launch.initRun({ runId: 'mixed', planHash: 'plan', activeCommit: '1'.repeat(40) });
      expect(launch.getTokenBudgetUsage()).toEqual({ totalTokens: 0, incompleteInvocations: 0 });
      launch.beginInvocation(draft);
      expect(() => launch.beginInvocation(draft)).toThrow();
    } finally {
      launch.close();
    }
    const ledger = new RunLedger(path);
    try {
      expect(ledger.getTokenBudgetUsage()).toEqual({ totalTokens: 0, incompleteInvocations: 1 });
      expect(ledger.listInvocations()).toMatchObject([{ pending: true, usageStatus: 'unavailable', status: 'failed', error: draft.error }]);
      const failures = ledger.getFailures();
      expect(failures.failedInvocations).toEqual([]);
      expect(failures.unsettledInvocations).toMatchObject([{ id: draft.id, status: 'unsettled', usageStatus: 'unavailable' }]);
      expect(failures.unsettledInvocations[0]).not.toHaveProperty('error');

      const usageByModel = {
        small: { input: 20, output: 5, cachedInput: 3, cacheWriteInput: 4, costUsd: 0.125 },
        large: { input: 40, output: 10, cachedInput: 6, cacheWriteInput: 9, costUsd: 0.25 },
      };
      const final = {
        ...draft, requestedModel: draft.model, model: 'small', inputTokens: 60, cachedTokens: 9,
        cacheWriteTokens: 13, outputTokens: 15, costUsd: 0.375, durationMs: 125,
        status: 'ok', error: undefined, usageStatus: 'complete', usageByModel,
      } as const;
      ledger.recordInvocation(final);
      expect(() => ledger.recordInvocation(final)).toThrow();
      expect(() => ledger.beginInvocation(draft)).toThrow();
      const [row] = ledger.listInvocations();
      expect(row).toMatchObject({ requestedModel: 'requested', model: 'small', usageByModel });
      expect(row).not.toHaveProperty('pending');
      expect(ledger.getTokenBudgetUsage()).toEqual({ totalTokens: 75, incompleteInvocations: 0 });

      ledger.bumpGeneration('2'.repeat(40), 'rewind');
      ledger.beginInvocation({ ...draft, id: 'lost', generation: 1 });
      ledger.recordInvocation({ ...draft, id: 'partial', generation: 1, usageStatus: 'partial', inputTokens: 19 });
      expect(ledger.getTokenBudgetUsage()).toEqual({ totalTokens: 94, incompleteInvocations: 2 });
      expect(ledger.getFailures(0).unsettledInvocations).toEqual([]);
      expect(ledger.getFailures(1)).toMatchObject({
        unsettledInvocations: [{ id: 'lost', status: 'unsettled' }],
        failedInvocations: [{ id: 'partial', status: 'failed' }],
      });
      expect(ledger.getCostSummary()).toMatchObject({
        invocations: 3, inputTokens: 79, outputTokens: 15, cachedTokens: 9, cacheWriteTokens: 13, costUsd: 0.375,
        usageCoverage: { complete: 1, partial: 1, unavailable: 1, unknown: 0 },
        byModel: {
          small: { invocations: 1, inputTokens: 20, outputTokens: 5, cacheWriteTokens: 4, costUsd: 0.125 },
          large: { invocations: 1, inputTokens: 40, outputTokens: 10, cacheWriteTokens: 9, costUsd: 0.25 },
          requested: { invocations: 2, inputTokens: 19, costUsd: 0 },
        },
        byRole: { implementer: { invocations: 3, costUsd: 0.375 } },
        byStage: { 3: { invocations: 3, durationMs: 125 } },
      });
    } finally {
      ledger.close();
    }
  });

  it('opens with WAL, FULL sync, foreign_keys, busy_timeout and persists across reopen', async () => {
    const dir = await makeTempDir('wal');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    try {
      expect(String(ledger.getPragma('journal_mode')).toLowerCase()).toBe('wal');
      expect(Number(ledger.getPragma('synchronous'))).toBe(2); // FULL
      expect(Number(ledger.getPragma('foreign_keys'))).toBe(1);
      expect(Number(ledger.getPragma('busy_timeout'))).toBe(5000);

      const meta = ledger.initRun({
        runId: 'run-wal',
        planHash: 'plan-1',
        activeCommit: 'a'.repeat(40),
      });
      expect(meta.generation).toBe(0);
      expect(meta.status).toBe('running');
    } finally {
      ledger.close();
    }

    const reopened = new RunLedger(dbPath);
    try {
      const meta = reopened.getRunMeta();
      expect(meta?.runId).toBe('run-wal');
      expect(meta?.activeCommit).toBe('a'.repeat(40));
      expect(meta?.generation).toBe(0);
    } finally {
      reopened.close();
    }
  });

  it('enforces strict generation fencing on every mutating method (StaleGenerationError)', async () => {
    const dir = await makeTempDir('fencing');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({ runId: 'run-fence', planHash: 'plan-1', activeCommit: '1'.repeat(40) });
      const nextGen = ledger.bumpGeneration('2'.repeat(40), 'test-rewind');
      expect(nextGen).toBe(1);

      const staleGen = 0;
      const receipt = makeReceipt({ generation: staleGen, runId: 'run-fence' });
      const cert = makeCert('unit-a', staleGen, '3'.repeat(40), '4'.repeat(40));

      expect(() =>
        ledger.recordPendingIntent(staleGen, {
          opId: receipt.opId,
          kind: 'task',
          taskId: 't1',
          unitId: 'unit-a',
          expectedParent: '1'.repeat(40),
          resultTree: '2'.repeat(40),
          receipt,
        }),
      ).toThrow(StaleGenerationError);

      expect(() =>
        ledger.commitIntent(staleGen, {
          opId: receipt.opId,
          commitOid: '5'.repeat(40),
          receipt,
        }),
      ).toThrow(StaleGenerationError);

      expect(() => ledger.abortIntent(staleGen, receipt.opId)).toThrow(StaleGenerationError);

      expect(() =>
        ledger.upsertUnit(staleGen, {
          unitId: 'unit-a',
          targetPath: 'src/a',
          status: 'pending',
        }),
      ).toThrow(StaleGenerationError);

      expect(() =>
        ledger.upsertTask(staleGen, {
          taskId: 't1',
          unitId: 'unit-a',
          ownedPaths: ['src/a.ts'],
          dependsOn: [],
          status: 'pending',
        }),
      ).toThrow(StaleGenerationError);

      expect(() =>
        ledger.recordAttempt(staleGen, {
          attemptId: 'att-1',
          taskId: 't1',
          baseCommit: '1'.repeat(40),
          status: 'failed',
        }),
      ).toThrow(StaleGenerationError);

      expect(() =>
        ledger.recordSafePoint(staleGen, {
          name: 'cut-1',
          generation: staleGen,
          kind: 'cut',
          commitOid: '2'.repeat(40),
          treeOid: '3'.repeat(40),
          unitCerts: [],
          createdAt: new Date().toISOString(),
        }),
      ).toThrow(StaleGenerationError);

      expect(() =>
        ledger.recordGateResult(staleGen, {
          id: 'g1',
          scopeKind: 'task',
          scopeId: 't1',
          gateName: 'build',
          treeOid: '3'.repeat(40),
          passed: true,
          findings: [],
        }),
      ).toThrow(StaleGenerationError);

      expect(() => ledger.saveFlowSnapshot(staleGen, 'main', { step: 1 })).toThrow(StaleGenerationError);
      expect(() => ledger.recordUnitCertificate(staleGen, cert)).toThrow(StaleGenerationError);
      expect(() =>
        ledger.upsertObligation(staleGen, {
          id: 'ob-1',
          kind: 'source-file',
          subject: 'src/a.c',
          status: 'open',
        }),
      ).toThrow(StaleGenerationError);
    } finally {
      ledger.close();
    }
  });

  it('preserves invocations and safe_points across bumpGeneration rewind while invalidating downstream projections', async () => {
    const dir = await makeTempDir('rewind');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      const c0 = '0'.repeat(40);
      const c1 = '1'.repeat(40);
      const c2 = '2'.repeat(40);
      const t1 = 'a'.repeat(40);
      const t2 = 'b'.repeat(40);

      ledger.initRun({ runId: 'run-rewind', planHash: 'plan-1', activeCommit: c0 });

      // Setup Unit B (certified at safe point) and Unit A (downstream uncertified).
      ledger.upsertUnit(0, { unitId: 'unit-b', packageName: 'pkg-b', targetPath: 'src/b', status: 'in-progress' });
      ledger.upsertUnit(0, { unitId: 'unit-a', packageName: 'pkg-a', targetPath: 'src/a', status: 'in-progress' });
      ledger.upsertTask(0, {
        taskId: 'B1',
        unitId: 'unit-b',
        ownedPaths: ['src/b/mod.ts'],
        dependsOn: [],
        status: 'integrated',
        integratedCommit: c1,
      });
      ledger.upsertTask(0, {
        taskId: 'A1',
        unitId: 'unit-a',
        ownedPaths: ['src/a/mod.ts'],
        dependsOn: [],
        status: 'integrated',
        integratedCommit: c2,
      });

      const certB = makeCert('unit-b', 0, c1, t1);
      ledger.recordUnitCertificate(0, certB);
      ledger.recordSafePoint(0, {
        name: 'cut-unit-b',
        generation: 0,
        kind: 'cut',
        commitOid: c1,
        treeOid: t1,
        unitCerts: [certB],
        createdAt: new Date().toISOString(),
      });
      ledger.saveFlowSnapshot(0, 'pipeline-main', { phase: 4, cursor: 'A1' });

      // Pending intent that will be aborted by rewind
      const pendingReceipt = makeReceipt({ opId: 'op-pending', runId: 'run-rewind', expectedParentCommit: c2, resultTreeOid: t2 });
      ledger.recordPendingIntent(0, {
        opId: 'op-pending',
        kind: 'task',
        taskId: 'A2',
        unitId: 'unit-a',
        expectedParent: c2,
        resultTree: t2,
        receipt: pendingReceipt,
      });

      // Record spend in generation 0
      ledger.recordInvocation({
        id: 'inv-1',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 'B1',
        unitId: 'unit-b',
        model: 'claude-sonnet-4.5',
        attempt: 1,
        inputTokens: 1000,
        cachedTokens: 200,
        outputTokens: 300,
        costUsd: 0.015,
        durationMs: 1200,
        transportRetries: 0,
        status: 'ok',
      });
      ledger.recordInvocation({
        id: 'inv-2',
        generation: 0,
        stage: 3,
        role: 'auditor',
        taskId: 'A1',
        unitId: 'unit-a',
        model: 'claude-opus-4.5',
        attempt: 1,
        inputTokens: 500,
        cachedTokens: 100,
        outputTokens: 150,
        costUsd: 0.025,
        durationMs: 800,
        transportRetries: 1,
        status: 'failed',
        error: 'timeout',
      });

      const gen1 = ledger.bumpGeneration(c1, 'rewind to cut-unit-b', {
        preservedUnitCerts: [certB],
      });
      expect(gen1).toBe(1);

      // Flow snapshot cleared, pending intent aborted
      expect(ledger.getFlowSnapshot('pipeline-main')).toBeUndefined();
      expect(ledger.getPendingIntents()).toHaveLength(0);

      // Unit B preserved as certified; Unit A reset to pending
      expect(ledger.getUnit('unit-b')?.status).toBe('certified');
      expect(ledger.getUnit('unit-b')?.certCommit).toBe(c1);
      expect(ledger.getUnit('unit-a')?.status).toBe('pending');
      expect(ledger.getUnit('unit-a')?.certCommit).toBeUndefined();

      // Task B1 preserved; Task A1 reset
      expect(ledger.getTask('B1')?.status).toBe('integrated');
      expect(ledger.getTask('B1')?.integratedCommit).toBe(c1);
      expect(ledger.getTask('A1')?.status).toBe('pending');
      expect(ledger.getTask('A1')?.integratedCommit).toBeUndefined();

      // Historical safe_points and invocations spend history preserved!
      expect(ledger.listSafePoints().map((sp) => sp.name)).toEqual(['cut-unit-b']);
      const cost = ledger.getCostSummary();
      expect(cost.invocations).toBe(2);
      expect(cost.costUsd).toBeCloseTo(0.04, 6);
      expect(cost.inputTokens).toBe(1500);
      expect(cost.byModel['claude-sonnet-4.5']?.invocations).toBe(1);
      expect(cost.byRole['auditor']?.costUsd).toBeCloseTo(0.025, 6);
      expect(cost.byStage[3]?.invocations).toBe(2);
    } finally {
      ledger.close();
    }
  });

  it('supports all inspection queries (obligations, gates, failures, receipts)', async () => {
    const dir = await makeTempDir('queries');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      const c0 = '0'.repeat(40);
      const c1 = '1'.repeat(40);
      const t1 = 'a'.repeat(40);
      ledger.initRun({ runId: 'run-q', planHash: 'plan-q', activeCommit: c0 });

      ledger.upsertUnit(0, { unitId: 'u1', targetPath: 'src/u1', status: 'in-progress' });
      ledger.upsertTask(0, {
        taskId: 'T1',
        unitId: 'u1',
        ownedPaths: ['src/u1/a.ts'],
        dependsOn: [],
        status: 'failed',
      });
      ledger.recordAttempt(0, {
        attemptId: 'att-1',
        taskId: 'T1',
        baseCommit: c0,
        status: 'failed',
        diagnostic: { reason: 'compile error' },
      });
      ledger.upsertObligation(0, {
        id: 'ob-1',
        kind: 'source-file',
        subject: 'src/legacy.c',
        ownerTaskId: 'T1',
        unitId: 'u1',
        status: 'open',
      });
      ledger.upsertObligation(0, {
        id: 'ob-2',
        kind: 'entry-point',
        subject: 'main',
        unitId: 'u1',
        status: 'discharged',
        evidenceTreeOid: t1,
        evidence: 'verified by test',
      });
      ledger.recordGateResult(0, {
        id: 'gr-1',
        scopeKind: 'task',
        scopeId: 'T1',
        gateName: 'compile',
        treeOid: t1,
        passed: false,
        findings: [{ id: 'f1', severity: 'critical', category: 'build', message: 'missing semi' }],
      });

      const receipt = makeReceipt({ opId: 'op-c1', runId: 'run-q', taskId: 'T1', unitId: 'u1', expectedParentCommit: c0, resultTreeOid: t1 });
      ledger.recordPendingIntent(0, {
        opId: 'op-c1',
        kind: 'task',
        taskId: 'T1',
        unitId: 'u1',
        expectedParent: c0,
        resultTree: t1,
        receipt,
      });
      expect(ledger.getPendingIntents()).toHaveLength(1);
      ledger.commitIntent(0, { opId: 'op-c1', commitOid: c1, receipt });
      // Idempotent second commit call succeeds cleanly
      ledger.commitIntent(0, { opId: 'op-c1', commitOid: c1, receipt });
      expect(ledger.getPendingIntents()).toHaveLength(0);
      expect(ledger.getCommittedReceipts()).toHaveLength(1);
      expect(ledger.getCommittedReceipts()[0]?.commitOid).toBe(c1);

      expect(ledger.listObligations({ status: 'open' })).toHaveLength(1);
      expect(ledger.listObligations({ status: 'discharged' })[0]?.evidence).toBe('verified by test');
      expect(ledger.listGateResults({ scopeKind: 'task', scopeId: 'T1' })).toHaveLength(1);
      expect(ledger.listUnits()).toHaveLength(1);
      expect(ledger.listTasks({ unitId: 'u1' })).toHaveLength(1);

      const failures = ledger.getFailures(0);
      expect(failures.failedTasks).toHaveLength(1);
      expect(failures.failedAttempts).toHaveLength(1);
      expect(failures.failedGates).toHaveLength(1);

      // clearPlanProjections retires stale skeleton-placeholder obligations while keeping Stage 0 obligations
      ledger.upsertObligation(0, {
        id: 'ob-skel-stale',
        kind: 'skeleton-placeholder',
        subject: 'src/u1/old.ts#old_fn',
        ownerTaskId: 'T1',
        unitId: 'u1',
        status: 'open',
      });
      ledger.clearPlanProjections(0);
      const remaining = ledger.listObligations();
      expect(remaining.filter((o) => o.kind === 'skeleton-placeholder')).toEqual([]);
      expect(remaining.filter((o) => o.kind === 'source-file')).toHaveLength(1);
      expect(remaining.filter((o) => o.kind === 'entry-point')).toHaveLength(1);

      // getLatestAttempt returns undefined when no attempt exists for a task/generation
      expect(ledger.getLatestAttempt('unknown-task', 0)).toBeUndefined();
      expect(ledger.getLatestAttempt('T1', 1)).toBeUndefined();

      // Record two attempts in gen 0 with the same future timestamp to verify deterministic latest ordering
      const sameTs = '2099-01-01T00:00:05.000Z';
      ledger.recordAttempt(0, {
        attemptId: 'att-2',
        taskId: 'T1',
        baseCommit: c0,
        authoredTree: t1,
        status: 'failed',
        diagnostic: { reason: 'test failed', ownedPaths: ['src/u1/a.ts'] },
        createdAt: sameTs,
      });
      ledger.recordAttempt(0, {
        attemptId: 'att-3',
        taskId: 'T1',
        baseCommit: c0,
        authoredTree: '9'.repeat(40),
        status: 'failed',
        diagnostic: { reason: 'audit failed', priorAuditSummary: '- missing check' },
        createdAt: sameTs,
      });
      const latest = ledger.getLatestAttempt('T1', 0);
      expect(latest?.attemptId).toBe('att-3');
      expect(latest?.authoredTree).toBe('9'.repeat(40));
      expect(latest?.diagnostic).toEqual({
        reason: 'audit failed',
        priorAuditSummary: '- missing check',
      });
    } finally {
      ledger.close();
    }
  });
});

describe('RunLock & RunLockSet', () => {
  it('acquires exclusive state and target locks, blocks active holders, and recovers stale PID locks', async () => {
    const dir = await makeTempDir('locks');
    const stateDir = join(dir, 'state');
    const targetDir = join(dir, 'target');
    const lockRootDir = join(dir, 'target-locks');
    await mkdir(targetDir, { recursive: true });

    const canonical = await canonicalizeTargetPath(join(targetDir, 'nested', 'leaf'));
    expect(canonical.endsWith(join('nested', 'leaf'))).toBe(true);

    const set1 = await RunLockSet.acquire({
      stateDir,
      targetPath: targetDir,
      projectName: 'demo',
      runId: 'run-1',
      targetLockDir: lockRootDir,
    });

    // Second acquisition against same stateDir fails with ActiveRunLockError
    await expect(
      RunLockSet.acquire({
        stateDir,
        targetPath: targetDir,
        projectName: 'demo',
        runId: 'run-2',
        targetLockDir: lockRootDir,
      }),
    ).rejects.toThrow(ActiveRunLockError);

    // Second acquisition against DIFFERENT stateDir but SAME target fails with ActiveRunLockError
    // and cleanly rolls back its state lock!
    const stateDir2 = join(dir, 'state-2');
    await expect(
      RunLockSet.acquire({
        stateDir: stateDir2,
        targetPath: targetDir,
        projectName: 'demo-2',
        runId: 'run-2',
        targetLockDir: lockRootDir,
      }),
    ).rejects.toThrow(ActiveRunLockError);

    await set1.release();

    // Write a stale lock with a dead PID and verify recovery
    const { lockPath } = await resolveCanonicalTargetLockPath(targetDir, lockRootDir);
    await writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        projectName: 'crashed',
        runId: 'old-run',
        pid: 999_999_999,
        hostname: (await import('node:os')).hostname(),
        acquiredAt: new Date(0).toISOString(),
      }),
    );

    const lock = new RunLock({
      lockPath,
      projectName: 'recovered',
      runId: 'run-3',
    });
    await lock.acquire();
    expect(lock.isAcquired()).toBe(true);
    lock.releaseSync();
    expect(lock.isAcquired()).toBe(false);

    // Corrupt lock file is recovered after grace window
    await writeFile(lockPath, '{not valid json');
    const lock2 = new RunLock({
      lockPath,
      projectName: 'recovered-corrupt',
      runId: 'run-4',
    });
    await lock2.acquire();
    expect(lock2.isAcquired()).toBe(true);
    await lock2.release();

    // RunLockSet.releaseSync() cleanly releases both locks
    const set2 = await RunLockSet.acquire({
      stateDir,
      targetPath: targetDir,
      projectName: 'demo-sync',
      runId: 'run-5',
      targetLockDir: lockRootDir,
    });
    set2.releaseSync();
    expect(set2.stateLock.isAcquired()).toBe(false);
    expect(set2.targetLock.isAcquired()).toBe(false);
  });
});
