import { randomUUID } from 'node:crypto';
import { get as httpGet, request as httpRequest } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MigrationVisualizerServer,
  ProgressReporter,
  countConvergenceRounds,
  createWaitingSnapshot,
  findActiveConvergenceMetas,
  formatStage4RoundPillLabel,
  formatStage4StepperRoundLabel,
  loadSnapshotFromStateDir,
  loadConvergenceProgress,
  reconcileConvergenceSnapshots,
  renderMigrationVisualizerHtml,
  type ProgressSnapshot,
  type Stage4ProgressView,
} from '../../src/observability/index.js';
import { renderVisualizerClientScript } from '../../src/observability/visualizer-ui/client.js';
import type { FrozenPlan } from '../../src/spec/contracts.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger, RunLock } from '../../src/workspace/index.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'observability-tests', 'stage4-progress');
const createdDirs: string[] = [];
const activeServers: MigrationVisualizerServer[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close().catch(() => undefined);
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makePlan(): FrozenPlan {
  return {
    planHash: 'p'.repeat(64),
    units: [
      { id: 'core', name: 'Core', targetPath: 'pkg/core', sourceFiles: ['core.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'pkg/api', sourceFiles: ['api.c'], dependsOn: ['core'] },
    ],
    tasks: [
      {
        id: 't1',
        unitId: 'core',
        name: 'Core Impl',
        description: 'Migrate core',
        sourceFiles: ['core.c'],
        symbolNames: ['core_fn'],
        ownedPaths: ['pkg/core/lib.rs'],
        dependsOn: [],
        difficulty: 'low',
        estimatedLines: 80,
        acceptanceCriteria: [],
      },
      {
        id: 't2',
        unitId: 'api',
        name: 'API Impl',
        description: 'Migrate api',
        sourceFiles: ['api.c'],
        symbolNames: ['api_fn'],
        ownedPaths: ['pkg/api/lib.rs'],
        dependsOn: ['t1'],
        difficulty: 'medium',
        estimatedLines: 120,
        acceptanceCriteria: [],
      },
    ],
    effectiveParallelWidth: 1,
    serializationRatio: 0.5,
    createdAt: '2026-12-14T10:00:00.000Z',
  };
}

function recordVerificationPass(
  ledger: RunLedger,
  generation: number,
  opts: {
    readonly scopeId?: string;
    readonly treeOid: string;
    readonly createdAt: string;
    readonly oraclePassed: boolean;
    readonly oracleFindings?: Array<{
      readonly id: string;
      readonly severity: 'critical' | 'major' | 'minor';
      readonly category: string;
      readonly message: string;
      readonly filePath?: string;
      readonly line?: number;
    }>;
  },
): void {
  const scopeId = opts.scopeId ?? 'verified';
  const stagePrefix = scopeId === 'oracle' ? 'stage4' : 'stage5';
  for (const suffix of ['build', 'lint', 'test']) {
    const gateName = `${scopeId}-${suffix}`;
    ledger.recordGateResult(generation, {
      id: `${stagePrefix}:${scopeId}:${gateName}:${randomUUID().slice(0, 8)}`,
      scopeKind: 'stage',
      scopeId,
      gateName,
      treeOid: opts.treeOid,
      passed: true,
      findings: [],
      createdAt: opts.createdAt,
    });
  }
  ledger.recordGateResult(generation, {
    id: `${stagePrefix}:${scopeId}:oracle-verify:${randomUUID().slice(0, 8)}`,
    scopeKind: 'stage',
    scopeId,
    gateName: 'oracle-verify',
    treeOid: opts.treeOid,
    passed: opts.oraclePassed,
    findings: opts.oracleFindings ?? [],
    createdAt: opts.createdAt,
  });
}

function httpGetText(url: string): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(url, { method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolvePromise({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf-8'),
        });
      });
    });
    req.on('error', rejectPromise);
    req.end();
  });
}

function waitForSseSnapshot(
  url: string,
  predicate: (snap: ProgressSnapshot) => boolean,
  timeoutMs = 5000,
): { readonly promise: Promise<ProgressSnapshot>; readonly close: () => void } {
  let buffer = '';
  let settled = false;
  let resolveFn!: (snap: ProgressSnapshot) => void;
  let rejectFn!: (err: Error) => void;

  const promise = new Promise<ProgressSnapshot>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectFn(new Error('Timed out waiting for matching SSE Stage 4 snapshot'));
    }
  }, timeoutMs);

  const req = httpGet(url, (res) => {
    res.setEncoding('utf-8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n\n');
      while (idx >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
        if (dataLine && !settled) {
          try {
            const parsed = JSON.parse(dataLine.slice('data: '.length)) as { snapshot: ProgressSnapshot };
            if (predicate(parsed.snapshot)) {
              settled = true;
              clearTimeout(timer);
              resolveFn(parsed.snapshot);
            }
          } catch {
            // Ignore malformed frame
          }
        }
        idx = buffer.indexOf('\n\n');
      }
    });
  });

  return {
    promise,
    close() {
      clearTimeout(timer);
      req.destroy();
    },
  };
}

describe('observability/stage4-progress (read-only Stage 4 reconciliation + visualizer UI)', () => {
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
        'polish',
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

  it('renders Stage 4 panel HTML across all statuses, escapes XSS safely, and streams live SSE Stage 4 updates', async () => {
    const xssPayload = '</script><img src=x onerror=alert(1)>';
    const stage4View: Stage4ProgressView = {
      status: 'resolving',
      currentRound: 2,
      maxRounds: 10,
      totalCostUsd: 1.429,
      totalDurationMs: 185_000,
      elapsedMs: 320_000,
      startedAt: '2026-12-14T15:00:00.000Z',
      updatedAt: '2026-12-14T15:05:20.000Z',
      latestGates: [
        {
          gateName: 'verified-build',
          scopeId: 'verified',
          passed: true,
          findingCount: 0,
          findings: [],
          treeOid: 'abcdef1234567890',
          createdAt: '2026-12-14T15:05:00.000Z',
        },
        {
          gateName: 'oracle-verify',
          scopeId: 'verified',
          passed: false,
          findingCount: 6,
          findings: [
            {
              id: 'f1',
              severity: 'critical',
              category: 'oracle',
              message: `Failure with ${xssPayload}`,
              filePath: `src/${xssPayload}.rs`,
              line: 12,
            },
          ],
          treeOid: 'abcdef1234567890',
          createdAt: '2026-12-14T15:05:01.000Z',
        },
      ],
      rounds: [
        {
          round: 1,
          scopeId: 'final-e2e-tester',
          treeOid: '1111222233334444',
          startedAt: '2026-12-14T15:00:00.000Z',
          passed: false,
          findingCount: 1,
          gates: [
            {
              gateName: 'verified-build',
              scopeId: 'final-e2e-tester',
              passed: true,
              findingCount: 0,
              findings: [],
              treeOid: '1111222233334444',
              createdAt: '2026-12-14T15:00:00.000Z',
            },
            {
              gateName: 'verified-cross-unit-audit',
              scopeId: 'final-e2e-tester',
              passed: false,
              findingCount: 1,
              findings: [],
              treeOid: '1111222233334444',
              createdAt: '2026-12-14T15:00:01.000Z',
            },
            {
              gateName: 'custom-check',
              scopeId: 'final-e2e-tester',
              passed: true,
              findingCount: 0,
              findings: [],
              treeOid: '1111222233334444',
              createdAt: '2026-12-14T15:00:01.000Z',
            },
          ],
          resolver: {
            id: 'r1',
            role: 'resolver',
            attempt: 1,
            status: 'failed',
            model: 'model-x',
            durationMs: 90_000,
            costUsd: 0.42,
            error: `Partial fix ${xssPayload}`,
            createdAt: '2026-12-14T15:01:30.000Z',
          },
        },
        {
          round: 2,
          scopeId: 'verified',
          treeOid: 'abcdef1234567890',
          startedAt: '2026-12-14T15:05:00.000Z',
          passed: false,
          findingCount: 6,
          gates: [
            {
              gateName: 'verified-build',
              scopeId: 'verified',
              passed: true,
              findingCount: 0,
              findings: [],
              treeOid: 'abcdef1234567890',
              createdAt: '2026-12-14T15:05:00.000Z',
            },
            {
              gateName: 'oracle-verify',
              scopeId: 'verified',
              passed: false,
              findingCount: 6,
              findings: [],
              treeOid: 'abcdef1234567890',
              createdAt: '2026-12-14T15:05:01.000Z',
            },
          ],
          resolver: {
            role: 'resolver',
            attempt: 2,
            status: 'running',
            model: 'model-x',
            startedAt: '2026-12-14T15:05:02.000Z',
            createdAt: '2026-12-14T15:05:02.000Z',
          },
        },
      ],
      activeInvocation: {
        role: 'resolver',
        attempt: 2,
        status: 'running',
        model: 'model-x',
        startedAt: '2026-12-14T15:05:02.000Z',
        createdAt: '2026-12-14T15:05:02.000Z',
      },
      activeInvocations: [
        {
          role: 'resolver',
          attempt: 2,
          status: 'running',
          model: 'model-x',
          startedAt: '2026-12-14T15:05:02.000Z',
          createdAt: '2026-12-14T15:05:02.000Z',
        },
      ],
      openObligations: {
        total: 12,
        byUnit: [
          { unitId: `unit-${xssPayload}`, count: 10, byKind: { 'audit-debt': 10 } },
          { unitId: 'workspace', count: 2, byKind: { 'entry-point': 2 } },
        ],
        byKind: { 'audit-debt': 10, 'entry-point': 2 },
      },
    };

    const baseSnap: ProgressSnapshot = {
      ...createWaitingSnapshot('s4-ui-proj'),
      runId: 'run-s4-ui',
      runStatus: 'running',
      currentStage: 4,
      stageLabel: 'Stage 4: Functional & Oracle Convergence',
      stage4: stage4View,
    };

    const html = await renderMigrationVisualizerHtml(baseSnap, {
      liveEndpoint: '/api/events',
      pollEndpoint: '/api/snapshot',
    });
    expect(html).toContain('class="stage4-panel visible"');
    expect(html).toContain('Resolving (Round 2)');
    expect(html).toContain('Round 2 / 10');
    expect(html).toContain('Stage 4 estimate: $1.42');
    expect(html).toContain('verified-build');
    expect(html).toContain('oracle-verify');
    expect(html).toContain('+5 more finding(s)');
    expect(html).toContain('● running…');
    expect(html).toContain('data-live-started-at="2026-12-14T15:05:02.000Z"');
    expect(html).toContain('"stage4StatusMeta"');
    expect(html).toContain('"stage4GateLabels"');
    expect(html).toContain('tickStage4LiveDurations');
    expect(html).toContain('final-e2e-tester');
    expect(html).toContain('Open Obligations (12)');
    expect(html).toContain('class="stage-step stage-active" data-stage="4"');
    expect(html).not.toContain('</script><img src=x');
    expect(html).toContain('&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;');

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Script(scriptMatch![1]!)).not.toThrow();

    // Render all remaining Stage 4 status badges + all-closed obligations + no-stage4-object fallback
    for (const status of ['verifying', 'auditing', 'finalizing', 'passed', 'failed'] as const) {
      const variantHtml = await renderMigrationVisualizerHtml({
        ...baseSnap,
        stage4: {
          ...stage4View,
          status,
          currentRound: status === 'verifying' ? 0 : 1,
          maxRounds: undefined,
          latestGates: status === 'verifying' ? [] : stage4View.latestGates,
          rounds: status === 'verifying' ? [] : [{ ...stage4View.rounds[0]!, passed: true, resolver: { ...stage4View.rounds[0]!.resolver!, status: 'ok', error: undefined } }],
          openObligations: { total: 0, byUnit: [], byKind: {} },
        },
      });
      expect(variantHtml).toContain('All obligations closed');
    }

    const fallbackS4Html = await renderMigrationVisualizerHtml({
      ...baseSnap,
      stage4: undefined,
    });
    expect(fallbackS4Html).toContain('class="stage4-panel visible"');
    expect(fallbackS4Html).toContain('Starting…');

    // Live MigrationVisualizerServer watch mode streams Stage 4 updates as run.db gets new rounds
    const dir = await makeTempDir('stage4-sse');
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-s4-sse',
        planHash: 'q'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      recordVerificationPass(ledger, 0, {
        treeOid: '1111111111111111111111111111111111111111',
        createdAt: '2026-12-14T17:00:00.000Z',
        oraclePassed: false,
        oracleFindings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'fail round 1' }],
      });
    } finally {
      ledger.close();
    }

    const lock = new RunLock({
      lockPath: join(dir, 'run.lock'),
      projectName: 'sse-s4-proj',
      runId: 'run-s4-sse',
    });
    await lock.acquire();

    const server = new MigrationVisualizerServer({
      stateDir: dir,
      projectName: 'sse-s4-proj',
      maxConvergenceRounds: 12,
      port: 0,
      pollIntervalMs: 60,
      heartbeatIntervalMs: 60_000,
    });
    activeServers.push(server);
    const addr = await server.start();

    const sse = waitForSseSnapshot(
      `${addr.url}/api/events`,
      (s) => s.stage5?.currentRound === 2 && s.stage5?.status === 'auditing',
    );
    try {
      const snapRes = await httpGetText(`${addr.url}/api/snapshot`);
      expect(snapRes.status).toBe(200);
      const payload = JSON.parse(snapRes.body) as { snapshot: ProgressSnapshot };
      expect(payload.snapshot.currentStage).toBe(5);
      expect(payload.snapshot.stage5?.currentRound).toBe(1);
      expect(payload.snapshot.stage5?.maxRounds).toBe(12);
      expect(payload.snapshot.stage5?.status).toBe('resolving');

      // Append resolver + passing Round 2 to run.db; watch mode streams SSE update automatically
      const ledgerUpdate = new RunLedger(join(dir, 'run.db'));
      try {
        ledgerUpdate.recordInvocation({
          id: 'inv-sse-r1',
          generation: 0,
          stage: 5,
          role: 'resolver',
          model: 'model-z',
          attempt: 1,
          inputTokens: 5000,
          cachedTokens: 3000,
          outputTokens: 1000,
          costUsd: 0.15,
          durationMs: 30_000,
          transportRetries: 0,
          status: 'ok',
          createdAt: '2026-12-14T17:01:00.000Z',
        });
        recordVerificationPass(ledgerUpdate, 0, {
          treeOid: '2222222222222222222222222222222222222222',
          createdAt: '2026-12-14T17:02:00.000Z',
          oraclePassed: true,
        });
      } finally {
        ledgerUpdate.close();
      }

      const updated = await sse.promise;
      expect(updated.stage5?.currentRound).toBe(2);
      expect(updated.stage5?.rounds[1]?.passed).toBe(true);
      expect(updated.stage5?.status).toBe('auditing');
    } finally {
      sse.close();
      await lock.release();
    }

    // Embedded reporter mode also reconciles Stage 5 from stateDir when currentStage >= 5
    const reporter = new ProgressReporter({
      projectName: 'embedded-s4-proj',
      runId: 'run-s4-sse',
      maxConvergenceRounds: 12,
    });
    reporter.setStage(5, 'Stage 5: Cross-Unit Parity Audit & Finalization');
    const embeddedSrv = new MigrationVisualizerServer({
      reporter,
      stateDir: dir,
      projectName: 'embedded-s4-proj',
      maxConvergenceRounds: 12,
      port: 0,
      heartbeatIntervalMs: 60_000,
    });
    activeServers.push(embeddedSrv);
    const embeddedAddr = await embeddedSrv.start();
    expect(embeddedSrv.getCurrentSnapshot().stage5?.currentRound).toBe(2);

    // Embedded --visualize pushes live Stage 5 SSE updates on reporter.notify() without waiting for recordInvocation
    const embeddedSse = waitForSseSnapshot(
      `${embeddedAddr.url}/api/events`,
      (s) => s.stage5?.currentRound === 3,
    );
    try {
      const ledger3 = new RunLedger(join(dir, 'run.db'));
      try {
        recordVerificationPass(ledger3, 0, {
          treeOid: '3333333333333333333333333333333333333333',
          createdAt: '2026-12-14T17:05:00.000Z',
          oraclePassed: false,
          oracleFindings: [{ id: 'o3', severity: 'critical', category: 'oracle', message: 'fail round 3' }],
        });
      } finally {
        ledger3.close();
      }
      reporter.notify();
      const pushed = await embeddedSse.promise;
      expect(pushed.stage5?.currentRound).toBe(3);
      expect(pushed.stage5?.status).toBe('resolving');
    } finally {
      embeddedSse.close();
    }

    // writeSnapshot reconciles live Stage 5 data into static progress.json + progress.html
    const written = await reporter.writeSnapshot(dir);
    const staticHtml = await readFile(written.htmlPath, 'utf-8');
    const staticJson = JSON.parse(await readFile(written.jsonPath, 'utf-8')) as ProgressSnapshot;
    expect(staticJson.stage5?.currentRound).toBe(3);
    expect(staticJson.stage4?.maxRounds).toBe(12);
    expect(staticHtml).toContain('Round 3 / 12');
    expect(staticHtml).toContain('oracle-verify');
    expect(staticHtml).not.toContain('Round 0 / 12');
  });

  it('caches agentsDir scans by mtime, filters stale/cross-generation metas, and returns minimal shell on unreadable run.db', async () => {
    const dir = await makeTempDir('stage4-cache-and-filter');
    const dbPath = join(dir, 'run.db');

    // Empty or corrupt run.db: undefined during Stage 3, minimal shell during Stage 4
    await writeFile(dbPath, 'not-a-valid-sqlite-database', 'utf-8');
    expect(
      await loadConvergenceProgress({ stage: 5,
        stateDir: dir,
        dbPath,
        currentStage: 3,
        runStatus: 'running',
        safePoints: [],
      }),
    ).toBeUndefined();
    expect(
      await loadConvergenceProgress({ stage: 5,
        stateDir: dir,
        dbPath,
        currentStage: 5,
        runStatus: 'running',
        safePoints: [],
        maxConvergenceRounds: 15,
      }),
    ).toMatchObject({ status: 'verifying', currentRound: 0, maxRounds: 15 });
    await rm(dbPath, { force: true });

    // Empty run_meta table also returns minimal shell at Stage 4
    const emptyLedger = new RunLedger(dbPath);
    emptyLedger.close();
    expect(
      await loadConvergenceProgress({ stage: 5,
        stateDir: dir,
        dbPath,
        currentStage: 5,
        runStatus: 'running',
        safePoints: [],
      }),
    ).toMatchObject({ status: 'verifying', currentRound: 0 });

    // Populate generation 1 with a passing gate at T=10:10:00Z
    const ledger = new RunLedger(dbPath);
    try {
      ledger.initRun({
        runId: 'run-filter',
        planHash: 'f'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 1,
      });
      recordVerificationPass(ledger, 1, {
        treeOid: '1111111111111111111111111111111111111111',
        createdAt: '2026-12-14T10:10:00.000Z',
        oraclePassed: true,
      });
    } finally {
      ledger.close();
    }

    const agentsDir = join(dir, 'logs', 'agents');
    await mkdir(agentsDir, { recursive: true });

    // 1. Cross-generation meta (generation 0 vs active 1) -> ignored
    await writeJson(join(agentsDir, 'gen0.meta.json'), {
      id: 'gen0',
      generation: 0,
      stage: 5,
      role: 'auditor',
      model: 'wrong-gen',
      attempt: 1,
      status: 'running',
      startedAt: '2026-12-14T10:20:00.000Z',
    });
    // 2. Pre-lock crashed meta (startedAt < lockAcquiredAt) -> ignored
    await writeJson(join(agentsDir, 'pre-lock.meta.json'), {
      id: 'pre-lock',
      generation: 1,
      stage: 5,
      role: 'auditor',
      model: 'pre-lock-model',
      attempt: 1,
      status: 'running',
      startedAt: '2026-12-14T10:12:00.000Z',
    });
    // 3. Pre-latest-gate orphaned meta (startedAt < latestGateAt 10:10:00Z) -> ignored
    await writeJson(join(agentsDir, 'pre-gate.meta.json'), {
      id: 'pre-gate',
      generation: 1,
      stage: 5,
      role: 'resolver',
      model: 'old-round-model',
      attempt: 1,
      status: 'running',
      startedAt: '2026-12-14T10:05:00.000Z',
    });

    const filteredOut = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      lockAcquiredAt: '2026-12-14T10:15:00.000Z',
    });
    expect(filteredOut?.activeInvocation).toBeUndefined();

    // Also verify pre-gate filter alone (with earlier lockAcquiredAt) rejects pre-gate.meta.json
    const preGateOnly = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      lockAcquiredAt: '2026-12-14T10:00:00.000Z',
    });
    expect(preGateOnly?.activeInvocation?.id).toBe('pre-lock');

    // 4. Caching behavior: write an uncached placeholder file and a valid active file
    const uncachedPath = join(agentsDir, 'other.meta.json');
    await writeFile(uncachedPath, JSON.stringify({ id: 'other', status: 'ok', stage: 3 }), 'utf-8');
    const activePath = join(agentsDir, 'live.meta.json');
    await writeFile(
      activePath,
      JSON.stringify({
        id: 'live-1',
        generation: 1,
        stage: 5,
        role: 'auditor',
        model: 'live-model',
        attempt: 1,
        status: 'running',
        startedAt: '2026-12-14T10:25:00.000Z',
      }),
      'utf-8',
    );

    const firstHit = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      lockAcquiredAt: '2026-12-14T10:15:00.000Z',
    });
    expect(firstHit?.activeInvocation?.id).toBe('live-1');

    // Overwrite uncached `other.meta.json` in place (does NOT change agentsDir mtime!) ->
    // cache hit only re-reads `live.meta.json`, so `live-1` remains active without full rescan.
    await writeFile(
      uncachedPath,
      JSON.stringify({
        id: 'sneaky-in-place',
        generation: 1,
        stage: 5,
        role: 'e2e-tester',
        model: 'sneaky',
        attempt: 1,
        status: 'running',
        startedAt: '2026-12-14T10:26:00.000Z',
      }),
      'utf-8',
    );
    const cachedHit = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      lockAcquiredAt: '2026-12-14T10:15:00.000Z',
    });
    expect(cachedHit?.activeInvocation?.id).toBe('live-1');

    // Complete the cached active file in place -> cache re-reads it and invalidates activeFilePath cleanly
    await writeFile(
      activePath,
      JSON.stringify({
        id: 'live-1',
        generation: 1,
        stage: 5,
        role: 'auditor',
        model: 'live-model',
        attempt: 1,
        status: 'ok',
        startedAt: '2026-12-14T10:25:00.000Z',
      }),
      'utf-8',
    );
    const afterComplete = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      lockAcquiredAt: '2026-12-14T10:15:00.000Z',
    });
    expect(afterComplete?.activeInvocation).toBeUndefined();

    // Creating a new file changes agentsDir mtime -> invalidates cache and detects new active meta
    await writeJson(join(agentsDir, 'live-2.meta.json'), {
      id: 'live-2',
      generation: 1,
      stage: 5,
      role: 'e2e-tester',
      model: 'e2e-model',
      attempt: 1,
      status: 'running',
      startedAt: '2026-12-14T10:30:00.000Z',
    });
    const afterNewFile = await loadConvergenceProgress({ stage: 5,
      stateDir: dir,
      dbPath,
      currentStage: 5,
      runStatus: 'running',
      safePoints: [],
      lockAcquiredAt: '2026-12-14T10:15:00.000Z',
    });
    expect(afterNewFile?.activeInvocation?.id).toBe('live-2');
    expect(afterNewFile?.status).toBe('finalizing');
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
      // Session 2: 12:15 -> 12:30 (Round 2 passes + auditor + e2e-tester + doc-writer + refactorer)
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
        ['inv-ref', 'refactorer', '2026-12-14T12:26:00.000Z'],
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
          invocations: 4, costUsd: 0.4,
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
          invocations: 4, costUsd: 0.4,
        },
      ],
    });
    expect(laterView!.activeElapsedMs! - view!.activeElapsedMs!).toBe(60_000);
    expect(laterView!.calendarElapsedMs! - view!.calendarElapsedMs!).toBe(60_000);
    expect(view!.finalizationInvocations?.map((i) => i.role)).toEqual([
      'auditor',
      'e2e-tester',
      'doc-writer',
      'refactorer',
    ]);
    expect(view!.finalizationInvocations?.find((i) => i.id === 'inv-aud')?.contextLabel).toBe(
      'verified · workspace-seam · pass 1 · audit attempt 2',
    );
    expect(view!.finalizationInvocations?.find((i) => i.id === 'inv-e2e')?.hasLogFile).toBe(true);
    expect(view!.substeps?.find((s) => s.key === 'e2e')?.status).toBe('done');
    expect(view!.substeps?.find((s) => s.key === 'docs')?.status).toBe('done');
    expect(view!.substeps?.find((s) => s.key === 'polish')?.status).toBe('done');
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
        ['f-ref', 'refactorer', '2026-12-14T12:02:00.000Z'],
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
    expect(failView?.substeps?.find((s) => s.key === 'polish')?.status).toBe('failed');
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

  it('formats #stage4-round-pill honestly in both SSR and client script across single-session, resumed, and >maxRounds states', async () => {
    // Extract and evaluate the client-side `formatStage4RoundPillLabel` directly from the embedded script
    const clientSource = renderVisualizerClientScript();
    const fnMatch = clientSource.match(/function formatStage4RoundPillLabel\(s4\) \{[\s\S]*?\n    \}/);
    expect(fnMatch?.[0]).toBeTruthy();
    const clientFormat = new Script(`(${fnMatch![0]})`).runInNewContext({}) as (
      s4: Pick<Stage4ProgressView, 'currentRound' | 'maxRounds' | 'currentSessionRound' | 'rounds'>,
    ) => string;

    const cases: Array<{
      readonly name: string;
      readonly input: Pick<Stage4ProgressView, 'currentRound' | 'maxRounds' | 'currentSessionRound' | 'rounds'>;
      readonly expected: string;
    }> = [
      {
        name: 'fresh round 0 with budget',
        input: { currentRound: 0, currentSessionRound: 0, maxRounds: 50, rounds: [] },
        expected: 'Round 0 / 50',
      },
      {
        name: 'fresh round 0 without budget',
        input: { currentRound: 0, currentSessionRound: 0, rounds: [] },
        expected: 'Starting…',
      },
      {
        name: 'single-session run',
        input: { currentRound: 4, currentSessionRound: 4, maxRounds: 50, rounds: [] },
        expected: 'Round 4 / 50',
      },
      {
        name: 'resumed multi-session run under maxRounds',
        input: { currentRound: 34, currentSessionRound: 4, maxRounds: 50, rounds: [] },
        expected: 'Round 34 · session 4/50',
      },
      {
        name: 'resumed multi-session run exceeding maxRounds',
        input: { currentRound: 54, currentSessionRound: 4, maxRounds: 50, rounds: [] },
        expected: 'Round 54 · session 4/50',
      },
      {
        name: 'resumed session before first round completes',
        input: { currentRound: 30, currentSessionRound: 0, maxRounds: 50, rounds: [] },
        expected: 'Round 30 · session 0/50',
      },
      {
        name: 'resumed run without maxRounds',
        input: { currentRound: 34, currentSessionRound: 4, rounds: [] },
        expected: 'Round 34 · session 4',
      },
      {
        name: 'legacy snapshot with currentRound > maxRounds and no sessionRound',
        input: { currentRound: 54, maxRounds: 50, rounds: [] },
        expected: 'Round 54 (budget 50/session)',
      },
    ];

    for (const tc of cases) {
      expect(formatStage4RoundPillLabel(tc.input), `SSR helper: ${tc.name}`).toBe(tc.expected);
      expect(clientFormat(tc.input), `client script: ${tc.name}`).toBe(tc.expected);
    }

    // Verify rendered SSR HTML #stage4-round-pill for single-session, resumed, and >maxRounds
    const makeBaseS4 = (
      overrides: Partial<Stage4ProgressView>,
    ): Stage4ProgressView => ({
      status: 'resolving',
      currentRound: 4,
      currentSessionRound: 4,
      maxRounds: 50,
      totalCostUsd: 0,
      totalDurationMs: 0,
      elapsedMs: 0,
      latestGates: [],
      rounds: [],
      activeInvocations: [],
      openObligations: { total: 0, byUnit: [], byKind: {} },
      ...overrides,
    });

    for (const [overrides, expectedPill, forbidden] of [
      [{ currentRound: 4, currentSessionRound: 4, maxRounds: 50 }, 'Round 4 / 50', '· session'],
      [{ currentRound: 34, currentSessionRound: 4, maxRounds: 50 }, 'Round 34 · session 4/50', 'Round 34 / 50'],
      [{ currentRound: 54, currentSessionRound: 4, maxRounds: 50 }, 'Round 54 · session 4/50', 'Round 54 / 50'],
    ] as const) {
      const html = await renderMigrationVisualizerHtml({
        ...createWaitingSnapshot('pill-proj'),
        runId: 'run-pill',
        runStatus: 'running',
        currentStage: 4,
        stage4: makeBaseS4(overrides),
      });
      const markup = html.split('<script>')[0] ?? '';
      const pillMatch = markup.match(/<span class="pill pill-mono" id="stage4-round-pill">([^<]*)<\/span>/);
      expect(pillMatch?.[1]).toBe(expectedPill);
      expect(pillMatch?.[1]).not.toContain(forbidden);
      expect(markup).not.toContain('(session R');
    }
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

  it('formats top-bar Stage 4 stepper subtitle honestly in both SSR and client script across single-session, resumed, and >maxRounds states', async () => {
    const clientSource = renderVisualizerClientScript();
    const fnMatch = clientSource.match(/function formatStage4StepperRoundLabel\(s4\) \{[\s\S]*?\n    \}/);
    expect(fnMatch?.[0]).toBeTruthy();
    const clientFormat = new Script(`(${fnMatch![0]})`).runInNewContext({}) as (
      s4: Pick<Stage4ProgressView, 'currentRound' | 'maxRounds' | 'currentSessionRound' | 'rounds'>,
    ) => string;

    const cases: Array<{
      readonly name: string;
      readonly input: Pick<Stage4ProgressView, 'currentRound' | 'maxRounds' | 'currentSessionRound' | 'rounds'>;
      readonly expected: string;
    }> = [
      {
        name: 'fresh round 0',
        input: { currentRound: 0, currentSessionRound: 0, maxRounds: 50, rounds: [] },
        expected: 'init',
      },
      {
        name: 'single-session run',
        input: { currentRound: 4, currentSessionRound: 4, maxRounds: 50, rounds: [] },
        expected: 'R4/50',
      },
      {
        name: 'resumed multi-session run under maxRounds',
        input: { currentRound: 36, currentSessionRound: 6, maxRounds: 50, rounds: [] },
        expected: 'R36 · S6/50',
      },
      {
        name: 'resumed multi-session run exceeding maxRounds',
        input: { currentRound: 54, currentSessionRound: 4, maxRounds: 50, rounds: [] },
        expected: 'R54 · S4/50',
      },
      {
        name: 'resumed run without maxRounds',
        input: { currentRound: 36, currentSessionRound: 6, rounds: [] },
        expected: 'R36 · S6',
      },
      {
        name: 'legacy snapshot with currentRound > maxRounds and no sessionRound',
        input: { currentRound: 54, maxRounds: 50, rounds: [] },
        expected: 'R54',
      },
    ];

    for (const tc of cases) {
      expect(formatStage4StepperRoundLabel(tc.input), `SSR stepper helper: ${tc.name}`).toBe(tc.expected);
      expect(clientFormat(tc.input), `client stepper helper: ${tc.name}`).toBe(tc.expected);
    }

    const makeBaseS4 = (overrides: Partial<Stage4ProgressView>): Stage4ProgressView => ({
      status: 'resolving',
      currentRound: 4,
      currentSessionRound: 4,
      maxRounds: 50,
      totalCostUsd: 1.25,
      totalDurationMs: 60_000,
      elapsedMs: 60_000,
      activeElapsedMs: 60_000,
      latestGates: [],
      rounds: [],
      activeInvocations: [],
      openObligations: { total: 0, byUnit: [], byKind: {} },
      ...overrides,
    });

    for (const [overrides, expectedSubPrefix, forbidden] of [
      [{ currentRound: 4, currentSessionRound: 4, maxRounds: 50 }, 'R4/50 · ', '· S'],
      [{ currentRound: 36, currentSessionRound: 6, maxRounds: 50 }, 'R36 · S6/50 · ', 'R36/50'],
      [{ currentRound: 54, currentSessionRound: 4, maxRounds: 50 }, 'R54 · S4/50 · ', 'R54/50'],
      [{ currentRound: 54, currentSessionRound: undefined, maxRounds: 50 }, 'R54 · ', 'R54/50'],
    ] as const) {
      const html = await renderMigrationVisualizerHtml({
        ...createWaitingSnapshot('stepper-proj'),
        runId: 'run-stepper',
        runStatus: 'running',
        currentStage: 4,
        stage4: makeBaseS4(overrides),
      });
      const markup = html.split('<script>')[0] ?? '';
      const stepMatch = markup.match(/<button[^>]*data-stage="4"[^>]*>[\s\S]*?<span class="stage-meta-sub">([^<]*)<\/span>/);
      expect(stepMatch?.[1]).toBeTruthy();
      expect(stepMatch![1]!.startsWith(expectedSubPrefix)).toBe(true);
      expect(stepMatch![1]).not.toContain(forbidden);
    }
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
