import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunLedger } from '../../src/workspace/index.js';
import { ObligationLedger } from '../../src/verification/index.js';
import { formatInspectCost, ProgressReporter, ReportGenerator } from '../../src/observability/index.js';
import type { UnitCertificate } from '../../src/spec/contracts.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'observability-tests', 'report-v2');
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
    ledger.recordGateResult(0, {
      id: 'g-test',
      scopeKind: 'stage',
      scopeId: 'final',
      gateName: 'final-test',
      treeOid,
      passed: true,
      findings: [],
      evidence: { gateKind: 'test', testsDiscovered: 5, testsPassed: 5 },
    });
  }
  if (options.includeAudit !== false) {
    ledger.recordGateResult(0, {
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
    ledger.recordGateResult(0, {
      id: 'g-oracle',
      scopeKind: 'stage',
      scopeId: 'final',
      gateName: 'final-oracle',
      treeOid,
      passed: true,
      findings: [],
      evidence: { gateKind: 'oracle', oracleSource: 'operator', mode: 'full', commandsRun: ['verify'] },
    });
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

describe('observability/v2 (ProgressReporter & ReportGenerator)', () => {
  it('tracks live progress, cache hit rate, merge metrics, and writes progress.md + progress.json', async () => {
    const dir = await makeTempDir('progress');
    let clock = 1_700_000_000_000;
    const progress = new ProgressReporter({
      projectName: 'demo-proj',
      runId: 'run-p1',
      now: () => clock,
    });

    progress.setStage(3, 'Stage 3: Ready-DAG');
    progress.setPlanSummary({
      planHash: 'h',
      units: [{ id: 'u1', name: 'Unit 1', targetPath: 'crates/u1', sourceFiles: ['a.c'], dependsOn: [] }],
      tasks: [
        {
          id: 't1',
          unitId: 'u1',
          name: 'T1',
          description: 'T1',
          sourceFiles: ['a.c'],
          symbolNames: ['foo'],
          ownedPaths: ['crates/u1/src/a.rs'],
          dependsOn: [],
          difficulty: 'low',
          estimatedLines: 20,
          acceptanceCriteria: [],
        },
      ],
      effectiveParallelWidth: 2.5,
      serializationRatio: 0.25,
      createdAt: new Date(clock).toISOString(),
    });

    const seenSnapshots: number[] = [];
    const unsubscribe = progress.subscribe((s) => seenSnapshots.push(s.tasksCompleted));
    // Throwing subscriber must never break progress updates
    const unsubscribeBad = progress.subscribe(() => {
      throw new Error('listener boom');
    });

    progress.onTaskStarted('t1', 'u1');
    progress.recordInvocation({ inputTokens: 1000, cachedTokens: 750, cacheWriteTokens: 50, outputTokens: 200, costUsd: 0.012, usageStatus: 'partial' });
    clock += 4500;
    progress.onTaskCompleted('t1', 'u1');
    progress.onUnitCertified('u1');
    progress.onSafePointRecorded('cut-1', 'cut');
    progress.updateMergeMetrics({ mergeQueueWaitMs: 42, rebaseRetries: 1, discardedCandidates: 2 });
    unsubscribe();
    unsubscribeBad();
    expect(seenSnapshots.length).toBeGreaterThanOrEqual(6);
    expect(seenSnapshots[seenSnapshots.length - 1]).toBe(1);

    const snap = progress.getSnapshot();
    expect(snap.tasksCompleted).toBe(1);
    expect(snap.unitsCertified).toBe(1);
    expect(snap.unitsProvisional).toBe(0);
    expect(snap.activeWorkers).toBe(0);
    expect(snap.cacheHitRate).toBe(0.75);
    expect(snap.wallTimeMs).toBe(4500);
    expect(snap.mergeQueueWaitMs).toBe(42);
    expect(snap.effectiveParallelWidth).toBe(2.5);
    expect(snap.tasks[0]?.name).toBe('T1');
    expect(snap.tasks[0]?.dependsOn).toEqual([]);
    expect(snap.units[0]?.targetPath).toBe('crates/u1');

    expect(progress.formatSummary()).toContain('Cache hit: 75.0%');
    const written = await progress.writeSnapshot(dir);
    const md = await readFile(written.markdownPath, 'utf-8');
    const json = JSON.parse(await readFile(written.jsonPath, 'utf-8')) as Record<string, unknown>;
    const html = await readFile(written.htmlPath, 'utf-8');
    expect(md).toContain('Migration Progress — demo-proj');
    expect(md).toContain('`cut-1`');
    expect(md).toContain('progress.html');
    expect(md).toContain('50 cache writes');
    expect(md).toContain('0 complete, 1 partial');
    expect(html).toContain('0/1 calls fully metered');
    expect(json['cacheHitRate']).toBe(0.75);
    expect(html).toContain('demo-proj');
    expect(html).toContain('State Legend');
    expect(html).toContain('data-node-id="u1"');
    expect(html).toContain('"taskId":"t1"');

    // Provisional unit certification increments unitsProvisional
    progress.onUnitCertified('u1', 'provisional');
    expect(progress.getSnapshot().unitsProvisional).toBe(1);
    expect(progress.getSnapshot().unitsCertified).toBe(0);

    // Stage 1 proposal preview populates units ahead of Stage 2 DAG freeze
    const previewProgress = new ProgressReporter({ projectName: 'preview', runId: 'run-prev' });
    previewProgress.setProposalPreview([
      { id: 'u1', name: 'Unit 1', targetPath: 'crates/u1', dependsOn: [] },
      { id: 'u2', name: 'Unit 2', targetPath: 'crates/u2', dependsOn: ['u1'] },
    ]);
    expect(previewProgress.getSnapshot().unitsTotal).toBe(2);
    previewProgress.setProposalPreview([
      { id: 'u2', name: 'Unit 2', targetPath: 'crates/u2', dependsOn: [] },
    ]);
    expect(previewProgress.getSnapshot().units.map((u) => u.unitId)).toEqual(['u2']);

    // Replacing the plan summary prunes stale units/tasks from an earlier generation
    progress.setPlanSummary({
      planHash: 'h2',
      units: [{ id: 'u2', name: 'Unit 2', targetPath: 'crates/u2', sourceFiles: ['b.c'], dependsOn: [] }],
      tasks: [
        {
          id: 't2',
          unitId: 'u2',
          name: 'T2',
          description: 'T2',
          sourceFiles: ['b.c'],
          symbolNames: ['bar'],
          ownedPaths: ['crates/u2/src/b.rs'],
          dependsOn: [],
          difficulty: 'low',
          estimatedLines: 10,
          acceptanceCriteria: [],
        },
      ],
      effectiveParallelWidth: 1,
      serializationRatio: 0,
      createdAt: new Date(clock).toISOString(),
    });
    const replaced = progress.getSnapshot();
    expect(replaced.unitsTotal).toBe(1);
    expect(replaced.tasksTotal).toBe(1);
    expect(replaced.tasksCompleted).toBe(0);
    expect(replaced.units.map((u) => u.unitId)).toEqual(['u2']);
  });

  it('classifies all 4 AssuranceLevels and explicitly reports unverified build profiles, cost, cache hit rate, and parallel width', async () => {
    const dir = await makeTempDir('reports');
    const treeOid = 'a'.repeat(40);
    const generator = new ReportGenerator();

    // 1. differentially-verified
    const ledger1 = seedLedgerWithGates(join(dir, 'run1.db'), treeOid, { includeOperatorOracle: true });
    const ob1 = new ObligationLedger();
    ob1.seed([{ id: 'source-file:a.c', kind: 'source-file', subject: 'a.c' }]);
    ob1.discharge('source-file:a.c', treeOid, 'verified');

    try {
      const res1 = await generator.writeReports(join(dir, 'out1'), {
        projectName: 'demo',
        ledger: ledger1,
        obligationLedger: ob1,
        finalTreeOid: treeOid,
        wallTimeMs: 12_345,
        mergeQueueMetrics: { mergeQueueWaitMs: 85, rebaseRetries: 2, discardedCandidates: 1 },
        effectiveParallelWidth: 3.2,
        serializationRatio: 0.15,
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
      ledger1.recordAttempt(0, {
        attemptId: 't1:g0:a1',
        taskId: 't1',
        baseCommit: treeOid,
        authoredTree: treeOid,
        status: 'failed',
        diagnostic: { reason: 'audit failed' },
      });
      const resWithFailedAttempt = await generator.generate({
        projectName: 'demo',
        ledger: ledger1,
        obligationLedger: ob1,
        finalTreeOid: treeOid,
        mergeQueueMetrics: { mergeQueueWaitMs: 85, rebaseRetries: 2, discardedCandidates: 1 },
      });
      expect(resWithFailedAttempt.report.execution.discardedCandidates).toBe(2);
    } finally {
      ledger1.close();
    }

    // 2. synthesized-oracle-verified
    const ledger2 = seedLedgerWithGates(join(dir, 'run2.db'), treeOid, { includeOperatorOracle: false });
    try {
      const res2 = await generator.generate({
        projectName: 'demo',
        ledger: ledger2,
        obligationLedger: ob1,
        finalTreeOid: treeOid,
        synthesizedOracleVerified: true,
      });
      expect(res2.report.assuranceLevel).toBe('synthesized-oracle-verified');
      expect(res2.markdown).toContain('`synthesized-oracle-verified`');
    } finally {
      ledger2.close();
    }

    // 3. built-and-audited
    const ledger3 = seedLedgerWithGates(join(dir, 'run3.db'), treeOid, { includeOperatorOracle: false });
    try {
      const res3 = await generator.generate({
        projectName: 'demo',
        ledger: ledger3,
        obligationLedger: ob1,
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

    try {
      const res4 = await generator.generate({
        projectName: 'demo',
        ledger: ledger4,
        obligationLedger: ob4,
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
    try {
      const res5 = await generator.generate({
        projectName: 'demo',
        ledger: ledger5,
        obligationLedger: ob5,
        finalTreeOid: treeOid,
      });
      expect(res5.report.assuranceLevel).toBe('unverified');
      expect(res5.report.execution.provisionalUnits).toBe(1);
      expect(res5.markdown).toContain('`sql-compiler` | provisional | v2 | `unit-oracle` | 1');
      ob5.remove('audit-debt:sql-compiler:f-debt');
      const retired = 'audit-debt:sql-compiler:task:old:retired';
      ob5.seed([{ id: retired, kind: 'audit-debt', subject: 'retired task', unitId: 'sql-compiler' }]);
      ob5.discharge(retired, treeOid, 'superseded by unit gate');
      const missing = await generator.generate({
        projectName: 'demo', ledger: ledger5, obligationLedger: ob5, finalTreeOid: treeOid,
      });
      expect(missing.report.assuranceLevel).toBe('unverified');
    } finally {
      ledger5.close();
    }
  });

  it('handles ledger-only obligations, gitRepo tip fallback, empty sections, and progress failures/updates', async () => {
    const dir = await makeTempDir('edge-cases');
    let clock = 1_700_000_000_000;
    const progress = new ProgressReporter({
      projectName: 'edge-proj',
      runId: 'run-edge',
      now: () => clock,
    });
    progress.setActiveWorkers(2);
    progress.onTaskStarted('t1', 'u1');
    progress.onTaskFailed('t1', 'u1', 'compile error');
    progress.onUnitFailed('u1');
    progress.onSafePointRecorded('init', 'stage');
    clock += 1000;
    progress.onSafePointRecorded('init', 'stage'); // updates existing safe point
    const snap = progress.getSnapshot();
    expect(snap.tasksFailed).toBe(1);
    expect(snap.safePoints).toHaveLength(1);
    expect(snap.units.find((u) => u.unitId === 'u1')?.status).toBe('failed');
    progress.onUnitStarted('u1');
    expect(progress.getSnapshot().units.find((u) => u.unitId === 'u1')?.status).toBe('in-progress');
    progress.onUnitCertified('u1', 'certified');
    progress.onUnitStarted('u1'); // does not downgrade already-certified unit
    expect(progress.getSnapshot().units.find((u) => u.unitId === 'u1')?.status).toBe('certified');
    expect(progress.renderMarkdown()).toContain('failed: 1');
    expect(progress.formatSummary()).toContain('Safe points: init');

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
        gitRepo: {
          getTipCommit: async () => 'c'.repeat(40),
          getCommitTree: async () => 'f'.repeat(40),
        },
      });
      expect(resWithGit.report.finalTreeOid).toBe('f'.repeat(40));
      expect(resWithGit.report.cost.cacheHitRate).toBe(0);
      expect(resWithGit.report.obligations.closure.closed).toBe(false);
      expect(resWithGit.report.obligations.closure.mismatchedTreeIds).toContain('ob-discharged-missing-tree');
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
        gitRepo: {
          getTipCommit: async () => {
            throw new Error('git broken');
          },
          getCommitTree: async () => '',
        },
      });
      expect(resGitFail.report.finalTreeOid).toBe('');
      expect(resGitFail.report.assuranceLevel).toBe('unverified');
    } finally {
      ledger.close();
    }
  });

  it('hydrates ProgressReporter from RunLedger without resetting or double-counting spend, safe points, startedAt, or unit/task status', async () => {
    const dir = await makeTempDir('progress-hydrate');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    try {
      const meta = ledger.initRun({
        runId: 'run-hydrate-1',
        planHash: 'p'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });

      const certCore: UnitCertificate = {
        unitId: 'core',
        generation: 0,
        planHash: 'p'.repeat(64),
        treeOid: 'b'.repeat(40),
        commitOid: 'c'.repeat(40),
        status: 'certified',
        unitVersion: 1,
        dependencyVersions: {},
        evidenceClass: 'unit-tests-only',
        prerequisiteContracts: {},
        checks: [],
        certifiedAt: '2026-12-08T01:00:00.000Z',
      };
      const certSyntax: UnitCertificate = {
        ...certCore,
        unitId: 'syntax',
        status: 'provisional',
      };

      ledger.upsertUnit(0, {
        unitId: 'core',
        packageName: 'sqlite-core',
        targetPath: 'crates/core',
        status: 'certified',
        certCommit: certCore.commitOid,
        certTree: certCore.treeOid,
        cert: certCore,
      });
      ledger.upsertUnit(0, {
        unitId: 'syntax',
        packageName: 'sqlite-syntax',
        targetPath: 'crates/syntax',
        status: 'provisional',
        certCommit: certSyntax.commitOid,
        certTree: certSyntax.treeOid,
        cert: certSyntax,
      });
      ledger.upsertUnit(0, {
        unitId: 'fts5',
        packageName: 'sqlite-fts5',
        targetPath: 'crates/fts5',
        status: 'pending',
      });
      ledger.upsertUnit(0, {
        unitId: 'broken',
        targetPath: 'crates/broken',
        status: 'blocked',
      });

      ledger.upsertTask(0, {
        taskId: 'core-t1',
        unitId: 'core',
        ownedPaths: ['crates/core/src/a.rs'],
        dependsOn: [],
        status: 'integrated',
        integratedCommit: 'c'.repeat(40),
      });
      ledger.upsertTask(0, {
        taskId: 'fts5-t1',
        unitId: 'fts5',
        ownedPaths: ['crates/fts5/src/a.rs'],
        dependsOn: [],
        status: 'integrated',
        integratedCommit: 'c'.repeat(40),
      });
      ledger.upsertTask(0, {
        taskId: 'fts5-t2',
        unitId: 'fts5',
        ownedPaths: ['crates/fts5/src/b.rs'],
        dependsOn: [],
        status: 'pending',
      });
      ledger.upsertTask(0, {
        taskId: 'broken-t1',
        unitId: 'broken',
        ownedPaths: ['crates/broken/src/a.rs'],
        dependsOn: [],
        status: 'failed',
      });

      ledger.recordSafePoint(0, {
        name: 'init',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-08T00:01:00.000Z',
      });
      ledger.recordSafePoint(0, {
        name: 'plan',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-08T00:02:00.000Z',
      });
      ledger.recordSafePoint(0, {
        name: 'skeleton',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-08T00:03:00.000Z',
      });
      ledger.recordSafePoint(0, {
        name: 'cut-1',
        generation: 0,
        kind: 'cut',
        commitOid: 'c'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [certCore],
        createdAt: '2026-12-08T01:00:00.000Z',
      });

      ledger.recordInvocation({
        id: 'inv-gen0-1',
        generation: 0,
        stage: 1,
        role: 'architect',
        model: 'claude-opus-5.5',
        attempt: 1,
        inputTokens: 10_000,
        cachedTokens: 8_000,
        cacheWriteTokens: 100,
        usageStatus: 'complete',
        outputTokens: 2_000,
        costUsd: 0.42,
        durationMs: 1_500,
        transportRetries: 0,
        status: 'ok',
      });
      ledger.recordInvocation({
        id: 'inv-gen0-2',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 'core-t1',
        unitId: 'core',
        model: 'claude-sonnet-5.5',
        attempt: 1,
        inputTokens: 20_000,
        cachedTokens: 19_000,
        outputTokens: 3_000,
        costUsd: 0.58,
        durationMs: 2_500,
        transportRetries: 0,
        status: 'ok',
      });

      const createdAtMs = Date.parse(meta.createdAt);
      const resumeClock = createdAtMs + 60_000;
      const progress = new ProgressReporter({
        projectName: 'sqlite-to-rust',
        runId: 'run-hydrate-1',
        now: () => resumeClock,
        startedAt: createdAtMs - 5_000,
      });

      progress.setPlanSummary({
        planHash: 'p'.repeat(64),
        units: [
          { id: 'core', name: 'Core Engine', targetPath: 'crates/core', sourceFiles: ['a.c'], dependsOn: [] },
          { id: 'syntax', name: 'SQL Syntax', targetPath: 'crates/syntax', sourceFiles: ['s.c'], dependsOn: [] },
          { id: 'fts5', name: 'FTS5 Engine', targetPath: 'crates/fts5', sourceFiles: ['f.c'], dependsOn: [] },
          { id: 'broken', name: 'Broken Unit', targetPath: 'crates/broken', sourceFiles: ['x.c'], dependsOn: [] },
        ],
        tasks: [
          {
            id: 'core-t1', unitId: 'core', name: 'C1', description: 'C1', sourceFiles: ['a.c'],
            symbolNames: [], ownedPaths: ['crates/core/src/a.rs'], dependsOn: [], difficulty: 'low', estimatedLines: 10, acceptanceCriteria: [],
          },
          {
            id: 'fts5-t1', unitId: 'fts5', name: 'F1', description: 'F1', sourceFiles: ['f.c'],
            symbolNames: [], ownedPaths: ['crates/fts5/src/a.rs'], dependsOn: [], difficulty: 'low', estimatedLines: 10, acceptanceCriteria: [],
          },
          {
            id: 'fts5-t2', unitId: 'fts5', name: 'F2', description: 'F2', sourceFiles: ['f.c'],
            symbolNames: [], ownedPaths: ['crates/fts5/src/b.rs'], dependsOn: [], difficulty: 'low', estimatedLines: 10, acceptanceCriteria: [],
          },
          {
            id: 'broken-t1', unitId: 'broken', name: 'B1', description: 'B1', sourceFiles: ['x.c'],
            symbolNames: [], ownedPaths: ['crates/broken/src/a.rs'], dependsOn: [], difficulty: 'low', estimatedLines: 10, acceptanceCriteria: [],
          },
        ],
        effectiveParallelWidth: 2,
        serializationRatio: 0.5,
        createdAt: meta.createdAt,
      });

      // Hydrating twice must be idempotent (zero double-counting)
      progress.hydrateFromLedger(ledger);
      progress.hydrateFromLedger(ledger);

      const hydrated = progress.getSnapshot();
      expect(hydrated.startedAt).toBe(meta.createdAt);
      expect(hydrated.wallTimeMs).toBe(60_000);
      expect(hydrated.currentStage).toBe(3);
      expect(hydrated.invocations).toBe(2);
      expect(hydrated.inputTokens).toBe(30_000);
      expect(hydrated.cachedTokens).toBe(27_000);
      expect(hydrated.cacheWriteTokens).toBe(100);
      expect(hydrated.usageCoverage).toEqual({ complete: 1, unknown: 1, partial: 0, unavailable: 0 });
      expect(hydrated.outputTokens).toBe(5_000);
      expect(hydrated.cacheHitRate).toBe(0.9);
      expect(hydrated.costUsd).toBe(1);
      expect(hydrated.safePoints.map((sp) => sp.name)).toEqual(['init', 'plan', 'skeleton', 'cut-1']);
      expect(hydrated.safePoints[0]?.recordedAt).toBe('2026-12-08T00:01:00.000Z');
      expect(hydrated.unitsCertified).toBe(1);
      expect(hydrated.unitsProvisional).toBe(1);
      expect(hydrated.units.find((u) => u.unitId === 'core')).toMatchObject({
        name: 'Core Engine',
        status: 'certified',
        completedTasks: 1,
        totalTasks: 1,
      });
      expect(hydrated.units.find((u) => u.unitId === 'syntax')?.status).toBe('provisional');
      expect(hydrated.units.find((u) => u.unitId === 'fts5')).toMatchObject({
        status: 'in-progress',
        completedTasks: 1,
        totalTasks: 2,
      });
      expect(hydrated.units.find((u) => u.unitId === 'broken')?.status).toBe('failed');
      expect(hydrated.tasksCompleted).toBe(2);
      expect(hydrated.tasksFailed).toBe(1);

      // Post-resume invocation adds cleanly without double-counting
      progress.recordInvocation({
        inputTokens: 10_000,
        cachedTokens: 9_000,
        cacheWriteTokens: 25,
        usageStatus: 'partial',
        outputTokens: 1_000,
        costUsd: 0.25,
      });
      const afterNew = progress.getSnapshot();
      expect(afterNew.invocations).toBe(3);
      expect(afterNew.inputTokens).toBe(40_000);
      expect(afterNew.cachedTokens).toBe(36_000);
      expect(afterNew.cacheWriteTokens).toBe(125);
      expect(afterNew.usageCoverage.partial).toBe(1);
      expect(afterNew.outputTokens).toBe(6_000);
      expect(afterNew.costUsd).toBe(1.25);

      // After rewind (bumpGeneration), spend is preserved while invalidated units/tasks reset
      ledger.bumpGeneration('a'.repeat(40), 'rewind test', { preservedUnitCerts: [certCore] });
      progress.hydrateFromLedger(ledger, { stage: 2 });
      const afterRewind = progress.getSnapshot();
      expect(afterRewind.currentStage).toBe(2);
      expect(afterRewind.invocations).toBe(2); // matches authoritative ledger rows
      expect(afterRewind.costUsd).toBe(1);
      expect(afterRewind.usageCoverage).toEqual(hydrated.usageCoverage);
      expect(afterRewind.unitsCertified).toBe(1);
      expect(afterRewind.units.find((u) => u.unitId === 'syntax')?.status).toBe('pending');
      expect(afterRewind.units.find((u) => u.unitId === 'fts5')?.status).toBe('pending');
      expect(afterRewind.tasksCompleted).toBe(1);

      // Standalone hydration without prior setPlanSummary still populates units/tasks and infers early stages
      const standalone = new ProgressReporter({ projectName: 'standalone', runId: 'r2', now: () => resumeClock });
      const earlyLedger = new RunLedger(join(dir, 'early.db'));
      try {
        earlyLedger.initRun({
          runId: 'r2',
          planHash: 'h'.repeat(64),
          activeCommit: 'a'.repeat(40),
          status: 'running',
          generation: 0,
        });
        earlyLedger.recordSafePoint(0, {
          name: 'init',
          generation: 0,
          kind: 'stage',
          commitOid: 'a'.repeat(40),
          treeOid: 'b'.repeat(40),
          unitCerts: [],
          createdAt: '2026-12-08T00:01:00.000Z',
        });
        standalone.hydrateFromLedger(earlyLedger);
        expect(standalone.getSnapshot().currentStage).toBe(0);

        earlyLedger.recordSafePoint(0, {
          name: 'plan',
          generation: 0,
          kind: 'stage',
          commitOid: 'a'.repeat(40),
          treeOid: 'b'.repeat(40),
          unitCerts: [],
          createdAt: '2026-12-08T00:02:00.000Z',
        });
        standalone.hydrateFromLedger(earlyLedger);
        expect(standalone.getSnapshot().currentStage).toBe(1);

        earlyLedger.recordSafePoint(0, {
          name: 'skeleton',
          generation: 0,
          kind: 'stage',
          commitOid: 'a'.repeat(40),
          treeOid: 'b'.repeat(40),
          unitCerts: [],
          createdAt: '2026-12-08T00:03:00.000Z',
        });
        standalone.hydrateFromLedger(earlyLedger);
        expect(standalone.getSnapshot().currentStage).toBe(2);

        earlyLedger.recordSafePoint(0, {
          name: 'verified',
          generation: 0,
          kind: 'stage',
          commitOid: 'a'.repeat(40),
          treeOid: 'b'.repeat(40),
          unitCerts: [],
          createdAt: '2026-12-08T00:04:00.000Z',
        });
        standalone.hydrateFromLedger(earlyLedger);
        expect(standalone.getSnapshot().currentStage).toBe(5);
      } finally {
        earlyLedger.close();
      }
    } finally {
      ledger.close();
    }
  });
});
