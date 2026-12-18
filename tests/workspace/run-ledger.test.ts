import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CasConflictError,
  LedgerValidationError,
  RunLedger,
  StaleGenerationError,
  UnitVersionConflictError,
  UnrecordedPublicationError,
} from '../../src/workspace/index.js';
import type { PromotionReceipt, UnitCertificate } from '../../src/spec/contracts.js';
import { asTaskId, asTreeOid } from '../../src/spec/ids.js';
import { STAGE_NODE_IDS } from '../../src/spec/stage-ids.js';
import { recordFixtureGate } from '../helpers/gate-receipts.js';
import { createTestResources } from '../helpers/test-resources.js';

const resources = createTestResources();

const makeTempDir = (label: string) =>
  resources.directory('disk', `run-ledger-${label}`);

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

function retain(ledger: RunLedger, oid: string): void {
  ledger.retainObject(undefined, `baseline:${oid}`, oid, 'run');
}

afterEach(async () => {
  await resources.cleanup();
});

describe('RunLedger (node:sqlite WAL + generation fencing)', () => {
  it('rolls back the entire repair wave on misattribution and replays an exact acceptance once', () => {
    const ledger = new RunLedger(':memory:');
    const receipt = makeReceipt({ kind: 'repair', authoredDelta: { modified: ['a', 'b'], added: [], deleted: [] } });
    const batchId = 'wave';
    const commitOid = '3'.repeat(40);
    try {
      ledger.initRun({ runId: receipt.runId, planHash: receipt.planHash, activeCommit: receipt.expectedParentCommit });
      const ids = ['a', 'b'];
      ledger.openRemediationBatch(0, 5, 'verified', {
        batchId, sourceRound: 1, preBatchCommit: receipt.expectedParentCommit, preBatchTree: 'base',
        lastPromotedCommit: receipt.expectedParentCommit, lastPromotedTree: 'base',
        findings: ids.map(id => ({ id, severity: 'major', category: 'parity', message: id })),
        packages: ids.map(id => ({ id, status: 'pending', title: id, findingIds: [id], targetUnits: [], affectedPaths: [id] })),
      });
      const packages = ids.map(id => {
        ledger.recordInvocation({
          id, generation: 0, stage: 5, role: 'resolver', model: 'test', attempt: 1, inputTokens: 1, cachedTokens: 0,
          outputTokens: 1, costUsd: 0, durationMs: 1, transportRetries: 0, status: 'ok',
        });
        return { workPackageId: id, invocationId: id, outcome: 'promoted' as const, round: 1, summary: id, findings: [{ id }], modifiedFiles: [id] };
      });
      const accept = (candidate: PromotionReceipt) => ledger.commitPublication(0, { commitOid, receipt: candidate });
      const valid = { ...receipt, remediation: { batchId, packages } };
      for (const invalid of [
        { ...valid, planHash: 'foreign' },
        { ...valid, authoredDelta: { ...valid.authoredDelta, added: ['unattributed'] } },
        ...[
          [...packages].reverse(),
          [packages[0]!, { ...packages[1]!, modifiedFiles: ['a'] }],
          [packages[0]!, { ...packages[1]!, findings: [{ id: 'a' }] }],
          [packages[0]!, { ...packages[1]!, invocationId: 'missing' }],
        ].map(packages => ({ ...receipt, remediation: { batchId, packages } })),
      ]) {
        expect(() => accept(invalid)).toThrow(/remediation|resolver invocation/i);
        expect(ledger.getHead()).toBe(receipt.expectedParentCommit);
        expect(ledger.getReceipt(commitOid)).toBeUndefined();
        expect(ledger.getRemediationBatch(0, batchId)?.decisions).toEqual([]);
      }
      accept(valid);
      accept(valid);
      expect(ledger.getHead()).toBe(commitOid);
      expect(ledger.getRemediationBatch(0, batchId)?.decisions).toEqual(packages);
      expect(ledger.priorRemediationDecisions(0, 5, 'verified', batchId)).toEqual(packages);
      expect(ledger.priorRemediationDecisions(0, 5, 'final', batchId)).toEqual([]);
      expect(ledger.getRemediationBatch(1, batchId)).toBeUndefined();
    } finally { ledger.close(); }
  });

  it.each([6, 8, 12, 14, 17])('rejects ledger version %i even with the current tables', async version => {
    const path = join(await makeTempDir('old-checkpoints'), 'run.db');
    new RunLedger(path).close();
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
    for (const readOnly of [true, false]) {
      expect(() => new RunLedger(path, { readOnly })).toThrow(/Unsupported run ledger schema/);
    }
  });

  it.each([0, 1, 2, 3, 4, 5, 6])('rejects incompatible schema %i without upgrading or overwriting data', async version => {
    const path = join(await makeTempDir('incompatible'), 'run.db');
    const db = new DatabaseSync(path);
    try {
      db.exec(`CREATE TABLE invocations (id TEXT); INSERT INTO invocations VALUES ('original'); PRAGMA user_version = ${version}`);
      for (const readOnly of [true, false]) {
        expect(() => new RunLedger(path, { readOnly })).toThrow(/Unsupported run ledger schema/);
      }
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: version });
      expect(db.prepare('SELECT name FROM sqlite_schema').all()).toEqual([{ name: 'invocations' }]);
      expect(db.prepare('SELECT * FROM invocations').all()).toEqual([{ id: 'original' }]);
    } finally {
      db.close();
    }
  });

  it('settles a reserved receipt exactly once and attributes mixed models without inflating budget or spend', async () => {
    const path = join(await makeTempDir('metering-settlement'), 'run.db');
    const draft = {
      id: 'dispatch', generation: 0, stage: 3, role: 'implementer', attempt: 1, model: 'requested',
      inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0,
      transportRetries: 0, status: 'failed', error: 'Process interrupted before usage was settled',
    } as const;
    const start = '2026-01-01T00:00:00.000Z';
    const end = '2026-01-01T00:00:05.000Z';
    const dispatch = { ...draft, startedAt: start, createdAt: start };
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
        pending: true, status: 'pending', startedAt: start,
      }]);
      const failures = ledger.getFailures();
      expect(failures.failedInvocations).toEqual([]);
      expect(failures.unsettledInvocations).toMatchObject([{ id: draft.id, status: 'unsettled' }]);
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
        requestedModel: 'requested', model: 'small', usageByModel, startedAt: start, createdAt: end,
      });
      expect(row).not.toHaveProperty('pending');
      expect(ledger.getTokenBudgetUsage()).toEqual({ totalTokens: 75, incompleteInvocations: 0 });

      retain(ledger, '2'.repeat(40));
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
        usageCoverage: { complete: 1, partial: 1, unavailable: 0, unknown: 0, pending: 1 },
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
      retain(ledger, '2'.repeat(40));
      const nextGen = ledger.bumpGeneration('2'.repeat(40), 'test-rewind');
      expect(nextGen).toBe(1);

      const staleGen = 0;
      const receipt = makeReceipt({ generation: staleGen, runId: 'run-fence' });
      const cert = makeCert('unit-a', staleGen, '3'.repeat(40), '4'.repeat(40));

      expect(() =>
        ledger.commitPublication(staleGen, {
          commitOid: '5'.repeat(40),
          receipt,
        }),
      ).toThrow(StaleGenerationError);
      expect(() => ledger.retainObject(staleGen, 'baseline:x', '5'.repeat(40), 'run')).toThrow(StaleGenerationError);
      expect(() => ledger.releaseObject(staleGen, 'baseline:x')).toThrow(StaleGenerationError);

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
          taskId: asTaskId('t1'),
          baseTreeOid: asTreeOid('1'.repeat(40)),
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
        recordFixtureGate(ledger, staleGen, {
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

  it('shares immutable certificates across cuts but preserves different dependency vectors at one unit version', async () => {
    const path = join(await makeTempDir('certificate-history'), 'run.db');
    const ledger = new RunLedger(path);
    const cert = makeCert('consumer', 0, 'a'.repeat(40), 'b'.repeat(40));
    const rechecked = { ...cert, dependencyVersions: { upstream: 'c'.repeat(40) } };
    const point = {
      name: 'verified', generation: 0, kind: 'stage' as const, commitOid: cert.commitOid,
      treeOid: cert.treeOid, unitCerts: [cert], createdAt: cert.certifiedAt,
    };
    try {
      ledger.initRun({ runId: 'history', planHash: cert.planHash, activeCommit: cert.commitOid });
      ledger.recordUnitCertificate(0, cert);
      ledger.recordSafePoint(0, point);
      ledger.recordSafePoint(0, { ...point, name: 'another' });
      ledger.recordUnitCertificate(0, rechecked);
      ledger.recordSafePoint(0, { ...point, unitCerts: [rechecked] });
    } finally {
      ledger.close();
    }
    const reader = new RunLedger(path, { readOnly: true });
    const db = new DatabaseSync(path);
    try {
      expect(reader.getUnit(cert.unitId)?.cert).toEqual(rechecked);
      expect(reader.listSafePointHistory().map(entry => entry.point.unitCerts)).toEqual([[cert], [cert], [rechecked]]);
      expect(db.prepare('SELECT count(*) AS n FROM certificate_revisions').get()?.['n']).toBe(2);
      db.prepare('DELETE FROM certificate_members WHERE set_id = (SELECT certificate_set_id FROM safe_points WHERE name = ?)').run('another');
      expect(() => reader.getSafePoint('another')).toThrow(/missing certificate revisions/);
    } finally {
      db.close();
      reader.close();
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

      retain(ledger, c1);
      const gen1 = ledger.bumpGeneration(c1, 'rewind to cut-unit-b', {
        preservedUnitCerts: [certB],
      });
      expect(gen1).toBe(1);

      // Flow snapshot cleared
      expect(ledger.getFlowSnapshot('pipeline-main')).toBeUndefined();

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
      ledger.upsertTask(0, {
        taskId: 'T2', unitId: 'u1', ownedPaths: [], dependsOn: [], status: 'pending',
      });
      ledger.recordAttempt(0, {
        attemptId: 'att-1',
        taskId: asTaskId('T1'),
        baseTreeOid: asTreeOid(c0),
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
      recordFixtureGate(ledger, 0, {
        id: 'gr-1',
        scopeKind: 'task',
        scopeId: 'T1',
        gateName: 'compile',
        treeOid: t1,
        passed: false,
        findings: [{ id: 'f1', severity: 'critical', category: 'build', message: 'missing semi' }],
      });

      const receipt = makeReceipt({ opId: 'op-c1', runId: 'run-q', taskId: 'T2', unitId: 'u1', expectedParentCommit: c0, resultTreeOid: t1 });
      ledger.commitPublication(0, { commitOid: c1, receipt });
      const revision = ledger.getRevision();
      ledger.commitPublication(0, { commitOid: c1, receipt });
      expect(() => ledger.commitPublication(0, { commitOid: c0, receipt })).toThrow(/already committed/);
      expect(ledger.getRevision()).toEqual(revision);
      expect(ledger.getIntent('op-c1')?.commitOid).toBe(c1);
      expect(ledger.getCommittedReceipts()).toHaveLength(1);
      expect(ledger.getCommittedReceipts()[0]?.commitOid).toBe(c1);

      expect(ledger.listObligations({ status: 'open' })).toHaveLength(1);
      expect(ledger.listObligations({ status: 'discharged' })[0]?.evidence).toBe('verified by test');

      // Structured ObligationWitness persists cleanly inside evidence_json without bumping schema version
      ledger.upsertObligation(0, {
        id: 'ob-witness-1',
        kind: 'non-code-asset',
        subject: 'assets/logo.png',
        status: 'discharged',
        evidenceTreeOid: t1,
        evidence: 'Verified asset in tree',
        witness: {
          kind: 'verified-artifact',
          treeOid: t1,
          paths: ['assets/logo.png'],
          blobOids: { 'assets/logo.png': 'b'.repeat(40) },
          summary: 'Verified asset in tree',
        },
      });
      const persistedWitnessOb = ledger.listObligations({ status: 'discharged' }).find((o) => o.id === 'ob-witness-1');
      expect(persistedWitnessOb?.witness).toEqual({
        kind: 'verified-artifact',
        treeOid: t1,
        paths: ['assets/logo.png'],
        blobOids: { 'assets/logo.png': 'b'.repeat(40) },
        summary: 'Verified asset in tree',
      });
      expect(persistedWitnessOb?.evidence).toBe('Verified asset in tree');
      ledger.deleteObligation(0, 'ob-witness-1');

      expect(ledger.listGateResults({ scopeKind: 'task', scopeId: 'T1' })).toHaveLength(1);
      expect(ledger.listUnits()).toHaveLength(1);
      expect(ledger.listTasks({ unitId: 'u1' })).toMatchObject([
        { taskId: 'T1', status: 'failed' }, { taskId: 'T2', status: 'integrated', integratedCommit: c1 },
      ]);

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
        taskId: asTaskId('T1'),
        baseTreeOid: asTreeOid(c0),
        authoredTree: asTreeOid(t1),
        status: 'failed',
        diagnostic: { reason: 'test failed', ownedPaths: ['src/u1/a.ts'] },
        createdAt: sameTs,
      });
      ledger.recordAttempt(0, {
        attemptId: 'att-3',
        taskId: asTaskId('T1'),
        baseTreeOid: asTreeOid(c0),
        authoredTree: asTreeOid('9'.repeat(40)),
        status: 'failed',
        diagnostic: { reason: 'audit failed', priorAuditSummary: '- missing check' },
        createdAt: sameTs,
      });
      const latest = ledger.getLatestAttempt('T1', 0);
      expect(latest?.attemptId).toBe('att-3');
      expect(latest?.baseTreeOid).toBe(c0);
      expect(latest?.authoredTree).toBe('9'.repeat(40));
      expect(latest?.diagnostic).toEqual({
        reason: 'audit failed',
        priorAuditSummary: '- missing check',
      });
    } finally {
      ledger.close();
    }
  });

  it('records handoffs even when clocks or process metadata cannot establish liveness', async () => {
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

      ledger.recordSessionMergeMetrics('sess-1', { mergeQueueWaitMs: 120, rebaseRetries: 1, discardedCandidates: 0 });
      ledger.endSession('sess-1', {
        status: 'completed',
        reason: 'all stages done',
        endedAt: '2026-01-01T00:01:00.000Z',
        mergeMetrics: { mergeQueueWaitMs: 300, rebaseRetries: 2, discardedCandidates: 1 },
      });

      // Session with both terminal and nonterminal work.
      ledger.startSession({
        sessionId: 'sess-dead',
        generation: 0,
        pid: 2002,
        hostname: 'host-a',
        command: 'resume',
        fromSafePoint: 'skeleton',
        startedAt: '2026-01-01T00:02:00.000Z',
      });
      ledger.recordSessionMergeMetrics('sess-dead', { mergeQueueWaitMs: 50, rebaseRetries: 1, discardedCandidates: 2 });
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

      ledger.startSession({
        sessionId: 'sess-remote',
        generation: 0,
        pid: 4004,
        hostname: 'host-remote',
        command: 'resume',
        startedAt: '2026-01-01T00:04:00.000Z',
      });

      ledger.startSession({
        sessionId: 'sess-excluded',
        generation: 0,
        pid: 5005,
        hostname: 'host-a',
        command: 'retry',
        startedAt: '2026-01-01T00:05:00.000Z',
      });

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
        exitStatus: 'interrupted',
        interruptedAt: '2026-01-01T00:03:00.000Z',
        fromSafePoint: 'skeleton',
      });
      expect(deadRow).not.toHaveProperty('endedAt');
      expect(sessions.find((s) => s.sessionId === 'sess-alive')?.exitStatus).toBe('interrupted');
      expect(sessions.find((s) => s.sessionId === 'sess-remote')?.exitStatus).toBe('interrupted');
      expect(sessions.find((s) => s.sessionId === 'sess-excluded')?.exitStatus).toBe('running');

      const deadSpan = ledger.listSpans({ sessionId: 'sess-dead' }).find((s) => s.spanId === deadSpanId);
      expect(deadSpan).toMatchObject({
        status: 'interrupted',
        interruptedAt: '2026-01-01T00:03:00.000Z',
      });
      expect(deadSpan).not.toHaveProperty('durationMs');
      const deadDoneSpan = ledger.listSpans({ sessionId: 'sess-dead' }).find((s) => s.spanId === deadDoneSpanId);
      expect(deadDoneSpan).toMatchObject({ status: 'ok', durationMs: 4_000 });
      const aliveSpan = ledger.listSpans({ sessionId: 'sess-alive' }).find((s) => s.spanId === aliveSpanId);
      expect(aliveSpan?.status).toBe('interrupted');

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

  it('fences stale unit writers and rejects work belonging to another unit without moving the retained tip', async () => {
    const path = join(await makeTempDir('private-revision'), 'run.db');
    const writer = new RunLedger(path);
    const successor = new RunLedger(path);
    try {
      writer.initRun({ runId: 'r', planHash: 'p', activeCommit: 'base' });
      writer.startSession({ sessionId: 'first', generation: 0, pid: process.pid, hostname: 'host', command: 'run' });
      writer.upsertTask(0, { taskId: 'other', unitId: 'v', ownedPaths: [], dependsOn: [], status: 'pending' });
      const revision = writer.saveUnitWip({
        commitOid: 'spine', treeOid: 'tree', accepted: { kind: 'spine', taskId: 'spine:u' },
        state: {
          version: 1, runId: 'r', planHash: 'p', generation: 0, unitId: 'u', mode: 'wide-unit',
          forkCommit: 'base', forkTreeOid: 'base-tree', dependencyVersions: {}, zeroSpine: false, updatedAt: new Date().toISOString(),
        },
      }, '');
      successor.startSession({ sessionId: 'second', generation: 0, pid: process.pid, hostname: 'host', command: 'resume' });
      const next = { ...revision, commitOid: 'next', accepted: { kind: 'task' as const, taskId: 'other' } };
      expect(() => writer.saveUnitWip(next, revision.commitOid)).toThrow(/Stale run ledger owner/);
      expect(() => writer.clearUnitWip('u', 0, revision.commitOid)).toThrow(/Stale run ledger owner/);
      expect(() => successor.saveUnitWip(next, revision.commitOid)).toThrow(/task binding mismatch/);
      expect(successor.getTask('other')?.wipCompleted).toBe(false);
      expect(successor.getUnitWip('u', 0)).toEqual(revision);
      expect(successor.listObjectPins()).toContainEqual({ holder: 'wip:u', oid: 'spine', generation: 0 });
    } finally {
      successor.close();
      writer.close();
    }
  });

  it('tracks activity spans, retained task membership, gate duration, invocation sessions, and generation cleanup', async () => {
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
      const revision = ledger.saveUnitWip({
        commitOid: '4'.repeat(40), treeOid: t0, accepted: { kind: 'task', taskId: 'T1' },
        state: {
          version: 1, runId: 'run-tel', planHash: 'plan-1', generation: 0, unitId: 'u1', mode: 'stateful-unit-branch',
          forkCommit: c0, forkTreeOid: t0, dependencyVersions: {}, zeroSpine: false, updatedAt: new Date().toISOString(),
        },
      }, '');
      expect(ledger.getTask('T1')).toMatchObject({ status: 'pending', wipCompleted: true });
      expect(ledger.listTasks({ unitId: 'u1' }).map(task => task.wipCompleted)).toEqual([true, false]);
      expect(() => ledger.saveUnitWip({
        ...revision, commitOid: '5'.repeat(40), accepted: { kind: 'task', taskId: 'T1' },
      }, revision.commitOid)).toThrow(/UNIQUE/);
      expect(ledger.getUnitWip('u1', 0)).toEqual(revision);
      expect(ledger.listObjectPins()).toContainEqual({ holder: 'wip:u1', oid: revision.commitOid, generation: 0 });

      // Spans: start, end with meta merge, filter
      const parentId = ledger.startSpan({
        generation: 0,
        stage: 3,
        kind: 'unit',
        label: 'Unit u1',
        unitId: 'u1',
        startedAt: '2026-01-01T00:00:00.000Z',
        meta: { mode: 'wide-unit' },
      });
      const childId = ledger.startSpan({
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
      expect(() => ledger.endSpan('missing-span', { status: 'failed' })).toThrow(/No matching open span/);

      const filtered = ledger.listSpans({ generation: 0, stage: 3, unitId: 'u1', taskId: 'T1', status: 'ok' });
      expect(filtered).toHaveLength(1);
      expect(filtered[0]).toMatchObject({
        spanId: childId,
        parentSpanId: parentId,
        durationMs: 2_500,
        meta: { attempt: 1, audited: true },
      });

      // Gate duration belongs to the unit execution.
      recordFixtureGate(ledger, 0, {
        id: 'gate-dur-1',
        scopeKind: 'unit',
        scopeId: 'u1',
        treeOid: t0,
        gateName: 'unit-build:u1',
        passed: true,
        findings: [],
        durationMs: 412,
        stage: 3,
        spanId: parentId,
      });
      const gateRow = ledger.listGateResults({ scopeKind: 'unit', scopeId: 'u1' })[0];
      expect(gateRow).toMatchObject({ durationMs: 412, spanId: parentId });

      // Invocations do not backdate missing start records.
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
        startedAt: '2026-01-01T00:00:11.000Z',
        createdAt: '2026-01-01T00:00:12.000Z',
      });
      const invs = ledger.listInvocations();
      expect(invs.find((i) => i.id === 'inv-auto')).not.toHaveProperty('startedAt');
      expect(invs.find((i) => i.id === 'inv-explicit')).toMatchObject({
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

      // Generation changes retire all private work, including work for preserved units.
      retain(ledger, c1);
      const nextGen = ledger.bumpGeneration(c1, 'rewind', {
        preservedTaskIds: new Set(['T2']),
      });
      expect(nextGen).toBe(1);
      expect(ledger.getTask('T1')).toMatchObject({ status: 'pending', wipCompleted: false });
      expect(ledger.getTask('T2')).toMatchObject({ status: 'integrated', wipCompleted: false });
      const parentSpanAfter = ledger.listSpans({ generation: 0 }).find((s) => s.spanId === parentId);
      expect(parentSpanAfter?.status).toBe('interrupted');
      expect(parentSpanAfter?.interruptedAt).toBeDefined();
      expect(parentSpanAfter).not.toHaveProperty('durationMs');

      expect(() => ledger.saveUnitWip(revision, '')).toThrow(StaleGenerationError);
      expect(ledger.getUnitWip('u1', 0)).toBeUndefined();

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

  it('preserves replaced WIP on publication, resets terminal status on rewind, clamps crashed spans and closes running spans', async () => {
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
      });
      const previous = ledger.saveUnitWip({
        commitOid: '4'.repeat(40), treeOid: t1, accepted: { kind: 'task', taskId: 'T1' },
        state: {
          version: 1, runId: 'run-reg-1', planHash: 'h'.repeat(64), generation: 0, unitId: 'u1', mode: 'stateful-unit-branch',
          forkCommit: c0, forkTreeOid: t1, dependencyVersions: {}, zeroSpine: false, updatedAt: new Date().toISOString(),
        },
      }, '');
      const replacement = ledger.saveUnitWip({ ...previous, commitOid: '5'.repeat(40) }, previous.commitOid);
      expect(ledger.getTask('T1')?.wipCompleted).toBe(true);

      ledger.commitPublication(0, {
        commitOid: c1,
        receipt: {
          version: 1,
          opId: 'op-unit-pub-1',
          candidateTreeOid: t1,
          unitMeta: { consumedUnitCommit: previous.commitOid, status: 'certified', unitVersion: 1,
            dependencyVersions: {}, evidenceClass: 'unit-tests-only', prerequisiteContracts: {} },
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
      });
      expect(ledger.getTask('T1')).toMatchObject({ status: 'integrated', wipCompleted: false });
      expect(ledger.getUnitWip('u1', 0)).toEqual(replacement);
      expect(ledger.listObjectPins()).toContainEqual({ holder: 'wip:u1', oid: replacement.commitOid, generation: 0 });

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
      // endSession safety net closes any lingering running spans for that session
      ledger.startSession({
        sessionId: 'ses-end',
        generation: 0,
        pid: process.pid,
        hostname: 'h-reg',
        command: 'run',
        startedAt: '2026-12-14T10:10:00.000Z',
      });
      const invSpan = ledger.listSpans({ sessionId: 'ses-invert' }).find((s) => s.spanId === invSpanId);
      expect(invSpan).toMatchObject({ status: 'interrupted', startedAt: '2026-12-14T10:05:00.000Z' });
      expect(invSpan).not.toHaveProperty('endedAt');
      const openSpanId = ledger.startSpan({
        sessionId: 'ses-end',
        generation: 0,
        stage: 3,
        kind: 'unit-publish',
        unitId: 'u1',
        startedAt: '2026-12-14T10:10:30.000Z',
      });
      ledger.endSession('ses-end', { status: 'completed', runStatus: 'completed', endedAt: '2026-12-14T10:11:00.000Z' });
      const closedSpan = ledger.listSpans({ sessionId: 'ses-end' }).find((s) => s.spanId === openSpanId);
      expect(closedSpan).toMatchObject({
        status: 'interrupted',
        interruptedAt: '2026-12-14T10:11:00.000Z',
      });
      expect(closedSpan).not.toHaveProperty('durationMs');

      // bumpGeneration resets terminal 'completed' status to 'stopped' without manual updateRunStatus
      ledger.startSession({ sessionId: 'ses-rewind', generation: 0, pid: process.pid, hostname: 'h-reg', command: 'retry' });
      retain(ledger, c0);
      const gen1 = ledger.bumpGeneration(c0, 'rewind from completed');
      expect(gen1).toBe(1);
      expect(ledger.getRunMeta()?.status).toBe('stopped');

      // bumpGeneration preserves 'running' status
      ledger.updateRunStatus(1, 'running');
      const gen2 = ledger.bumpGeneration(c0, 'rewind while running');
      expect(gen2).toBe(2);
      expect(ledger.getRunMeta()?.status).toBe('running');
    } finally {
      ledger.close();
    }
  });

  it('records round ownership for child spans and distinguishes a continuation from work in a new round', async () => {
    const ledger = new RunLedger(join(await makeTempDir('round-ownership'), 'run.db'));
    try {
      ledger.initRun({ runId: 'rounds', planHash: 'plan', activeCommit: 'commit' });
      const start = (kind: string, parentSpanId?: string, previousSpanId?: string) =>
        ledger.startSpan({ stage: 5, generation: 0, kind, parentSpanId, previousSpanId });
      const stage = start('stage');
      const first = start('stage5-round', stage);
      const prior = start('stage5-repair-wave', first);
      ledger.endSpan(prior, { status: 'failed' });
      ledger.endSpan(first, { status: 'failed' });
      const continuation = start('stage5-repair-wave', stage, prior);
      const next = start('stage5-round', stage);
      const switched = start('stage5-repair-wave', next, prior);
      const spans = new Map(ledger.listSpans().map(span => [span.spanId, span]));
      expect(spans.get(continuation)?.roundSpanId).toBe(first);
      expect(spans.get(switched)?.roundSpanId).toBe(next);
      expect(spans.get(stage)?.roundSpanId).toBeUndefined();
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

      recordFixtureGate(ledger, 0, {
        id: 'gate-pass',
        scopeKind: 'unit',
        scopeId: 'u1',
        treeOid: t0,
        gateName: 'unit-build',
        passed: true,
        findings: [],
        evidence: { stdout: 'x'.repeat(10_000) },
        durationMs: 250,
      });
      recordFixtureGate(ledger, 0, {
        id: 'gate-fail',
        scopeKind: 'stage',
        scopeId: 'verified',
        treeOid: t0,
        gateName: 'oracle-verify',
        passed: false,
        findings: [
          { id: 'f1', severity: 'critical', category: 'oracle', message: 'first mismatch' },
          { id: 'f2', severity: 'major', category: 'oracle', message: 'second mismatch' },
        ],
        evidence: { stderr: 'y'.repeat(10_000) },
        durationMs: 1200,
      });

      const summaries = ledger.listGateResultSummaries();
      expect(summaries).toHaveLength(2);
      expect(summaries.find((g) => g.id === 'gate-pass')).toMatchObject({
        passed: true,
        findingCount: 0,
        durationMs: 250,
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
      const revision = ledger.getRevision();
      ledger.saveFlowSnapshot(0, 'flow-main', { status: 'failed', error: { message: '  stage 4 failed  ' } });
      expect(ledger.getRevision()).toEqual(revision);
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

describe('RunLedger publication authority', () => {
  const oid = (digit: string): string => digit.repeat(40);

  async function openRun(label: string): Promise<RunLedger> {
    const ledger = new RunLedger(join(await makeTempDir(label), 'run.db'));
    ledger.initRun({ runId: 'run-1', planHash: 'plan-hash-abc', activeCommit: oid('0') });
    return ledger;
  }

  function publish(ledger: RunLedger, parent: string, commitOid: string, overrides: Partial<PromotionReceipt> = {}) {
    const receipt = makeReceipt({ expectedParentCommit: parent, ...overrides });
    ledger.commitPublication(0, { commitOid, receipt });
    return receipt;
  }

  it('rejects a stale expected head without recording the publication', async () => {
    const ledger = await openRun('head-cas');
    try {
      publish(ledger, oid('0'), oid('1'));
      const revision = ledger.getRevision();
      const stale = makeReceipt({ expectedParentCommit: oid('0') });
      expect(() => ledger.commitPublication(0, { commitOid: oid('2'), receipt: stale })).toThrow(CasConflictError);
      expect(() => ledger.commitPublication(0, { commitOid: oid('2'), receipt: stale })).toThrow(
        expect.objectContaining({ subject: 'run head', expected: oid('0'), actual: oid('1') }),
      );
      expect(ledger.getHead()).toBe(oid('1'));
      expect(ledger.getIntent(stale.opId)).toBeUndefined();
      expect(ledger.getRevision()).toEqual(revision);
    } finally {
      ledger.close();
    }
  });

  it('rejects a publication whose verified dependency tips moved', async () => {
    const ledger = await openRun('unit-tip-cas');
    try {
      ledger.upsertUnit(0, { unitId: 'dep', targetPath: 'src/dep', status: 'certified', unitCommit: oid('a') });
      const moved = makeReceipt({ expectedParentCommit: oid('0') });
      expect(() => ledger.commitPublication(0, {
        commitOid: oid('1'), receipt: moved, expectedUnitTips: { dep: oid('b') },
      })).toThrow(expect.objectContaining({ name: 'CasConflictError', subject: 'unit dep', expected: oid('b'), actual: oid('a') }));
      expect(() => ledger.commitPublication(0, {
        commitOid: oid('1'), receipt: moved, expectedUnitTips: { ghost: oid('a') },
      })).toThrow(CasConflictError);
      expect(ledger.getHead()).toBe(oid('0'));
      expect(ledger.getIntent(moved.opId)).toBeUndefined();

      ledger.commitPublication(0, { commitOid: oid('1'), receipt: moved, expectedUnitTips: { dep: oid('a') } });
      expect(ledger.getHead()).toBe(oid('1'));
      expect(ledger.getUnitTips(['dep', 'ghost'])).toEqual({ dep: oid('a') });
    } finally {
      ledger.close();
    }
  });

  it('binds each unit version to one commit and rolls back a conflicting publication', async () => {
    const ledger = await openRun('unit-version');
    try {
      ledger.commitPublication(0, {
        commitOid: oid('1'),
        receipt: makeReceipt({ expectedParentCommit: oid('0') }),
        unitVersions: [{ unitId: 'u', version: 1, commitOid: oid('1') }],
      });
      expect(ledger.getUnitVersion('u', 1)).toBe(oid('1'));
      expect(ledger.nextUnitVersion('u')).toBe(2);

      const conflicting = makeReceipt({ expectedParentCommit: oid('1') });
      expect(() => ledger.commitPublication(0, {
        commitOid: oid('2'),
        receipt: conflicting,
        unitVersions: [{ unitId: 'u', version: 2, commitOid: oid('2') }, { unitId: 'u', version: 1, commitOid: oid('2') }],
      })).toThrow(UnitVersionConflictError);
      expect(ledger.getHead()).toBe(oid('1'));
      expect(ledger.getIntent(conflicting.opId)).toBeUndefined();
      expect(ledger.listUnitVersions('u')).toEqual([{ unitId: 'u', version: 1, commitOid: oid('1') }]);
    } finally {
      ledger.close();
    }
  });

  it('retains objects per holder and releases generation-scoped holders on a generation change', async () => {
    const ledger = await openRun('object-pins');
    try {
      ledger.retainObject(0, 'baseline:src', oid('b'), 'run');
      ledger.retainObject(0, 'attempt:T1', oid('c'), 'generation');
      ledger.retainObject(0, 'attempt:T1', oid('d'), 'generation');
      ledger.retainObject(0, 'baseline:old', oid('e'), 'run');
      expect(ledger.listObjectPins()).toEqual([
        { holder: 'attempt:T1', oid: oid('d'), generation: 0 },
        { holder: 'baseline:old', oid: oid('e') },
        { holder: 'baseline:src', oid: oid('b') },
        { holder: 'head', oid: oid('0') },
      ]);
      ledger.releaseObject(0, 'baseline:old');
      expect(ledger.listObjectPins().map((pin) => pin.holder)).toEqual(['attempt:T1', 'baseline:src', 'head']);

      expect(ledger.bumpGeneration(oid('b'), 'rewind to baseline')).toBe(1);
      expect(ledger.getHead()).toBe(oid('b'));
      expect(ledger.listObjectPins()).toEqual([
        { holder: 'baseline:src', oid: oid('b') },
        { holder: 'head', oid: oid('b') },
      ]);
    } finally {
      ledger.close();
    }
  });

  it('refuses a generation change to a head that run.db does not retain', async () => {
    const ledger = await openRun('unretained-head');
    try {
      const pins = ledger.listObjectPins();
      expect(() => ledger.bumpGeneration(oid('e'), 'rewind')).toThrow(/not a retained object/);
      expect(ledger.getRunMeta()).toMatchObject({ generation: 0, activeCommit: oid('0') });
      expect(ledger.listGenerationChanges()).toEqual([]);
      expect(ledger.listObjectPins()).toEqual(pins);
    } finally {
      ledger.close();
    }
  });

  it('lists receipts on the active line back to the latest rewind', async () => {
    const ledger = await openRun('active-line');
    try {
      publish(ledger, oid('0'), oid('1'));
      publish(ledger, oid('1'), oid('2'));
      expect(ledger.listActiveLineReceipts()).toEqual({
        receipts: [expect.objectContaining({ commitOid: oid('1') }), expect.objectContaining({ commitOid: oid('2') })],
      });
      expect(ledger.listReceiptsSince(oid('1'), oid('2')).map((r) => r.commitOid)).toEqual([oid('2')]);
      expect(() => ledger.listReceiptsSince(oid('f'), oid('2'))).toThrow(UnrecordedPublicationError);

      publish(ledger, oid('2'), oid('3'), { kind: 'rewind', prerequisiteReceipts: [oid('1')] });
      publish(ledger, oid('3'), oid('4'));
      const activeLine = ledger.listActiveLineReceipts();
      expect(activeLine.rewoundSafePointCommit).toBe(oid('1'));
      expect(activeLine.receipts.map((r) => r.commitOid)).toEqual([oid('4')]);
    } finally {
      ledger.close();
    }
  });
});

describe('RunLedger schema validation on durable JSON columns', () => {
  it('stores one stage output and refuses to resume a cursor if its output disappears', async () => {
    const root = await makeTempDir('cursor');
    const ledger = new RunLedger(join(root, 'run.db'));
    const db = new DatabaseSync(ledger.dbPath);
    try {
      ledger.initRun({ runId: 'cursor', planHash: 'p', activeCommit: '1'.repeat(40) });
      const flowId = 'flow';
      const stageId = STAGE_NODE_IDS.stage0;
      const executionId = `${flowId}/${stageId}`;
      const now = new Date().toISOString();
      const output = { fingerprint: 'pinned-source' };
      ledger.saveFlowSnapshot(0, flowId, { flowId, status: 'running', startedAt: now, updatedAt: now,
        completedExecutionIds: [executionId], outputs: { [stageId]: output }, executionOutputs: { [executionId]: output } });
      expect(db.prepare('SELECT snapshot_json FROM flow_snapshots').get()?.['snapshot_json']).not.toContain('pinned-source');
      expect(ledger.getFlowSnapshot(flowId)?.snapshot).toMatchObject({
        outputs: { [stageId]: output }, executionOutputs: { [executionId]: output },
      });
      db.prepare('DELETE FROM stage_outputs').run();
      expect(() => ledger.getFlowSnapshot(flowId)).toThrow(/Missing durable output/);
    } finally { db.close(); ledger.close(); }
  });

  it('rolls back a failed obligation batch and fences a stale generation without changing visible records', async () => {
    const root = await makeTempDir('obligation-batch');
    const ledger = new RunLedger(join(root, 'run.db'));
    try {
      const commit = '1'.repeat(40);
      ledger.initRun({ runId: 'batch', planHash: 'p', activeCommit: commit });
      const store = ledger.obligationStore();
      const original = ledger.getRevision();
      expect(() => store.edit(0, draft => {
        draft.seed([{ id: 'a', kind: 'source-file', subject: 'a.c' }]);
        draft.markUnverified('a', '');
      })).toThrow(/concrete reason/);
      expect(store.list()).toEqual([]);
      expect(ledger.getRevision()).toEqual(original);
      ledger.bumpGeneration(commit, 'test fence');
      expect(() => store.edit(0, draft => draft.seed([{ id: 'a', kind: 'source-file', subject: 'a.c' }]))).toThrow(StaleGenerationError);
      expect(store.list()).toEqual([]);
    } finally { ledger.close(); }
  });
  it('rejects corrupt or schema-invalid JSON payloads with LedgerValidationError', async () => {
    const dir = await makeTempDir('ledger-validation');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    const c0 = '1'.repeat(40);
    const t0 = '2'.repeat(40);
    const now = new Date().toISOString();

    try {
      ledger.initRun({ runId: 'run-val', planHash: 'plan-val', activeCommit: c0, generation: 0 });
      const rawDb = new DatabaseSync(dbPath);
      try {
        // 1. recovery_intents.data_json
        const empty = rawDb.prepare('INSERT INTO certificate_sets(member_count) VALUES (0)').run();
        rawDb.prepare('INSERT INTO recovery_intents (id, data_json, certificate_set_id) VALUES (?, ?, ?)').run('active', JSON.stringify({ id: 'bad' }), empty.lastInsertRowid);
        rawDb.exec("UPDATE run_control SET active_recovery_id = 'active' WHERE singleton = 1");
        expect(() => ledger.getRecovery()).toThrow(LedgerValidationError);
        rawDb.prepare('UPDATE recovery_intents SET data_json = ? WHERE id = ?').run('{broken', 'active');
        expect(() => ledger.getRecovery()).toThrow(LedgerValidationError);
        rawDb.exec('UPDATE run_control SET active_recovery_id = NULL WHERE singleton = 1; DELETE FROM recovery_intents');

        // 3. tasks.owned_paths_json & depends_on_json
        rawDb.prepare(
          `INSERT INTO tasks (task_id, unit_id, generation, owned_paths_json, depends_on_json, status)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('task-bad', 'u1', 0, JSON.stringify([123]), '[]', 'pending');
        expect(() => ledger.getTask('task-bad')).toThrow(LedgerValidationError);
        rawDb.prepare('UPDATE tasks SET owned_paths_json = ?, depends_on_json = ? WHERE task_id = ?')
          .run('[]', JSON.stringify({ not: 'array' }), 'task-bad');
        expect(() => ledger.getTask('task-bad')).toThrow(LedgerValidationError);
        rawDb.prepare('DELETE FROM tasks').run();

        // 4. gate_results.findings_json & evidence_json
        rawDb.prepare(
          `INSERT INTO gate_results (id, generation, scope_kind, scope_id, gate_name, tree_oid, passed, findings_json, evidence_json, created_at, decision_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'assurance')`,
        ).run('gate-bad', 0, 'unit', 'u1', 'build', t0, 0, JSON.stringify([{ id: 'f1' }]), null, now);
        expect(() => ledger.listGateResults()).toThrow(LedgerValidationError);
        rawDb.prepare('UPDATE gate_results SET findings_json = ?, evidence_json = ? WHERE id = ?')
          .run('[]', JSON.stringify(['not-an-object']), 'gate-bad');
        expect(() => ledger.listGateResults()).toThrow(LedgerValidationError);
        rawDb.prepare('DELETE FROM gate_results').run();

        // 5. invocations.usage_by_model_json
        rawDb.prepare(
          `INSERT INTO invocations (id, generation, stage, role, model, attempt, input_tokens, cached_tokens, output_tokens, cost_usd, duration_ms, transport_retries, status, registered_at, created_at, usage_status, usage_by_model_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('inv-bad', 0, 3, 'implementer', 'sonnet', 1, 10, 0, 5, 0.01, 100, 0, 'ok', now, now, 'complete', JSON.stringify({ sonnet: { input: -5 } }));
        expect(() => ledger.listInvocations()).toThrow(LedgerValidationError);
        rawDb.prepare('DELETE FROM invocations').run();

        // 6. Malformed certificate referenced by a safe point.
        const set = rawDb.prepare('INSERT INTO certificate_sets(member_count) VALUES (1)').run();
        rawDb.prepare(
          `INSERT INTO safe_points (name, generation, kind, commit_oid, tree_oid, certificate_set_id, created_at, active_line, current_record)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
        ).run('sp-bad', 0, 'stage', c0, t0, set.lastInsertRowid, now);
        const cert = rawDb.prepare('INSERT INTO certificate_revisions (digest, cert_json) VALUES (?, ?)').run('bad', '"invalid"');
        rawDb.prepare('INSERT INTO certificate_members VALUES (?, 0, ?)').run(set.lastInsertRowid, cert.lastInsertRowid);
        expect(() => ledger.getSafePoint('sp-bad')).toThrow(LedgerValidationError);
        rawDb.prepare('DELETE FROM certificate_members').run();
        rawDb.prepare('DELETE FROM safe_points').run();

        // 7. attempts.diagnostic_json
        rawDb.prepare(
          `INSERT INTO attempts (attempt_id, task_id, generation, base_commit, status, diagnostic_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run('att-bad', 't1', 0, c0, 'failed', JSON.stringify('not-a-record'), now);
        expect(() => ledger.listAttempts('t1')).toThrow(LedgerValidationError);
        rawDb.prepare('DELETE FROM attempts').run();

        // 8. activity_spans.meta_json
        rawDb.prepare(
          `INSERT INTO activity_spans (span_id, generation, stage, kind, status, started_at, meta_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run('span-bad', 0, 3, 'task', 'running', now, JSON.stringify([1, 2, 3]));
        expect(() => ledger.listSpans()).toThrow(LedgerValidationError);
        expect(() => ledger.endSpan('span-bad', { status: 'ok', meta: { a: 1 } })).toThrow(LedgerValidationError);
        rawDb.prepare('DELETE FROM activity_spans').run();

        // 9. obligations.evidence_json
        rawDb.prepare(
          `INSERT INTO obligations (obligation_id, kind, subject, status, evidence_json, generation)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('ob-bad', 'source-file', 'src/a.c', 'discharged', JSON.stringify({ witness: { kind: 'unknown' } }), 0);
        expect(() => ledger.listObligations()).toThrow(LedgerValidationError);
        rawDb.prepare('DELETE FROM obligations').run();

        // 10. stage_outputs.output_json
        rawDb.prepare('INSERT INTO stage_outputs (flow_id, stage_id, generation, output_json) VALUES (?, ?, ?, ?)')
          .run('flow-1', 'stage0', 0, JSON.stringify('not-an-object'));
        expect(() => ledger.getStageOutputs('flow-1', 0)).toThrow(LedgerValidationError);
        rawDb.prepare('DELETE FROM stage_outputs').run();

        // 11. Both checkpoint access paths reject corrupt payloads.
        rawDb.prepare('INSERT INTO flow_snapshots (flow_id, generation, snapshot_json, updated_at) VALUES (?, ?, ?, ?)')
          .run('snap-bad', 0, JSON.stringify(['not-an-object']), now);
        expect(() => ledger.listFlowSnapshots()).toThrow(LedgerValidationError);
        expect(() => ledger.getFlowSnapshot('snap-bad')).toThrow(LedgerValidationError);
      } finally {
        rawDb.close();
      }
    } finally {
      ledger.close();
    }
  });
});
