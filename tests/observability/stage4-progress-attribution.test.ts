import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { countConvergenceRounds, loadConvergenceProgress } from '../../src/observability/index.js';
import { RunLedger } from '../../src/workspace/index.js';
import { createStage4ProgressHarness, recordVerificationPass } from '../helpers/stage4-progress-harness.js';

const { makeTempDir, cleanup } = createStage4ProgressHarness('stage4-progress-attribution');

afterEach(async () => {
  await cleanup();
});

describe('observability/stage4-progress: Span Attribution, Advisory Gates & Verify Substeps', () => {
  it('does not misattribute stage4-round spans for adjacent rounds <2s apart or resumes within 2s of Session 1 last gate', async () => {
    const dir = await makeTempDir('stage4-span-containment');
    const dbPath = join(dir, 'run.db');
    const tree1 = '1'.repeat(40);
    const tree2 = '2'.repeat(40);
    const tree3 = '3'.repeat(40);

    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-span-tight',
        planHash: 'b'.repeat(64),
        activeCommit: tree3,
        status: 'running',
        generation: 0,
      });

      // Session 1 Round 1: span [10:00:00.000, 10:00:00.600], gate at 10:00:00.300 (NO sessionId on gate to test pure timestamp matching!)
      const sp1 = ledger.startSpan({
        sessionId: 'ses-1',
        generation: 0,
        stage: 5,
        kind: 'stage5-round',
        label: 'Stage 4 round 1/50',
        startedAt: '2026-12-14T10:00:00.000Z',
        meta: { round: 1, attempt: 1, sessionAttempt: 1, maxAttempts: 50 },
      });
      recordVerificationPass(ledger, 0, {
        treeOid: tree1,
        createdAt: '2026-12-14T10:00:00.300Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'f1', severity: 'critical', category: 'oracle', message: 'r1 fail' }],
      });
      ledger.endSpan(sp1, { status: 'ok', endedAt: '2026-12-14T10:00:00.600Z' });

      // Session 1 Round 2 (<1s after Round 1!): span [10:00:00.700, 10:00:01.300], gate at 10:00:01.000
      const sp2 = ledger.startSpan({
        sessionId: 'ses-1',
        generation: 0,
        stage: 5,
        kind: 'stage5-round',
        label: 'Stage 4 round 2/50',
        startedAt: '2026-12-14T10:00:00.700Z',
        meta: { round: 2, attempt: 2, sessionAttempt: 2, maxAttempts: 50 },
      });
      recordVerificationPass(ledger, 0, {
        treeOid: tree2,
        createdAt: '2026-12-14T10:00:01.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'f2', severity: 'critical', category: 'oracle', message: 'r2 fail' }],
      });
      ledger.endSpan(sp2, { status: 'failed', endedAt: '2026-12-14T10:00:01.300Z' });

      // Session 2 resumes within 1 second of Session 1's last gate! Span [10:00:01.800, 10:00:02.400], gate at 10:00:02.100
      const sp3 = ledger.startSpan({
        sessionId: 'ses-2',
        generation: 0,
        stage: 5,
        kind: 'stage5-round',
        label: 'Stage 4 round 3 (session 1/50)',
        startedAt: '2026-12-14T10:00:01.800Z',
        meta: { round: 3, attempt: 3, sessionAttempt: 1, maxAttempts: 50 },
      });
      recordVerificationPass(ledger, 0, {
        treeOid: tree3,
        createdAt: '2026-12-14T10:00:02.100Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'f3', severity: 'critical', category: 'oracle', message: 'r3 fail' }],
      });
      ledger.endSpan(sp3, { status: 'ok', endedAt: '2026-12-14T10:00:02.400Z' });
    } finally {
      ledger.close();
    }

    const view = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      maxConvergenceRounds: 50,
      activeSessionId: 'ses-2',
    });

    expect(view).toBeDefined();
    expect(view!.rounds).toHaveLength(3);
    // Rounds 1 & 2 MUST stay attributed to ses-1 (never overwritten by ses-2's span < 2s away!)
    expect(view!.rounds[0]!.sessionId).toBe('ses-1');
    expect(view!.rounds[1]!.sessionId).toBe('ses-1');
    expect(view!.rounds[2]!.sessionId).toBe('ses-2');
    expect(view!.currentRound).toBe(3);
    expect(view!.currentSessionRound).toBe(1);

    // Also verify fallback ±2_000ms picks the NEAREST span when no span strictly contains the gate
    const jitterDir = await makeTempDir('stage4-span-nearest-fallback');
    const jitterDb = join(jitterDir, 'run.db');
    const jLedger = new RunLedger(jitterDb);
    try {
      jLedger.initRun({
        runId: 'run-span-jitter',
        planHash: 'c'.repeat(64),
        activeCommit: tree1,
        status: 'running',
        generation: 0,
      });
      // Span 1 ends at 10:00:00.500 (distance 100ms from gate at 10:00:00.600)
      const js1 = jLedger.startSpan({
        sessionId: 'ses-1',
        generation: 0,
        stage: 5,
        kind: 'stage5-round',
        startedAt: '2026-12-14T10:00:00.000Z',
        meta: { round: 1, attempt: 1, sessionAttempt: 1, maxAttempts: 50 },
      });
      jLedger.endSpan(js1, { status: 'ok', endedAt: '2026-12-14T10:00:00.500Z' });
      // Gate slightly outside Span 1 (100ms after end), 800ms before Span 2
      recordVerificationPass(jLedger, 0, {
        treeOid: tree1,
        createdAt: '2026-12-14T10:00:00.600Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'j1', severity: 'critical', category: 'oracle', message: 'jitter fail' }],
      });
      // Span 2 starts at 10:00:01.400 (distance 800ms from gate — still within ±2s, must NOT overwrite Span 1!)
      const js2 = jLedger.startSpan({
        sessionId: 'ses-2',
        generation: 0,
        stage: 5,
        kind: 'stage5-round',
        startedAt: '2026-12-14T10:00:01.400Z',
        meta: { round: 2, attempt: 2, sessionAttempt: 1, maxAttempts: 50 },
      });
      jLedger.endSpan(js2, { status: 'ok', endedAt: '2026-12-14T10:00:02.000Z' });
    } finally {
      jLedger.close();
    }

    const jitterView = await loadConvergenceProgress({ stage: 5,
      stateDir: jitterDir,
      dbPath: jitterDb,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      maxConvergenceRounds: 50,
    });
    expect(jitterView?.rounds[0]?.sessionId).toBe('ses-1');
  });

  it('excludes advisory *-diff-audit gate rows from round counting, latestGates, and Stage 4 status transitions', async () => {
    const dir = await makeTempDir('stage4-diff-audit-excluded');
    const dbPath = join(dir, 'run.db');
    const tree1 = '1'.repeat(40);
    const tree2 = '2'.repeat(40);

    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-diff-audit-obs',
        planHash: 'd'.repeat(64),
        activeCommit: tree2,
        status: 'running',
        generation: 0,
      });
      recordVerificationPass(ledger, 0, {
        scopeId: 'oracle',
        treeOid: tree1,
        createdAt: '2026-12-14T16:00:00.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'r1 mismatch' }],
      });
      ledger.recordGateResult(0, {
        id: 'stage4:verified:oracle-diff-audit:1',
        scopeKind: 'stage',
        scopeId: 'oracle',
        gateName: 'oracle-diff-audit',
        treeOid: tree2,
        passed: false,
        findings: [{ id: 'da-1', severity: 'critical', category: 'parity', message: 'advisory diff regression' }],
        durationMs: 2500,
        createdAt: '2026-12-14T16:01:00.000Z',
      });
      ledger.recordGateResult(0, {
        id: 'stage4:verified:diff-audit:2',
        scopeKind: 'stage',
        scopeId: 'oracle',
        gateName: 'diff-audit',
        treeOid: tree2,
        passed: true,
        findings: [],
        durationMs: 1000,
        createdAt: '2026-12-14T16:01:05.000Z',
      });

      expect(countConvergenceRounds(ledger.listGateResults({ generation: 0, scopeId: 'oracle' }), 'oracle')).toBe(1);
    } finally {
      ledger.close();
    }

    const view = await loadConvergenceProgress({ stage: 4,
      stateDir: dir,
      dbPath,
      currentStage: 4,
      runStatus: 'running',
      safePoints: [],
      maxConvergenceRounds: 5,
    });
    expect(view).toBeDefined();
    expect(view!.currentRound).toBe(1);
    expect(view!.rounds).toHaveLength(1);
    expect(view!.latestGates.some((g) => g.gateName.includes('diff-audit'))).toBe(false);
    expect(view!.status).toBe('resolving');
  });

  it('does not mark Stage 5 verify substep done vacuously on audit-only rounds and aligns workspace gate attribution across Stage 4/5 (Must-Fix 8 & Should-Fix 4)', async () => {
    const dir = await makeTempDir('stage5-audit-only-and-workspace-scope');
    const dbPath = join(dir, 'run.db');
    const tree1 = '1'.repeat(40);
    const tree2 = '2'.repeat(40);

    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-mf8',
        planHash: 'm'.repeat(64),
        activeCommit: tree1,
        status: 'running',
        generation: 0,
      });

      // Stage 5 round containing ONLY an audit gate (zero non-audit gates)
      ledger.recordGateResult(0, {
        id: 'stage5:verified:verified-cross-unit-audit:1',
        scopeKind: 'stage',
        scopeId: 'verified',
        gateName: 'verified-cross-unit-audit',
        treeOid: tree1,
        passed: false,
        findings: [{ id: 'a1', severity: 'major', category: 'parity', message: 'audit defect' }],
        durationMs: 2500,
        createdAt: '2026-12-14T18:00:00.000Z',
      });

      // Workspace-scoped gate without stage5: prefix -> attributes to Stage 4 (not Stage 5)
      ledger.recordGateResult(0, {
        id: 'workspace:build:1',
        scopeKind: 'workspace',
        scopeId: 'workspace',
        gateName: 'workspace-build',
        treeOid: tree2,
        passed: true,
        findings: [],
        durationMs: 1000,
        createdAt: '2026-12-14T17:55:00.000Z',
      });
    } finally {
      ledger.close();
    }

    const s5Running = await loadConvergenceProgress({
      stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(s5Running).toBeDefined();
    // Only the audit gate is in Stage 5 (workspace:build:1 belongs to Stage 4, not Stage 5!)
    expect(s5Running!.rounds).toHaveLength(1);
    expect(s5Running!.rounds[0]!.gates.map((g) => g.gateName)).toEqual(['verified-cross-unit-audit']);
    // Must-Fix 8: nonAuditGates is empty -> latestNonAuditPassed MUST be false, so verify substep is NOT 'done'!
    expect(s5Running!.substeps?.find((s) => s.key === 'verify')?.status).not.toBe('done');

    const s5Failed = await loadConvergenceProgress({
      stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'failed',
      safePoints: [],
    });
    expect(s5Failed!.substeps?.find((s) => s.key === 'verify')?.status).toBe('failed');

    // Should-Fix 4: workspace-scoped gate without stage5: prefix shows up in Stage 4!
    const s4View = await loadConvergenceProgress({
      stage: 4,
      stateDir: dir,
      dbPath,
      currentStage: 4,
      runStatus: 'running',
      safePoints: [],
    });
    expect(s4View).toBeDefined();
    expect(s4View!.latestGates.map((g) => g.gateName)).toEqual(['workspace-build']);

    // Stage 5 stopped cleanly at safe/verified after synthesized passing audit gate reports status='passed'
    const ledger2 = new RunLedger(dbPath);
    try {
      ledger2.recordGateResult(0, {
        id: 'stage5:verified:verified-cross-unit-audit:2',
        scopeKind: 'stage',
        scopeId: 'verified',
        gateName: 'verified-cross-unit-audit',
        treeOid: tree2,
        passed: true,
        findings: [],
        evidence: { gateKind: 'semantic-audit', status: 'passed', checkedFiles: ['src/lib.rs'] },
        durationMs: 100,
        createdAt: '2026-12-14T18:05:00.000Z',
      });
    } finally {
      ledger2.close();
    }
    const s5StoppedVerified = await loadConvergenceProgress({
      stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'stopped',
      safePoints: [{ name: 'verified', kind: 'stage', recordedAt: '2026-12-14T18:05:01.000Z' }],
    });
    expect(s5StoppedVerified?.status).toBe('passed');
  });
});
