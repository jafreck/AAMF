import { randomUUID } from 'node:crypto';
import { get as httpGet, request as httpRequest } from 'node:http';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MigrationVisualizerServer,
  ProgressReporter,
  computeTaskGraphLayout,
  computeUnitGraphLayout,
  createWaitingSnapshot,
  escapeHtml,
  loadSnapshotFromPlanFile,
  loadSnapshotFromStateDir,
  normalizeSnapshotWithPlan,
  openVisualizerInBrowser,
  renderGraphSvg,
  renderMigrationVisualizerHtml,
  safeJsonForScript,
  type ProgressSnapshot,
} from '../../src/observability/index.js';
import type { FrozenPlan, UnitCertificate } from '../../src/spec/contracts.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger } from '../../src/workspace/index.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'observability-tests', 'visualizer');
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
    planHash: 'h'.repeat(64),
    units: [
      { id: 'core', name: 'Core Library', targetPath: 'crates/core', sourceFiles: ['core.c'], dependsOn: [] },
      { id: 'app', name: 'App Binary', targetPath: 'crates/app', sourceFiles: ['main.c'], dependsOn: ['core'] },
    ],
    tasks: [
      {
        id: 't1',
        unitId: 'core',
        name: 'Core Types',
        description: 'Migrate core types',
        sourceFiles: ['core.c'],
        symbolNames: ['core_t'],
        ownedPaths: ['crates/core/src/types.rs'],
        dependsOn: [],
        difficulty: 'low',
        estimatedLines: 100,
        acceptanceCriteria: [],
      },
      {
        id: 't2',
        unitId: 'app',
        name: 'CLI Main',
        description: 'Migrate main entrypoint',
        sourceFiles: ['main.c'],
        symbolNames: ['main'],
        ownedPaths: ['crates/app/src/main.rs'],
        dependsOn: ['t1'],
        difficulty: 'medium',
        estimatedLines: 220,
        acceptanceCriteria: [],
      },
    ],
    effectiveParallelWidth: 1.5,
    serializationRatio: 0.5,
    createdAt: '2026-12-12T10:00:00.000Z',
  };
}

function httpRequestText(
  url: string,
  method = 'GET',
): Promise<{ readonly status: number; readonly contentType: string; readonly body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(url, { method }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolvePromise({
          status: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? ''),
          body: Buffer.concat(chunks).toString('utf-8'),
        });
      });
    });
    req.on('error', rejectPromise);
    req.end();
  });
}

function openSseClient(url: string): {
  readonly waitForEvents: (count: number, timeoutMs?: number) => Promise<string[]>;
  readonly close: () => void;
} {
  const events: string[] = [];
  let buffer = '';
  const waiters: Array<{ count: number; resolve: (ev: string[]) => void }> = [];

  const req = httpGet(url, (res) => {
    res.setEncoding('utf-8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n\n');
      while (idx >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = frame
          .split('\n')
          .find((l) => l.startsWith('data: '));
        if (dataLine) {
          events.push(dataLine.slice('data: '.length));
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (events.length >= waiters[i]!.count) {
              const w = waiters.splice(i, 1)[0]!;
              w.resolve([...events]);
            }
          }
        }
        idx = buffer.indexOf('\n\n');
      }
    });
  });

  return {
    waitForEvents(count: number, timeoutMs = 5000): Promise<string[]> {
      if (events.length >= count) return Promise.resolve([...events]);
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          rejectPromise(new Error(`Timed out waiting for ${count} SSE event(s); received ${events.length}`));
        }, timeoutMs);
        waiters.push({
          count,
          resolve: (list) => {
            clearTimeout(timer);
            resolvePromise(list);
          },
        });
      });
    },
    close() {
      req.destroy();
    },
  };
}

describe('observability/visualizer (HTML/SVG + live HTTP/SSE server)', () => {
  it('escapes HTML and script JSON safely and renders legend, stages, and L->R SVG', () => {
    expect(escapeHtml(`<a href="x">&'test'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;test&#39;&lt;/a&gt;');
    expect(safeJsonForScript({ msg: '</script><img src=x>&\u2028\u2029' })).not.toContain('</script>');

    const reporter = new ProgressReporter({
      projectName: 'safe-<demo>',
      runId: 'run-xss-1',
      now: () => 1_700_000_000_000,
    });
    reporter.setStage(3, 'Stage 3: Unit-Scoped DAG Build & Certification');
    reporter.setPlanSummary(makePlan());
    reporter.onTaskStarted('t1', 'core');
    reporter.onTaskCompleted('t1', 'core');
    reporter.onUnitCertified('core', 'provisional');
    reporter.onTaskFailed('t2', 'app', '</script><script>alert(1)</script>');
    reporter.onSafePointRecorded('skeleton', 'stage');

    const snapshot = reporter.getSnapshot();
    const taskSvg = renderGraphSvg(computeTaskGraphLayout(snapshot), 'tasks');
    const unitSvg = renderGraphSvg(computeUnitGraphLayout(snapshot), 'units');
    expect(taskSvg).toContain('data-node-id="t1"');
    expect(taskSvg).toContain('data-state="integrated"');
    expect(taskSvg).toContain('data-state="failed"');
    expect(unitSvg).toContain('data-node-id="core"');
    expect(unitSvg).toContain('Provisional');

    const staticHtml = renderMigrationVisualizerHtml({ ...snapshot, wallTimeMs: 3_725_000, maxWorkers: 8, costUsd: 5.4299 });
    expect(staticHtml).toContain('STATIC SNAPSHOT');
    expect(staticHtml).toContain('1h 2m 5s');
    expect(staticHtml).toContain('0 / 8');
    expect(staticHtml).toContain('$5.42');
    expect(staticHtml).not.toContain('$5.4299');
    expect(staticHtml).toContain('State Legend');
    const scriptMatch = staticHtml.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Script(scriptMatch![1]!)).not.toThrow();
    expect(staticHtml).toContain('Flow: Left → Right');
    expect(staticHtml).toContain('safe-&lt;demo&gt;');
    expect(staticHtml).not.toContain('</script><script>alert(1)');

    const minsHtml = renderMigrationVisualizerHtml({ ...snapshot, wallTimeMs: 125_000 });
    expect(minsHtml).toContain('2m 5s');

    const waitingHtml = renderMigrationVisualizerHtml(createWaitingSnapshot('pending-proj'), {
      liveEndpoint: '/api/events',
      pollEndpoint: '/api/snapshot',
    });
    expect(waitingHtml).toContain('LIVE');
    expect(waitingHtml).toContain('Waiting for Migration Plan');
  });

  it('launches platform browser command cleanly and handles spawn errors', () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const fakeSpawn = ((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      return { unref: () => undefined } as never;
    }) as never;

    expect(openVisualizerInBrowser('http://127.0.0.1:4173', 'darwin', fakeSpawn)).toBe(true);
    expect(openVisualizerInBrowser('http://127.0.0.1:4173', 'win32', fakeSpawn)).toBe(true);
    expect(openVisualizerInBrowser('http://127.0.0.1:4173', 'linux', fakeSpawn)).toBe(true);
    expect(calls.map((c) => c.cmd)).toEqual(['open', 'cmd', 'xdg-open']);

    const throwingSpawn = (() => {
      throw new Error('spawn failed');
    }) as never;
    expect(openVisualizerInBrowser('http://127.0.0.1:4173', 'linux', throwingSpawn)).toBe(false);
  });

  it('loads snapshots from progress.json, enriches from frozen-plan.json, and falls back to RunLedger', async () => {
    const emptyDir = await makeTempDir('empty');
    expect(await loadSnapshotFromStateDir(emptyDir, 'empty-proj')).toBeUndefined();

    // Legacy progress.json without dependsOn/name enriched via frozen-plan.json
    const planDir = await makeTempDir('legacy-json');
    const plan = makePlan();
    await mkdir(join(planDir, 'plan'), { recursive: true });
    await writeJson(join(planDir, 'plan', 'frozen-plan.json'), plan);
    const legacySnap = {
      ...createWaitingSnapshot('legacy-proj'),
      unitsProvisional: undefined,
      units: [{ unitId: 'core', name: '', dependsOn: [], status: 'provisional', totalTasks: 1, completedTasks: 1 }],
      tasks: [{ taskId: 't2', unitId: 'app', name: '', dependsOn: [], status: 'pending' }],
    } as unknown as ProgressSnapshot;
    const normalized = normalizeSnapshotWithPlan(legacySnap, plan);
    expect(normalized.tasks[0]?.name).toBe('CLI Main');
    expect(normalized.tasks[0]?.dependsOn).toEqual(['t1']);
    expect(normalized.units[0]?.targetPath).toBe('crates/core');
    expect(normalized.unitsProvisional).toBe(1);

    // Fallback to SQLite RunLedger when progress.json does not exist yet
    const ledgerDir = await makeTempDir('ledger-fallback');
    await mkdir(join(ledgerDir, 'plan'), { recursive: true });
    await writeJson(join(ledgerDir, 'plan', 'frozen-plan.json'), plan);
    const ledger = new RunLedger(join(ledgerDir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-ledger-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      const cert: UnitCertificate = {
        unitId: 'core',
        generation: 0,
        planHash: plan.planHash,
        treeOid: 'b'.repeat(40),
        commitOid: 'a'.repeat(40),
        status: 'certified',
        unitVersion: 1,
        dependencyVersions: {},
        evidenceClass: 'unit-tests-only',
        prerequisiteContracts: {},
        checks: [],
        certifiedAt: '2026-12-12T10:02:00.000Z',
      };
      ledger.upsertUnit(0, {
        unitId: 'core',
        targetPath: 'crates/core',
        status: 'certified',
        certCommit: cert.commitOid,
        certTree: cert.treeOid,
        cert,
      });
      ledger.upsertTask(0, {
        taskId: 't1',
        unitId: 'core',
        ownedPaths: ['crates/core/src/types.rs'],
        dependsOn: [],
        status: 'integrated',
        integratedCommit: 'a'.repeat(40),
      });
      ledger.recordSafePoint(0, {
        name: 'skeleton',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-12T10:01:00.000Z',
      });
      ledger.upsertUnit(0, {
        unitId: 'app',
        targetPath: 'crates/app',
        status: 'in-progress',
      });
      ledger.upsertTask(0, {
        taskId: 't2',
        unitId: 'app',
        ownedPaths: ['crates/app/src/main.rs'],
        dependsOn: ['t1'],
        status: 'running',
      });
      ledger.recordInvocation({
        id: 'inv-vis-1',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 't1',
        unitId: 'core',
        model: 'claude-sonnet-4.5',
        attempt: 1,
        inputTokens: 2000,
        cachedTokens: 1000,
        outputTokens: 400,
        costUsd: 0.02,
        durationMs: 1500,
        transportRetries: 0,
        status: 'ok',
      });
    } finally {
      ledger.close();
    }

    const fromLedger = await loadSnapshotFromStateDir(ledgerDir, 'ledger-proj');
    expect(fromLedger).toBeDefined();
    expect(fromLedger!.runId).toBe('run-ledger-1');
    expect(fromLedger!.currentStage).toBe(3);
    expect(fromLedger!.tasksCompleted).toBe(1);
    expect(fromLedger!.tasksRunning).toBe(1);
    expect(fromLedger!.unitsCertified).toBe(1);
    expect(fromLedger!.cacheHitRate).toBe(0.5);
    expect(fromLedger!.tasks.find((t) => t.taskId === 't2')?.dependsOn).toEqual(['t1']);

    // Verify additional ledger statuses (provisional, failed, final safe point)
    const ledger2 = new RunLedger(join(ledgerDir, 'run.db'));
    try {
      ledger2.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'provisional' });
      ledger2.upsertUnit(0, { unitId: 'app', targetPath: 'crates/app', status: 'blocked' });
      ledger2.upsertTask(0, {
        taskId: 't2',
        unitId: 'app',
        ownedPaths: ['crates/app/src/main.rs'],
        dependsOn: ['t1'],
        status: 'failed',
      });
      ledger2.recordSafePoint(0, {
        name: 'final',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-12T10:05:00.000Z',
      });
    } finally {
      ledger2.close();
    }
    const finalLedgerSnap = await loadSnapshotFromStateDir(ledgerDir, 'ledger-proj');
    expect(finalLedgerSnap!.currentStage).toBe(4);
    expect(finalLedgerSnap!.unitsProvisional).toBe(1);
    expect(finalLedgerSnap!.tasksFailed).toBe(1);
    expect(finalLedgerSnap!.units.find((u) => u.unitId === 'app')?.status).toBe('failed');

    // When progress.json exists alongside run.db with empty safePoints, ledger enriches safePoints + provisional cert
    const provCert: UnitCertificate = {
      unitId: 'core',
      generation: 0,
      planHash: plan.planHash,
      treeOid: 'b'.repeat(40),
      commitOid: 'a'.repeat(40),
      status: 'provisional',
      unitVersion: 1,
      dependencyVersions: {},
      evidenceClass: 'unit-tests-only',
      prerequisiteContracts: {},
      checks: [],
      certifiedAt: '2026-12-12T10:05:00.000Z',
    };
    const ledger3 = new RunLedger(join(ledgerDir, 'run.db'));
    try {
      ledger3.upsertUnit(0, {
        unitId: 'core',
        targetPath: 'crates/core',
        status: 'provisional',
        certCommit: provCert.commitOid,
        certTree: provCert.treeOid,
        cert: provCert,
      });
    } finally {
      ledger3.close();
    }
    await writeJson(join(ledgerDir, 'progress.json'), {
      ...createWaitingSnapshot('ledger-proj'),
      units: [{ unitId: 'core', name: 'Core Library', dependsOn: [], status: 'certified', totalTasks: 1, completedTasks: 1 }],
      unitsTotal: 1,
      unitsCertified: 1,
    });
    const enriched = await loadSnapshotFromStateDir(ledgerDir, 'ledger-proj');
    expect(enriched!.safePoints.length).toBeGreaterThanOrEqual(2);
    expect(enriched!.unitsProvisional).toBe(1);
    expect(enriched!.unitsCertified).toBe(0);

    // Stage inference for Stage 0 (init), Stage 1 (plan), Stage 2 (skeleton)
    const earlyDir = await makeTempDir('ledger-early-stages');
    const earlyLedger = new RunLedger(join(earlyDir, 'run.db'));
    try {
      // Uninitialized DB returns undefined
      expect(await loadSnapshotFromStateDir(earlyDir, 'early')).toBeUndefined();

      earlyLedger.initRun({
        runId: 'run-early',
        planHash: 'p'.repeat(64),
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      expect((await loadSnapshotFromStateDir(earlyDir, 'early'))!.currentStage).toBe(0);

      earlyLedger.recordSafePoint(0, {
        name: 'plan',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-12T10:00:30.000Z',
      });
      expect((await loadSnapshotFromStateDir(earlyDir, 'early'))!.currentStage).toBe(1);

      earlyLedger.recordSafePoint(0, {
        name: 'skeleton',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-12T10:01:00.000Z',
      });
      expect((await loadSnapshotFromStateDir(earlyDir, 'early'))!.currentStage).toBe(2);
    } finally {
      earlyLedger.close();
    }
  });

  it('streams live SSE updates directly from ProgressReporter and handles HTTP routes cleanly', async () => {
    const reporter = new ProgressReporter({
      projectName: 'live-proj',
      runId: 'run-live-1',
    });
    reporter.setStage(2, 'Stage 2: Scaffold & Freeze DAG');
    reporter.setPlanSummary(makePlan());

    const server = new MigrationVisualizerServer({
      reporter,
      projectName: 'live-proj',
      maxWorkers: 6,
      port: 0,
      heartbeatIntervalMs: 40,
    });
    activeServers.push(server);
    const addr = await server.start();
    // start() is idempotent
    expect(await server.start()).toEqual(addr);
    expect(addr.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.getAddress()).toEqual(addr);
    expect(server.getCurrentSnapshot().projectName).toBe('live-proj');
    expect(server.getCurrentSnapshot().maxWorkers).toBe(6);

    // Duplicate broadcast is deduplicated
    server.broadcast(server.getCurrentSnapshot());

    const htmlRes = await httpRequestText(`${addr.url}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.contentType).toContain('text/html');
    expect(htmlRes.body).toContain('live-proj');
    expect(htmlRes.body).toContain('/api/events');

    const snapRes = await httpRequestText(`${addr.url}/api/snapshot`);
    expect(snapRes.status).toBe(200);
    const initialPayload = JSON.parse(snapRes.body) as {
      snapshot: ProgressSnapshot;
      taskLayout: { nodes: unknown[]; edges: unknown[] };
    };
    expect(initialPayload.taskLayout.nodes).toHaveLength(2);
    expect(initialPayload.taskLayout.edges).toHaveLength(1);

    const healthRes = await httpRequestText(`${addr.url}/health`);
    expect(healthRes.status).toBe(200);
    expect(JSON.parse(healthRes.body)).toMatchObject({ ok: true });

    const notFound = await httpRequestText(`${addr.url}/missing`);
    expect(notFound.status).toBe(404);
    const methodNotAllowed = await httpRequestText(`${addr.url}/`, 'POST');
    expect(methodNotAllowed.status).toBe(405);

    const sse = openSseClient(`${addr.url}/api/events`);
    try {
      const first = await sse.waitForEvents(1);
      expect(JSON.parse(first[0]!).snapshot.tasksCompleted).toBe(0);

      reporter.onTaskStarted('t1', 'core');
      reporter.onTaskCompleted('t1', 'core');
      reporter.onUnitCertified('core');

      const streamed = await sse.waitForEvents(4);
      const latest = JSON.parse(streamed[streamed.length - 1]!) as {
        snapshot: ProgressSnapshot;
        taskLayout: { stateCounts: { integrated: number; ready: number } };
      };
      expect(latest.snapshot.tasksCompleted).toBe(1);
      expect(latest.snapshot.unitsCertified).toBe(1);
      expect(latest.taskLayout.stateCounts.integrated).toBe(1);
      expect(latest.taskLayout.stateCounts.ready).toBe(1);

      // Allow at least one heartbeat tick to flush while client is connected
      await new Promise((r) => setTimeout(r, 60));
      // Close server while SSE client is still attached to verify clean disconnect
      await server.close();
      expect(server.getAddress()).toBeUndefined();
    } finally {
      sse.close();
    }
  });

  it('watches stateDir on disk and streams live updates as progress.json is written', async () => {
    const stateDir = await makeTempDir('watch-state');
    const server = new MigrationVisualizerServer({
      stateDir,
      projectName: 'watched-proj',
      port: 0,
      pollIntervalMs: 80,
      heartbeatIntervalMs: 60_000,
    });
    activeServers.push(server);
    const addr = await server.start();

    const sse = openSseClient(`${addr.url}/api/events`);
    try {
      const initial = await sse.waitForEvents(1);
      expect(JSON.parse(initial[0]!).snapshot.runId).toBe('waiting');

      const reporter = new ProgressReporter({
        projectName: 'watched-proj',
        runId: 'run-watched-1',
      });
      reporter.setStage(3, 'Stage 3: Unit-Scoped DAG Build & Certification');
      reporter.setPlanSummary(makePlan());
      reporter.onTaskStarted('t1', 'core');
      await reporter.writeSnapshot(stateDir);

      const updated = await sse.waitForEvents(2);
      const parsed = JSON.parse(updated[1]!) as { snapshot: ProgressSnapshot };
      expect(parsed.snapshot.runId).toBe('run-watched-1');
      expect(parsed.snapshot.tasksRunning).toBe(1);

      reporter.onTaskCompleted('t1', 'core');
      await reporter.writeSnapshot(stateDir);

      const completed = await sse.waitForEvents(3);
      const parsedDone = JSON.parse(completed[2]!) as { snapshot: ProgressSnapshot };
      expect(parsedDone.snapshot.tasksCompleted).toBe(1);

      // Node detail and activity log endpoints serve read-only JSON
      const detailRes = await httpRequestText(`${addr.url}/api/node/tasks/t1`);
      expect(detailRes.status).toBe(200);
      expect(JSON.parse(detailRes.body)).toMatchObject({ mode: 'tasks', nodeId: 't1' });

      const badEncoding = await httpRequestText(`${addr.url}/api/node/tasks/%E0%A4%A`);
      expect(badEncoding.status).toBe(400);

      const logsRes = await httpRequestText(`${addr.url}/api/logs`);
      expect(logsRes.status).toBe(200);
      expect(JSON.parse(logsRes.body)).toMatchObject({ logs: [] });
    } finally {
      sse.close();
    }
  });

  it('visualizes migration plans ahead of starting execution from frozen-plan.json and architecture-proposal.json', async () => {
    const dir = await makeTempDir('plan-preview');
    const planDir = join(dir, 'plan');
    await mkdir(planDir, { recursive: true });

    // 1. Proposal-only stateDir (before Stage 2 freezes tasks)
    const proposalPath = join(planDir, 'architecture-proposal.json');
    await writeJson(proposalPath, {
      units: [
        { id: 'core', name: 'Core', targetPath: 'crates/core', dependsOn: [] },
        { id: 'cli', name: 'CLI', targetPath: 'crates/cli', dependsOn: ['core'] },
      ],
    });
    const propSnap = await loadSnapshotFromStateDir(dir, 'pre-start-proj');
    expect(propSnap).toBeDefined();
    expect(propSnap!.unitsTotal).toBe(2);
    expect(propSnap!.tasksTotal).toBe(0);
    expect(propSnap!.stageLabel).toContain('Plan Preview');
    const propHtml = renderMigrationVisualizerHtml(propSnap!);
    expect(propHtml).toContain('data-node-id="core"');

    // 2. Frozen plan file directly (ahead of starting Stage 3)
    const frozenPath = join(planDir, 'frozen-plan.json');
    await writeJson(frozenPath, makePlan());
    const frozenSnap = await loadSnapshotFromPlanFile(frozenPath, 'pre-start-proj');
    expect(frozenSnap.tasksTotal).toBe(2);
    expect(frozenSnap.unitsTotal).toBe(2);
    expect(frozenSnap.runId).toBe('plan-preview');

    // 3. Server in explicit planPath preview mode
    const srv = new MigrationVisualizerServer({
      planPath: frozenPath,
      projectName: 'pre-start-proj',
      port: 0,
      heartbeatIntervalMs: 60_000,
    });
    activeServers.push(srv);
    const addr = await srv.start();
    const snapRes = await httpRequestText(`${addr.url}/api/snapshot`);
    expect(snapRes.status).toBe(200);
    const payload = JSON.parse(snapRes.body) as { taskLayout: { nodes: unknown[]; edges: unknown[] } };
    expect(payload.taskLayout.nodes).toHaveLength(2);
    expect(payload.taskLayout.edges).toHaveLength(1);
    const nodeRes = await httpRequestText(`${addr.url}/api/node/tasks/t1`);
    expect(nodeRes.status).toBe(200);
  });
});
