import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'workspace', 'run-ledger');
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
  it('reads telemetry-only ledgers without writing, then migrates without inventing token coverage', async () => {
    const path = join(await makeTempDir('metering-migration'), 'run.db');
    const old = new DatabaseSync(path);
    try {
      old.exec(`CREATE TABLE invocations (
        id TEXT PRIMARY KEY, generation INTEGER, stage INTEGER, role TEXT, task_id TEXT,
        unit_id TEXT, model TEXT, attempt INTEGER, input_tokens INTEGER, cached_tokens INTEGER,
        output_tokens INTEGER, cost_usd REAL, duration_ms INTEGER, transport_retries INTEGER,
        status TEXT, error TEXT, session_id TEXT, started_at TEXT, created_at TEXT);
        INSERT INTO invocations VALUES (
          'legacy', 0, 3, 'implementer', NULL, NULL, 'old-model', 1, 100, 80, 20, 1, 250, 0,
          'ok', NULL, 'old-session', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.250Z');`);
    } finally {
      old.close();
    }

    for (const readOnly of [true, false, false, true]) {
      const ledger = new RunLedger(path, { readOnly });
      try {
        expect(ledger.getTokenBudgetUsage()).toEqual({ totalTokens: 120, incompleteInvocations: 1 });
        const [row] = ledger.listInvocations();
        expect(row).toMatchObject({ sessionId: 'old-session', startedAt: '2026-01-01T00:00:00.000Z' });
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

  it('resumes a metering-only v1 ledger, preserving the original dispatch timestamp and settled usage', async () => {
    const path = join(await makeTempDir('metering-v1'), 'run.db');
    const start = '2026-01-01T00:00:00.000Z';
    const end = '2026-01-01T00:00:03.000Z';
    const raw = new DatabaseSync(path);
    try {
      raw.exec(`CREATE TABLE invocations (
        id TEXT PRIMARY KEY, generation INTEGER, stage INTEGER, role TEXT, task_id TEXT,
        unit_id TEXT, model TEXT, attempt INTEGER, input_tokens INTEGER, cached_tokens INTEGER,
        output_tokens INTEGER, cost_usd REAL, duration_ms INTEGER, transport_retries INTEGER,
        status TEXT, error TEXT, created_at TEXT, requested_model TEXT, cache_write_tokens INTEGER,
        usage_status TEXT CHECK (usage_status IN ('complete', 'partial', 'unavailable')),
        usage_by_model_json TEXT, pending INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX invocation_budget_usage ON invocations (input_tokens, output_tokens, usage_status);
        PRAGMA user_version = 1;
        INSERT INTO invocations VALUES ('paid', 0, 3, 'implementer', NULL, NULL, 'm', 1, 6, 2, 4, 0.1, 100, 0,
          'ok', NULL, '${start}', 'm', 1, 'complete', NULL, 0);
        INSERT INTO invocations VALUES ('lost', 0, 3, 'implementer', NULL, NULL, 'm', 2, 0, 0, 0, 0, 0, 0,
          'failed', 'interrupted', '${start}', 'm', NULL, 'unavailable', NULL, 1);`);
    } finally {
      raw.close();
    }

    const reader = new RunLedger(path, { readOnly: true });
    try {
      expect(reader.getPragma('user_version')).toBe(1);
      expect(reader.getTokenBudgetUsage()).toEqual({ totalTokens: 10, incompleteInvocations: 1 });
      expect(reader.listInvocations().find(r => r.id === 'lost')).toMatchObject({ pending: true, startedAt: start });
    } finally {
      reader.close();
    }

    const writer = new RunLedger(path);
    try {
      expect(writer.getFailures().unsettledInvocations).toMatchObject([{ id: 'lost' }]);
      writer.recordInvocation({
        id: 'lost', generation: 0, stage: 3, role: 'implementer', model: 'm', attempt: 2,
        inputTokens: 8, cachedTokens: 0, outputTokens: 7, costUsd: 0.2, durationMs: 200,
        transportRetries: 0, status: 'ok', usageStatus: 'complete', createdAt: end,
      });
    } finally {
      writer.close();
    }

    const reopened = new RunLedger(path, { readOnly: true });
    try {
      expect(reopened.getTokenBudgetUsage()).toEqual({ totalTokens: 25, incompleteInvocations: 0 });
      expect(reopened.listInvocations()).toMatchObject([
        { id: 'paid', cacheWriteTokens: 1, costUsd: 0.1, usageStatus: 'complete' },
        { id: 'lost', startedAt: start, createdAt: end, costUsd: 0.2, usageStatus: 'complete' },
      ]);
    } finally {
      reopened.close();
    }
  });

  it('settles an interrupted receipt exactly once and attributes mixed models without inflating budget or spend', async () => {
    const path = join(await makeTempDir('metering-settlement'), 'run.db');
    const draft = {
      id: 'dispatch', generation: 0, stage: 3, role: 'implementer', attempt: 1, model: 'requested',
      inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0,
      transportRetries: 0, status: 'failed', error: 'Process interrupted before usage was settled',
    } as const;
    const start = '2026-01-01T00:00:00.000Z';
    const end = '2026-01-01T00:00:05.000Z';
    const dispatch = { ...draft, startedAt: start, createdAt: start, sessionId: 'original' };
    const launch = new RunLedger(path);
    try {
      launch.initRun({ runId: 'mixed', planHash: 'plan', activeCommit: '1'.repeat(40) });
      expect(launch.getTokenBudgetUsage()).toEqual({ totalTokens: 0, incompleteInvocations: 0 });
      launch.beginInvocation(dispatch);
      expect(() => launch.beginInvocation(dispatch)).toThrow();
    } finally {
      launch.close();
    }
    const ledger = new RunLedger(path);
    try {
      expect(ledger.getTokenBudgetUsage()).toEqual({ totalTokens: 0, incompleteInvocations: 1 });
      expect(ledger.listInvocations()).toMatchObject([{
        pending: true, usageStatus: 'unavailable', status: 'failed', error: draft.error, startedAt: start, sessionId: 'original',
      }]);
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
        status: 'ok', error: undefined, usageStatus: 'complete', usageByModel, createdAt: end,
      } as const;
      expect(() => ledger.recordInvocation({ ...final, generation: 1 })).toThrow();
      ledger.recordInvocation(final);
      expect(() => ledger.recordInvocation(final)).toThrow();
      expect(() => ledger.beginInvocation(draft)).toThrow();
      const [row] = ledger.listInvocations();
      expect(row).toMatchObject({
        requestedModel: 'requested', model: 'small', usageByModel, startedAt: start, createdAt: end, sessionId: 'original',
      });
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

  it('tracks run_sessions lifecycle, heartbeats, merge metrics rollup, and reconciles dead sessions + spans', async () => {
    const dir = await makeTempDir('sessions');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({ runId: 'run-sess', planHash: 'plan-1', activeCommit: '1'.repeat(40) });

      // 1. Completed session with merge metrics
      const s1 = ledger.startSession({
        sessionId: 'sess-1',
        generation: 0,
        pid: 1001,
        hostname: 'host-a',
        command: 'run',
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      expect(s1.exitStatus).toBe('running');
      expect(s1.lastHeartbeatAt).toBe('2026-01-01T00:00:00.000Z');

      ledger.heartbeatSession('sess-1', {
        now: '2026-01-01T00:00:10.000Z',
        mergeMetrics: { mergeQueueWaitMs: 120, rebaseRetries: 1, discardedCandidates: 0 },
      });
      ledger.endSession('sess-1', {
        status: 'completed',
        reason: 'all stages done',
        endedAt: '2026-01-01T00:01:00.000Z',
        mergeMetrics: { mergeQueueWaitMs: 300, rebaseRetries: 2, discardedCandidates: 1 },
      });

      // 2. Crashed session (dead PID on local host) with running and completed spans
      ledger.startSession({
        sessionId: 'sess-dead',
        generation: 0,
        pid: 2002,
        hostname: 'host-a',
        command: 'resume',
        fromSafePoint: 'skeleton',
        startedAt: '2026-01-01T00:02:00.000Z',
      });
      ledger.heartbeatSession('sess-dead', {
        now: '2026-01-01T00:02:30.000Z',
        mergeMetrics: { mergeQueueWaitMs: 50, rebaseRetries: 1, discardedCandidates: 2 },
      });
      const deadSpanId = ledger.startSpan({
        spanId: 'span-dead-running',
        sessionId: 'sess-dead',
        generation: 0,
        stage: 3,
        kind: 'task',
        label: 'Task T1',
        unitId: 'u1',
        taskId: 'T1',
        startedAt: '2026-01-01T00:02:10.000Z',
      });
      const deadDoneSpanId = ledger.startSpan({
        spanId: 'span-dead-ok',
        sessionId: 'sess-dead',
        generation: 0,
        stage: 3,
        kind: 'unit-gate-det',
        unitId: 'u1',
        startedAt: '2026-01-01T00:02:05.000Z',
      });
      ledger.endSpan(deadDoneSpanId, { status: 'ok', endedAt: '2026-01-01T00:02:09.000Z' });

      // 3. Alive PID on local host -> must remain untouched
      ledger.startSession({
        sessionId: 'sess-alive',
        generation: 0,
        pid: 3003,
        hostname: 'host-a',
        command: 'resume',
        startedAt: '2026-01-01T00:03:00.000Z',
      });
      const aliveSpanId = ledger.startSpan({
        spanId: 'span-alive-running',
        sessionId: 'sess-alive',
        generation: 0,
        stage: 3,
        kind: 'task',
        startedAt: '2026-01-01T00:03:05.000Z',
      });

      // 4. Remote host running session -> must remain untouched
      ledger.startSession({
        sessionId: 'sess-remote',
        generation: 0,
        pid: 4004,
        hostname: 'host-remote',
        command: 'resume',
        startedAt: '2026-01-01T00:04:00.000Z',
      });

      // 5. Excluded session (dead PID but excluded as current session) -> untouched
      ledger.startSession({
        sessionId: 'sess-excluded',
        generation: 0,
        pid: 5005,
        hostname: 'host-a',
        command: 'retry',
        startedAt: '2026-01-01T00:05:00.000Z',
      });

      const reconciled = ledger.reconcileDeadSessions({
        localHostname: 'host-a',
        isPidAlive: (pid) => pid === 3003,
        excludeSessionId: 'sess-excluded',
      });
      expect(reconciled).toBe(1);

      const sessions = ledger.listSessions();
      expect(sessions.map((s) => s.sessionId)).toEqual([
        'sess-1',
        'sess-dead',
        'sess-alive',
        'sess-remote',
        'sess-excluded',
      ]);
      const deadRow = sessions.find((s) => s.sessionId === 'sess-dead');
      expect(deadRow).toMatchObject({
        exitStatus: 'crashed',
        endedAt: '2026-01-01T00:02:30.000Z',
        exitReason: 'Process exited unexpectedly',
        fromSafePoint: 'skeleton',
      });
      expect(sessions.find((s) => s.sessionId === 'sess-alive')?.exitStatus).toBe('running');
      expect(sessions.find((s) => s.sessionId === 'sess-remote')?.exitStatus).toBe('running');
      expect(sessions.find((s) => s.sessionId === 'sess-excluded')?.exitStatus).toBe('running');

      const deadSpan = ledger.listSpans({ sessionId: 'sess-dead' }).find((s) => s.spanId === deadSpanId);
      expect(deadSpan).toMatchObject({
        status: 'interrupted',
        endedAt: '2026-01-01T00:02:30.000Z',
        durationMs: 20_000,
      });
      const deadDoneSpan = ledger.listSpans({ sessionId: 'sess-dead' }).find((s) => s.spanId === deadDoneSpanId);
      expect(deadDoneSpan).toMatchObject({ status: 'ok', durationMs: 4_000 });
      const aliveSpan = ledger.listSpans({ sessionId: 'sess-alive' }).find((s) => s.spanId === aliveSpanId);
      expect(aliveSpan?.status).toBe('running');

      // Cumulative merge metrics roll up across all sessions
      expect(ledger.getCumulativeMergeMetrics()).toEqual({
        mergeQueueWaitMs: 350,
        rebaseRetries: 3,
        discardedCandidates: 3,
      });
    } finally {
      ledger.close();
    }
  });

  it('tracks activity_spans, wip_completed, gate duration_ms, invocation started_at/session_id, and bumpGeneration cleanup', async () => {
    const dir = await makeTempDir('spans-wip');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      const c0 = '1'.repeat(40);
      const c1 = '2'.repeat(40);
      const t0 = '3'.repeat(40);
      ledger.initRun({ runId: 'run-tel', planHash: 'plan-1', activeCommit: c0 });

      ledger.upsertUnit(0, { unitId: 'u1', targetPath: 'crates/u1', status: 'in-progress' });
      ledger.upsertTask(0, {
        taskId: 'T1',
        unitId: 'u1',
        ownedPaths: ['crates/u1/src/a.rs'],
        dependsOn: [],
        status: 'pending',
      });
      ledger.upsertTask(0, {
        taskId: 'T2',
        unitId: 'u1',
        ownedPaths: ['crates/u1/src/b.rs'],
        dependsOn: ['T1'],
        status: 'integrated',
        integratedCommit: c1,
      });

      expect(ledger.getTask('T1')?.wipCompleted).toBe(false);
      ledger.markTaskWipCompleted(0, 'T1', 'u1', true);
      ledger.markTaskWipCompleted(0, 'T2', 'u1', true);
      expect(ledger.getTask('T1')).toMatchObject({ status: 'pending', wipCompleted: true });
      // Does not overwrite status = 'integrated'
      expect(ledger.getTask('T2')).toMatchObject({ status: 'integrated', wipCompleted: true });

      // Spans: start, end with meta merge, filter
      const parentId = ledger.startSpan({
        sessionId: 'sess-a',
        generation: 0,
        stage: 3,
        kind: 'unit',
        label: 'Unit u1',
        unitId: 'u1',
        startedAt: '2026-01-01T00:00:00.000Z',
        meta: { mode: 'wide-unit' },
      });
      const childId = ledger.startSpan({
        sessionId: 'sess-a',
        generation: 0,
        parentSpanId: parentId,
        stage: 3,
        kind: 'task',
        label: 'Task T1',
        unitId: 'u1',
        taskId: 'T1',
        startedAt: '2026-01-01T00:00:01.000Z',
        meta: { attempt: 1 },
      });
      ledger.endSpan(childId, {
        status: 'ok',
        endedAt: '2026-01-01T00:00:03.500Z',
        meta: { audited: true },
      });
      // Ending an unknown span is a safe no-op
      ledger.endSpan('missing-span', { status: 'failed' });

      const filtered = ledger.listSpans({ generation: 0, stage: 3, unitId: 'u1', taskId: 'T1', status: 'ok' });
      expect(filtered).toHaveLength(1);
      expect(filtered[0]).toMatchObject({
        spanId: childId,
        parentSpanId: parentId,
        durationMs: 2_500,
        meta: { attempt: 1, audited: true },
      });

      // Gate result duration_ms and session_id
      ledger.recordGateResult(0, {
        id: 'gate-dur-1',
        scopeKind: 'unit',
        scopeId: 'u1',
        gateName: 'unit-build:u1',
        treeOid: t0,
        passed: true,
        findings: [],
        durationMs: 412,
        sessionId: 'sess-a',
      });
      const gateRow = ledger.listGateResults({ scopeKind: 'unit', scopeId: 'u1' })[0];
      expect(gateRow).toMatchObject({ durationMs: 412, sessionId: 'sess-a' });

      // Invocations: explicit startedAt and auto-computed startedAt
      ledger.recordInvocation({
        id: 'inv-auto',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 'T1',
        unitId: 'u1',
        model: 'claude-sonnet-5.5',
        attempt: 1,
        inputTokens: 100,
        cachedTokens: 0,
        outputTokens: 50,
        costUsd: 0.01,
        durationMs: 2_500,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'sess-a',
        createdAt: '2026-01-01T00:00:10.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-explicit',
        generation: 0,
        stage: 3,
        role: 'auditor',
        taskId: 'T1',
        unitId: 'u1',
        model: 'claude-sonnet-5.5',
        attempt: 1,
        inputTokens: 100,
        cachedTokens: 0,
        outputTokens: 50,
        costUsd: 0.01,
        durationMs: 1_000,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'sess-a',
        startedAt: '2026-01-01T00:00:11.000Z',
        createdAt: '2026-01-01T00:00:12.000Z',
      });
      const invs = ledger.listInvocations();
      expect(invs.find((i) => i.id === 'inv-auto')).toMatchObject({
        sessionId: 'sess-a',
        startedAt: '2026-01-01T00:00:07.500Z',
      });
      expect(invs.find((i) => i.id === 'inv-explicit')).toMatchObject({
        sessionId: 'sess-a',
        startedAt: '2026-01-01T00:00:11.000Z',
      });

      // Safe points filtering by generation / maxGeneration
      ledger.recordSafePoint(0, {
        name: 'init',
        generation: 0,
        kind: 'stage',
        commitOid: c0,
        treeOid: t0,
        unitCerts: [],
        createdAt: '2026-01-01T00:00:00.000Z',
      });

      // bumpGeneration interrupts running spans from older generations and resets wip_completed
      const nextGen = ledger.bumpGeneration(c1, 'rewind', {
        preservedTaskIds: new Set(['T2']),
      });
      expect(nextGen).toBe(1);
      expect(ledger.getTask('T1')).toMatchObject({ status: 'pending', wipCompleted: false });
      expect(ledger.getTask('T2')).toMatchObject({ status: 'integrated', wipCompleted: true });
      const parentSpanAfter = ledger.listSpans({ generation: 0 }).find((s) => s.spanId === parentId);
      expect(parentSpanAfter?.status).toBe('interrupted');
      expect(parentSpanAfter?.endedAt).toBeDefined();
      expect(parentSpanAfter?.durationMs).toBeGreaterThanOrEqual(0);

      // Stale generation fence on markTaskWipCompleted
      expect(() => ledger.markTaskWipCompleted(0, 'T1', 'u1', true)).toThrow(StaleGenerationError);

      ledger.recordSafePoint(1, {
        name: 'skeleton',
        generation: 1,
        kind: 'stage',
        commitOid: c1,
        treeOid: t0,
        unitCerts: [],
        createdAt: '2026-01-01T00:05:00.000Z',
      });
      expect(ledger.listSafePoints()).toHaveLength(2);
      expect(ledger.listSafePoints({ generation: 1 }).map((sp) => sp.name)).toEqual(['skeleton']);
      expect(ledger.listSafePoints({ maxGeneration: 0 }).map((sp) => sp.name)).toEqual(['init']);
    } finally {
      ledger.close();
    }
  });

  it('opens legacy SQLite DBs lacking telemetry tables/columns cleanly in readOnly mode and migrates idempotently on writable open', async () => {
    const dir = await makeTempDir('legacy-db');
    const dbPath = join(dir, 'run.db');

    // Construct a legacy pre-telemetry run.db with old table schemas only
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE run_meta (
        run_id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        plan_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        active_commit TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE units (
        unit_id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        package_name TEXT,
        target_path TEXT NOT NULL,
        status TEXT NOT NULL,
        unit_version INTEGER NOT NULL DEFAULT 0,
        unit_commit TEXT,
        cert_commit TEXT,
        cert_tree TEXT,
        cert_json TEXT
      );
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        unit_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        owned_paths_json TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        status TEXT NOT NULL,
        integrated_commit TEXT,
        authored_tree TEXT,
        last_attempt_id TEXT
      );
      CREATE TABLE obligations (
        obligation_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        owner_task_id TEXT,
        unit_id TEXT,
        status TEXT NOT NULL,
        evidence_tree TEXT,
        evidence_json TEXT,
        waiver_reason TEXT
      );
      CREATE TABLE gate_results (
        id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        gate_name TEXT NOT NULL,
        tree_oid TEXT NOT NULL,
        passed INTEGER NOT NULL,
        findings_json TEXT NOT NULL,
        evidence_json TEXT,
        deferred INTEGER NOT NULL DEFAULT 0,
        deferral_reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE invocations (
        id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        stage INTEGER NOT NULL,
        role TEXT NOT NULL,
        task_id TEXT,
        unit_id TEXT,
        model TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        duration_ms INTEGER NOT NULL,
        transport_retries INTEGER NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO run_meta VALUES ('legacy-run', 0, 'hash', 'running', '${'1'.repeat(40)}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO tasks VALUES ('T1', 'u1', 0, '["a.rs"]', '[]', 'pending', NULL, NULL, NULL);
      INSERT INTO gate_results VALUES ('g1', 0, 'task', 'T1', 'build', '${'2'.repeat(40)}', 1, '[]', NULL, 0, NULL, '2026-01-01T00:00:01.000Z');
      INSERT INTO invocations VALUES ('i1', 0, 3, 'implementer', 'T1', 'u1', 'm1', 1, 10, 0, 5, 0.01, 500, 0, 'ok', NULL, '2026-01-01T00:00:02.000Z');
    `);
    raw.close();

    // 1. Read-only open MUST NOT execute DDL and MUST return defaults for missing tables/columns
    const ro = new RunLedger(dbPath, { readOnly: true });
    try {
      expect(ro.listSessions()).toEqual([]);
      expect(ro.listSpans()).toEqual([]);
      expect(ro.getCumulativeMergeMetrics()).toEqual({
        mergeQueueWaitMs: 0,
        rebaseRetries: 0,
        discardedCandidates: 0,
      });
      expect(ro.listTasks()).toMatchObject([{ taskId: 'T1', wipCompleted: false }]);
      expect(ro.getTask('T1')).toMatchObject({ taskId: 'T1', wipCompleted: false });
      expect(ro.listGateResults()).toMatchObject([{ id: 'g1', durationMs: 0 }]);
      expect(ro.listGateResults()[0]?.sessionId).toBeUndefined();
      expect(ro.listInvocations()).toMatchObject([{ id: 'i1', durationMs: 500 }]);
      expect(ro.listInvocations()[0]?.sessionId).toBeUndefined();
      expect(ro.listInvocations()[0]?.startedAt).toBeUndefined();
      expect(ro.listStage4AuditShards(0, 'verified')).toEqual([]);
      expect(ro.listStage4Findings(0, 'verified')).toEqual([]);
    } finally {
      ro.close();
    }

    // 2. Writable open idempotently migrates schema and preserves existing rows
    const rw = new RunLedger(dbPath);
    try {
      expect(rw.getTask('T1')?.wipCompleted).toBe(false);
      rw.markTaskWipCompleted(0, 'T1', 'u1', true);
      expect(rw.getTask('T1')?.wipCompleted).toBe(true);
      rw.startSession({
        sessionId: 'migrated-sess',
        generation: 0,
        pid: process.pid,
        hostname: 'localhost',
        command: 'resume',
      });
      expect(rw.listSessions()).toHaveLength(1);
      rw.upsertObligation(0, {
        id: 'ob-mig',
        kind: 'source-file',
        subject: 'a.c',
        status: 'open',
      });
      expect(rw.listObligations()).toHaveLength(1);
    } finally {
      rw.close();
    }

    // Re-opening writable a second time is completely idempotent
    const rw2 = new RunLedger(dbPath);
    try {
      expect(rw2.getTask('T1')?.wipCompleted).toBe(true);
      expect(rw2.listSessions()).toHaveLength(1);
    } finally {
      rw2.close();
    }
  });

  it('resets terminal run_meta status on bumpGeneration, clears wip_completed on integrate/receipt replay, clamps crashed span timestamps, and closes running spans on endSession', async () => {
    const dir = await makeTempDir('ledger-regressions');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      const c0 = '1'.repeat(40);
      const c1 = '2'.repeat(40);
      const t1 = '3'.repeat(40);
      ledger.initRun({
        runId: 'run-reg-1',
        planHash: 'h'.repeat(64),
        activeCommit: c0,
        status: 'completed',
        generation: 0,
      });
      ledger.upsertUnit(0, { unitId: 'u1', targetPath: 'crates/u1', status: 'in-progress' });
      ledger.upsertTask(0, {
        taskId: 'T1',
        unitId: 'u1',
        ownedPaths: ['crates/u1/src/a.rs'],
        dependsOn: [],
        status: 'pending',
        wipCompleted: true,
      });
      expect(ledger.getTask('T1')?.wipCompleted).toBe(true);

      // upsertTask with status: 'integrated' defaults wipCompleted to false
      ledger.upsertTask(0, {
        taskId: 'T1',
        unitId: 'u1',
        ownedPaths: ['crates/u1/src/a.rs'],
        dependsOn: [],
        status: 'integrated',
        integratedCommit: c1,
      });
      expect(ledger.getTask('T1')).toMatchObject({ status: 'integrated', wipCompleted: false });

      // replayCommittedReceipt clears wip_completed as well
      ledger.markTaskWipCompleted(0, 'T1', 'u1', true);
      expect(ledger.getTask('T1')?.wipCompleted).toBe(true);
      ledger.replayCommittedReceipt(
        {
          version: 1,
          opId: 'op-unit-pub-1',
          runId: 'run-reg-1',
          generation: 0,
          planHash: 'h'.repeat(64),
          kind: 'unit-publish',
          unitId: 'u1',
          expectedParentCommit: c0,
          resultTreeOid: t1,
          authoredDelta: { added: [], modified: ['crates/u1/src/a.rs'], deleted: [] },
          wiringPaths: [],
          prerequisiteReceipts: [],
          gateEvidence: [],
          timestamp: '2026-12-14T10:00:00.000Z',
        },
        c1,
      );
      expect(ledger.getTask('T1')).toMatchObject({ status: 'integrated', wipCompleted: false });

      // Crashed span with started_at > last_heartbeat_at is clamped to started_at (no timestamp inversion)
      ledger.startSession({
        sessionId: 'ses-invert',
        generation: 0,
        pid: 999991,
        hostname: 'h-reg',
        command: 'run',
        startedAt: '2026-12-14T10:00:00.000Z',
      });
      const invSpanId = ledger.startSpan({
        sessionId: 'ses-invert',
        generation: 0,
        stage: 3,
        kind: 'unit-gate-det',
        unitId: 'u1',
        startedAt: '2026-12-14T10:05:00.000Z',
      });
      ledger.reconcileDeadSessions({ localHostname: 'h-reg', isPidAlive: () => false });
      const invSpan = ledger.listSpans({ sessionId: 'ses-invert' }).find((s) => s.spanId === invSpanId);
      expect(invSpan).toMatchObject({
        status: 'interrupted',
        startedAt: '2026-12-14T10:05:00.000Z',
        endedAt: '2026-12-14T10:05:00.000Z',
        durationMs: 0,
      });

      // endSession safety net closes any lingering running spans for that session
      ledger.startSession({
        sessionId: 'ses-end',
        generation: 0,
        pid: process.pid,
        hostname: 'h-reg',
        command: 'run',
        startedAt: '2026-12-14T10:10:00.000Z',
      });
      const openSpanId = ledger.startSpan({
        sessionId: 'ses-end',
        generation: 0,
        stage: 3,
        kind: 'unit-publish',
        unitId: 'u1',
        startedAt: '2026-12-14T10:10:30.000Z',
      });
      ledger.endSession('ses-end', { status: 'stopped', endedAt: '2026-12-14T10:11:00.000Z' });
      const closedSpan = ledger.listSpans({ sessionId: 'ses-end' }).find((s) => s.spanId === openSpanId);
      expect(closedSpan).toMatchObject({
        status: 'interrupted',
        endedAt: '2026-12-14T10:11:00.000Z',
        durationMs: 30_000,
      });

      // bumpGeneration resets terminal 'completed' status to 'stopped' without manual updateRunStatus
      const gen1 = ledger.bumpGeneration(c0, 'rewind from completed');
      expect(gen1).toBe(1);
      expect(ledger.getRunMeta()?.status).toBe('stopped');

      // bumpGeneration preserves 'running' status and clears durable Stage 4 audit shards & finding queue
      ledger.saveStage4AuditShards(1, [
        {
          scopeLabel: 'verified',
          shardId: 'public-boundary:compiler',
          sweepsRun: 2,
          lastAuditedTree: t1,
          lastPassed: false,
          lastCheckedFiles: ['crates/compiler/src/pragma.rs'],
          lastCheckedSymbols: ['lower_pragma'],
          frozenFindings: [
            {
              id: 'unwired-integration:crates/compiler/src/pragma.rs:busy_timeout',
              severity: 'critical',
              category: 'unwired-integration',
              message: 'unwired pragma host',
              filePath: 'crates/compiler/src/pragma.rs',
              line: 506,
            },
          ],
        },
      ]);
      ledger.upsertStage4Finding(1, {
        scopeLabel: 'verified',
        findingId: 'unwired-integration:crates/compiler/src/pragma.rs:busy_timeout',
        rawFindingId: 'unwired-integration:crates/compiler/src/pragma.rs:busy_timeout',
        gateName: 'verified-cross-unit-audit',
        shardId: 'public-boundary:compiler',
        subject: 'crates/compiler/src/pragma.rs:506',
        finding: {
          id: 'unwired-integration:crates/compiler/src/pragma.rs:busy_timeout',
          severity: 'critical',
          category: 'unwired-integration',
          message: 'unwired pragma host',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 506,
        },
        status: 'rerouted',
        repairPaths: ['crates/engine/src/runtime/catalog.rs'],
        attemptCount: 1,
        rerouteCount: 1,
        disputeCount: 0,
        lastBlockedReason: 'ownership',
        lastClusterLabel: 'compiler',
        forceSerial: false,
        sourceRound: 51,
      });
      expect(ledger.listStage4AuditShards(1, 'verified')).toHaveLength(1);
      expect(ledger.listStage4AuditShards(0, 'verified')).toEqual([]);
      expect(ledger.listStage4Findings(1, 'verified')).toHaveLength(1);
      expect(ledger.listStage4Findings(1, 'verified', { status: 'rerouted' })).toHaveLength(1);
      expect(ledger.listStage4Findings(1, 'verified', { status: ['disputed', 'dismissed'] })).toEqual([]);
      expect(ledger.listStage4Findings(0, 'verified')).toEqual([]);
      expect(() =>
        ledger.saveStage4AuditShards(0, [
          {
            scopeLabel: 'verified',
            shardId: 'workspace',
            sweepsRun: 1,
            lastPassed: true,
            lastCheckedFiles: ['a.rs'],
            lastCheckedSymbols: [],
            frozenFindings: [],
          },
        ]),
      ).toThrow(StaleGenerationError);
      expect(() =>
        ledger.upsertStage4Finding(0, {
          scopeLabel: 'verified',
          findingId: 'f1',
          gateName: 'verified-cross-unit-audit',
          finding: { id: 'f1', severity: 'major', category: 'parity', message: 'stale gen' },
          status: 'open',
          repairPaths: [],
          attemptCount: 0,
          rerouteCount: 0,
          disputeCount: 0,
          forceSerial: false,
          sourceRound: 1,
        }),
      ).toThrow(StaleGenerationError);

      ledger.updateRunStatus(1, 'running');
      const gen2 = ledger.bumpGeneration(c0, 'rewind while running');
      expect(gen2).toBe(2);
      expect(ledger.getRunMeta()?.status).toBe('running');
      expect(ledger.listStage4AuditShards(1, 'verified')).toEqual([]);
      expect(ledger.listStage4AuditShards(2, 'verified')).toEqual([]);
      expect(ledger.listStage4Findings(1, 'verified')).toEqual([]);
      expect(ledger.listStage4Findings(2, 'verified')).toEqual([]);

      ledger.upsertStage4Finding(2, {
        scopeLabel: 'verified',
        findingId: 'f2',
        gateName: 'verified-cross-unit-audit',
        finding: { id: 'f2', severity: 'critical', category: 'parity', message: 'm2' },
        status: 'disputed',
        repairPaths: ['crates/u2/src/lib.rs'],
        attemptCount: 0,
        rerouteCount: 0,
        disputeCount: 1,
        disputeReason: 'invalid',
        disputeEvidence: 'already handled at line 10',
        forceSerial: false,
        sourceRound: 3,
      });
      expect(ledger.listStage4Findings(2, 'verified')[0]?.sourceRound).toBe(3);
      ledger.clearStage4ScopeState(2, 'verified');
      expect(ledger.listStage4Findings(2, 'verified')).toEqual([]);

      // Malformed JSON or schema-invalid Stage 4 queue/shard rows are skipped safely instead of throwing
      const rawDb = new DatabaseSync(ledger.dbPath);
      try {
        rawDb
          .prepare(
            `INSERT INTO stage4_audit_shards (scope_label, shard_id, generation, state_json, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run('corrupt', 's1', 2, '{truncated-json', new Date().toISOString());
        rawDb
          .prepare(
            `INSERT INTO stage4_audit_shards (scope_label, shard_id, generation, state_json, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run('corrupt', 's2', 2, JSON.stringify({ scopeLabel: 'corrupt' }), new Date().toISOString());
        rawDb
          .prepare(
            `INSERT INTO stage4_finding_queue (scope_label, finding_id, generation, status, force_serial, record_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('corrupt', 'f-bad-json', 2, 'open', 0, '{truncated-json', new Date().toISOString());
        rawDb
          .prepare(
            `INSERT INTO stage4_finding_queue (scope_label, finding_id, generation, status, force_serial, record_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('corrupt', 'f-bad-schema', 2, 'open', 0, JSON.stringify({ scopeLabel: 'corrupt' }), new Date().toISOString());
      } finally {
        rawDb.close();
      }
      expect(ledger.listStage4AuditShards(2, 'corrupt')).toEqual([]);
      expect(ledger.listStage4Findings(2, 'corrupt')).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  it('lists lightweight gate summaries and extracts latest flow status without full JSON parsing', async () => {
    const dir = await makeTempDir('lightweight-queries');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    try {
      const c0 = '1'.repeat(40);
      const t0 = '2'.repeat(40);
      ledger.initRun({ runId: 'run-lw', planHash: 'h'.repeat(64), activeCommit: c0, generation: 0 });

      ledger.recordGateResult(0, {
        id: 'gate-pass',
        scopeKind: 'unit',
        scopeId: 'u1',
        gateName: 'unit-build',
        treeOid: t0,
        passed: true,
        findings: [],
        evidence: { stdout: 'x'.repeat(10_000) },
        durationMs: 250,
        sessionId: 'sess-1',
      });
      ledger.recordGateResult(0, {
        id: 'gate-fail',
        scopeKind: 'stage',
        scopeId: 'verified',
        gateName: 'oracle-verify',
        treeOid: t0,
        passed: false,
        findings: [
          { id: 'f1', severity: 'critical', category: 'oracle', message: 'first mismatch' },
          { id: 'f2', severity: 'major', category: 'oracle', message: 'second mismatch' },
        ],
        evidence: { stderr: 'y'.repeat(10_000) },
        durationMs: 1200,
        sessionId: 'sess-1',
      });

      const summaries = ledger.listGateResultSummaries();
      expect(summaries).toHaveLength(2);
      expect(summaries.find((g) => g.id === 'gate-pass')).toMatchObject({
        passed: true,
        findingCount: 0,
        durationMs: 250,
        sessionId: 'sess-1',
      });
      expect(summaries.find((g) => g.id === 'gate-pass')?.firstFindingMessage).toBeUndefined();
      expect(summaries.find((g) => g.id === 'gate-fail')).toMatchObject({
        passed: false,
        findingCount: 2,
        firstFindingMessage: 'first mismatch',
        durationMs: 1200,
      });

      // Filtered summaries
      expect(ledger.listGateResultSummaries({ scopeKind: 'unit', scopeId: 'u1' })).toHaveLength(1);

      // Flow status extraction (string error, object error, generation preference & fallback)
      expect(ledger.getLatestFlowStatus(0)).toBeUndefined();
      ledger.saveFlowSnapshot(0, 'flow-main', { status: 'failed', error: { message: '  stage 4 failed  ' } });
      expect(ledger.getLatestFlowStatus(0)).toMatchObject({
        status: 'failed',
        error: 'stage 4 failed',
      });
      // Falls back across generations when requested generation has no row
      expect(ledger.getLatestFlowStatus(99)).toMatchObject({
        status: 'failed',
        error: 'stage 4 failed',
      });
      ledger.saveFlowSnapshot(0, 'flow-main', { status: 'running', error: 'transient warning' });
      expect(ledger.getLatestFlowStatus(0)).toMatchObject({
        status: 'running',
        error: 'transient warning',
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
