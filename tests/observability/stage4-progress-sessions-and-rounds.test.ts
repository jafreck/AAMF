import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { countConvergenceRounds, createWaitingSnapshot, formatStage4RoundPillLabel, loadConvergenceProgress, reconcileConvergenceSnapshots, renderMigrationVisualizerHtml } from '../../src/observability/index.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger } from '../../src/workspace/index.js';
import { createStage4ProgressHarness, recordVerificationPass } from '../helpers/stage4-progress-harness.js';

const { makeTempDir, cleanup } = createStage4ProgressHarness('stage4-progress-sessions-and-rounds');

afterEach(async () => {
  await cleanup();
});

describe('observability/stage4-progress: Multi-Session Rounds, Substeps & Warm/Cold Merge', () => {
  it('tracks multi-session Stage 4 rounds, activeElapsedMs, finalizationInvocations, and rejects dead/mismatched orphan metas', async () => {
    const dir = await makeTempDir('stage4-sessions-finalization');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-s4-ses',
        planHash: 'f'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      // Session 1: 10:00 -> 10:15 (Round 1)
      recordVerificationPass(ledger, 0, {
        treeOid: '1111111111111111111111111111111111111111',
        createdAt: '2026-12-14T10:05:00.000Z',
        oraclePassed: false,
        oracleFindings: [
          { id: 'f1', severity: 'critical', category: 'oracle', message: 'err 1' },
          { id: 'f2', severity: 'critical', category: 'oracle', message: 'err 2' },
        ],
      });
      // 2-hour pause (10:15 -> 12:15)
      // Session 2: 12:15 -> 12:30 (Round 2 passes + auditor + e2e-tester + doc-writer)
      recordVerificationPass(ledger, 0, {
        treeOid: '2222222222222222222222222222222222222222',
        createdAt: '2026-12-14T12:16:00.000Z',
        oraclePassed: true,
      });
      ledger.recordGateResult(0, {
        id: 'stage5:verified:verified-cross-unit-audit:1',
        scopeKind: 'stage',
        scopeId: 'verified',
        gateName: 'verified-cross-unit-audit',
        treeOid: '2222222222222222222222222222222222222222',
        passed: true,
        findings: [],
        durationMs: 6000,
        sessionId: 'ses-2',
        createdAt: '2026-12-14T12:17:00.000Z',
      });
      for (const [id, role, ts] of [
        ['inv-aud', 'auditor', '2026-12-14T12:17:00.000Z'],
        ['inv-e2e', 'e2e-tester', '2026-12-14T12:20:00.000Z'],
        ['inv-doc', 'doc-writer', '2026-12-14T12:23:00.000Z'],
      ] as const) {
        ledger.recordInvocation({
          id,
          generation: 0,
          stage: 5,
          role,
          model: 'sonnet',
          attempt: 1,
          inputTokens: 1000,
          cachedTokens: 500,
          outputTokens: 200,
          costUsd: 0.1,
          durationMs: 60_000,
          transportRetries: 0,
          status: 'ok',
          sessionId: 'ses-2',
          createdAt: ts,
        });
      }
      const auditShardSpan = ledger.startSpan({
        generation: 0,
        stage: 5,
        kind: 'stage5-audit-shard',
        invocationId: 'inv-aud',
        label: 'Cross-unit discovery shard: workspace-seam',
        startedAt: '2026-12-14T12:17:00.000Z',
        meta: { scopeLabel: 'verified', shardId: 'workspace-seam', discoveryPass: 1, attempt: 2 },
      });
      ledger.endSpan(auditShardSpan, { status: 'ok', endedAt: '2026-12-14T12:18:00.000Z' });
    } finally {
      ledger.close();
    }

    const agentsDir = join(dir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeFile(join(agentsDir, 'inv-e2e.log'), 'e2e output\n', 'utf-8');
    // Dead-PID orphan & mismatched-session orphan must both be ignored!
    await writeJson(join(agentsDir, 'dead-s4.meta.json'), {
      id: 'dead-s4', stage: 5, role: 'resolver', model: 'm', attempt: 1, status: 'running',
      pid: 999999, hostname: 'h1', sessionId: 'ses-2', startedAt: '2026-12-14T12:27:00.000Z',
    });
    await writeJson(join(agentsDir, 'wrong-ses-s4.meta.json'), {
      id: 'wrong-ses-s4', stage: 5, role: 'resolver', model: 'm', attempt: 1, status: 'running',
      pid: 12345, hostname: 'h1', sessionId: 'ses-1', startedAt: '2026-12-14T12:27:00.000Z',
    });

    const view = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [{ name: 'verified', kind: 'stage', recordedAt: '2026-12-14T12:18:00.000Z' }],
      lockAcquiredAt: '2026-12-14T12:15:00.000Z',
      lockPid: 12345,
      activeSessionId: 'ses-2',
      hostname: 'h1',
      isPidAlive: (pid) => pid === 12345,
      now: () => Date.parse('2026-12-14T12:27:00.000Z'),
      sessions: [
        {
          sessionId: 'ses-1', index: 1, generation: 0, pid: 11111, hostname: 'h1', command: 'run',
          startedAt: '2026-12-14T10:00:00.000Z', lastHeartbeatAt: '2026-12-14T10:15:00.000Z',
          endedAt: '2026-12-14T10:15:00.000Z', durationMs: 15 * 60_000, exitStatus: 'stopped',
          invocations: 0, costUsd: 0,
        },
        {
          sessionId: 'ses-2', index: 2, generation: 0, pid: 12345, hostname: 'h1', command: 'resume',
          startedAt: '2026-12-14T12:15:00.000Z', lastHeartbeatAt: '2026-12-14T12:26:00.000Z',
          durationMs: 11 * 60_000, exitStatus: 'running', pauseBeforeMs: 2 * 60 * 60_000,
          invocations: 3, costUsd: 0.3,
        },
      ],
    });

    expect(view).toBeDefined();
    expect(view!.activeInvocation).toBeUndefined();
    expect(view!.rounds[0]?.sessionId).toBe('ses-1');
    expect(view!.rounds[0]?.sessionIndex).toBe(1);
    expect(view!.rounds[1]?.sessionId).toBe('ses-2');
    expect(view!.rounds[1]?.sessionIndex).toBe(2);
    expect(view!.rounds[1]?.findingsDelta).toBe(-2);
    expect(view!.currentSessionRound).toBe(1);
    // Active elapsed (~22m) excludes the 2-hour pause between sessions and includes in-flight `now`!
    expect(view!.calendarElapsedMs!).toBeGreaterThan(2 * 60 * 60_000);
    expect(view!.activeElapsedMs!).toBeLessThan(30 * 60_000);

    // Advancing `now` by 60s while runStatus === 'running' advances both activeElapsedMs and calendarElapsedMs by 60s
    const laterView = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [{ name: 'verified', kind: 'stage', recordedAt: '2026-12-14T12:18:00.000Z' }],
      lockAcquiredAt: '2026-12-14T12:15:00.000Z',
      lockPid: 12345,
      activeSessionId: 'ses-2',
      hostname: 'h1',
      isPidAlive: (pid) => pid === 12345,
      now: () => Date.parse('2026-12-14T12:28:00.000Z'),
      sessions: [
        {
          sessionId: 'ses-1', index: 1, generation: 0, pid: 11111, hostname: 'h1', command: 'run',
          startedAt: '2026-12-14T10:00:00.000Z', lastHeartbeatAt: '2026-12-14T10:15:00.000Z',
          endedAt: '2026-12-14T10:15:00.000Z', durationMs: 15 * 60_000, exitStatus: 'stopped',
          invocations: 0, costUsd: 0,
        },
        {
          sessionId: 'ses-2', index: 2, generation: 0, pid: 12345, hostname: 'h1', command: 'resume',
          startedAt: '2026-12-14T12:15:00.000Z', lastHeartbeatAt: '2026-12-14T12:26:00.000Z',
          durationMs: 11 * 60_000, exitStatus: 'running', pauseBeforeMs: 2 * 60 * 60_000,
          invocations: 3, costUsd: 0.3,
        },
      ],
    });
    expect(laterView!.activeElapsedMs! - view!.activeElapsedMs!).toBe(60_000);
    expect(laterView!.calendarElapsedMs! - view!.calendarElapsedMs!).toBe(60_000);
    expect(view!.finalizationInvocations?.map((i) => i.role)).toEqual([
      'auditor',
      'e2e-tester',
      'doc-writer',
    ]);
    expect(view!.finalizationInvocations?.find((i) => i.id === 'inv-aud')?.contextLabel).toBe(
      'verified · workspace-seam · pass 1 · audit attempt 2',
    );
    expect(view!.finalizationInvocations?.find((i) => i.id === 'inv-e2e')?.hasLogFile).toBe(true);
    expect(view!.substeps?.find((s) => s.key === 'e2e')?.status).toBe('done');
    expect(view!.substeps?.find((s) => s.key === 'docs')?.status).toBe('done');
    const auditHtml = await renderMigrationVisualizerHtml({
      ...createWaitingSnapshot('audit-shard-context-ui'),
      runId: 'run-s4-ses',
      runStatus: 'running',
      currentStage: 5,
      stageLabel: 'Stage 5',
      stage5: view!,
    });
    expect(auditHtml).toContain('workspace-seam');

    // Direct reconcileConvergenceSnapshots without explicit sessions exercises gap-clustering activeElapsedMs fallback
    const reconciled = await reconcileConvergenceSnapshots(
      {
        ...createWaitingSnapshot('s4-rec', () => Date.parse('2026-12-14T09:00:00.000Z')),
        runId: 'run-s4-ses',
        runStatus: 'running',
        currentStage: 3,
      },
      { stateDir: dir, dbPath },
    );
    expect(reconciled.currentStage).toBe(5);
    expect(reconciled.stage5?.activeElapsedMs).toBeLessThan(reconciled.stage5!.calendarElapsedMs!);

    // Failed finalization invocations surface 'failed' substep statuses when run exits failed
    const failDir = await makeTempDir('stage4-failed-substeps');
    const failDb = join(failDir, 'run.db');
    const failLedger = new RunLedger(failDb);
    try {
      failLedger.initRun({
        runId: 'run-s4-fail',
        planHash: 'f'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'failed',
        generation: 0,
      });
      for (const [id, role, ts] of [
        ['f-e2e', 'e2e-tester', '2026-12-14T12:00:00.000Z'],
        ['f-doc', 'doc-writer', '2026-12-14T12:01:00.000Z'],
      ] as const) {
        failLedger.recordInvocation({
          id,
          generation: 0,
          stage: 5,
          role,
          model: 'sonnet',
          attempt: 1,
          inputTokens: 100,
          cachedTokens: 0,
          outputTokens: 50,
          costUsd: 0.01,
          durationMs: 1000,
          transportRetries: 0,
          status: 'failed',
          error: 'boom',
          createdAt: ts,
        });
      }
    } finally {
      failLedger.close();
    }
    const failView = await loadConvergenceProgress({ stage: 5,
      stateDir: failDir,
      dbPath: failDb,
      currentStage: 5,
      runStatus: 'failed',
      safePoints: [],
    });
    expect(failView?.substeps?.find((s) => s.key === 'e2e')?.status).toBe('failed');
    expect(failView?.substeps?.find((s) => s.key === 'docs')?.status).toBe('failed');
    expect(failView?.substeps?.find((s) => s.key === 'final')?.status).toBe('failed');
  });

  it('keeps obligations substep pending during Stage 4 verification/audit and only activates or closes it after cross-unit-audit passes (Bug #4)', async () => {
    const dir = await makeTempDir('stage4-obligations-substep');
    const dbPath = join(dir, 'run.db');
    const tree1 = '1'.repeat(40);
    const tree2 = '2'.repeat(40);

    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-s4-ob',
        planHash: 'o'.repeat(64),
        activeCommit: tree1,
        status: 'running',
        generation: 0,
      });
      // Open obligations exist while Stage 4 is still in Verification & Convergence
      ledger.upsertObligation(0, { id: 'ob-1', kind: 'audit-debt', subject: 'debt A', unitId: 'api', status: 'open' });
      ledger.upsertObligation(0, { id: 'ob-2', kind: 'entry-point', subject: 'main', status: 'open' });
      recordVerificationPass(ledger, 0, {
        treeOid: tree1,
        createdAt: '2026-12-14T15:00:00.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'f1', severity: 'critical', category: 'oracle', message: 'mismatch' }],
      });
    } finally {
      ledger.close();
    }

    // 1. Active verification/resolver round with open obligations: verify='active', audit='pending', obligations='pending'
    const verifyingView = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(verifyingView?.openObligations.total).toBe(2);
    expect(verifyingView?.substeps?.find((s) => s.key === 'verify')?.status).toBe('active');
    expect(verifyingView?.substeps?.find((s) => s.key === 'cross-unit-audit')?.status).toBe('pending');
    expect(verifyingView?.substeps?.find((s) => s.key === 'obligations')?.status).toBe('pending');

    // 2. Failed during verification with open obligations: obligations MUST stay 'pending' (not 'failed')
    const failedVerifyView = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'failed',
      safePoints: [],
    });
    expect(failedVerifyView?.substeps?.find((s) => s.key === 'verify')?.status).toBe('failed');
    expect(failedVerifyView?.substeps?.find((s) => s.key === 'obligations')?.status).toBe('pending');

    // 3. Verification passes, now running cross-unit-audit: verify='done', audit='active', obligations='pending'
    const ledger2 = new RunLedger(dbPath);
    try {
      recordVerificationPass(ledger2, 0, {
        treeOid: tree2,
        createdAt: '2026-12-14T15:05:00.000Z',
        oraclePassed: true,
      });
    } finally {
      ledger2.close();
    }
    const auditingView = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(auditingView?.substeps?.find((s) => s.key === 'verify')?.status).toBe('done');
    expect(auditingView?.substeps?.find((s) => s.key === 'cross-unit-audit')?.status).toBe('active');
    expect(auditingView?.substeps?.find((s) => s.key === 'obligations')?.status).toBe('pending');

    // 4. Cross-unit-audit passes while obligations are still open: obligations becomes 'active' when running, 'failed' on failure
    const ledger3 = new RunLedger(dbPath);
    try {
      ledger3.recordGateResult(0, {
        id: 'stage5:verified:verified-cross-unit-audit:1',
        scopeKind: 'stage',
        scopeId: 'verified',
        gateName: 'verified-cross-unit-audit',
        treeOid: tree2,
        passed: true,
        findings: [],
        createdAt: '2026-12-14T15:06:00.000Z',
      });
    } finally {
      ledger3.close();
    }
    const postAuditRunning = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(postAuditRunning?.substeps?.find((s) => s.key === 'verify')?.status).toBe('done');
    expect(postAuditRunning?.substeps?.find((s) => s.key === 'cross-unit-audit')?.status).toBe('done');
    expect(postAuditRunning?.substeps?.find((s) => s.key === 'obligations')?.status).toBe('active');

    const postAuditFailed = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'failed',
      safePoints: [],
    });
    expect(postAuditFailed?.substeps?.find((s) => s.key === 'obligations')?.status).toBe('failed');

    // 5. Verified safe point marks obligations 'done'
    const verifiedSafePointView = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [{ name: 'verified', kind: 'stage', recordedAt: '2026-12-14T15:07:00.000Z' }],
    });
    expect(verifiedSafePointView?.substeps?.find((s) => s.key === 'obligations')?.status).toBe('done');

    // 6. All obligations discharged after cross-unit-audit passes marks obligations 'done' even before safe point
    const ledger4 = new RunLedger(dbPath);
    try {
      ledger4.upsertObligation(0, { id: 'ob-1', kind: 'audit-debt', subject: 'debt A', unitId: 'api', status: 'discharged' });
      ledger4.upsertObligation(0, { id: 'ob-2', kind: 'entry-point', subject: 'main', status: 'discharged' });
    } finally {
      ledger4.close();
    }
    const allDischargedView = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(allDischargedView?.openObligations.total).toBe(0);
    expect(allDischargedView?.substeps?.find((s) => s.key === 'obligations')?.status).toBe('done');
  });

  it('tracks currentSessionRound accurately across legacy resolver.attempt resets, lockAcquiredAt boundaries, and stage4-round spans', async () => {
    // 1. Legacy resumed DB: NO session_id on gate_results, NO run_sessions (single synthetic session),
    //    rounds 1..30 had resolver attempts 1..30, rounds 31..34 reset to resolver attempts 1..4
    const legacyDir = await makeTempDir('stage4-legacy-attempt-reset');
    const legacyDb = join(legacyDir, 'run.db');
    const legacyLedger = new RunLedger(legacyDb);
    try {
      legacyLedger.initRun({
        runId: 'run-legacy-reset',
        planHash: 'a'.repeat(64),
        activeCommit: 'b'.repeat(40),
        status: 'running',
        generation: 0,
      });
      const baseMs = Date.parse('2026-12-14T10:00:00.000Z');
      for (let i = 1; i <= 34; i += 1) {
        const treeOid = i.toString(16).padStart(40, '0');
        const gateIso = new Date(baseMs + i * 60_000).toISOString();
        const invIso = new Date(baseMs + i * 60_000 + 30_000).toISOString();
        recordVerificationPass(legacyLedger, 0, {
          treeOid,
          createdAt: gateIso,
          oraclePassed: false,
          oracleFindings: [{ id: `o-${i}`, severity: 'critical', category: 'oracle', message: `fail ${i}` }],
        });
        legacyLedger.recordInvocation({
          id: `inv-legacy-${i}`,
          generation: 0,
          stage: 5,
          role: 'resolver',
          model: 'sonnet',
          attempt: i <= 30 ? i : i - 30,
          inputTokens: 1000,
          cachedTokens: 0,
          outputTokens: 100,
          costUsd: 0.05,
          durationMs: 10_000,
          transportRetries: 0,
          status: 'ok',
          createdAt: invIso,
        });
      }
    } finally {
      legacyLedger.close();
    }

    const legacyView = await loadConvergenceProgress({ stage: 5,
      stateDir: legacyDir,
      dbPath: legacyDb,
      currentStage: 5,
      runStatus: 'failed',
      safePoints: [],
      maxConvergenceRounds: 50,
      // Single synthesized pseudo-session covering the entire run (as projectSessions produces on <20m resume)
      sessions: [
        {
          sessionId: 'pseudo-1',
          index: 1,
          generation: 0,
          pid: 0,
          hostname: 'h1',
          command: 'run',
          startedAt: '2026-12-14T10:00:00.000Z',
          lastHeartbeatAt: '2026-12-14T11:00:00.000Z',
          endedAt: '2026-12-14T11:00:00.000Z',
          durationMs: 3_600_000,
          exitStatus: 'failed',
          invocations: 34,
          costUsd: 1.7,
        },
      ],
    });
    expect(legacyView?.currentRound).toBe(34);
    expect(legacyView?.currentSessionRound).toBe(4);
    expect(formatStage4RoundPillLabel(legacyView!)).toBe('Round 34 · session 4/50');

    // 2. Legacy live resumed DB without resolver attempts: splits cleanly on lockAcquiredAt boundary
    const lockDir = await makeTempDir('stage4-lock-boundary');
    const lockDb = join(lockDir, 'run.db');
    const lockLedger = new RunLedger(lockDb);
    try {
      lockLedger.initRun({
        runId: 'run-lock-split',
        planHash: 'c'.repeat(64),
        activeCommit: 'd'.repeat(40),
        status: 'running',
        generation: 0,
      });
      for (const [idx, ts] of [
        [1, '2026-12-14T10:00:00.000Z'],
        [2, '2026-12-14T10:05:00.000Z'],
        [3, '2026-12-14T10:10:00.000Z'],
        [4, '2026-12-14T10:20:00.000Z'],
        [5, '2026-12-14T10:25:00.000Z'],
      ] as const) {
        recordVerificationPass(lockLedger, 0, {
          treeOid: idx.toString(16).padStart(40, 'a'),
          createdAt: ts,
          oraclePassed: false,
          oracleFindings: [{ id: `l-${idx}`, severity: 'critical', category: 'oracle', message: `fail ${idx}` }],
        });
      }
    } finally {
      lockLedger.close();
    }

    const lockView = await loadConvergenceProgress({ stage: 5,
      stateDir: lockDir,
      dbPath: lockDb,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      maxConvergenceRounds: 50,
      lockAcquiredAt: '2026-12-14T10:15:00.000Z',
    });
    expect(lockView?.currentRound).toBe(5);
    expect(lockView?.currentSessionRound).toBe(2);
    expect(formatStage4RoundPillLabel(lockView!)).toBe('Round 5 · session 2/50');

    // 3. Modern resumed DB with `stage4-round` span `meta.sessionAttempt` & >maxRounds cumulative count
    const spanDir = await makeTempDir('stage4-span-session-attempt');
    const spanDb = join(spanDir, 'run.db');
    const spanLedger = new RunLedger(spanDb);
    try {
      spanLedger.initRun({
        runId: 'run-span-session',
        planHash: 'e'.repeat(64),
        activeCommit: 'f'.repeat(40),
        status: 'running',
        generation: 0,
      });
      const startMs = Date.parse('2026-12-14T12:00:00.000Z');
      for (let i = 1; i <= 54; i += 1) {
        const isSes2 = i > 50;
        const sesId = isSes2 ? 'ses-2' : 'ses-1';
        const sessionAttempt = isSes2 ? i - 50 : i;
        const spStart = new Date(startMs + i * 60_000).toISOString();
        const gateAt = new Date(startMs + i * 60_000 + 5_000).toISOString();
        const spEnd = new Date(startMs + i * 60_000 + 50_000).toISOString();
        const spId = spanLedger.startSpan({
          sessionId: sesId,
          generation: 0,
          stage: 5,
          kind: 'stage5-round',
          label: isSes2 ? `Stage 4 round ${i} (session ${sessionAttempt}/50)` : `Stage 4 round ${i}/50`,
          startedAt: spStart,
          meta: { round: i, attempt: i, sessionAttempt, maxAttempts: 50 },
        });
        recordVerificationPass(spanLedger, 0, {
          treeOid: i.toString(16).padStart(40, 'b'),
          createdAt: gateAt,
          oraclePassed: false,
          oracleFindings: [{ id: `s-${i}`, severity: 'critical', category: 'oracle', message: `fail ${i}` }],
        });
        spanLedger.endSpan(spId, { status: 'ok', endedAt: spEnd });
      }
    } finally {
      spanLedger.close();
    }

    const spanView = await loadConvergenceProgress({ stage: 5,
      stateDir: spanDir,
      dbPath: spanDb,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      maxConvergenceRounds: 50,
      activeSessionId: 'ses-2',
    });
    expect(spanView?.currentRound).toBe(54);
    expect(spanView?.currentSessionRound).toBe(4);
    expect(formatStage4RoundPillLabel(spanView!)).toBe('Round 54 · session 4/50');

    // When a brand-new Session 3 starts before recording any gates, currentSessionRound resets cleanly to 0
    const ses3StartView = await loadConvergenceProgress({ stage: 5,
      stateDir: spanDir,
      dbPath: spanDb,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      maxConvergenceRounds: 50,
      activeSessionId: 'ses-3',
    });
    expect(ses3StartView?.currentRound).toBe(54);
    expect(ses3StartView?.currentSessionRound).toBe(0);
    expect(formatStage4RoundPillLabel(ses3StartView!)).toBe('Round 54 · session 0/50');
  });

  it('merges warm-pass + mandatory cold certification on the same tree into one round while splitting cold-fail retries, prior failing rounds, and resumes', async () => {
    const dir = await makeTempDir('stage4-warm-cold-cert');
    const dbPath = join(dir, 'run.db');
    const tree1 = '1'.repeat(40);
    const tree2 = '2'.repeat(40);
    const tree3 = '3'.repeat(40);

    const recordGates = (
      ledger: RunLedger,
      opts: {
        readonly treeOid: string;
        readonly createdAt: string;
        readonly sessionId?: string;
        readonly durationMs: number;
        readonly lintPassed?: boolean;
        readonly oraclePassed: boolean;
      },
    ) => {
      const gates: Array<{ readonly name: string; readonly passed: boolean; readonly findings: Array<{ id: string; severity: 'critical'; category: string; message: string }> }> = [
        { name: 'verified-build', passed: true, findings: [] },
        {
          name: 'verified-lint',
          passed: opts.lintPassed ?? true,
          findings: opts.lintPassed === false ? [{ id: 'l1', severity: 'critical', category: 'lint', message: 'cold lint fail' }] : [],
        },
        { name: 'verified-test', passed: true, findings: [] },
        {
          name: 'oracle-verify',
          passed: opts.oraclePassed,
          findings: opts.oraclePassed ? [] : [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'cold oracle fail' }],
        },
      ];
      for (const g of gates) {
        ledger.recordGateResult(0, {
          id: `stage5:verified:${g.name}:${randomUUID().slice(0, 8)}`,
          scopeKind: 'stage',
          scopeId: 'verified',
          gateName: g.name,
          treeOid: opts.treeOid,
          passed: g.passed,
          findings: g.findings,
          durationMs: opts.durationMs,
          ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
          createdAt: opts.createdAt,
        });
      }
    };

    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-warm-cold',
        planHash: 'a'.repeat(64),
        activeCommit: tree3,
        status: 'completed',
        generation: 0,
      });

      // Round 1 (ses-1, tree1): warm PASS + mandatory cold FAIL (even 2 minutes later) -> MUST stay 1 round (failing) with summed duration
      recordGates(ledger, {
        treeOid: tree1,
        createdAt: '2026-12-14T10:00:00.000Z',
        sessionId: 'ses-1',
        durationMs: 1_000,
        oraclePassed: true,
      });
      recordGates(ledger, {
        treeOid: tree1,
        createdAt: '2026-12-14T10:02:00.000Z',
        sessionId: 'ses-1',
        durationMs: 3_000,
        lintPassed: false,
        oraclePassed: false,
      });

      // Round 2 (ses-1, tree1): re-verifying same tree AFTER a failing round MUST open a new round (not merge!)
      recordGates(ledger, {
        treeOid: tree1,
        createdAt: '2026-12-14T10:03:00.000Z',
        sessionId: 'ses-1',
        durationMs: 2_000,
        oraclePassed: false,
      });

      // Round 3 (ses-1, tree2): warm PASS + mandatory cold PASS -> MUST stay 1 round (passing) with summed duration
      recordGates(ledger, {
        treeOid: tree2,
        createdAt: '2026-12-14T10:05:00.000Z',
        sessionId: 'ses-1',
        durationMs: 1_500,
        oraclePassed: true,
      });
      recordGates(ledger, {
        treeOid: tree2,
        createdAt: '2026-12-14T10:07:30.000Z',
        sessionId: 'ses-1',
        durationMs: 4_500,
        oraclePassed: true,
      });

      // Round 4 (ses-2, tree2): resumed session re-verifying the SAME all-passing tree2 MUST open a new round!
      recordGates(ledger, {
        treeOid: tree2,
        createdAt: '2026-12-14T10:08:00.000Z',
        sessionId: 'ses-2',
        durationMs: 2_500,
        oraclePassed: true,
      });

      // Verify countConvergenceRounds agrees identically with loadConvergenceProgress
      expect(countConvergenceRounds(ledger.listGateResults({ generation: 0, scopeId: 'verified' }), 'verified')).toBe(4);
    } finally {
      ledger.close();
    }

    const view = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'completed',
      safePoints: [{ name: 'verified', kind: 'stage', recordedAt: '2026-12-14T10:09:00.000Z' }],
      maxConvergenceRounds: 10,
      activeSessionId: 'ses-2',
    });

    expect(view).toBeDefined();
    expect(view!.currentRound).toBe(4);
    expect(view!.rounds).toHaveLength(4);

    // Round 1: warm pass + cold fail merged in place -> failed round with summed verifyDurationMs (4*1000 + 4*3000 = 16000)
    expect(view!.rounds[0]!.passed).toBe(false);
    expect(view!.rounds[0]!.verifyDurationMs).toBe(16_000);
    expect(view!.rounds[0]!.findingCount).toBe(2);
    expect(view!.rounds[0]!.gates.find((g) => g.gateName === 'verified-lint')?.passed).toBe(false);
    expect(view!.rounds[0]!.gates.find((g) => g.gateName === 'oracle-verify')?.passed).toBe(false);

    // Round 2: new round after prior failing round on same tree
    expect(view!.rounds[1]!.passed).toBe(false);
    expect(view!.rounds[1]!.verifyDurationMs).toBe(8_000);

    // Round 3: warm pass + cold pass merged in place -> passing round with summed verifyDurationMs (4*1500 + 4*4500 = 24000)
    expect(view!.rounds[2]!.passed).toBe(true);
    expect(view!.rounds[2]!.verifyDurationMs).toBe(24_000);
    expect(view!.rounds[2]!.sessionId).toBe('ses-1');

    // Round 4: new session re-verifying tree2 -> distinct round in ses-2
    expect(view!.rounds[3]!.passed).toBe(true);
    expect(view!.rounds[3]!.verifyDurationMs).toBe(10_000);
    expect(view!.rounds[3]!.sessionId).toBe('ses-2');
    expect(view!.currentSessionRound).toBe(1);
  });
});
