import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWaitingSnapshot, findActiveConvergenceMetas, loadConvergenceProgress, reconcileConvergenceSnapshots, renderMigrationVisualizerHtml, type ProgressSnapshot, type Stage4ProgressView } from '../../src/observability/index.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger } from '../../src/workspace/index.js';
import { createStage4ProgressHarness, recordVerificationPass } from '../helpers/stage4-progress-harness.js';

const { makeTempDir, cleanup } = createStage4ProgressHarness('stage4-progress-waves');

afterEach(async () => {
  await cleanup();
});

describe('observability/stage4-progress: Parallel Wave Workers & Stage 5 Work Packages', () => {
  it('projects completed Stage 5 resolver work packages as persistent graphical cards with linked output', async () => {
    const dir = await makeTempDir('stage5-work-package-cards');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-stage5-work-packages',
        planHash: 'w'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      recordVerificationPass(ledger, 0, {
        treeOid: 'b'.repeat(40),
        createdAt: '2026-12-14T10:00:00.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'finding-1', severity: 'critical', category: 'parity', message: 'A parity finding' }],
      });
      ledger.recordInvocation({
        id: 'resolver-output-1',
        generation: 0,
        stage: 5,
        role: 'resolver',
        taskId: 'stage5-wp-package-1-r81',
        model: 'test-model',
        attempt: 81,
        inputTokens: 100,
        cachedTokens: 0,
        outputTokens: 50,
        costUsd: 0.1,
        durationMs: 30_000,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T10:01:00.000Z',
      });
      ledger.recordInvocation({
        id: 'resolver-output-2',
        generation: 0,
        stage: 5,
        role: 'resolver',
        taskId: 'stage5-wp-package-2-r82',
        model: 'test-model',
        attempt: 82,
        inputTokens: 100,
        cachedTokens: 0,
        outputTokens: 50,
        costUsd: 0.1,
        durationMs: 30_000,
        transportRetries: 0,
        status: 'ok',
        createdAt: '2026-12-14T10:03:00.000Z',
      });
      const spanId = ledger.startSpan({
        generation: 0,
        stage: 5,
        kind: 'stage5-resolver',
        label: 'Stage 5 WP 1/1: Repair the parity finding',
        startedAt: '2026-12-14T10:00:30.000Z',
        meta: {
          round: 81,
          workPackageId: 'package-1',
          workPackageIndex: 0,
          totalWorkPackages: 1,
          title: 'Repair the parity finding',
        },
      });
      ledger.endSpan(spanId, { status: 'ok', endedAt: '2026-12-14T10:02:00.000Z' });
      const laterSpanId = ledger.startSpan({
        generation: 0,
        stage: 5,
        kind: 'stage5-resolver',
        label: 'Stage 5 WP 1/1: Retry the parity finding',
        startedAt: '2026-12-14T10:02:30.000Z',
        meta: {
          round: 82,
          workPackageId: 'package-2',
          workPackageIndex: 0,
          totalWorkPackages: 1,
          title: 'Retry the parity finding',
        },
      });
      ledger.endSpan(laterSpanId, { status: 'ok', endedAt: '2026-12-14T10:04:00.000Z' });
    } finally {
      ledger.close();
    }

    const stage5 = await loadConvergenceProgress({
      stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(stage5?.rounds[0]?.workPackageBatches).toEqual([
      {
        attempt: 81,
        workPackages: [
          expect.objectContaining({
            workPackageId: 'package-1',
            title: 'Repair the parity finding',
            status: 'completed',
            invocationId: 'resolver-output-1',
            resolverStatus: 'ok',
            model: 'test-model',
          }),
        ],
      },
      {
        attempt: 82,
        workPackages: [
          expect.objectContaining({
            workPackageId: 'package-2',
            title: 'Retry the parity finding',
            status: 'completed',
            invocationId: 'resolver-output-2',
            resolverStatus: 'ok',
            model: 'test-model',
          }),
        ],
      },
    ]);

    const html = await renderMigrationVisualizerHtml({
      ...createWaitingSnapshot('stage5-work-package-ui'),
      runId: 'run-stage5-work-packages',
      runStatus: 'running',
      currentStage: 5,
      stageLabel: 'Stage 5',
      stage5: stage5!,
    });
    expect(html).toContain('Stage 5 Remediation Flow');
    expect(html).toContain('Parallel resolver work packages');
    expect(html).toContain('Repair the parity finding');
    expect(html).toContain('data-open-output="resolver-output-1"');
    expect(html).toContain('Attempt #81');
    expect(html).toContain('Attempt #82');
  });

  it('keeps only the latest resumed execution for each Stage 5 work package', async () => {
    const dir = await makeTempDir('stage5-resumed-work-package');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-stage5-resumed-work-package',
        planHash: 'r'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      recordVerificationPass(ledger, 0, {
        treeOid: 'b'.repeat(40),
        createdAt: '2026-12-14T10:00:00.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'finding-1', severity: 'critical', category: 'parity', message: 'A parity finding' }],
      });
      for (const [id, createdAt, status] of [
        ['resolver-before-resume', '2026-12-14T10:01:00.000Z', 'ok'],
        ['resolver-after-resume', '2026-12-14T12:01:00.000Z', 'ok'],
      ] as const) {
        ledger.recordInvocation({
          id,
          generation: 0,
          stage: 5,
          role: 'resolver',
          taskId: 'stage5-wp-package-1-r81',
          model: 'test-model',
          attempt: 81,
          inputTokens: 100,
          cachedTokens: 0,
          outputTokens: 50,
          costUsd: 0.1,
          durationMs: 30_000,
          transportRetries: 0,
          status,
          createdAt,
        });
      }
      const earlierSpan = ledger.startSpan({
        generation: 0,
        stage: 5,
        kind: 'stage5-resolver',
        invocationId: 'resolver-before-resume',
        label: 'Stage 5 WP 1/1: Original package run',
        startedAt: '2026-12-14T10:00:30.000Z',
        meta: {
          round: 81,
          workPackageId: 'package-1',
          workPackageIndex: 0,
          totalWorkPackages: 1,
          title: 'Original package run',
        },
      });
      ledger.endSpan(earlierSpan, { status: 'ok', endedAt: '2026-12-14T10:02:00.000Z' });
      ledger.startSpan({
        generation: 0,
        stage: 5,
        kind: 'stage5-resolver',
        invocationId: 'resolver-after-resume',
        label: 'Stage 5 WP 1/1: Resumed package run',
        startedAt: '2026-12-14T12:00:30.000Z',
        meta: {
          round: 81,
          workPackageId: 'package-1',
          workPackageIndex: 0,
          totalWorkPackages: 1,
          title: 'Resumed package run',
        },
      });
    } finally {
      ledger.close();
    }

    const stage5 = await loadConvergenceProgress({
      stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
    });
    expect(stage5?.rounds[0]?.workPackageBatches).toEqual([
      {
        attempt: 81,
        workPackages: [
          expect.objectContaining({
            workPackageId: 'package-1',
            title: 'Resumed package run',
            status: 'running',
            invocationId: 'resolver-after-resume',
            resolverStatus: 'ok',
          }),
        ],
      },
    ]);

    const html = await renderMigrationVisualizerHtml({
      ...createWaitingSnapshot('stage5-resumed-work-package-ui'),
      runId: 'run-stage5-resumed-work-package',
      runStatus: 'running',
      currentStage: 5,
      stageLabel: 'Stage 5',
      stage5: stage5!,
    });
    expect(html).toContain('0/1 completed');
    expect(html).toContain('data-open-output="resolver-after-resume"');
    expect(html).not.toContain('data-open-output="resolver-before-resume"');
  });

  it('returns ALL 3 concurrent active Stage 4 .meta.json workers sorted by startedAt while respecting cache and generation/lock filters', async () => {
    const dir = await makeTempDir('stage4-multi-active-metas');
    const agentsDir = join(dir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });

    // Write 3 valid live workers out of chronological order + 3 invalid ones (wrong gen, dead PID, pre-gate)
    await writeJson(join(agentsDir, 'w3.meta.json'), {
      id: 'inv-w3', generation: 2, stage: 4, role: 'resolver', model: 'sonnet', attempt: 1,
      status: 'running', pid: 44444, hostname: 'h1', sessionId: 'ses-live',
      startedAt: '2026-12-14T14:00:30.000Z',
    });
    await writeJson(join(agentsDir, 'w1.meta.json'), {
      id: 'inv-w1', generation: 2, stage: 4, role: 'resolver', model: 'sonnet', attempt: 1,
      status: 'running', pid: 44444, hostname: 'h1', sessionId: 'ses-live',
      startedAt: '2026-12-14T14:00:10.000Z',
    });
    await writeJson(join(agentsDir, 'w2.meta.json'), {
      id: 'inv-w2', generation: 2, stage: 4, role: 'resolver', model: 'opus', attempt: 1,
      status: 'running', pid: 44444, hostname: 'h1', sessionId: 'ses-live',
      startedAt: '2026-12-14T14:00:20.000Z',
    });
    await writeJson(join(agentsDir, 'wrong-gen.meta.json'), {
      id: 'inv-old-gen', generation: 1, stage: 4, role: 'resolver', model: 'sonnet', attempt: 1,
      status: 'running', pid: 44444, hostname: 'h1', sessionId: 'ses-live',
      startedAt: '2026-12-14T14:00:15.000Z',
    });
    await writeJson(join(agentsDir, 'dead-pid.meta.json'), {
      id: 'inv-dead', generation: 2, stage: 4, role: 'resolver', model: 'sonnet', attempt: 1,
      status: 'running', pid: 99999, hostname: 'h1', sessionId: 'ses-live',
      startedAt: '2026-12-14T14:00:15.000Z',
    });
    await writeJson(join(agentsDir, 'pre-gate.meta.json'), {
      id: 'inv-pre-gate', generation: 2, stage: 4, role: 'resolver', model: 'sonnet', attempt: 1,
      status: 'running', pid: 44444, hostname: 'h1', sessionId: 'ses-live',
      startedAt: '2026-12-14T13:59:50.000Z',
    });

    const filter = {
      stage: 4 as const,
      generation: 2,
      completedIds: new Set<string>(),
      latestGateAt: '2026-12-14T14:00:00.000Z',
      lockAcquiredAt: '2026-12-14T13:55:00.000Z',
      lockPid: 44444,
      activeSessionId: 'ses-live',
      hostname: 'h1',
      isPidAlive: (pid: number) => pid === 44444,
    };

    const first = await findActiveConvergenceMetas(dir, filter);
    expect(first.map((m) => m.id)).toEqual(['inv-w1', 'inv-w2', 'inv-w3']);

    // Cache hit when agentsDir mtime unchanged still returns all 3 in order
    const cached = await findActiveConvergenceMetas(dir, filter);
    expect(cached.map((m) => m.id)).toEqual(['inv-w1', 'inv-w2', 'inv-w3']);

    // Completing w2 in place prunes only w2 on cache hit, keeping w1 and w3
    await writeJson(join(agentsDir, 'w2.meta.json'), {
      id: 'inv-w2', generation: 2, stage: 4, role: 'resolver', model: 'opus', attempt: 1,
      status: 'ok', pid: 44444, hostname: 'h1', sessionId: 'ses-live',
      startedAt: '2026-12-14T14:00:20.000Z',
    });
    const afterOneDone = await findActiveConvergenceMetas(dir, filter);
    expect(afterOneDone.map((m) => m.id)).toEqual(['inv-w1', 'inv-w3']);
  });

  it('projects round.wave from activity_spans + invocations, handles live/merging/completed waves, fallback without spans, and XSS-safe SSR fan-out HTML', async () => {
    const dir = await makeTempDir('stage4-wave-projection');
    const dbPath = join(dir, 'run.db');
    const agentsDir = join(dir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });
    const xss = '<script>alert(1)</script>';
    const tree1 = '1'.repeat(40);
    const tree2 = '2'.repeat(40);

    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-s4-wave',
        planHash: 'w'.repeat(64),
        activeCommit: tree1,
        status: 'running',
        generation: 0,
      });

      // Round 1: completed wave with 3 clusters (merged, conflicted, regressed)
      recordVerificationPass(ledger, 0, {
        scopeId: 'oracle',
        treeOid: tree1,
        createdAt: '2026-12-14T15:00:00.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'r1 fail' }],
      });
      const r1WaveId = ledger.startSpan({
        generation: 0,
        stage: 4,
        kind: 'stage4-wave',
        label: 'Stage 4 parallel wave round 1 (3 clusters)',
        startedAt: '2026-12-14T15:00:05.000Z',
        meta: { attempt: 1, clusterCount: 3, verifiedTree: tree1 },
      });
      const r1W1 = ledger.startSpan({
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: r1WaveId,
        label: `Cluster 1/3: parser+${xss}`,
        startedAt: '2026-12-14T15:00:06.000Z',
        meta: {
          clusterId: 'cluster-1', clusterIndex: 0, totalClusters: 3,
          label: `parser+${xss}`, families: ['parser', `fam-${xss}`, 'lexer', 'ast', 'tokens'],
          itemCount: 8, targetUnits: ['u-parser'],
        },
      });
      ledger.endSpan(r1W1, {
        status: 'ok',
        endedAt: '2026-12-14T15:01:06.000Z',
        meta: { invocationId: 'inv-r1-w1', model: 'sonnet', durationMs: 60_000, costUsd: 0.4, workerStatus: 'candidate', summary: `Fixed ${xss}` },
      });
      const r1W2 = ledger.startSpan({
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: r1WaveId,
        label: 'Cluster 2/3: codec',
        startedAt: '2026-12-14T15:00:07.000Z',
        meta: {
          clusterId: 'cluster-2', clusterIndex: 1, totalClusters: 3,
          label: 'codec', families: ['codec'], itemCount: 4, targetUnits: ['u-codec'],
        },
      });
      ledger.endSpan(r1W2, {
        status: 'ok',
        endedAt: '2026-12-14T15:01:17.000Z',
        meta: { invocationId: 'inv-r1-w2', model: 'sonnet', durationMs: 70_000, costUsd: 0.45, workerStatus: 'candidate' },
      });
      const r1W3 = ledger.startSpan({
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: r1WaveId,
        label: 'Cluster 3/3: storage',
        startedAt: '2026-12-14T15:00:08.000Z',
        meta: {
          clusterId: 'cluster-3', clusterIndex: 2, totalClusters: 3,
          label: 'storage', families: ['storage'], itemCount: 3, targetUnits: ['u-storage'],
        },
      });
      ledger.endSpan(r1W3, {
        status: 'ok',
        endedAt: '2026-12-14T15:01:28.000Z',
        meta: { invocationId: 'inv-r1-w3', model: 'opus', durationMs: 80_000, costUsd: 0.6, workerStatus: 'candidate' },
      });
      const r1Merge = ledger.startSpan({
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-merge',
        parentSpanId: r1WaveId,
        label: 'Serialized 3-way merge & verification',
        startedAt: '2026-12-14T15:01:30.000Z',
      });
      ledger.endSpan(r1Merge, {
        status: 'ok',
        endedAt: '2026-12-14T15:02:00.000Z',
        meta: {
          promotedCount: 1,
          skippedCount: 2,
          outcomes: [
            { clusterId: 'cluster-1', clusterIndex: 0, label: `parser+${xss}`, status: 'merged', invocationId: 'inv-r1-w1', model: 'sonnet', durationMs: 60_000, costUsd: 0.4, summary: `Fixed ${xss}` },
            { clusterId: 'cluster-2', clusterIndex: 1, label: 'codec', status: 'conflicted', invocationId: 'inv-r1-w2', model: 'sonnet', durationMs: 70_000, costUsd: 0.45, error: `Conflict in ${xss}` },
            { clusterId: 'cluster-3', clusterIndex: 2, label: 'storage', status: 'regressed', invocationId: 'inv-r1-w3', model: 'opus', durationMs: 80_000, costUsd: 0.6, error: 'Regressed gate: wave-r1-cluster-3-test' },
          ],
        },
      });
      ledger.endSpan(r1WaveId, { status: 'ok', endedAt: '2026-12-14T15:02:01.000Z' });

      for (const [id, cost, dur, ts] of [
        ['inv-r1-w1', 0.4, 60_000, '2026-12-14T15:01:06.000Z'],
        ['inv-r1-w2', 0.45, 70_000, '2026-12-14T15:01:17.000Z'],
        ['inv-r1-w3', 0.6, 80_000, '2026-12-14T15:01:28.000Z'],
      ] as const) {
        ledger.recordInvocation({
          id, generation: 0, stage: 4, role: 'resolver', model: 'sonnet', attempt: 1,
          inputTokens: 1000, cachedTokens: 500, outputTokens: 200, costUsd: cost, durationMs: dur,
          transportRetries: 0, status: 'ok', createdAt: ts,
        });
      }

      // Round 2: in-flight live wave with 3 workers (2 running, 1 finished with no-edits)
      recordVerificationPass(ledger, 0, {
        scopeId: 'oracle',
        treeOid: tree2,
        createdAt: '2026-12-14T15:03:00.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'o2', severity: 'critical', category: 'oracle', message: 'r2 fail' }],
      });
      const r2WaveId = ledger.startSpan({
        generation: 0,
        stage: 4,
        kind: 'stage4-wave',
        label: 'Stage 4 parallel wave round 2 (3 clusters)',
        startedAt: '2026-12-14T15:03:05.000Z',
        meta: { attempt: 2, clusterCount: 3, verifiedTree: tree2 },
      });
      ledger.startSpan({
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: r2WaveId,
        label: 'Cluster 1/3: codec',
        startedAt: '2026-12-14T15:03:06.000Z',
        meta: { clusterId: 'cluster-1', clusterIndex: 0, totalClusters: 3, label: 'codec', families: ['codec'], itemCount: 4, targetUnits: [] },
      });
      ledger.startSpan({
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: r2WaveId,
        label: 'Cluster 2/3: storage',
        startedAt: '2026-12-14T15:03:07.000Z',
        meta: { clusterId: 'cluster-2', clusterIndex: 1, totalClusters: 3, label: 'storage', families: ['storage'], itemCount: 3, targetUnits: [] },
      });
      const r2W3 = ledger.startSpan({
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: r2WaveId,
        label: 'Cluster 3/3: planner',
        startedAt: '2026-12-14T15:03:08.000Z',
        meta: { clusterId: 'cluster-3', clusterIndex: 2, totalClusters: 3, label: 'planner', families: ['planner'], itemCount: 2, targetUnits: [] },
      });
      ledger.endSpan(r2W3, {
        status: 'ok',
        endedAt: '2026-12-14T15:03:40.000Z',
        meta: { workerStatus: 'no-edits', durationMs: 32_000, model: 'sonnet' },
      });
    } finally {
      ledger.close();
    }

    // 2 live .meta.json files for Round 2's 2 running workers
    for (const [id, model, startedAt] of [
      ['inv-r2-w1', 'sonnet', '2026-12-14T15:03:06.500Z'],
      ['inv-r2-w2', 'opus', '2026-12-14T15:03:07.500Z'],
    ] as const) {
      await writeJson(join(agentsDir, `${id}.meta.json`), {
        id, generation: 0, stage: 4, role: 'resolver', model, attempt: 2, status: 'running',
        pid: process.pid, startedAt,
      });
    }

    const baseSnap: ProgressSnapshot = {
      ...createWaitingSnapshot('wave-proj', () => Date.parse('2026-12-14T15:04:00.000Z')),
      runId: 'run-s4-wave',
      runStatus: 'running',
      currentStage: 4,
      activeWorkers: 0,
    };
    const reconciled = await reconcileConvergenceSnapshots(baseSnap, {
      stateDir: dir,
      dbPath,
      lockAcquiredAt: '2026-12-14T14:55:00.000Z',
      lockPid: process.pid,
      now: () => Date.parse('2026-12-14T15:04:00.000Z'),
    });
    expect(reconciled.activeWorkers).toBe(2);
    const s4 = reconciled.stage4!;
    expect(s4.status).toBe('resolving');
    expect(s4.activeInvocations.map((i) => i.id)).toEqual(['inv-r2-w1', 'inv-r2-w2']);
    expect(s4.activeInvocation?.id).toBe('inv-r2-w2');

    // Round 1 wave projection
    const r1 = s4.rounds[0]!;
    expect(r1.resolverAttempts).toBeUndefined();
    expect(r1.wave).toMatchObject({
      clusterCount: 3,
      runningCount: 0,
      promotedCount: 1,
      skippedCount: 2,
      mergeStatus: 'completed',
    });
    expect(r1.wave!.workers.map((w) => w.status)).toEqual(['merged', 'conflicted', 'regressed']);

    // Round 2 live wave projection
    const r2 = s4.rounds[1]!;
    expect(r2.wave).toMatchObject({
      clusterCount: 3,
      runningCount: 2,
      promotedCount: 0,
      skippedCount: 0,
      mergeStatus: 'pending',
    });
    expect(r2.wave!.workers.map((w) => w.status)).toEqual(['running', 'running', 'no-edits']);
    expect(r2.wave!.workers[0]?.invocationId).toBe('inv-r2-w1');
    expect(r2.wave!.workers[1]?.invocationId).toBe('inv-r2-w2');

    // SSR HTML renders Parallel Wave Fan-Out cards, Wave badges (never "3 attempts"), merge pills, collapse keys, and escapes XSS
    const html = await renderMigrationVisualizerHtml(reconciled, { liveEndpoint: '/api/events' });
    expect(html).toContain('Parallel Wave Fan-Out');
    expect(html).toContain('2 workers running');
    expect(html).toContain('Merge: pending');
    expect(html).toContain('Wave · 3 clusters · 2 running');
    expect(html).toContain('Wave · 3 clusters · 1/3 merged');
    expect(html).not.toContain('3 attempts');
    expect(html).toContain('data-details-key="s4-wave:r2" open');
    expect(html).toContain('data-details-key="s4-wave:r1"');
    expect(html).not.toContain('data-collapse-key');
    expect(html).toContain('wave-pill-merged');
    expect(html).toContain('wave-pill-conflicted');
    expect(html).toContain('wave-pill-regressed');
    expect(html).toContain('wave-pill-no-edits');
    expect(html).toContain('3-way merge: 1 promoted · 2 deferred');
    expect(html).toContain('data-open-output="inv-r2-w1"');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    // Fallback without wave spans: 3 concurrent live .meta.json workers still project a clean wave & fan-out grid
    const fallbackDir = await makeTempDir('stage4-wave-no-spans');
    const fallbackDb = join(fallbackDir, 'run.db');
    const fallbackAgents = join(fallbackDir, 'logs', 'agents');
    await mkdir(fallbackAgents, { recursive: true });
    const fbLedger = new RunLedger(fallbackDb);
    try {
      fbLedger.initRun({ runId: 'run-fb', planHash: 'f'.repeat(64), activeCommit: tree1, status: 'running', generation: 0 });
      recordVerificationPass(fbLedger, 0, {
        scopeId: 'oracle',
        treeOid: tree1,
        createdAt: '2026-12-14T16:00:00.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'fail' }],
      });
    } finally {
      fbLedger.close();
    }
    for (let i = 1; i <= 3; i += 1) {
      await writeJson(join(fallbackAgents, `fb-w${i}.meta.json`), {
        id: `fb-w${i}`, generation: 0, stage: 4, role: 'resolver', model: 'sonnet', attempt: 1,
        status: 'running', pid: process.pid, startedAt: `2026-12-14T16:00:0${i}.000Z`,
      });
    }
    const fbRec = await reconcileConvergenceSnapshots(
      { ...createWaitingSnapshot('fb-proj'), runId: 'run-fb', runStatus: 'running', currentStage: 4, activeWorkers: 0 },
      { stateDir: fallbackDir, dbPath: fallbackDb, lockAcquiredAt: '2026-12-14T15:55:00.000Z', lockPid: process.pid },
    );
    expect(fbRec.activeWorkers).toBe(3);
    expect(fbRec.stage4?.activeInvocations).toHaveLength(3);
    expect(fbRec.stage4?.rounds[0]?.wave).toMatchObject({
      clusterCount: 3,
      runningCount: 3,
      mergeStatus: 'pending',
    });
    const fbHtml = await renderMigrationVisualizerHtml(fbRec);
    expect(fbHtml).toContain('3 workers running');
    expect(fbHtml).toContain('Worker 1');
    expect(fbHtml).toContain('Worker 3');

    // Legacy pre-PR #431 Stage4ProgressView without activeInvocations never throws in SSR
    const legacyS4 = { ...s4, activeInvocations: undefined } as unknown as Stage4ProgressView;
    const legacyHtml = await renderMigrationVisualizerHtml({ ...reconciled, stage4: legacyS4 });
    expect(legacyHtml).toContain('Stage 4: Functional &amp; Oracle Convergence');
  });

  it('rejects crashed prior-session running wave/merge spans after Session 2 resumes and maps abandoned spans to failed when dead', async () => {
    const dir = await makeTempDir('stage4-wave-crashed-session');
    const dbPath = join(dir, 'run.db');
    const tree1 = '1'.repeat(40);

    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-s4-crash',
        planHash: 'c'.repeat(64),
        activeCommit: tree1,
        status: 'running',
        generation: 0,
      });
      recordVerificationPass(ledger, 0, {
        scopeId: 'oracle',
        treeOid: tree1,
        createdAt: '2026-12-14T10:00:00.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'r1 fail' }],
      });
      // Session 1 crashed mid-wave with running wave, worker, and merge spans
      const s1WaveId = ledger.startSpan({
        sessionId: 'ses-1',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave',
        label: 'Stage 4 parallel wave round 1 (2 clusters)',
        startedAt: '2026-12-14T10:01:00.000Z',
        meta: { attempt: 1, clusterCount: 2, verifiedTree: tree1 },
      });
      ledger.startSpan({
        sessionId: 'ses-1',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: s1WaveId,
        label: 'Cluster 1/2: alpha',
        startedAt: '2026-12-14T10:01:01.000Z',
        meta: { clusterId: 'cluster-1', clusterIndex: 0, label: 'alpha', families: ['alpha'], itemCount: 3 },
      });
      const doneW2 = ledger.startSpan({
        sessionId: 'ses-1',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-worker',
        parentSpanId: s1WaveId,
        label: 'Cluster 2/2: beta',
        startedAt: '2026-12-14T10:01:02.000Z',
        meta: { clusterId: 'cluster-2', clusterIndex: 1, label: 'beta', families: ['beta'], itemCount: 2 },
      });
      ledger.endSpan(doneW2, {
        status: 'ok',
        endedAt: '2026-12-14T10:01:30.000Z',
        meta: { workerStatus: 'no-edits', durationMs: 28_000 },
      });
      ledger.startSpan({
        sessionId: 'ses-1',
        generation: 0,
        stage: 4,
        kind: 'stage4-wave-merge',
        parentSpanId: s1WaveId,
        label: 'Serialized 3-way merge & verification',
        startedAt: '2026-12-14T10:01:35.000Z',
      });
    } finally {
      ledger.close();
    }

    // 1. Resumed Session 2 (activeSessionId = 'ses-2'): Session 1's running wave/worker/merge spans must NOT stay live
    const resumed = await loadConvergenceProgress({ stage: 4,
      stateDir: dir,
      dbPath,
      currentStage: 4,
      runStatus: 'running',
      safePoints: [],
      activeSessionId: 'ses-2',
      lockAcquiredAt: '2026-12-14T11:00:00.000Z',
      now: () => Date.parse('2026-12-14T11:05:00.000Z'),
    });
    expect(resumed).toBeDefined();
    expect(resumed!.rounds[0]?.wave).toMatchObject({
      clusterCount: 2,
      runningCount: 0,
      mergeStatus: 'failed',
    });
    expect(resumed!.rounds[0]?.wave?.workers.map((w) => w.status)).toEqual(['failed', 'no-edits']);
    // Crashed Session-1 merge span must NOT suppress Session-2's active resolver heuristic
    expect(resumed!.activeInvocations).toHaveLength(1);
    expect(resumed!.activeInvocations[0]?.role).toBe('resolver');

    // 2. Same pre-lock rejection when activeSessionId is absent (relying on lockAcquiredAt)
    const resumedByLock = await loadConvergenceProgress({ stage: 4,
      stateDir: dir,
      dbPath,
      currentStage: 4,
      runStatus: 'running',
      safePoints: [],
      lockAcquiredAt: '2026-12-14T11:00:00.000Z',
      now: () => Date.parse('2026-12-14T11:05:00.000Z'),
    });
    expect(resumedByLock!.rounds[0]?.wave).toMatchObject({
      runningCount: 0,
      mergeStatus: 'failed',
    });
    expect(resumedByLock!.rounds[0]?.wave?.workers.map((w) => w.status)).toEqual(['failed', 'no-edits']);

    // 3. Inspected while dead (runStatus === 'failed'): abandoned running spans map to 'failed', never 'completed' or 'merging'
    const dead = await loadConvergenceProgress({ stage: 4,
      stateDir: dir,
      dbPath,
      currentStage: 4,
      runStatus: 'failed',
      safePoints: [],
    });
    expect(dead!.rounds[0]?.wave).toMatchObject({
      clusterCount: 2,
      runningCount: 0,
      mergeStatus: 'failed',
    });
    expect(dead!.rounds[0]?.wave?.workers.map((w) => w.status)).toEqual(['failed', 'no-edits']);

    const deadHtml = await renderMigrationVisualizerHtml({
      ...createWaitingSnapshot('dead-wave-proj'),
      runId: 'run-s4-crash',
      runStatus: 'failed',
      currentStage: 4,
      stage4: dead!,
    });
    const deadMarkup = deadHtml.split('<script>')[0] ?? '';
    expect(deadMarkup).toContain('Wave · 2 clusters · interrupted');
    expect(deadMarkup).toContain('3-way merge did not complete');
    expect(deadMarkup).not.toContain('id="stage4-fanout-panel"');
  });
});
