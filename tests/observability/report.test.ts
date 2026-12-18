import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunLedger } from '../../src/workspace/index.js';
import { ObligationLedger } from '../../src/verification/index.js';
import { formatInspectCost, ReportGenerator } from '../../src/observability/index.js';
import type { UnitCertificate } from '../../src/spec/contracts.js';
import { asTaskId, asTreeOid } from '../../src/spec/ids.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'observability-tests', 'report-v2');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const PROFILE = 'profile-v1';

function seedLedgerWithGates(
  dbPath: string,
  treeOid: string,
  options: {
    readonly includeTest?: boolean;
    readonly includeAudit?: boolean;
    readonly includeOperatorOracle?: boolean;
  } = {},
): RunLedger {
  const ledger = new RunLedger(dbPath);
  ledger.initRun({
    runId: 'run-obs-1',
    planHash: 'p'.repeat(64),
    activeCommit: 'c'.repeat(40),
    status: 'completed',
    generation: 0,
  });

  const cert: UnitCertificate = {
    unitId: 'core',
    generation: 0,
    planHash: 'p'.repeat(64),
    treeOid,
    commitOid: 'c'.repeat(40),
    status: 'certified',
    unitVersion: 1,
    dependencyVersions: {},
    evidenceClass: 'unit-tests-only',
    prerequisiteContracts: {},
    checks: [],
    certifiedAt: '2026-12-08T01:00:00.000Z',
  };
  ledger.upsertUnit(0, {
    unitId: 'core',
    packageName: 'core',
    targetPath: 'crates/core',
    status: 'certified',
    certCommit: cert.commitOid,
    certTree: cert.treeOid,
    cert,
  });
  ledger.upsertTask(0, {
    taskId: 't1',
    unitId: 'core',
    ownedPaths: ['crates/core/src/a.rs'],
    dependsOn: [],
    status: 'integrated',
    integratedCommit: 'c'.repeat(40),
  });
  ledger.recordSafePoint(0, {
    name: 'final',
    generation: 0,
    kind: 'stage',
    commitOid: 'c'.repeat(40),
    treeOid,
    unitCerts: [cert],
    createdAt: '2026-12-08T01:05:00.000Z',
  });

  if (options.includeTest !== false) {
    recordFixtureGate(ledger, 0, {
      id: 'g-test',
      scopeKind: 'stage',
      scopeId: 'final',
      gateName: 'final-test',
      treeOid,
      passed: true,
      findings: [],
      evidence: { gateKind: 'test', testsDiscovered: 5, testsPassed: 5 },
    }, PROFILE);
  }
  if (options.includeAudit !== false) {
    recordFixtureGate(ledger, 0, {
      id: 'g-audit',
      scopeKind: 'stage',
      scopeId: 'final',
      gateName: 'final-audit',
      treeOid,
      passed: true,
      findings: [],
      evidence: { gateKind: 'semantic-audit', checkedFiles: ['crates/core/src/a.rs'] },
    });
  }
  if (options.includeOperatorOracle) {
    recordFixtureGate(ledger, 0, {
      id: 'g-oracle',
      scopeKind: 'stage',
      scopeId: 'final',
      gateName: 'final-oracle',
      treeOid,
      passed: true,
      findings: [],
      evidence: { gateKind: 'oracle', mode: 'full', commandsRun: ['verify'] },
    }, PROFILE);
  }

  ledger.recordInvocation({
    id: 'inv-1',
    generation: 0,
    stage: 1,
    role: 'architect',
    model: 'claude-opus-4.5',
    attempt: 1,
    inputTokens: 1000,
    cachedTokens: 0,
    usageStatus: 'partial',
    outputTokens: 300,
    costUsd: 0.05,
    durationMs: 1200,
    transportRetries: 0,
    status: 'ok',
  });
  ledger.recordInvocation({
    id: 'inv-2',
    generation: 0,
    stage: 3,
    role: 'implementer',
    taskId: 't1',
    unitId: 'core',
    model: 'claude-sonnet-4.5',
    attempt: 1,
    inputTokens: 3000,
    cachedTokens: 2000,
    cacheWriteTokens: 100,
    usageStatus: 'complete',
    outputTokens: 500,
    costUsd: 0.03,
    durationMs: 2500,
    transportRetries: 0,
    status: 'ok',
  });

  return ledger;
}

describe('ledger-backed reports', () => {
  it('classifies all 4 AssuranceLevels and explicitly reports unverified build profiles, cost, cache hit rate, and parallel width', async () => {
    const dir = await makeTempDir('reports');
    const treeOid = 'a'.repeat(40);
    const generator = new ReportGenerator();

    // 1. differentially-verified
    const ledger1 = seedLedgerWithGates(join(dir, 'run1.db'), treeOid, { includeOperatorOracle: true });
    const ob1 = new ObligationLedger();
    ob1.seed([{ id: 'source-file:a.c', kind: 'source-file', subject: 'a.c' }]);
    ob1.discharge('source-file:a.c', treeOid, 'verified');
    for (const obligation of ob1.list()) ledger1.upsertObligation(0, obligation);
    ledger1.bindFrozenPlan(0, { planHash: 'plan', units: [], tasks: [], effectiveParallelWidth: 3.2, serializationRatio: 0.15, createdAt: new Date().toISOString() }, 'fingerprint');
      ledger1.recordAttempt(0, {
        attemptId: 't1:g0:a1',
        taskId: asTaskId('t1'),
        baseTreeOid: asTreeOid(treeOid),
        authoredTree: asTreeOid(treeOid),
        status: 'failed',
        diagnostic: { reason: 'audit failed' },
      });
    ledger1.startSession({ sessionId: 'report-fixture', generation: 0, pid: process.pid, hostname: 'test', command: 'retry' });
    ledger1.recordSessionMergeMetrics('report-fixture', { mergeQueueWaitMs: 85, rebaseRetries: 2, discardedCandidates: 1 });

    try {
      const res1 = await generator.writeReports(join(dir, 'out1'), {
        projectName: 'demo',
        ledger: ledger1,
        verificationProfileId: PROFILE,
        finalTreeOid: treeOid,
      });
      expect(res1.report.assuranceLevel).toBe('differentially-verified');
      expect(res1.report.cost.costUsd).toBe(0.08);
      expect(res1.report.cost.totalTokens).toBe(4800);
      expect(res1.report.cost.cachedTokens).toBe(2000);
      expect(res1.report.cost.cacheWriteTokens).toBe(100);
      expect(res1.report.cost.usageCoverage).toEqual({ complete: 1, partial: 1, unavailable: 0, unknown: 0 });
      expect(res1.report.cost.cacheHitRate).toBe(0.5);
      expect(res1.report.cost.totalInvocations).toBe(2);
      expect(res1.report.cost.byRole['architect']?.invocations).toBe(1);
      expect(res1.report.cost.byStage[3]?.invocations).toBe(1);
      expect(res1.report.execution.effectiveParallelWidth).toBe(3.2);
      expect(res1.report.execution.mergeQueueWaitMs).toBe(85);
      expect(res1.report.execution.rebaseRetries).toBe(2);
      expect(res1.report.execution.discardedCandidates).toBe(1);
      expect(res1.markdown).toContain('`differentially-verified`');
      expect(res1.markdown).toContain('50.0% prompt cache hit rate');
      expect(res1.markdown).toContain('**Estimated Cost**');
      expect(res1.markdown).toContain('1 complete, 1 partial');
      const inspect = formatInspectCost(ledger1.getCostSummary());
      expect(inspect).toContain('Estimated cost: $0.0800');
      expect(inspect).toContain('cacheWrites=100');
      expect(inspect).toContain('1 complete, 1 partial');
      expect(res1.markdown).toContain('Effective Parallel Width**: 3.2');

      // Failed task attempts in the active generation are included in discardedCandidates
      const resWithFailedAttempt = await generator.generate({
        projectName: 'demo',
        ledger: ledger1,
        verificationProfileId: PROFILE,
        finalTreeOid: treeOid,
      });
      expect(resWithFailedAttempt.report.execution.discardedCandidates).toBe(1);
      expect(resWithFailedAttempt.report.execution.failedTaskAttempts).toBe(1);
    } finally {
      ledger1.close();
    }

    // 3. built-and-audited
    const ledger3 = seedLedgerWithGates(join(dir, 'run3.db'), treeOid, { includeOperatorOracle: false });
    try {
      const res3 = await generator.generate({
        projectName: 'demo',
        ledger: ledger3,
        verificationProfileId: PROFILE,
        finalTreeOid: treeOid,
      });
      expect(res3.report.assuranceLevel).toBe('built-and-audited');
      expect(res3.markdown).toContain('`built-and-audited`');
    } finally {
      ledger3.close();
    }

    // 4. unverified (explicitly listing unverified build profile & waived obligation)
    const ledger4 = seedLedgerWithGates(join(dir, 'run4.db'), treeOid, { includeOperatorOracle: true });
    const ob4 = new ObligationLedger({
      waivers: [{ id: 'w-asset', scope: 'non-code-asset:docs/old.txt', reason: 'deprecated fixture' }],
    });
    ob4.seed([
      { id: 'source-file:a.c', kind: 'source-file', subject: 'a.c' },
      { id: 'build-profile:win32-avx2', kind: 'build-profile', subject: 'win32-avx2' },
      { id: 'non-code-asset:docs/old.txt', kind: 'non-code-asset', subject: 'docs/old.txt' },
    ]);
    ob4.discharge('source-file:a.c', treeOid, 'verified');
    ob4.markUnverified('build-profile:win32-avx2', 'Windows AVX2 host unavailable');
    ob4.waive('non-code-asset:docs/old.txt', 'w-asset');

    for (const obligation of ob4.list()) ledger4.upsertObligation(0, obligation);
    try {
      const res4 = await generator.generate({
        projectName: 'demo',
        ledger: ledger4,
        verificationProfileId: PROFILE,
        finalTreeOid: treeOid,
      });
      expect(res4.report.assuranceLevel).toBe('unverified');
      expect(res4.report.obligations.unverifiedBuildProfiles).toHaveLength(1);
      expect(res4.report.obligations.unverifiedBuildProfiles[0]?.subject).toBe('win32-avx2');
      expect(res4.report.obligations.waivedObligations).toHaveLength(1);
      expect(res4.markdown).toContain('### Unverified Build Profiles / Platforms');
      expect(res4.markdown).toContain('`win32-avx2`');
      expect(res4.markdown).toContain('### Operator-Waived Obligations');
      expect(res4.markdown).toContain('deprecated fixture');
    } finally {
      ledger4.close();
    }

    // 5. provisional unit with open audit debt forces 'unverified' without differential oracle
    const ledger5 = seedLedgerWithGates(join(dir, 'run5.db'), treeOid, { includeOperatorOracle: false });
    ledger5.recordUnitCertificate(0, {
      unitId: 'sql-compiler',
      generation: 0,
      planHash: 'p'.repeat(64),
      treeOid,
      commitOid: 'c'.repeat(40),
      status: 'provisional',
      unitVersion: 2,
      dependencyVersions: { core: 'c'.repeat(40) },
      evidenceClass: 'unit-oracle',
      openAuditDebt: [{ id: 'f-debt', severity: 'major', category: 'parity', message: 'contested edge case' }],
      prerequisiteContracts: {},
      checks: [],
      certifiedAt: '2026-12-11T01:00:00.000Z',
    });
    const ob5 = new ObligationLedger();
    ob5.seed([
      { id: 'source-file:a.c', kind: 'source-file', subject: 'a.c' },
      { id: 'audit-debt:sql-compiler:f-debt', kind: 'audit-debt', subject: 'contested edge case', unitId: 'sql-compiler' },
    ]);
    ob5.discharge('source-file:a.c', treeOid, 'verified');
    for (const obligation of ob5.list()) ledger5.upsertObligation(0, obligation);
    try {
      const res5 = await generator.generate({
        projectName: 'demo',
        ledger: ledger5,
        verificationProfileId: PROFILE,
        finalTreeOid: treeOid,
      });
      expect(res5.report.assuranceLevel).toBe('unverified');
      expect(res5.report.execution.provisionalUnits).toBe(1);
      expect(res5.markdown).toContain('`sql-compiler` | provisional | v2 | `unit-oracle` | 1');
      ob5.remove('audit-debt:sql-compiler:f-debt');
      const retired = 'audit-debt:sql-compiler:task:old:retired';
      ob5.seed([{ id: retired, kind: 'audit-debt', subject: 'retired task', unitId: 'sql-compiler' }]);
      ob5.discharge(retired, treeOid, 'superseded by unit gate');
      ledger5.deleteObligation(0, 'audit-debt:sql-compiler:f-debt');
      for (const obligation of ob5.list()) ledger5.upsertObligation(0, obligation);
      const missing = await generator.generate({
        projectName: 'demo', ledger: ledger5, finalTreeOid: treeOid, verificationProfileId: PROFILE,
      });
      expect(missing.report.assuranceLevel).toBe('unverified');
    } finally {
      ledger5.close();
    }
  });

  it('reports ledger-only obligations without treating a Git probe as recorded history', async () => {
    const dir = await makeTempDir('edge-cases');
    // Ledger without ObligationLedger, without safe points, and with mixed obligation states
    const ledger = new RunLedger(join(dir, 'ledger-only.db'));
    ledger.initRun({
      runId: 'run-ledger-only',
      planHash: 'h'.repeat(64),
      activeCommit: 'c'.repeat(40),
      status: 'running',
      generation: 0,
    });
    ledger.upsertObligation(0, {
      id: 'ob-discharged',
      kind: 'source-file',
      subject: 'src/a.c',
      status: 'discharged',
      evidenceTreeOid: 't'.repeat(40),
    });
    ledger.upsertObligation(0, {
      id: 'ob-discharged-missing-tree',
      kind: 'source-file',
      subject: 'src/b.c',
      status: 'discharged',
    });
    ledger.upsertObligation(0, {
      id: 'ob-waived',
      kind: 'non-code-asset',
      subject: 'docs/x.txt',
      status: 'waived',
      waiverReason: 'not needed',
    });
    ledger.upsertObligation(0, {
      id: 'ob-unverified-other',
      kind: 'entry-point',
      subject: 'main',
      status: 'unverified',
      evidence: 'manual smoke skipped',
    });
    ledger.upsertObligation(0, {
      id: 'ob-open',
      kind: 'boundary-contract',
      subject: 'abi-v1',
      status: 'open',
    });

    const generator = new ReportGenerator();
    try {
      const resWithGit = await generator.generate({
        projectName: 'edge-proj',
        ledger,
        verificationProfileId: PROFILE,
        finalTreeOid: 'f'.repeat(40),
      });
      expect(resWithGit.report.finalTreeOid).toBe('f'.repeat(40));
      expect(resWithGit.report.cost.cacheHitRate).toBe(0);
      expect(resWithGit.report.obligations.closure.closed).toBe(false);
      expect(resWithGit.report.obligations.closure.mismatchedTreeIds).toContain('ob-discharged-missing-tree');
      expect(resWithGit.report.assuranceReasons.some((r) => r.includes('stale/mismatched tree evidence'))).toBe(true);
      expect(resWithGit.markdown).toContain('Stale/Mismatched Tree Evidence');
      expect(resWithGit.report.obligations.unverifiedOther).toHaveLength(1);
      expect(resWithGit.report.obligations.openObligations).toHaveLength(1);
      expect(resWithGit.markdown).toContain('### Other Unverified Obligations');
      expect(resWithGit.markdown).toContain('### Open Obligations');
      expect(resWithGit.markdown).toContain('## Safe Points\n\n- *(none)*');
      expect(resWithGit.markdown).toContain('## Unit Certificates\n\n- *(none)*');

      // gitRepo fallback throwing leaves finalTreeOid empty -> assuranceLevel 'unverified'
      const resGitFail = await generator.generate({
        projectName: 'edge-proj',
        ledger,
        verificationProfileId: PROFILE,
      });
      expect(resGitFail.report.finalTreeOid).toBe('');
      expect(resGitFail.report.assuranceLevel).toBe('unverified');
    } finally {
      ledger.close();
    }
  });
});
import { recordFixtureGate } from '../helpers/gate-receipts.js';
