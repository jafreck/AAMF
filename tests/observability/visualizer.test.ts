import { randomUUID } from 'node:crypto';
import { get as httpGet, request as httpRequest } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Script } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCli } from '../../src/index.js';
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
import { parseMigrationSpec } from '../../src/spec/index.js';
import { writeJson } from '../../src/util/fs.js';
import { RunLedger, RunLock, UnsupportedLedgerSchemaError, inspectRunLock } from '../../src/workspace/index.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'observability-tests', 'visualizer');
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
  readonly waitForSnapshot: (
    predicate: (snap: ProgressSnapshot) => boolean,
    timeoutMs?: number,
  ) => Promise<ProgressSnapshot>;
  readonly close: () => void;
} {
  const events: string[] = [];
  let buffer = '';
  const waiters: Array<{ count: number; resolve: (ev: string[]) => void }> = [];
  const matchWaiters: Array<{
    predicate: (snap: ProgressSnapshot) => boolean;
    resolve: (snap: ProgressSnapshot) => void;
  }> = [];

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
          const raw = dataLine.slice('data: '.length);
          events.push(raw);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (events.length >= waiters[i]!.count) {
              const w = waiters.splice(i, 1)[0]!;
              w.resolve([...events]);
            }
          }
          try {
            const parsed = JSON.parse(raw) as { snapshot: ProgressSnapshot };
            for (let i = matchWaiters.length - 1; i >= 0; i -= 1) {
              if (matchWaiters[i]!.predicate(parsed.snapshot)) {
                const w = matchWaiters.splice(i, 1)[0]!;
                w.resolve(parsed.snapshot);
              }
            }
          } catch {
            // Ignore malformed JSON frames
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
    waitForSnapshot(
      predicate: (snap: ProgressSnapshot) => boolean,
      timeoutMs = 5000,
    ): Promise<ProgressSnapshot> {
      for (const raw of events) {
        try {
          const parsed = JSON.parse(raw) as { snapshot: ProgressSnapshot };
          if (predicate(parsed.snapshot)) return Promise.resolve(parsed.snapshot);
        } catch {
          // Ignore
        }
      }
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          const recent = events.slice(-4).map((raw) => {
            const { snapshot } = JSON.parse(raw) as { snapshot: ProgressSnapshot };
            return {
              runId: snapshot.runId, status: snapshot.runStatus, stage: snapshot.currentStage,
              agents: snapshot.activeAgents?.map((agent) => agent.id), ledger: snapshot.ledgerDegradation?.state,
              gates: snapshot.stage5?.latestGates.map((gate) => gate.gateName),
            };
          });
          rejectPromise(new Error(`Timed out waiting for matching SSE snapshot (received ${events.length} events; recent ${JSON.stringify(recent)})`));
        }, timeoutMs);
        matchWaiters.push({
          predicate,
          resolve: (snap) => {
            clearTimeout(timer);
            resolvePromise(snap);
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
  it('surfaces unreadable and unsupported ledgers to static and live CLI callers', async () => {
    const dir = await makeTempDir('cli-ledger');
    const dbPath = join(dir, 'run.db');
    const output = join(dir, 'dashboard.html');
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), makePlan());
    await writeFile(dbPath, 'not SQLite');
    const spec = parseMigrationSpec({
      projectName: 'degraded',
      source: { path: './src', language: 'c' },
      target: { outputPath: './out', language: 'rust' },
      pipeline: { stateDir: dir },
    });
    const stderr: string[] = [];
    const exits: number[] = [];
    const cli = createCli({
      loadSpec: async () => spec,
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
      exit: (code) => exits.push(code),
    });
    cli.exitOverride();
    await cli.parseAsync(['visualize', '-c', 'config.json', '--output', output], { from: 'user' });
    expect(stderr.join('\n')).toMatch(/Unable to read run ledger.*file is not a database/);
    expect(exits).toEqual([1]);
    await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
    await cli.parseAsync(['visualize', '-c', 'config.json', '--port', '0'], { from: 'user' });
    expect(stderr.at(-1)).toMatch(/Unable to read run ledger/);
    expect(exits).toEqual([1, 1]);

    await rm(dbPath);
    const ledger = new RunLedger(dbPath);
    ledger.close();
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA user_version = 2');
    db.close();
    await expect(loadSnapshotFromStateDir(dir)).rejects.toBeInstanceOf(UnsupportedLedgerSchemaError);
    await cli.parseAsync(['visualize', '-c', 'config.json', '--output', output], { from: 'user' });
    expect(stderr.at(-1)).toMatch(/Unsupported run ledger schema/);
    expect(exits).toEqual([1, 1, 1]);
  });

  it('shows live degradation in snapshots and SSE, fails ledger-backed HTTP requests explicitly, and recovers', async () => {
    const dir = await makeTempDir('live-ledger-degradation');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    ledger.initRun({ runId: 'healthy', planHash: 'h'.repeat(64), activeCommit: 'a'.repeat(40), status: 'running' });
    ledger.close();
    const server = new MigrationVisualizerServer({ stateDir: dir, projectName: 'healthy', port: 0, pollIntervalMs: 40 });
    activeServers.push(server);
    const addr = await server.start();
    const sse = openSseClient(`${addr.url}/api/events`);
    try {
      expect((await sse.waitForEvents(1)).length).toBe(1);
      expect((await httpRequestText(`${addr.url}/api/history`)).status).toBe(200);
      await rm(dbPath);
      await writeFile(dbPath, 'not SQLite');
      const degraded = await sse.waitForSnapshot((s) => s.ledgerDegradation?.state === 'unreadable');
      expect(degraded.runId).toBe('healthy');
      expect(degraded.ledgerDegradation?.message).toMatch(/Unable to read run ledger.*file is not a database/);
      const state = await httpRequestText(`${addr.url}/api/state`);
      expect(state.status).toBe(200);
      expect(JSON.parse(state.body)).toMatchObject({ snapshot: { ledgerDegradation: { state: 'unreadable' } } });
      expect((await httpRequestText(addr.url)).body).toContain('Run ledger unreadable');
      for (const path of ['/api/timeline', '/api/history', '/api/inspect/task/t1', '/api/node/tasks/t1']) {
        const response = await httpRequestText(`${addr.url}${path}`);
        expect(response.status).toBe(503);
        expect(JSON.parse(response.body)).toEqual({
          error: expect.stringContaining('Unable to read run ledger'),
          ledgerState: 'unreadable',
        });
      }
      expect((await httpRequestText(`${addr.url}/api/logs`)).status).toBe(200);

      await rm(dbPath);
      await writeFile(dbPath, '');
      const uninitialized = await sse.waitForSnapshot((s) => s.ledgerDegradation?.state === 'uninitialized');
      expect(uninitialized.runId).toBe('waiting');
      expect((await httpRequestText(`${addr.url}/api/history`)).status).toBe(200);
      expect((await httpRequestText(`${addr.url}/api/node/tasks/t1`)).status).toBe(200);

      await rm(dbPath);
      const recovered = new RunLedger(dbPath);
      recovered.initRun({ runId: 'recovered', planHash: 'h'.repeat(64), activeCommit: 'a'.repeat(40), status: 'running' });
      recovered.close();
      const healthy = await sse.waitForSnapshot((s) => s.runId === 'recovered');
      expect(healthy.ledgerDegradation).toBeUndefined();
      expect((await httpRequestText(`${addr.url}/api/history`)).status).toBe(200);
    } finally {
      sse.close();
    }
  });

  it('retries transient ledger reads for a stopped run without a file change', async () => {
    const dir = await makeTempDir('live-transient-ledger-lock');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    ledger.initRun({ runId: 'stopped', planHash: 'h'.repeat(64), activeCommit: 'a'.repeat(40), status: 'complete' });
    ledger.close();
    const server = new MigrationVisualizerServer({ stateDir: dir, port: 0, pollIntervalMs: 40, clockResyncIntervalMs: 100 });
    activeServers.push(server);
    const addr = await server.start();
    const read = vi.spyOn(RunLedger.prototype, 'getRunMeta').mockImplementation(() => {
      throw new Error('database is locked');
    });
    try {
      expect((await httpRequestText(`${addr.url}/api/history`)).status).toBe(503);
      await mkdir(join(dir, 'plan'));
      await vi.waitFor(async () => {
        const state = await httpRequestText(`${addr.url}/api/state`);
        expect(JSON.parse(state.body)).toMatchObject({ snapshot: { ledgerDegradation: { state: 'unreadable' } } });
      }, { timeout: 2_000 });
    } finally {
      read.mockRestore();
    }
    expect((await httpRequestText(`${addr.url}/api/history`)).status).toBe(200);
    await vi.waitFor(async () => {
      const state = await httpRequestText(`${addr.url}/api/state`);
      expect(JSON.parse(state.body)).toMatchObject({ snapshot: { runStatus: 'stopped' } });
      expect(state.body).not.toContain('ledgerDegradation');
    }, { timeout: 2_000 });
  });

  it('reports unsupported detail requests live and clears degradation when an absent ledger is restored', async () => {
    const dir = await makeTempDir('live-unsupported');
    const dbPath = join(dir, 'run.db');
    const ledger = new RunLedger(dbPath);
    ledger.initRun({ runId: 'healthy', planHash: 'h'.repeat(64), activeCommit: 'a'.repeat(40) });
    ledger.close();
    const server = new MigrationVisualizerServer({ stateDir: dir, port: 0, pollIntervalMs: 40 });
    activeServers.push(server);
    const addr = await server.start();
    const sse = openSseClient(`${addr.url}/api/events`);
    try {
      await sse.waitForEvents(1);
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA user_version = 2');
      db.close();
      await sse.waitForSnapshot((s) => s.ledgerDegradation?.state === 'unsupported');
      for (const path of ['/api/timeline', '/api/history', '/api/inspect/stage/3', '/api/inspect/safe-point/init', '/api/node/units/u']) {
        const response = await httpRequestText(`${addr.url}${path}`);
        expect(response.status).toBe(503);
        expect(JSON.parse(response.body)).toEqual({ error: expect.stringContaining('Unsupported run ledger schema'), ledgerState: 'unsupported' });
      }
      await rm(dbPath);
      await sse.waitForSnapshot((s) => s.runId === 'waiting' && s.ledgerDegradation === undefined);
      expect((await httpRequestText(`${addr.url}/api/history`)).status).toBe(200);
      expect((await httpRequestText(`${addr.url}/api/inspect/stage/3`)).status).toBe(200);
    } finally {
      sse.close();
    }
  });

  it('serves narrow inspection without reading the full ledger dataset', async () => {
    const dir = await makeTempDir('visualizer-narrow-inspection');
    const planPath = join(dir, 'frozen-plan.json');
    await writeJson(planPath, makePlan());
    const ledger = new RunLedger(join(dir, 'run.db'));
    ledger.initRun({ runId: 'narrow', planHash: 'h'.repeat(64), activeCommit: 'a'.repeat(40) });
    ledger.close();
    const server = new MigrationVisualizerServer({ stateDir: dir, planPath, port: 0 });
    activeServers.push(server);
    const addr = await server.start();
    const broadRead = vi.spyOn(RunLedger.prototype, 'getCumulativeMergeMetrics');
    try {
      for (const [path, expected] of [
        ['/api/node/tasks/t1', { mode: 'tasks', nodeId: 't1' }],
        ['/api/inspect/task/t1', { kind: 'task', id: 't1' }],
      ] as const) {
        const response = await httpRequestText(`${addr.url}${path}`);
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toMatchObject(expected);
      }
      expect(broadRead).not.toHaveBeenCalled();
    } finally {
      broadRead.mockRestore();
    }
  });

  it('marks an uninitialized ledger in the visualizer without treating it as a ready run', async () => {
    const dir = await makeTempDir('visualizer-uninitialized');
    await writeFile(join(dir, 'run.db'), '');
    const server = new MigrationVisualizerServer({ stateDir: dir, projectName: 'empty', port: 0 });
    activeServers.push(server);
    const addr = await server.start();
    expect(server.getCurrentSnapshot().ledgerDegradation).toEqual({
      state: 'uninitialized', message: expect.stringContaining('not initialized'),
    });
    const html = (await httpRequestText(addr.url)).body;
    expect(html).toContain('Run ledger uninitialized');
    expect(html).not.toContain('ledger-degradation-banner hidden');
    const state = JSON.parse((await httpRequestText(`${addr.url}/api/state`)).body) as { snapshot: ProgressSnapshot };
    expect(state.snapshot.ledgerDegradation?.state).toBe('uninitialized');
  });

  it('escapes HTML and script JSON safely and renders legend, stages, and L->R SVG', async () => {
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
    const taskSvg = renderGraphSvg(await computeTaskGraphLayout(snapshot), 'tasks');
    const unitSvg = renderGraphSvg(await computeUnitGraphLayout(snapshot), 'units');
    expect(taskSvg).toContain('data-node-id="t1"');
    expect(taskSvg).toContain('data-group-unit="core"');
    expect(taskSvg).toContain('data-state="integrated"');
    expect(taskSvg).toContain('data-state="failed"');
    expect(unitSvg).toContain('data-node-id="core"');
    expect(unitSvg).toContain('Provisional');

    // Render wide-unit SVG with spine and integration lifecycle nodes
    const wideSvg = renderGraphSvg(
      await computeTaskGraphLayout({
        ...snapshot,
        units: [{ unitId: 'wide', name: 'Wide', dependsOn: [], status: 'in-progress', totalTasks: 3, completedTasks: 0 }],
        tasks: [
          { taskId: 'w1', unitId: 'wide', name: 'W1', dependsOn: [], estimatedLines: 4000, status: 'pending' },
          { taskId: 'w2', unitId: 'wide', name: 'W2', dependsOn: [], estimatedLines: 4000, status: 'pending' },
          { taskId: 'w3', unitId: 'wide', name: 'W3', dependsOn: [], estimatedLines: 4000, status: 'pending' },
        ],
      }),
      'tasks',
    );
    expect(wideSvg).toContain('data-node-id="spine:wide"');
    expect(wideSvg).toContain('data-node-id="integrate:wide"');
    expect(wideSvg).toContain('SPINE');
    expect(wideSvg).toContain('INTEGRATE');

    const staticHtml = await renderMigrationVisualizerHtml({ ...snapshot, wallTimeMs: 3_725_000, maxWorkers: 8, costUsd: 5.4299 });
    expect(staticHtml).toContain('STATIC SNAPSHOT');
    expect(staticHtml).toContain('1h 2m 5s');
    expect(staticHtml).toContain('0 / 8');
    expect(staticHtml).toContain('$5.42');
    expect(staticHtml).not.toContain('$5.4299');
    expect(staticHtml).toContain('State Legend');
    const scriptMatch = staticHtml.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Script(scriptMatch![1]!)).not.toThrow();
    expect(staticHtml).not.toContain('Flow: Left → Right');
    expect(staticHtml).not.toContain('safepoints-bar');
    expect(staticHtml).not.toContain('toggle-transitive');
    expect(staticHtml).toContain('collapsible-section');
    expect(staticHtml).toContain('overscroll-behavior: contain');
    expect(staticHtml).toContain('inspector-resizer');
    expect(staticHtml).toContain('safe-&lt;demo&gt;');
    expect(staticHtml).not.toContain('</script><script>alert(1)');

    const minsHtml = await renderMigrationVisualizerHtml({ ...snapshot, wallTimeMs: 125_000 });
    expect(minsHtml).toContain('2m 5s');

    const waitingHtml = await renderMigrationVisualizerHtml(createWaitingSnapshot('pending-proj'), {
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
      invocations: 3,
      usageCoverage: undefined,
      cacheWriteTokens: undefined,
      unitsProvisional: undefined,
      units: [{ unitId: 'core', name: '', dependsOn: [], status: 'provisional', totalTasks: 1, completedTasks: 1 }],
      tasks: [{ taskId: 't2', unitId: 'app', name: '', dependsOn: [], status: 'pending' }],
    } as unknown as ProgressSnapshot;
    const normalized = normalizeSnapshotWithPlan(legacySnap, plan);
    expect(normalized.tasks[0]?.name).toBe('CLI Main');
    expect(normalized.tasks[0]?.dependsOn).toEqual(['t1']);
    expect(normalized.units[0]?.targetPath).toBe('crates/core');
    expect(normalized.unitsProvisional).toBe(1);
    expect(normalized.usageCoverage).toEqual({ complete: 0, partial: 0, unavailable: 0, unknown: 3 });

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
        cacheWriteTokens: 300,
        usageStatus: 'partial',
        outputTokens: 400,
        costUsd: 0.02,
        durationMs: 1500,
        transportRetries: 0,
        status: 'ok',
      });
    } finally {
      ledger.close();
    }

    // Hold an active run.lock to simulate a live migration process
    const activeLock = new RunLock({
      lockPath: join(ledgerDir, 'run.lock'),
      projectName: 'ledger-proj',
      runId: 'run-ledger-1',
    });
    await activeLock.acquire();
    try {
      const fromLedger = await loadSnapshotFromStateDir(ledgerDir, 'ledger-proj');
      expect(fromLedger).toBeDefined();
      expect(fromLedger!.runId).toBe('run-ledger-1');
      expect(fromLedger!.runStatus).toBe('running');
      expect(fromLedger!.runPid).toBe(process.pid);
      expect(fromLedger!.currentStage).toBe(3);
      expect(fromLedger!.tasksCompleted).toBe(1);
      expect(fromLedger!.tasksRunning).toBe(1);
      expect(fromLedger!.unitsCertified).toBe(1);
      expect(fromLedger!.cacheHitRate).toBe(0.5);
      expect(fromLedger!.cacheWriteTokens).toBe(300);
      expect(fromLedger!.usageCoverage.partial).toBe(1);
      expect(fromLedger!.tasks.find((t) => t.taskId === 't2')?.dependsOn).toEqual(['t1']);

      const standalone = new MigrationVisualizerServer({ stateDir: ledgerDir, port: 0 });
      activeServers.push(standalone);
      await standalone.start();
      expect(standalone.getCurrentSnapshot()).toMatchObject({
        invocations: 1, costUsd: 0.02, cacheWriteTokens: 300, usageCoverage: { partial: 1 },
      });
    } finally {
      await activeLock.release();
    }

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
    expect(finalLedgerSnap!.currentStage).toBe(5);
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

  it('streams live SSE updates from disk and handles HTTP routes cleanly', async () => {
    const stateDir = await makeTempDir('live-http');
    const reporter = new ProgressReporter({
      projectName: 'live-proj',
      runId: 'run-live-1',
    });
    const lock = new RunLock({
      lockPath: join(stateDir, 'run.lock'),
      projectName: 'live-proj',
      runId: 'run-live-1',
    });
    await lock.acquire();
    reporter.setStage(2, 'Stage 2: Scaffold & Freeze DAG');
    reporter.setPlanSummary(makePlan());
    await reporter.writeSnapshot(stateDir);

    const server = new MigrationVisualizerServer({
      stateDir,
      projectName: 'live-proj',
      maxWorkers: 6,
      port: 0,
      pollIntervalMs: 40,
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
      await reporter.writeSnapshot(stateDir);
      await sse.waitForSnapshot((s) => s.tasksRunning === 1);
      reporter.onTaskCompleted('t1', 'core');
      await reporter.writeSnapshot(stateDir);
      await sse.waitForSnapshot((s) => s.tasksCompleted === 1);
      reporter.onUnitCertified('core');
      await reporter.writeSnapshot(stateDir);

      await sse.waitForSnapshot((s) => s.unitsCertified === 1);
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
      await lock.release();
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
    const watchLock = new RunLock({
      lockPath: join(stateDir, 'run.lock'),
      projectName: 'watched-proj',
      runId: 'run-watched-1',
    });
    try {
      const initial = await sse.waitForEvents(1);
      expect(JSON.parse(initial[0]!).snapshot.runId).toBe('waiting');
      expect(JSON.parse(initial[0]!).snapshot.runStatus).toBe('waiting');

      await watchLock.acquire();
      const reporter = new ProgressReporter({
        projectName: 'watched-proj',
        runId: 'run-watched-1',
      });
      reporter.setStage(3, 'Stage 3: Unit-Scoped DAG Build & Certification');
      reporter.setPlanSummary(makePlan());
      reporter.onTaskStarted('t1', 'core');
      await reporter.writeSnapshot(stateDir);

      const runningSnap = await sse.waitForSnapshot(
        (s) => s.runId === 'run-watched-1' && s.tasksRunning === 1,
      );
      expect(runningSnap.runStatus).toBe('running');
      expect(runningSnap.runPid).toBe(process.pid);

      reporter.onTaskCompleted('t1', 'core');
      await reporter.writeSnapshot(stateDir);

      const doneSnap = await sse.waitForSnapshot((s) => s.tasksCompleted === 1);
      expect(doneSnap.tasksCompleted).toBe(1);

      // Releasing run.lock immediately broadcasts exited status with activeWorkers=0
      await watchLock.release();
      const exitedSnap = await sse.waitForSnapshot((s) => s.runStatus === 'stopped');
      expect(exitedSnap.activeWorkers).toBe(0);
      expect(exitedSnap.runPid).toBeUndefined();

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
      await watchLock.release().catch(() => undefined);
      sse.close();
    }
  });

  it('keeps a single viewer live from an absent state directory through Stage 5 agents, ledger updates, and final exit', async () => {
    const parent = await makeTempDir('standalone-stage5');
    const stateDir = join(parent, 'state');
    const server = new MigrationVisualizerServer({
      stateDir,
      projectName: 'standalone-stage5',
      maxWorkers: 8,
      maxConvergenceRounds: 6,
      port: 0,
      pollIntervalMs: 40,
      heartbeatIntervalMs: 60_000,
    });
    activeServers.push(server);
    const addr = await server.start();
    const sse = openSseClient(`${addr.url}/api/events`);
    const lock = new RunLock({
      lockPath: join(stateDir, 'run.lock'),
      projectName: 'standalone-stage5',
      runId: 'run-standalone-5',
    });
    const dbPath = join(stateDir, 'run.db');
    const agentsDir = join(stateDir, 'logs', 'agents');
    const metaPath = join(agentsDir, 'audit-5.meta.json');
    const meta = {
      id: 'audit-5', stage: 5, role: 'auditor', model: 'audit-model', attempt: 1,
      status: 'running', pid: process.pid, startedAt: new Date().toISOString(),
    };
    try {
      expect((await sse.waitForEvents(1)).length).toBe(1);
      expect(server.getCurrentSnapshot()).toMatchObject({ runId: 'waiting', maxWorkers: 8 });

      await mkdir(stateDir, { recursive: true });
      await lock.acquire();
      await sse.waitForSnapshot((s) => s.runStatus === 'running');
      const ledger = new RunLedger(dbPath);
      try {
        ledger.initRun({
          runId: 'run-standalone-5', planHash: 's'.repeat(64), activeCommit: 'a'.repeat(40),
          status: 'running', generation: 0,
        });
        ledger.recordSafePoint(0, {
          name: 'oracle', kind: 'stage', generation: 0, commitOid: 'a'.repeat(40),
          treeOid: 'b'.repeat(40), unitCerts: [], createdAt: new Date().toISOString(),
        });
      } finally {
        ledger.close();
      }
      const reporter = new ProgressReporter({ projectName: 'standalone-stage5', runId: 'run-standalone-5' });
      reporter.setStage(4, 'Stage 4');
      await reporter.writeJsonSnapshot(stateDir);
      await sse.waitForSnapshot((s) => s.runId === 'run-standalone-5' && s.currentStage === 4);

      reporter.setStage(5, 'Stage 5');
      await reporter.writeJsonSnapshot(stateDir);
      const stage5 = await sse.waitForSnapshot((s) => s.currentStage === 5 && s.stage5 !== undefined);
      expect(stage5.stage5).toMatchObject({ currentRound: 0, maxRounds: 6 });

      await mkdir(agentsDir, { recursive: true });
      await writeJson(metaPath, meta);
      const active = await sse.waitForSnapshot((s) => s.activeAgents?.some((a) => a.id === 'audit-5') === true);
      expect(active.activeAgents).toEqual([expect.objectContaining({
        id: 'audit-5', stage: 5, role: 'auditor', model: 'audit-model',
      })]);
      expect(active.activeWorkers).toBe(1);

      const completionSse = openSseClient(`${addr.url}/api/events`);
      try {
        await completionSse.waitForSnapshot((s) => s.activeAgents?.some((a) => a.id === 'audit-5') === true);
        await writeJson(metaPath, { ...meta, status: 'ok', completedAt: new Date().toISOString() });
        const inactive = await completionSse.waitForSnapshot((s) => s.activeAgents?.length === 0 && s.currentStage === 5);
        expect(inactive.activeWorkers).toBe(0);
      } finally {
        completionSse.close();
      }

      const writer = new RunLedger(dbPath);
      try {
        writer.recordGateResult(0, {
          id: 'stage5:verified:build', scopeKind: 'stage', scopeId: 'verified',
          gateName: 'verified-build', treeOid: 'b'.repeat(40), passed: true, findings: [], durationMs: 15,
        });
      } finally {
        writer.close();
      }
      const gate = await sse.waitForSnapshot((s) => s.stage5?.latestGates.some((g) => g.gateName === 'verified-build') === true);
      expect(gate.stage5?.currentRound).toBe(1);

      const finalWriter = new RunLedger(dbPath);
      try {
        finalWriter.recordSafePoint(0, {
          name: 'final', kind: 'stage', generation: 0, commitOid: 'a'.repeat(40),
          treeOid: 'b'.repeat(40), unitCerts: [], createdAt: new Date().toISOString(),
        });
        finalWriter.updateRunStatus(0, 'completed');
      } finally {
        finalWriter.close();
      }
      reporter.setRunStatus('completed');
      await reporter.writeJsonSnapshot(stateDir);
      await lock.release();

      const final = await sse.waitForSnapshot((s) => s.runStatus === 'completed');
      expect(final.activeWorkers).toBe(0);
      expect(final.stage5?.status).toBe('passed');
      expect(final.safePoints.some((sp) => sp.name === 'final')).toBe(true);
      const historical = JSON.parse((await httpRequestText(`${addr.url}/api/state`)).body) as { snapshot: ProgressSnapshot };
      expect(historical.snapshot.runStatus).toBe('completed');
    } finally {
      sse.close();
      await lock.release().catch(() => undefined);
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
    const propHtml = await renderMigrationVisualizerHtml(propSnap!);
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

  it('reconciles exited, failed, crashed, completed, and resumed run liveness accurately', async () => {
    const dir = await makeTempDir('liveness');
    const plan = makePlan();
    await mkdir(join(dir, 'plan'), { recursive: true });
    await writeJson(join(dir, 'plan', 'frozen-plan.json'), plan);

    // 1. inspectRunLock covers missing, corrupt, stale, active, and remote-host locks
    const lockPath = join(dir, 'run.lock');
    expect(await inspectRunLock(lockPath)).toEqual({ state: 'missing' });

    await writeFile(lockPath, '{not-json', 'utf-8');
    expect(await inspectRunLock(lockPath)).toEqual({ state: 'corrupt' });

    await writeJson(lockPath, {
      version: 1,
      projectName: 'liveness-proj',
      runId: 'run-live-check',
      pid: 999999,
      hostname: 'test-host',
      acquiredAt: '2026-12-13T00:00:00.000Z',
    });
    expect(
      await inspectRunLock(lockPath, { hostname: 'test-host', isPidAlive: () => false }),
    ).toMatchObject({ state: 'stale' });
    expect(
      await inspectRunLock(lockPath, { hostname: 'test-host', isPidAlive: () => true }),
    ).toMatchObject({ state: 'active' });
    expect(
      await inspectRunLock(lockPath, { hostname: 'other-host', isPidAlive: () => false }),
    ).toMatchObject({ state: 'active' });
    await rm(lockPath, { force: true });

    // 2. Exited with deterministic failure while progress.json is stale (exact sqlite-to-rust case)
    const ledger = new RunLedger(join(dir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-exited-fail',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'certified' });
      ledger.upsertUnit(0, { unitId: 'app', targetPath: 'crates/app', status: 'blocked' });
      ledger.upsertTask(0, {
        taskId: 't1',
        unitId: 'core',
        ownedPaths: ['crates/core/src/types.rs'],
        dependsOn: [],
        status: 'integrated',
        integratedCommit: 'a'.repeat(40),
      });
      ledger.recordInvocation({
        id: 'inv-fail-1',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 't2',
        unitId: 'app',
        model: 'gpt-6.2-sol',
        attempt: 1,
        inputTokens: 4000,
        cachedTokens: 3000,
        outputTokens: 500,
        costUsd: 1.25,
        durationMs: 2000,
        transportRetries: 0,
        status: 'ok',
      });
      ledger.saveFlowSnapshot(0, 'aamf-migration', {
        flowId: 'aamf-migration',
        status: 'failed',
        error: 'Unit "app" blocked on deterministic gate failure: unit-lint:app',
        startedAt: '2026-12-13T00:00:00.000Z',
        updatedAt: '2026-12-13T01:09:09.000Z',
        completedExecutionIds: [],
        outputs: {},
        executionOutputs: {},
      });
    } finally {
      ledger.close();
    }

    // Stale progress.json written before unit-lint failed: still says in-progress, activeWorkers=1, t2=running
    await writeJson(join(dir, 'progress.json'), {
      ...createWaitingSnapshot('liveness-proj', () => Date.parse('2026-12-13T00:21:00.000Z')),
      runId: 'run-exited-fail',
      runStatus: 'running',
      currentStage: 3,
      stageLabel: 'Stage 3: Unit-Scoped DAG Build & Certification',
      activeWorkers: 1,
      tasksTotal: 2,
      tasksCompleted: 1,
      tasksFailed: 0,
      tasksRunning: 1,
      unitsTotal: 2,
      unitsCertified: 1,
      unitsProvisional: 0,
      // Stale projections cannot override the matching ledger, even when larger.
      invocations: 2,
      costUsd: 5,
      units: [
        { unitId: 'core', name: 'Core Library', dependsOn: [], status: 'certified', totalTasks: 1, completedTasks: 1 },
        { unitId: 'app', name: 'App Binary', dependsOn: ['core'], status: 'in-progress', totalTasks: 1, completedTasks: 0 },
      ],
      tasks: [
        { taskId: 't1', unitId: 'core', name: 'Core Types', dependsOn: [], status: 'integrated' },
        { taskId: 't2', unitId: 'app', name: 'CLI Main', dependsOn: ['t1'], status: 'running' },
      ],
    });

    const failedSnap = await loadSnapshotFromStateDir(dir, 'liveness-proj');
    expect(failedSnap).toBeDefined();
    expect(failedSnap!.runStatus).toBe('failed');
    expect(failedSnap!.runStatusReason).toContain('Unit "app" blocked on deterministic gate failure');
    expect(failedSnap!.activeWorkers).toBe(0);
    expect(failedSnap!.tasksRunning).toBe(0);
    expect(failedSnap!.tasks.find((t) => t.taskId === 't2')?.status).toBe('pending');
    expect(failedSnap!.units.find((u) => u.unitId === 'app')?.status).toBe('failed');
    expect(failedSnap!.invocations).toBe(1);
    expect(failedSnap!.costUsd).toBe(1.25);

    // HTML renders prominent EXITED · FAILED pill, banner, [FAILED] title, stage-failed, and no pulsing nodes
    const failedHtml = await renderMigrationVisualizerHtml(failedSnap!, {
      liveEndpoint: '/api/events',
      pollEndpoint: '/api/snapshot',
    });
    expect(failedHtml).toContain('[FAILED] AAMF Migration Visualizer — liveness-proj');
    expect(failedHtml).toContain('EXITED · FAILED');
    expect(failedHtml).toContain('run-banner-failed');
    expect(failedHtml).toContain('Unit &quot;app&quot; blocked on deterministic gate failure');
    expect(failedHtml).toContain('stage-failed');
    expect(failedHtml).not.toContain('class="dag-node dag-node-running"');
    expect(renderGraphSvg(await computeTaskGraphLayout(failedSnap!), 'tasks', false)).not.toContain('dag-node-running');
    const failedScript = failedHtml.match(/<script>([\s\S]*?)<\/script>/);
    expect(() => new Script(failedScript![1]!)).not.toThrow();

    // 3. Active run.lock overrides stale failed/completed flow_snapshots (exact resumed run / coreclr case)
    //    AND stale pre-lock progress.json 'running' tasks are NOT trusted until refreshed post-lock.
    const liveLock = new RunLock({
      lockPath,
      projectName: 'liveness-proj',
      runId: 'run-exited-fail',
    });
    await liveLock.acquire();
    try {
      const resumedSnap = await loadSnapshotFromStateDir(dir, 'liveness-proj');
      expect(resumedSnap!.runStatus).toBe('running');
      expect(resumedSnap!.runPid).toBe(process.pid);
      expect(resumedSnap!.runStatusReason).toBeUndefined();
      // Pre-lock progress.json had stale t2='running' from 2026-12-13; projector must not trust it
      expect(resumedSnap!.activeWorkers).toBe(0);
      expect(resumedSnap!.tasksRunning).toBe(0);

      // Once a post-lock progress.json is written, running tasks & activeWorkers reflect live state
      await writeJson(join(dir, 'progress.json'), {
        ...createWaitingSnapshot('liveness-proj'),
        runId: 'run-exited-fail',
        runStatus: 'running',
        currentStage: 3,
        activeWorkers: 1,
        tasksTotal: 2,
        tasksCompleted: 1,
        tasksRunning: 1,
        units: [
          { unitId: 'core', name: 'Core Library', dependsOn: [], status: 'certified', totalTasks: 1, completedTasks: 1 },
          { unitId: 'app', name: 'App Binary', dependsOn: ['core'], status: 'in-progress', totalTasks: 1, completedTasks: 0 },
        ],
        tasks: [
          { taskId: 't1', unitId: 'core', name: 'Core Types', dependsOn: [], status: 'integrated' },
          { taskId: 't2', unitId: 'app', name: 'CLI Main', dependsOn: ['t1'], status: 'running' },
        ],
      });
      const freshResumedSnap = await loadSnapshotFromStateDir(dir, 'liveness-proj');
      expect(freshResumedSnap!.activeWorkers).toBe(1);
      expect(freshResumedSnap!.tasksRunning).toBe(1);
    } finally {
      await liveLock.release();
    }

    // 4. Stale run.lock (SIGKILL crash) overrides an older completed flow_snapshot from --until
    const crashDir = await makeTempDir('liveness-crash');
    const crashLedger = new RunLedger(join(crashDir, 'run.db'));
    try {
      crashLedger.initRun({
        runId: 'run-crash-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      crashLedger.saveFlowSnapshot(0, 'aamf-migration', {
        flowId: 'aamf-migration',
        status: 'completed',
        updatedAt: '2026-12-13T09:00:00.000Z',
        completedExecutionIds: [],
        outputs: {},
        executionOutputs: {},
      });
    } finally {
      crashLedger.close();
    }
    await writeJson(join(crashDir, 'progress.json'), {
      ...createWaitingSnapshot('crash-proj', () => Date.parse('2026-12-13T18:00:00.000Z')),
      runId: 'run-crash-1',
      runStatus: 'running',
      currentStage: 3,
      activeWorkers: 4,
      tasksRunning: 2,
      tasks: [
        { taskId: 't1', unitId: 'core', name: 'Core Types', dependsOn: [], status: 'running' },
      ],
    });
    await writeJson(join(crashDir, 'run.lock'), {
      version: 1,
      projectName: 'crash-proj',
      runId: 'run-crash-1',
      pid: 424242,
      hostname: 'crash-host',
      acquiredAt: '2026-12-13T17:00:00.000Z',
    });

    const crashedSnap = await loadSnapshotFromStateDir(crashDir, 'crash-proj', {
      hostname: 'crash-host',
      isPidAlive: () => false,
    });
    expect(crashedSnap!.runStatus).toBe('stopped');
    expect(crashedSnap!.runStatusReason).toContain('PID 424242');
    expect(crashedSnap!.runStatusReason).toContain('stale run.lock');
    expect(crashedSnap!.activeWorkers).toBe(0);
    expect(crashedSnap!.tasksRunning).toBe(0);

    const stoppedHtml = await renderMigrationVisualizerHtml(crashedSnap!);
    expect(stoppedHtml).toContain('[EXITED] AAMF Migration Visualizer — crash-proj');
    expect(stoppedHtml).toContain('run-banner-stopped');
    expect(stoppedHtml).toContain('stage-stopped');

    // 5. Clean completed run renders COMPLETED and marks stages done
    const doneDir = await makeTempDir('liveness-done');
    const doneLedger = new RunLedger(join(doneDir, 'run.db'));
    try {
      doneLedger.initRun({
        runId: 'run-done-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'completed',
        generation: 0,
      });
      doneLedger.recordSafePoint(0, {
        name: 'final',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-13T20:00:00.000Z',
      });
    } finally {
      doneLedger.close();
    }
    const doneSnap = await loadSnapshotFromStateDir(doneDir, 'done-proj');
    expect(doneSnap!.runStatus).toBe('completed');
    const doneHtml = await renderMigrationVisualizerHtml(doneSnap!);
    expect(doneHtml).toContain('[DONE] AAMF Migration Visualizer — done-proj');
    expect(doneHtml).toContain('run-banner-completed');

    // 6. Active run.lock in an otherwise empty stateDir surfaces early Stage 0 running status
    const startingDir = await makeTempDir('liveness-starting');
    const startingLock = new RunLock({
      lockPath: join(startingDir, 'run.lock'),
      projectName: 'starting-proj',
      runId: 'run-start-1',
    });
    await startingLock.acquire();
    try {
      const startSnap = await loadSnapshotFromStateDir(startingDir, 'starting-proj');
      expect(startSnap?.runStatus).toBe('running');
      expect(startSnap?.runPid).toBe(process.pid);
      const startHtml = await renderMigrationVisualizerHtml(startSnap!, { liveEndpoint: '/api/events' });
      expect(startHtml).toContain(`RUNNING · PID ${process.pid}`);
    } finally {
      await startingLock.release();
    }

    // 7. Cancelled flow, boundary-stopped flow, object error flow, and task-level failure derivation
    const edgeDir = await makeTempDir('liveness-edges');
    const edgeLedger = new RunLedger(join(edgeDir, 'run.db'));
    try {
      edgeLedger.initRun({
        runId: 'run-edge-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      edgeLedger.saveFlowSnapshot(0, 'aamf-migration', {
        flowId: 'aamf-migration',
        status: 'cancelled',
        updatedAt: '2026-12-14T02:00:00.000Z',
      });
    } finally {
      edgeLedger.close();
    }
    const cancelledSnap = await loadSnapshotFromStateDir(edgeDir, 'edge-proj');
    expect(cancelledSnap?.runStatus).toBe('stopped');
    expect(cancelledSnap?.runStatusReason).toContain('cancelled');

    const edgeLedger2 = new RunLedger(join(edgeDir, 'run.db'));
    try {
      edgeLedger2.saveFlowSnapshot(0, 'aamf-migration', {
        flowId: 'aamf-migration',
        status: 'completed',
        updatedAt: '2026-12-14T02:05:00.000Z',
      });
    } finally {
      edgeLedger2.close();
    }
    const boundarySnap = await loadSnapshotFromStateDir(edgeDir, 'edge-proj');
    expect(boundarySnap?.runStatus).toBe('stopped');
    expect(boundarySnap?.runStatusReason).toContain('stage boundary');

    const edgeLedger3 = new RunLedger(join(edgeDir, 'run.db'));
    try {
      edgeLedger3.saveFlowSnapshot(0, 'aamf-migration', {
        flowId: 'aamf-migration',
        status: 'failed',
        error: { message: 'structured flow failure' },
        updatedAt: '2026-12-14T02:10:00.000Z',
      });
    } finally {
      edgeLedger3.close();
    }
    const objErrSnap = await loadSnapshotFromStateDir(edgeDir, 'edge-proj');
    expect(objErrSnap?.runStatus).toBe('failed');
    expect(objErrSnap?.runStatusReason).toBe('structured flow failure');

    // ProgressReporter.setRunStatus clears active workers/running tasks and renders status in Markdown
    const termReporter = new ProgressReporter({
      projectName: 'term-proj',
      runId: 'run-term-1',
    });
    termReporter.setPlanSummary(plan);
    termReporter.onTaskStarted('t1', 'core');
    termReporter.setActiveWorkers(1);
    expect(termReporter.getSnapshot().activeWorkers).toBe(1);
    termReporter.setRunStatus('failed', 'gate error');
    const termSnap = termReporter.getSnapshot();
    expect(termSnap.runStatus).toBe('failed');
    expect(termSnap.runStatusReason).toBe('gate error');
    expect(termSnap.activeWorkers).toBe(0);
    expect(termSnap.tasksRunning).toBe(0);
    expect(termReporter.renderMarkdown()).toContain('**Run Status**: failed — gate error');

    // Failed task in progress.json with no lock derives task failure reason
    const taskFailDir = await makeTempDir('liveness-task-fail');
    await writeJson(join(taskFailDir, 'progress.json'), {
      ...createWaitingSnapshot('task-fail-proj'),
      runId: 'run-task-fail',
      runStatus: 'running',
      tasksTotal: 1,
      tasksFailed: 1,
      tasks: [
        { taskId: 't1', unitId: 'core', name: 'Core Types', dependsOn: [], status: 'failed', lastError: 'compile err' },
      ],
    });
    const taskFailSnap = await loadSnapshotFromStateDir(taskFailDir, 'task-fail-proj');
    expect(taskFailSnap?.runStatus).toBe('failed');
    expect(taskFailSnap?.runStatusReason).toContain('compile err');

    // Plan preview renders PLAN PREVIEW pill cleanly
    const previewHtml = await renderMigrationVisualizerHtml({
      ...createWaitingSnapshot('prev-proj'),
      runId: 'plan-preview',
      runStatus: 'plan-preview',
    });
    expect(previewHtml).toContain('PLAN PREVIEW');
  });

  it('serves /api/state, /api/layout/unit/:unitId, /api/inspect/:kind/:id, /api/timeline, /api/history, and filtered /api/logs', async () => {
    const stateDir = await makeTempDir('new-api-endpoints');
    const plan = makePlan();
    await mkdir(join(stateDir, 'plan'), { recursive: true });
    await writeJson(join(stateDir, 'plan', 'frozen-plan.json'), plan);
    await mkdir(join(stateDir, 'logs', 'agents'), { recursive: true });
    await writeFile(join(stateDir, 'logs', 'agents', 'inv-api-1.log'), 'api test log\n', 'utf-8');
    await writeFile(
      join(stateDir, 'logs', 'migration.log'),
      [
        JSON.stringify({ timestamp: '2026-12-14T10:00:00.000Z', level: 'info', source: 'runtime', unitId: 'core', taskId: 't1', message: 'Task t1 info' }),
        JSON.stringify({ timestamp: '2026-12-14T10:01:00.000Z', level: 'warn', source: 'runtime', unitId: 'app', taskId: 't2', message: 'Task t2 warning' }),
      ].join('\n') + '\n',
      'utf-8',
    );

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-api-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.startSession({
        sessionId: 'ses-api-1',
        generation: 0,
        pid: process.pid,
        hostname: 'api-host',
        command: 'run',
        startedAt: '2026-12-14T10:00:00.000Z',
      });
      ledger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'certified' });
      ledger.upsertUnit(0, { unitId: 'app', targetPath: 'crates/app', status: 'in-progress' });
      ledger.upsertTask(0, { taskId: 't1', unitId: 'core', ownedPaths: ['crates/core/src/types.rs'], dependsOn: [], status: 'integrated', integratedCommit: 'a'.repeat(40) });
      ledger.upsertTask(0, { taskId: 't2', unitId: 'app', ownedPaths: ['crates/app/src/main.rs'], dependsOn: ['t1'], status: 'pending' });
      ledger.recordSafePoint(0, {
        name: 'skeleton',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-14T10:00:10.000Z',
      });
      ledger.recordInvocation({
        id: 'inv-api-1',
        generation: 0,
        stage: 3,
        role: 'implementer',
        taskId: 't1',
        unitId: 'core',
        model: 'sonnet',
        attempt: 1,
        inputTokens: 1000,
        cachedTokens: 500,
        outputTokens: 200,
        costUsd: 0.05,
        durationMs: 3000,
        transportRetries: 0,
        status: 'ok',
        sessionId: 'ses-api-1',
        createdAt: '2026-12-14T10:00:30.000Z',
      });
    } finally {
      ledger.close();
    }

    const server = new MigrationVisualizerServer({
      stateDir,
      projectName: 'api-proj',
      port: 0,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
    });
    activeServers.push(server);
    const addr = await server.start();

    // 1. /api/state returns lightweight { topologyHash, snapshot } without layout SVG geometry
    const stateRes = await httpRequestText(`${addr.url}/api/state`);
    expect(stateRes.status).toBe(200);
    const stateJson = JSON.parse(stateRes.body) as { topologyHash: string; snapshot: ProgressSnapshot; taskLayout?: unknown };
    expect(stateJson.topologyHash).toMatch(/^[a-f0-9]{16}$/);
    expect(stateJson.snapshot.runId).toBe('run-api-1');
    expect(stateJson.taskLayout).toBeUndefined();

    // 2. /api/layout/unit/:unitId returns cached unit-scoped layout and validates URI encoding
    const unitLayoutRes = await httpRequestText(`${addr.url}/api/layout/unit/core`);
    expect(unitLayoutRes.status).toBe(200);
    const unitLayout = JSON.parse(unitLayoutRes.body) as { nodes: Array<{ id: string }> };
    expect(unitLayout.nodes.map((n) => n.id)).toContain('t1');
    // Second request hits cache
    const unitLayoutCached = await httpRequestText(`${addr.url}/api/layout/unit/core`);
    expect(unitLayoutCached.status).toBe(200);
    expect((await httpRequestText(`${addr.url}/api/layout/unit/%E0%A4%A`)).status).toBe(400);

    // 3. /api/inspect/:kind/:id across all 6 kinds + error validation
    for (const [kind, id] of [
      ['stage', '3'],
      ['session', 'ses-api-1'],
      ['unit', 'core'],
      ['task', 't1'],
      ['invocation', 'inv-api-1'],
      ['safe-point', 'skeleton'],
    ] as const) {
      const res = await httpRequestText(`${addr.url}/api/inspect/${kind}/${id}?includePriorGenerations=false`);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ kind, id });
    }
    expect((await httpRequestText(`${addr.url}/api/inspect/bogus/123`)).status).toBe(400);
    expect((await httpRequestText(`${addr.url}/api/inspect/task/%E0%A4%A`)).status).toBe(400);

    // 4. /api/timeline and /api/history
    const timelineRes = await httpRequestText(`${addr.url}/api/timeline`);
    expect(timelineRes.status).toBe(200);
    expect(JSON.parse(timelineRes.body)).toMatchObject({ runId: 'run-api-1' });

    const historyRes = await httpRequestText(`${addr.url}/api/history`);
    expect(historyRes.status).toBe(200);
    expect(JSON.parse(historyRes.body)).toMatchObject({ runId: 'run-api-1' });

    // 5. /api/logs with structured query filters
    const filteredLogs = await httpRequestText(`${addr.url}/api/logs?level=warn&unitId=app&taskId=t2&limit=5`);
    expect(filteredLogs.status).toBe(200);
    const parsedLogs = JSON.parse(filteredLogs.body) as { logs: Array<{ taskId: string; level: string }> };
    expect(parsedLogs.logs).toHaveLength(1);
    expect(parsedLogs.logs[0]).toMatchObject({ taskId: 't2', level: 'warn' });

    // 6. Plan-only server handles all new endpoints cleanly
    const memSrv = new MigrationVisualizerServer({
      planPath: join(stateDir, 'plan', 'frozen-plan.json'),
      port: 0,
      heartbeatIntervalMs: 60_000,
    });
    activeServers.push(memSrv);
    const memAddr = await memSrv.start();
    expect((await httpRequestText(`${memAddr.url}/api/state`)).status).toBe(200);
    expect((await httpRequestText(`${memAddr.url}/api/timeline`)).status).toBe(200);
    expect((await httpRequestText(`${memAddr.url}/api/history`)).status).toBe(200);
    expect((await httpRequestText(`${memAddr.url}/api/inspect/task/t1`)).status).toBe(200);
    expect((await httpRequestText(`${memAddr.url}/api/logs?limit=10`)).status).toBe(200);
  });

  it('suppresses clock-only SSE broadcast storms while emitting structural changes and projecting ledger state', async () => {
    const stateDir = await makeTempDir('sse-throttle-and-enrich');
    const plan = makePlan();
    await mkdir(join(stateDir, 'plan'), { recursive: true });
    await writeJson(join(stateDir, 'plan', 'frozen-plan.json'), plan);

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-emb-1',
        planHash: plan.planHash,
        activeCommit: 'a'.repeat(40),
        status: 'running',
        generation: 0,
      });
      ledger.startSession({
        sessionId: 'ses-emb-prev',
        generation: 0,
        pid: 11111,
        hostname: 'emb-host',
        command: 'run',
        startedAt: '2026-12-14T09:00:00.000Z',
      });
      ledger.endSession('ses-emb-prev', {
        status: 'stopped',
        endedAt: '2026-12-14T09:10:00.000Z',
        mergeMetrics: { mergeQueueWaitMs: 400, rebaseRetries: 2, discardedCandidates: 1 },
      });
      ledger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'in-progress' });
      ledger.upsertTask(0, {
        taskId: 't1',
        unitId: 'core',
        ownedPaths: ['crates/core/src/types.rs'],
        dependsOn: [],
        status: 'pending',
        wipCompleted: true,
      });
      ledger.recordSafePoint(0, {
        name: 'skeleton',
        generation: 0,
        kind: 'stage',
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        unitCerts: [],
        createdAt: '2026-12-14T09:01:00.000Z',
      });
    } finally {
      ledger.close();
    }

    const embSrv = new MigrationVisualizerServer({
      stateDir,
      projectName: 'emb-proj',
      port: 0,
      pollIntervalMs: 40,
      clockResyncIntervalMs: 5_000,
      heartbeatIntervalMs: 60_000,
    });
    activeServers.push(embSrv);
    const embAddr = await embSrv.start();

    const embState = JSON.parse((await httpRequestText(`${embAddr.url}/api/state`)).body) as {
      snapshot: ProgressSnapshot;
    };
    expect(embState.snapshot.generation).toBe(0);
    expect(embState.snapshot.safePoints.map((sp) => sp.name)).toContain('skeleton');
    expect(embState.snapshot.mergeQueueWaitMs).toBe(400);
    expect(embState.snapshot.rebaseRetries).toBe(2);
    expect(embState.snapshot.discardedCandidates).toBe(1);
    expect(embState.snapshot.tasks.find((t) => t.taskId === 't1')?.wipCompleted).toBe(true);

    // 2. SSE broadcast suppresses clock-only ticks and emits immediately on real state change
    const sse = openSseClient(`${embAddr.url}/api/events`);
    try {
      const initial = await sse.waitForSnapshot((s) => s.runId === 'run-emb-1');
      expect(initial.runId).toBe('run-emb-1');

      const lock = new RunLock({
        lockPath: join(stateDir, 'run.lock'),
        projectName: 'emb-proj',
        runId: 'run-emb-1',
      });
      await lock.acquire();
      await sse.waitForSnapshot((s) => s.runStatus === 'running');
      const before = (await sse.waitForEvents(2)).length;
      await new Promise((r) => setTimeout(r, 160));
      expect((await sse.waitForEvents(before)).length).toBe(before);

      const writer = new RunLedger(join(stateDir, 'run.db'));
      try {
        writer.upsertTask(0, {
          taskId: 't2', unitId: 'app', ownedPaths: ['crates/app/src/main.rs'],
          dependsOn: ['t1'], status: 'running',
        });
      } finally {
        writer.close();
      }
      const changed = await sse.waitForSnapshot((s) => s.tasksRunning === 1);
      expect(changed.tasks.find((t) => t.taskId === 't2')?.status).toBe('running');
      await lock.release();
    } finally {
      sse.close();
    }
  });

  it('skips redundant SQLite re-projections across idle poll ticks and refreshes when state changes', async () => {
    const stateDir = await makeTempDir('watch-idle-skip');
    const dbPath = join(stateDir, 'run.db');
    const ledger = new RunLedger(dbPath);
    try {
      const c0 = '1'.repeat(40);
      ledger.initRun({
        runId: 'run-idle-skip',
        planHash: 'h'.repeat(64),
        activeCommit: c0,
        status: 'completed',
      });
      ledger.upsertUnit(0, { unitId: 'u1', targetPath: 'crates/u1', status: 'certified' });
      ledger.upsertTask(0, {
        taskId: 't1',
        unitId: 'u1',
        ownedPaths: ['crates/u1/src/lib.rs'],
        dependsOn: [],
        status: 'integrated',
      });
    } finally {
      ledger.close();
    }

    const summarySpy = vi.spyOn(RunLedger.prototype, 'listGateResultSummaries');
    try {
      const server = new MigrationVisualizerServer({
        stateDir,
        projectName: 'idle-proj',
        port: 0,
        pollIntervalMs: 30,
        clockResyncIntervalMs: 5_000,
        heartbeatIntervalMs: 60_000,
      });
      activeServers.push(server);
      await server.start();

      expect(summarySpy).toHaveBeenCalledTimes(1);

      // Across several poll intervals with no disk mutations, SQLite must not be re-queried
      await new Promise((r) => setTimeout(r, 180));
      expect(summarySpy).toHaveBeenCalledTimes(1);

      // Mutating run.db must trigger a refresh and surface the new task
      const writer = new RunLedger(dbPath);
      try {
        writer.upsertTask(0, {
          taskId: 't2',
          unitId: 'u1',
          ownedPaths: ['crates/u1/src/extra.rs'],
          dependsOn: ['t1'],
          status: 'integrated',
        });
      } finally {
        writer.close();
      }

      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline && server.getCurrentSnapshot().tasksTotal < 2) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(server.getCurrentSnapshot().tasksTotal).toBe(2);
      expect(summarySpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      summarySpy.mockRestore();
    }
  });
});
