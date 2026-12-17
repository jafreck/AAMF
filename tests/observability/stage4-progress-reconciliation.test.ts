import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWaitingSnapshot, loadSnapshotFromStateDir, loadConvergenceProgress, reconcileConvergenceSnapshots, renderMigrationVisualizerHtml } from '../../src/observability/index.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger, RunLock } from '../../src/workspace/index.js';
import { createStage4ProgressHarness, makePlan, recordVerificationPass } from '../helpers/stage4-progress-harness.js';

const { makeTempDir, cleanup } = createStage4ProgressHarness('stage4-progress-reconciliation');

afterEach(async () => {
  await cleanup();
});

describe('observability/stage4-progress: Core Ledger Reconciliation & Gate Backfill', () => {
  it('stays completely hidden during Stages 0-3 even when stage2 gates exist in run.db', async () => {
    const dir = await makeTempDir('stage3-only');
    const plan = makePlan();
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), plan);

    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-s3',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.recordGateResult(0, {
        id: 'stage2:stage2-scaffold-build:1',
        scopeKind: 'stage',
        scopeId: 'stage2',
        gateName: 'stage2-scaffold-build',
        treeOid: 'b'.repeat(40),
        passed: true,
        findings: [],
        createdAt: '2026-12-14T10:01:00.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-s3-1',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 't1',
        unitId: 'core',
        model: 'test-model',
        attempt: 1,
        inputTokens: 1000,
        cachedTokens: 500,
        outputTokens: 200,
        costUsd: 0.05,
        durationMs: 1200,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T10:02:00.000Z',
      });
    } finally {
      ledger.close();
    }

    await writeJson(join(dir, 'progress.json'), {
      ...createWaitingSnapshot('s3-proj'),
      runId: 'run-s3',
      runStatus: 'running',
      currentStage: 3,
      stageLabel: 'Stage 3: Unit-Scoped DAG Build & Certification',
    });

    const lock = new RunLock({
      lockPath: join(dir, 'run.lock'),
      projectName: 's3-proj',
      runId: 'run-s3',
    });
    await lock.acquire();
    try {
      const snap = await loadSnapshotFromStateDir(dir, 's3-proj', { maxConvergenceRounds: 8 });
      expect(snap).toBeDefined();
      expect(snap!.currentStage).toBe(3);
      expect(snap!.stage4).toBeUndefined();

      const html = await renderMigrationVisualizerHtml(snap!);
      expect(html).toContain('<section class="stage4-panel" id="stage4-panel"');
      expect(html).not.toContain('class="stage4-panel visible"');
    } finally {
      await lock.release();
    }
  });

  it('reconciles live Stage 4 rounds, resolvers, findings truncation, and open obligations even when progress.json says Stage 3', async () => {
    const dir = await makeTempDir('stage4-live-stale-json');
    const plan = makePlan();
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), plan);

    const longAnsiMessage = `\u001b[31mOracle mismatch\u001b[0m: ${'x'.repeat(420)}`;
    const sevenFindings = Array.from({ length: 7 }, (_, idx) => ({
      id: `oracle:f-${idx + 1}`,
      severity: 'critical' as const,
      category: 'oracle-differential-failure',
      message: idx === 0 ? longAnsiMessage : `Mismatch case #${idx + 1}`,
      filePath: idx === 0 ? 'pkg/api/lib.rs' : undefined,
      line: idx === 0 ? 42 : undefined,
    }));

    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-s4-live',
        planHash: plan.planHash,
        activeCommit: 'c'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.upsertUnit(0, { unitId: 'core', targetPath: 'pkg/core', status: 'certified' });
      ledger.upsertUnit(0, { unitId: 'api', targetPath: 'pkg/api', status: 'provisional' });

      // Round 1 (tree1) -> Resolver 1 (failed with partial edits)
      recordVerificationPass(ledger, 0, {
        treeOid: '11111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        createdAt: '2026-12-14T15:00:00.000Z',
        oraclePassed: false,
        oracleFindings: [
          { id: 'oracle:1', severity: 'critical', category: 'oracle', message: 'Policy violation in pkg/core' },
        ],
      });
      ledger.recordInvocation({
        id: 'inv-r1',
        generation: 0,
        stage: 5,
        role: 'resolver',
        model: 'model-a',
        attempt: 1,
        inputTokens: 10000,
        cachedTokens: 8000,
        outputTokens: 2000,
        costUsd: 0.25,
        durationMs: 120_000,
        transportRetries: 0,
        status: 'failed',
        error: 'Fixed policy violation; remaining link failure.',
        createdAt: '2026-12-14T15:02:00.000Z',
      });

      // Round 2 (tree2) -> Resolver 2 (ok)
      recordVerificationPass(ledger, 0, {
        treeOid: '22222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        createdAt: '2026-12-14T15:03:00.000Z',
        oraclePassed: false,
        oracleFindings: [
          { id: 'oracle:2', severity: 'critical', category: 'oracle', message: 'Missing exported symbol' },
        ],
      });
      ledger.recordInvocation({
        id: 'inv-r2',
        generation: 0,
        stage: 5,
        role: 'resolver',
        model: 'model-a',
        attempt: 2,
        inputTokens: 20000,
        cachedTokens: 15000,
        outputTokens: 3000,
        costUsd: 0.55,
        durationMs: 240_000,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T15:07:00.000Z',
      });

      // Round 3 (same tree2 after resume 30 minutes later, 7 findings, no resolver completed yet)
      recordVerificationPass(ledger, 0, {
        treeOid: '22222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        createdAt: '2026-12-14T15:37:00.000Z',
        oraclePassed: false,
        oracleFindings: sevenFindings,
      });

      // Obligations: 3 open in api, 1 open in core, 2 open workspace (null unit_id), 1 discharged (ignored)
      ledger.upsertObligation(0, { id: 'ob-1', kind: 'audit-debt', subject: 'debt 1', unitId: 'api', status: 'open' });
      ledger.upsertObligation(0, { id: 'ob-2', kind: 'audit-debt', subject: 'debt 2', unitId: 'api', status: 'open' });
      ledger.upsertObligation(0, { id: 'ob-3', kind: 'audit-debt', subject: 'debt 3', unitId: 'api', status: 'open' });
      ledger.upsertObligation(0, { id: 'ob-4', kind: 'audit-debt', subject: 'debt 4', unitId: 'core', status: 'open' });
      ledger.upsertObligation(0, { id: 'ob-5', kind: 'entry-point', subject: 'main', status: 'open' });
      ledger.upsertObligation(0, { id: 'ob-6', kind: 'non-code-asset', subject: 'data.bin', status: 'open' });
      ledger.upsertObligation(0, { id: 'ob-7', kind: 'audit-debt', subject: 'closed', unitId: 'core', status: 'discharged' });
    } finally {
      ledger.close();
    }

    // Stale progress.json stuck at Stage 3 (exact live migration condition!)
    await writeJson(join(dir, 'progress.json'), {
      ...createWaitingSnapshot('live-stage4-proj', () => Date.parse('2026-12-14T14:55:00.000Z')),
      runId: 'run-s4-live',
      runStatus: 'running',
      currentStage: 3,
      stageLabel: 'Stage 3: Unit-Scoped DAG Build & Certification',
      unitsTotal: 2,
      unitsCertified: 1,
      unitsProvisional: 1,
      units: [
        { unitId: 'core', name: 'Core', dependsOn: [], status: 'certified', totalTasks: 1, completedTasks: 1 },
        { unitId: 'api', name: 'API', dependsOn: ['core'], status: 'provisional', totalTasks: 1, completedTasks: 1 },
      ],
      tasksTotal: 2,
      tasksCompleted: 2,
      tasks: [
        { taskId: 't1', unitId: 'core', name: 'Core Impl', dependsOn: [], status: 'integrated' },
        { taskId: 't2', unitId: 'api', name: 'API Impl', dependsOn: ['t1'], status: 'integrated' },
      ],
    });

    const lock = new RunLock({
      lockPath: join(dir, 'run.lock'),
      projectName: 'live-stage4-proj',
      runId: 'run-s4-live',
    });
    await lock.acquire();
    try {
      // 1. Without .meta.json -> timestamp fallback heuristic detects in-flight resolver on Round 3
      const snap = await loadSnapshotFromStateDir(dir, 'live-stage4-proj', { maxConvergenceRounds: 10 });
      expect(snap).toBeDefined();
      expect(snap!.currentStage).toBe(5);
      expect(snap!.stageLabel).toBe('Stage 5: Cross-Unit Parity Audit & Finalization');
      expect(snap!.stage5).toBeDefined();

      const s4 = snap!.stage5!;
      expect(s4.status).toBe('resolving');
      expect(s4.currentRound).toBe(3);
      expect(s4.maxRounds).toBe(10);
      expect(s4.totalCostUsd).toBe(0.8);
      expect(s4.totalDurationMs).toBe(360_000);
      expect(s4.rounds).toHaveLength(3);
      expect(s4.rounds[0]?.resolver?.id).toBe('inv-r1');
      expect(s4.rounds[1]?.resolver?.id).toBe('inv-r2');
      expect(s4.rounds[2]?.resolver?.status).toBe('running');
      expect(s4.activeInvocation?.status).toBe('running');
      expect(s4.activeInvocation?.role).toBe('resolver');

      const latestOracle = s4.latestGates.find((g) => g.gateName === 'oracle-verify');
      expect(latestOracle).toBeDefined();
      expect(latestOracle!.passed).toBe(false);
      expect(latestOracle!.findingCount).toBe(7);
      expect(latestOracle!.findings).toHaveLength(5);
      expect(latestOracle!.findings[0]!.message).not.toContain('\u001b[');
      expect(latestOracle!.findings[0]!.message.length).toBeLessThanOrEqual(300);
      expect(latestOracle!.findings[0]!.message.endsWith('…')).toBe(true);
      expect(latestOracle!.findings[0]!.filePath).toBe('pkg/api/lib.rs');
      expect(latestOracle!.findings[0]!.line).toBe(42);

      expect(s4.openObligations.total).toBe(6);
      expect(s4.openObligations.byUnit.map((u) => [u.unitId, u.count])).toEqual([
        ['api', 3],
        ['workspace', 2],
        ['core', 1],
      ]);
      expect(s4.openObligations.byKind).toEqual({
        'audit-debt': 4,
        'entry-point': 1,
        'non-code-asset': 1,
      });

      // 2. With live .meta.json under logs/agents -> uses structured active invocation metadata
      const agentsDir = join(dir, 'logs', 'agents');
      await mkdir(agentsDir, { recursive: true });
      await writeFile(join(agentsDir, 'corrupt.meta.json'), '{bad-json', 'utf-8');
      const liveStartedAt = new Date(Date.now() + 5_000).toISOString();
      const activeLedger = new RunLedger(join(dir, 'run.db'));
      try {
        activeLedger.beginInvocation({
          id: 'inv-live-r3', generation: 0, stage: 5, role: 'resolver', model: 'live-resolver-model', attempt: 1,
          inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, transportRetries: 0,
          status: 'failed', error: 'Process interrupted before usage was settled', createdAt: liveStartedAt,
        });
      } finally {
        activeLedger.close();
      }
      // Already completed invocation meta should be ignored even if status says running
      await writeJson(join(agentsDir, 'inv-r2.meta.json'), {
        id: 'inv-r2',
        generation: 0,
        stage: 'stage5',
        role: 'resolver',
        model: 'old-model',
        attempt: 2,
        status: 'running',
        startedAt: liveStartedAt,
      });
      // Legacy pre-lock orphan meta (no pid/sessionId, predating current lock) must be ignored
      await writeJson(join(agentsDir, 'inv-orphan-legacy.meta.json'), {
        id: 'inv-orphan-legacy',
        stage: 'stage5',
        role: 'resolver',
        model: 'orphan-model',
        attempt: 9,
        status: 'running',
        startedAt: '2026-12-14T12:00:00.000Z',
      });
      await writeJson(join(agentsDir, 'inv-live-r3.meta.json'), {
        id: 'inv-live-r3',
        generation: 0,
        stage: 'stage5',
        role: 'resolver',
        model: 'live-resolver-model',
        attempt: 1,
        status: 'running',
        pid: process.pid,
        startedAt: liveStartedAt,
      });

      const snapWithMeta = await loadSnapshotFromStateDir(dir, 'live-stage4-proj', { maxConvergenceRounds: 10 });
      expect(snapWithMeta!.stage5!.activeInvocation).toMatchObject({
        id: 'inv-live-r3',
        role: 'resolver',
        model: 'live-resolver-model',
        attempt: 1,
        status: 'running',
      });
      expect(snapWithMeta!.stage5!.rounds[2]?.resolver?.model).toBe('live-resolver-model');
      // Verify enriched Stage 4 telemetry: findingsDelta, activeElapsedMs vs calendarElapsedMs, openObligations.items, substeps
      expect(snapWithMeta!.stage5!.rounds[0]?.findingsDelta).toBeUndefined();
      expect(snapWithMeta!.stage5!.rounds[1]?.findingsDelta).toBe(0);
      expect(snapWithMeta!.stage5!.rounds[2]?.findingsDelta).toBe(6);
      expect(snapWithMeta!.stage5!.calendarElapsedMs).toBeGreaterThan(snapWithMeta!.stage5!.activeElapsedMs!);
      expect(snapWithMeta!.stage5!.openObligations.items).toHaveLength(6);
      expect(snapWithMeta!.stage5!.substeps?.map((s) => s.key)).toEqual([
        'cross-unit-audit',
        'verify',
        'obligations',
        'e2e',
        'docs',
        'final',
      ]);
    } finally {
      await lock.release();
    }

    // 3. When run.lock is released (run stopped/exited), Stage 4 reports 'failed' without in-flight resolver
    const stoppedSnap = await loadSnapshotFromStateDir(dir, 'live-stage4-proj', { maxConvergenceRounds: 10 });
    expect(stoppedSnap!.stage5!.status).toBe('failed');
    expect(stoppedSnap!.stage5!.activeInvocation).toBeUndefined();
    expect(stoppedSnap!.stage5!.rounds[2]?.resolver).toMatchObject({ id: 'inv-live-r3', status: 'unsettled' });
  });

  it('handles cross-unit audit merging, auditing/finalizing/passed states, activeMeta-only start, and missing run.db', async () => {
    const dir = await makeTempDir('stage4-lifecycle');
    const dbPath = join(dir, 'run.db');

    // Missing run.db with currentStage < 4 returns undefined; with currentStage = 4 returns clean shell
    expect(
      await loadConvergenceProgress({ stage: 5,
        stateDir: dir,
        dbPath,
        currentStage: 3,
        runStatus: 'running',
        safePoints: [],
      }),
    ).toBeUndefined();

    const emptyStage4 = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      maxConvergenceRounds: 6,
    });
    expect(emptyStage4).toMatchObject({
      status: 'verifying',
      currentRound: 0,
      maxRounds: 6,
      openObligations: { total: 0 },
    });

    // Waiting / plan-preview snapshots pass through reconcileConvergenceSnapshots untouched
    const waiting = createWaitingSnapshot('w');
    expect(await reconcileConvergenceSnapshots(waiting, { stateDir: dir })).toBe(waiting);

    // Initialize run.db with passing round + cross-unit audit + finalization scopes
    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-s4-life',
        planHash: 'h'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });

      // Active Stage 4 meta before any Stage 4 gate exists triggers Stage 4 detection + obligation query
      ledger.upsertObligation(0, { id: 'ob-early', kind: 'entry-point', subject: 'cli', status: 'open' });
    } finally {
      ledger.close();
    }

    const agentsDir = join(dir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeJson(join(agentsDir, 'auditor-live.meta.json'), {
      id: 'auditor-live',
      generation: 0,
      stage: 5,
      role: 'auditor',
      model: 'audit-model',
      attempt: 1,
      status: 'running',
      startedAt: '2026-12-14T16:00:00.000Z',
    });

    // Stage 3 with no Stage 4 DB activity does NOT probe logs/agents/
    expect(
      await loadConvergenceProgress({ stage: 5,
        stateDir: dir,
        dbPath,
        currentStage: 3,
        runStatus: 'running',
        safePoints: [],
      }),
    ).toBeUndefined();

    // Once currentStage >= 4, active Stage 4 meta is detected alongside open obligations
    const earlyMetaView = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(earlyMetaView?.status).toBe('auditing');
    expect(earlyMetaView?.openObligations.total).toBe(1);

    // Switch meta to e2e-tester -> finalizing
    await writeJson(join(agentsDir, 'auditor-live.meta.json'), {
      id: 'e2e-live',
      stage: '5',
      role: 'e2e-tester',
      model: 'e2e-model',
      attempt: 1,
      status: 'running',
      startedAt: '2026-12-14T16:05:00.000Z',
    });
    const finMetaView = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(finMetaView?.status).toBe('finalizing');
    await rm(agentsDir, { recursive: true, force: true });

    // Record passing verification pass on treeA, then cross-unit-audit 2 minutes later on same treeA
    const ledger2 = new RunLedger(dbPath);
    try {
      const treeA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      recordVerificationPass(ledger2, 0, {
        treeOid: treeA,
        createdAt: '2026-12-14T16:10:00.000Z',
        oraclePassed: true,
      });

      // Before audit finishes: status is 'auditing'
      const preAudit = await loadConvergenceProgress({ stage: 5,
        stateDir: dir,
        dbPath,
        currentStage: 5,
        runStatus: 'running',
        safePoints: [],
      });
      expect(preAudit?.status).toBe('auditing');

      // Audit merges into Round 1 (same treeOid + scopeId) even though 2m later
      ledger2.recordGateResult(0, {
        id: 'stage5:verified:verified-cross-unit-audit:1',
        scopeKind: 'stage',
        scopeId: 'verified',
        gateName: 'verified-cross-unit-audit',
        treeOid: treeA,
        passed: true,
        findings: [],
        createdAt: '2026-12-14T16:12:00.000Z',
      });
    } finally {
      ledger2.close();
    }

    const postAudit = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(postAudit?.rounds).toHaveLength(1);
    expect(postAudit?.latestGates.map((g) => g.gateName)).toEqual([
      'verified-build',
      'verified-lint',
      'verified-test',
      'oracle-verify',
      'verified-cross-unit-audit',
    ]);
    expect(postAudit?.status).toBe('finalizing');

    // Clean stop at --until verified reports 'passed'
    const stoppedAtVerified = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'stopped',
      safePoints: [{ name: 'verified', kind: 'stage', recordedAt: '2026-12-14T16:13:00.000Z' }],
    });
    expect(stoppedAtVerified?.status).toBe('passed');

    // Running after verified safe point reports 'finalizing'
    const runningAfterVerified = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [{ name: 'verified', kind: 'stage', recordedAt: '2026-12-14T16:13:00.000Z' }],
    });
    expect(runningAfterVerified?.status).toBe('finalizing');

    // Final safe point reports 'passed'
    const finalDone = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'completed',
      safePoints: [{ name: 'final', kind: 'stage', recordedAt: '2026-12-14T16:20:00.000Z' }],
    });
    expect(finalDone?.status).toBe('passed');
  });

  it('backfills non-audit gates for final-cross-unit-audit, ignores stale failed audits, excludes final* from currentRound, and tracks zero-edit resolver attempts', async () => {
    const dir = await makeTempDir('stage4-audit-and-rounds');
    const dbPath = join(dir, 'run.db');
    const treeA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const treeF = 'ffffffffffffffffffffffffffffffffffffffff';

    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-audit-rounds',
        planHash: 'a'.repeat(64),
        activeCommit: treeA,
        status: 'running',
        generation: 0,
      });

      // Round 1 (verified on treeA): passes verification, then FAILS cross-unit-audit
      recordVerificationPass(ledger, 0, {
        treeOid: treeA,
        createdAt: '2026-12-14T11:00:00.000Z',
        oraclePassed: true,
      });
      ledger.recordGateResult(0, {
        id: 'stage5:verified:verified-cross-unit-audit:1',
        scopeKind: 'stage',
        scopeId: 'verified',
        gateName: 'verified-cross-unit-audit',
        treeOid: treeA,
        passed: false,
        findings: [{ id: 'aud-1', severity: 'critical', category: 'audit', message: 'boundary gap' }],
        createdAt: '2026-12-14T11:01:00.000Z',
      });
      // Two zero-edit resolver attempts after Round 1
      ledger.recordInvocation({
        id: 'res-a1',
        generation: 0,
        stage: 5,
        role: 'resolver',
        model: 'm1',
        attempt: 1,
        inputTokens: 1000,
        cachedTokens: 0,
        outputTokens: 100,
        costUsd: 0.05,
        durationMs: 10_000,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T11:02:00.000Z',
      });
      ledger.recordInvocation({
        id: 'res-a2',
        generation: 0,
        stage: 5,
        role: 'resolver',
        model: 'm1',
        attempt: 2,
        inputTokens: 1000,
        cachedTokens: 0,
        outputTokens: 100,
        costUsd: 0.06,
        durationMs: 12_000,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T11:03:00.000Z',
      });

      // Round 2 (fresh verified pass on SAME treeA): must NOT pull old failed audit forward!
      recordVerificationPass(ledger, 0, {
        treeOid: treeA,
        createdAt: '2026-12-14T11:05:00.000Z',
        oraclePassed: true,
      });
    } finally {
      ledger.close();
    }

    const afterRound2 = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      maxConvergenceRounds: 5,
    });
    expect(afterRound2?.currentRound).toBe(2);
    expect(afterRound2?.rounds[0]?.resolver?.id).toBe('res-a2');
    expect(afterRound2?.rounds[0]?.resolverAttempts).toBe(2);
    expect(afterRound2?.latestGates.map((g) => g.gateName)).toEqual([
      'verified-build',
      'verified-lint',
      'verified-test',
      'oracle-verify',
    ]);
    // No passed audit yet -> must be 'auditing', NEVER 'finalizing'
    expect(afterRound2?.status).toBe('auditing');

    // Now add finalization verification (`final-e2e-tester` on treeF) + `final-cross-unit-audit` (`scopeId: 'final'` on treeF)
    const ledger2 = new RunLedger(dbPath);
    try {
      recordVerificationPass(ledger2, 0, {
        scopeId: 'final-e2e-tester',
        treeOid: treeF,
        createdAt: '2026-12-14T11:10:00.000Z',
        oraclePassed: true,
      });
      ledger2.recordGateResult(0, {
        id: 'stage5:final:final-cross-unit-audit:1',
        scopeKind: 'stage',
        scopeId: 'final',
        gateName: 'final-cross-unit-audit',
        treeOid: treeF,
        passed: true,
        findings: [],
        createdAt: '2026-12-14T11:12:00.000Z',
      });
    } finally {
      ledger2.close();
    }

    const afterFinalAudit = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      maxConvergenceRounds: 5,
    });
    // Timeline has 4 entries (2 verified + final-e2e-tester + final), but currentRound counts ONLY 'verified' (2)!
    expect(afterFinalAudit?.rounds).toHaveLength(4);
    expect(afterFinalAudit?.currentRound).toBe(2);
    expect(afterFinalAudit?.status).toBe('finalizing');
    // Audit-only latest round on treeF backfills build/lint/test/oracle from immediately preceding final-e2e-tester round!
    expect(afterFinalAudit?.latestGates.map((g) => g.gateName)).toEqual([
      'final-e2e-tester-build',
      'final-e2e-tester-lint',
      'final-e2e-tester-test',
      'oracle-verify',
      'final-cross-unit-audit',
    ]);

    const html = await renderMigrationVisualizerHtml({
      ...createWaitingSnapshot('audit-ui'),
      runId: 'run-audit-rounds',
      runStatus: 'running',
      currentStage: 5,
      stageLabel: 'Stage 4: Finalize & Certify',
      stage5: afterFinalAudit!,
    });
    expect(html).toContain('Round 2 / 5');
    expect(html).toContain('2 attempts');
    expect(html).toContain('final-e2e-tester-build');
    expect(html).toContain('final-cross-unit-audit');
  });
});
