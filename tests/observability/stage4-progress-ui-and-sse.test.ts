import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { MigrationVisualizerServer, ProgressReporter, createWaitingSnapshot, formatStage4RoundPillLabel, formatStage4StepperRoundLabel, loadConvergenceProgress, renderMigrationVisualizerHtml, type ProgressSnapshot, type Stage4ProgressView } from '../../src/observability/index.js';
import { renderVisualizerClientScript } from '../../src/observability/visualizer-ui/client.js';
import { formatStage4RoundPillLabel as clientFormatStage4RoundPillLabel, formatStage4StepperRoundLabel as clientFormatStage4StepperRoundLabel } from '../../visualizer/src/convergence.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger, RunLock } from '../../src/workspace/index.js';
import { createStage4ProgressHarness, httpGetText, recordVerificationPass, waitForSseSnapshot } from '../helpers/stage4-progress-harness.js';

const { activeServers, makeTempDir, cleanup } = createStage4ProgressHarness('stage4-progress-ui-and-sse');

afterEach(async () => {
  await cleanup();
});

describe('observability/stage4-progress: SSR HTML, XSS Escaping, SSE & Pill Formatting', () => {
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
    }

    // The same standalone viewer also reconciles ledger-only Stage 5 updates.
    const reporter = new ProgressReporter({
      projectName: 'standalone-s4-proj',
      runId: 'run-s4-sse',
      maxConvergenceRounds: 12,
    });
    reporter.setStage(5, 'Stage 5: Cross-Unit Parity Audit & Finalization');
    const nextSse = waitForSseSnapshot(
      `${addr.url}/api/events`,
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
      const pushed = await nextSse.promise;
      expect(pushed.stage5?.currentRound).toBe(3);
      expect(pushed.stage5?.status).toBe('resolving');
    } finally {
      nextSse.close();
      await lock.release();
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

  it('formats #stage4-round-pill honestly in both SSR and client script across single-session, resumed, and >maxRounds states', async () => {
    const clientSource = renderVisualizerClientScript();
    expect(() => new Script(clientSource)).not.toThrow();
    expect(clientSource).toContain('function formatStage4RoundPillLabel');
    const clientFormat = clientFormatStage4RoundPillLabel;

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

  it('formats top-bar Stage 4 stepper subtitle honestly in both SSR and client script across single-session, resumed, and >maxRounds states', async () => {
    const clientSource = renderVisualizerClientScript();
    expect(() => new Script(clientSource)).not.toThrow();
    expect(clientSource).toContain('function formatStage4StepperRoundLabel');
    const clientFormat = clientFormatStage4StepperRoundLabel;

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
});
