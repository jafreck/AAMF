import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { RunLedger } from '../../src/workspace/run-ledger.js';
import { createWaitingSnapshot, MigrationVisualizerServer } from '../../src/observability/visualizer-server.js';
import type { RunInvalidation } from '../../src/observability/progress-types.js';
import { readInvocationTranscript } from '../../src/observability/inspector/transcript.js';
import { projectRunState } from '../../src/observability/run-state-projector.js';
import { exportRecordedVisualization } from '../../src/observability/visualizer-export.js';
import * as historyProjection from '../../src/observability/projector/history-projection.js';
import type { VisualizerPayload } from '../../src/observability/visualizer-html.js';
import { writeSseFrame } from '../../src/observability/server-sse.js';
import type { HistoryPayload, TimelinePayload } from '../../src/observability/projector/types.js';
import type { EntityInspectionPayload } from '../../src/observability/inspector/types.js';
import type { Stage4RoundView } from '../../src/observability/progress-types.js';

it('drops a backpressured SSE client rather than queueing later revision notifications', () => {
  const slowClient = { write: vi.fn(() => false), destroy: vi.fn() };
  const frame = 'event: revision\ndata: {"state":"absent"}\n\n';
  expect(writeSseFrame(slowClient, frame)).toBe(false);
  expect(slowClient.write).toHaveBeenCalledExactlyOnceWith(frame);
  expect(slowClient.destroy).toHaveBeenCalledOnce();
});

it('rejects an oversized offline export rather than dropping structured data', async () => {
  const large = { ...createWaitingSnapshot(), stageLabel: 'x'.repeat(50 * 1024 * 1024 + 1) };
  await expect(exportRecordedVisualization(large)).rejects.toThrow(/exceeds 50 MiB.*live visualizer/);
});

it('exports every timeline page and refuses to append a page after a concurrent commit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-export-pages-'));
  const ledger = new RunLedger(join(dir, 'run.db'));
  try {
    ledger.initRun({ runId: 'export-pages', planHash: 'plan', activeCommit: 'commit' });
    const units = Array.from({ length: 28 }, (_, i) => `unit-${String(i).padStart(2, '0')}`);
    for (const id of units) ledger.upsertUnit(0, { unitId: id, targetPath: id, status: 'pending' });
    const snapshot = (await projectRunState(dir))!;
    const html = await exportRecordedVisualization(snapshot, dir);
    const raw = /<script id="aamf-config" type="application\/json">([^<]+)<\/script>/.exec(html)?.[1];
    expect(raw).toBeDefined();
    const config = JSON.parse(raw!) as { offlineViews: { timeline: TimelinePayload } };
    expect(config.offlineViews.timeline.units.map(unit => unit.unitId)).toEqual(units);
    expect(config.offlineViews.timeline.nextCursor).toBeUndefined();

    const original = historyProjection.loadTimelinePayload;
    const loader = vi.spyOn(historyProjection, 'loadTimelinePayload').mockImplementation(async (...args) => {
      const page = await original(...args);
      if (args[2]?.cursor === undefined) ledger.upsertUnit(0, { unitId: 'new-unit', targetPath: 'new-unit', status: 'pending' });
      return page;
    });
    try {
      await expect(exportRecordedVisualization(snapshot, dir)).rejects.toThrow(/Run changed while exporting/);
      expect(loader.mock.calls[1]?.[2]?.cursor).toEqual(expect.any(String));
    } finally {
      loader.mockRestore();
    }
  } finally {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps bounded transcript tails independent of invocation facts and excludes them from exports', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aamf-evidence-'));
    const run = join(dir, 'run');
    const ledger = new RunLedger(join(run, 'run.db'));
    try {
      ledger.startSession({ sessionId: 'owner', generation: 0, command: 'run', hostname: 'test', pid: process.pid }, 'test');
      ledger.initRun({ runId: 'test', activeCommit: 'commit', planHash: 'plan' });
      const spanId = ledger.startSpan({ sessionId: 'owner', generation: 0, stage: 3, kind: 'stage' });
      ledger.beginInvocation({
        id: 'opaque-id', generation: 0, sessionId: 'owner', stage: 3, role: 'implementer', model: 'test',
        attempt: 1, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0,
        durationMs: 0, transportRetries: 0, status: 'ok', spanId, transcriptPath: 'logs/custom-name.log',
      });
      const revision = ledger.getRevision();
      const locator = ledger.getInvocation('opaque-id')?.transcriptPath;
      expect(await readInvocationTranscript(run, locator)).toEqual({ state: 'unavailable' });
      const logs = join(run, 'logs');
      await mkdir(logs);
      await writeFile(join(logs, 'custom-name.log'), 'a'.repeat(65_536) + '\nRAW-EVIDENCE-NOT-EXPORTED');
      expect(await readInvocationTranscript(run, locator)).toMatchObject({ state: 'available', truncated: true });
      await appendFile(join(logs, 'custom-name.log'), '\nGrown transcript');
      expect(await readInvocationTranscript(run, locator)).toMatchObject({ raw: expect.stringContaining('Grown transcript') });
      expect(ledger.getRevision()).toEqual(revision);
      expect(ledger.getInvocation('opaque-id')?.status).toBe('pending');
      await writeFile(join(dir, 'outside.txt'), 'outside file');
      await symlink(join(dir, 'outside.txt'), join(logs, 'outside.log'));
      expect(await readInvocationTranscript(run, 'logs/outside.log')).toMatchObject({ state: 'unreadable' });

      const snapshot = await projectRunState(run);
      expect(snapshot?.revision).toBe(revision?.revision);
      const html = await exportRecordedVisualization(snapshot!, run);
      expect(html).toContain('"offlineViews"');
      expect(html).toContain('"evidenceState":"not-included"');
      expect(html).toContain('opaque-id');
      expect(html).not.toContain('RAW-EVIDENCE-NOT-EXPORTED');
      expect(html).not.toContain('Grown transcript');
      ledger.endSpan(spanId, { status: 'failed' });
      await expect(exportRecordedVisualization(snapshot!, run)).rejects.toThrow(/Run changed while exporting/);
    } finally {
      ledger.close();
      await rm(dir, { recursive: true, force: true });
    }
});

async function subscribe(url: string) {
  const abort = new AbortController();
  const response = await fetch(new URL('/api/events', url), {
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
  });
  const stream = response.body!.getReader();
  const decode = new TextDecoder();
  let pending = '';
  return {
    close: () => abort.abort(),
    async next(): Promise<RunInvalidation> {
      try {
        while (true) {
          const end = pending.indexOf('\n\n');
          if (end !== -1) {
            const frame = pending.slice(0, end);
            pending = pending.slice(end + 2);
            if (frame.startsWith('event: revision\ndata: ')) {
              return JSON.parse(frame.slice('event: revision\ndata: '.length)) as RunInvalidation;
            }
          } else {
            const chunk = await stream.read();
            if (chunk.done) throw new Error('Revision stream ended');
            pending += decode.decode(chunk.value, { stream: true });
          }
        }
      } catch (error) {
        abort.abort();
        throw error;
      }
    },
  };
}

it('advertises only committed revisions and reconnect replaces removed graph data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-revision-'));
  const server = new MigrationVisualizerServer({ stateDir: dir, port: 0, pollIntervalMs: 20 });
  let first: Awaited<ReturnType<typeof subscribe>> | undefined;
  let second: Awaited<ReturnType<typeof subscribe>> | undefined;
  let ledger: RunLedger | undefined;
  try {
    const { url } = await server.start();
    const summary = async (): Promise<VisualizerPayload> =>
      (await fetch(new URL('/api/snapshot', url))).json() as Promise<VisualizerPayload>;
    first = await subscribe(url);
    expect(await first.next()).toEqual({ state: 'absent' });
    await writeFile(join(dir, 'progress.json'), JSON.stringify({ runId: 'sidecar', runStatus: 'completed' }));
    expect((await summary()).snapshot).toMatchObject({ runId: 'waiting' });

    const dbPath = join(dir, 'run.db');
    ledger = new RunLedger(dbPath);
    ledger.initRun({ runId: 'real', planHash: 'plan', activeCommit: 'commit' });
    ledger.upsertUnit(0, { unitId: 'unit', targetPath: 'src', status: 'pending' });
    expect(await first.next()).toEqual({ state: 'ready', ...ledger.getRevision() });
    const original = (await summary()).snapshot;
    expect(original).toMatchObject({ runId: 'real', runStatus: 'unknown', units: [{ unitId: 'unit' }] });
    first.close();
    ledger.clearPlanProjections(0);
    const beforeCheckpoint = ledger.getRevision();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }

    second = await subscribe(url);
    expect(await second.next()).toEqual({ state: 'ready', ...beforeCheckpoint });
    const replacement = (await summary()).snapshot;
    expect(replacement).toMatchObject({ runId: 'real', units: [], revision: beforeCheckpoint?.revision });
    expect((await summary()).snapshot).toEqual(replacement);

    second.close();
    ledger.close();
    ledger = undefined;
    await rm(dbPath);
    expect((await summary()).snapshot).toMatchObject({ runId: 'waiting', units: [] });
    expect(await (await fetch(new URL('/api/timeline', url))).json()).toMatchObject({ runId: 'waiting', units: [] });
    expect(await (await fetch(new URL('/api/history', url))).json()).toMatchObject({
      runId: 'waiting', invocations: [], obligations: { counts: { total: 0 } },
    });
    ledger = new RunLedger(dbPath);
    ledger.initRun({ runId: 'replacement', planHash: 'another-plan', activeCommit: 'another-commit' });
    second = await subscribe(url);
    expect(await second.next()).toEqual({ state: 'ready', ...ledger.getRevision() });
    expect((await summary()).snapshot).toMatchObject({ runId: 'replacement', revision: ledger.getRevision()?.revision });
  } finally {
    first?.close();
    second?.close();
    ledger?.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('distinguishes an empty ledger from an unsupported version without changing the database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-dashboard-schema-'));
  const dbPath = join(dir, 'run.db');
  const server = new MigrationVisualizerServer({ stateDir: dir, port: 0 });
  let stream: Awaited<ReturnType<typeof subscribe>> | undefined;
  try {
    await writeFile(dbPath, '');
    const { url } = await server.start();
    stream = await subscribe(url);
    expect(await stream.next()).toEqual({ state: 'uninitialized' });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE legacy (id TEXT); PRAGMA user_version = 4');
      expect(await stream.next()).toEqual({ state: 'unsupported' });
      for (const path of ['/api/inspect/stage/5', '/api/convergence/5', '/api/evidence/invocation/legacy']) {
        const response = await fetch(new URL(path, url));
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ ledgerState: 'unsupported' });
      }
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
    } finally {
      db.close();
    }
  } finally {
    stream?.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps an explicit plan preview unexecuted even with a conflicting run directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-dashboard-preview-'));
  const file = join(dir, 'plan.json');
  const ledger = new RunLedger(join(dir, 'run.db'));
  const server = new MigrationVisualizerServer({ stateDir: dir, planPath: file, port: 0, maxWorkers: 3 });
  let stream: Awaited<ReturnType<typeof subscribe>> | undefined;
  try {
    ledger.initRun({ runId: 'other-run', activeCommit: 'commit', planHash: 'hash' });
    await writeFile(file, JSON.stringify({
      units: [{ id: 'preview-unit' }],
      tasks: [{ id: 'preview-task', unitId: 'preview-unit', difficulty: 'low', estimatedLines: 5, ownedPaths: ['src/file.ts'] }],
    }));
    const { url } = await server.start();
    const get = (path: string) => fetch(new URL(path, url));
    const { snapshot } = await (await get('/api/snapshot')).json() as VisualizerPayload;
    expect(snapshot).toMatchObject({
      runId: 'plan-preview', runStatus: 'plan-preview', maxWorkers: 3, currentStage: 2,
      units: [{ unitId: 'preview-unit', totalTasks: 1 }],
      tasks: [{ taskId: 'preview-task', status: 'pending', ownedPaths: ['src/file.ts'] }],
    });
    expect(snapshot.revision).toBeUndefined();
    expect(await (await get('/api/logs')).json()).toEqual({ logs: [], state: 'absent' });
    for (const path of ['/api/history', '/api/inspect/unit/preview-unit', '/api/convergence/5', '/api/evidence/invocation/call']) {
      expect((await get(path)).status).toBe(404);
    }
    stream = await subscribe(url);
    expect(await stream.next()).toEqual({ state: 'preview' });
  } finally {
    stream?.close();
    ledger.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('serves revision-scoped pages and exact evidence, and reports a malformed ledger instead of repopulating from files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-dashboard-views-'));
  const dbPath = join(dir, 'run.db');
  const writer = new RunLedger(dbPath);
  const server = new MigrationVisualizerServer({ stateDir: dir, port: 0 });
  try {
    writer.initRun({ runId: 'views', activeCommit: 'commit', planHash: 'plan' });
    writer.upsertUnit(0, { unitId: 'u', targetPath: 'pkg', status: 'pending' });
    writer.startSession({ sessionId: 'live', generation: 0, command: 'run', hostname: 'test', pid: process.pid });
    const spanId = writer.startSpan({ sessionId: 'live', generation: 0, stage: 4, kind: 'stage' });
    const dispatch = {
      generation: 0, sessionId: 'live', stage: 4, role: 'resolver', model: 'test', unitId: 'u', spanId,
      attempt: 1, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 1,
      transportRetries: 0, status: 'ok',
    } as const;
    for (const id of ['one', 'two']) {
      writer.beginInvocation({ ...dispatch, id, transcriptPath: `logs/${id}-actual.log` });
      writer.recordInvocation({ ...dispatch, id });
    }
    await mkdir(join(dir, 'logs'));
    await writeFile(join(dir, 'logs', 'one-actual.log'), 'exact ledger path');
    await writeFile(join(dir, 'logs', 'one.log'), 'wrong derived path');
    await writeFile(join(dir, 'logs', 'migration.log'),
      JSON.stringify({ version: 1, timestamp: '2026-01-01T00:00:00.000Z', level: 'info', source: 'test', message: 'exact diagnostic', unitId: 'u' }) + '\n');

    const { url } = await server.start();
    const get = (path: string) => fetch(new URL(path, url));
    const revision = writer.getRevision()?.revision;
    const html = await (await get('/')).text();
    expect(html).toContain('"liveEndpoint":"/api/events"');
    expect((await fetch(new URL('/api/snapshot', url), { method: 'POST' })).status).toBe(405);
    const history = await (await get('/api/history?limit=1')).json() as HistoryPayload;
    expect(history).toMatchObject({ runId: 'views', revision, nextCursor: expect.any(String), invocations: [{ id: 'two' }] });
    const historyCursor = encodeURIComponent(history.nextCursor!);
    expect(await (await get(`/api/history?limit=1&cursor=${historyCursor}`)).json()).toMatchObject({ invocations: [{ id: 'one' }] });
    expect((await get(`/api/timeline?cursor=${historyCursor}`)).status).toBe(400);
    expect((await get('/api/history?cursor=not-valid-json')).status).toBe(400);
    expect(await (await get('/api/inspect/unit/u')).json()).toMatchObject({
      revision, invocations: [{ id: 'two' }, { id: 'one' }],
      breakdown: [expect.objectContaining({ count: 2 })],
    });
    expect(await (await get('/api/timeline?limit=1')).json()).toMatchObject({ revision, units: [{ unitId: 'u' }] });
    expect(await (await get('/api/timeline?unitId=u')).json()).toMatchObject({ revision, unitId: 'u', spans: [] });
    const inspection = await (await get('/api/inspect/stage/4?limit=1')).json() as EntityInspectionPayload;
    expect(inspection).toMatchObject({ revision, nextCursor: expect.any(String), invocations: [{ id: 'two' }] });
    expect(await (await get(`/api/inspect/stage/4?limit=1&cursor=${inspection.nextCursor}`)).json())
      .toMatchObject({ revision, invocations: [{ id: 'one' }] });
    expect((await get(`/api/inspect/stage/5?cursor=${inspection.nextCursor}`)).status).toBe(400);
    expect((await get(`/api/inspect/stage/4?includePriorGenerations=false&cursor=${inspection.nextCursor}`)).status).toBe(400);
    expect(await (await get('/api/inspect/session/live')).json()).toMatchObject({ revision, status: 'liveness unknown' });
    expect(await (await get('/api/inspect/task/unknown')).json()).toMatchObject({ revision, invocations: [] });
    expect(await (await get('/api/inspect/invocation/one')).json()).toMatchObject({ revision, id: 'one', outputRaw: 'exact ledger path' });
    expect(await (await get('/api/layout/unit/u')).json()).toMatchObject({ revision, runId: 'views' });
    expect(await (await get('/api/convergence/4')).json()).toMatchObject({ revision, rounds: [] });
    expect(await (await get('/api/evidence/invocation/one')).json()).toMatchObject({ state: 'available', raw: 'exact ledger path' });
    expect(await (await get('/api/evidence/invocation/two')).json()).toEqual({ state: 'unavailable' });
    expect((await get('/api/evidence/invocation/not-recorded')).status).toBe(404);
    expect(await (await get('/api/logs?unitId=u')).json()).toMatchObject({ state: 'available', logs: [{ message: 'exact diagnostic' }] });
    expect((await get('/api/inspect/unit/u?offset=-1')).status).toBe(400);
    expect((await get('/api/history?limit=201')).status).toBe(400);
    expect((await get('/api/convergence/5?limit=0')).status).toBe(400);
    for (const path of ['/api/evidence/invocation/%ZZ', '/api/layout/unit/%ZZ', '/api/inspect/unit/%ZZ']) {
      expect((await get(path)).status).toBe(400);
    }
    expect((await get('/api/inspect/no-such-kind/u')).status).toBe(400);
    expect((await get('/api/state')).status).toBe(404);

    writer.upsertUnit(0, { unitId: 'later', targetPath: 'another-pkg', status: 'pending' });
    const stalePage = await get(`/api/history?cursor=${historyCursor}`);
    expect(stalePage.status).toBe(409);
    expect(await stalePage.json()).toMatchObject({ code: 'stale_cursor', ...writer.getRevision() });

    writer.close();
    await writeFile(dbPath, 'not a SQLite file');
    const stale = await (await get('/api/snapshot')).json();
    expect(stale).toMatchObject({ snapshot: { runId: 'views', revision, ledgerDegradation: { state: 'unreadable' } } });
    expect((await get('/api/inspect/unit/u')).status).toBe(503);
    expect((await get('/api/history')).status).toBe(503);
    expect((await get('/api/timeline')).status).toBe(503);
  } finally {
    writer.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('pages convergence and timeline by recorded order without importing unrelated history into scoped views', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aamf-dashboard-pages-'));
  const writer = new RunLedger(join(dir, 'run.db'));
  const server = new MigrationVisualizerServer({ stateDir: dir, port: 0 });
  try {
    writer.initRun({ runId: 'pages', activeCommit: 'commit', planHash: 'plan' });
    for (const id of ['z-unit', 'a-unit']) writer.upsertUnit(0, { unitId: id, targetPath: id, status: 'pending' });
    for (const name of ['oldest-cut', 'latest-cut']) writer.recordSafePoint(0, {
      name, kind: 'cut', generation: 0, commitOid: 'commit', treeOid: 'tree', unitCerts: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const roundIds: string[] = [];
    for (let i = 1; i <= 33; i++) {
      const owner = writer.startSpan({ generation: 0, stage: 4, kind: 'stage4-round', meta: { round: i } });
      roundIds.push(owner);
      writer.startSpan({ generation: 0, stage: 3, unitId: 'z-unit', kind: 'unrelated' });
    }
    for (let i = 0; i < 19; i++) writer.startSpan({ generation: 0, stage: 3, unitId: 'z-unit', kind: 'unrelated' });
    const newestRound = roundIds.at(-1)!;
    for (let i = 0; i < 21; i++) {
      writer.recordGateDisposition(0, {
        id: `round-gate-${i}`, passed: true, decisionKind: 'assurance', sourceGateId: null,
        evidence: { decisionContext: 'recorded round policy' },
        stage: 4, spanId: newestRound, scopeKind: 'stage', scopeId: 'oracle', gateName: `check-${i}`, treeOid: 'tree',
        findings: i === 20 ? Array.from({ length: 25 }, (_, n) => ({
          id: `finding-${n}`, severity: 'minor' as const, category: 'fixture', message: `round finding ${n}`,
        })) : [],
      });
    }
    const session = { generation: 0, pid: process.pid, hostname: 'test', command: 'run' } as const;
    writer.startSession({ ...session, sessionId: 'first', startedAt: '2026-01-01T00:00:00.025Z' });
    writer.endSession('first', { status: 'completed', endedAt: '2026-01-01T00:00:01.100Z' });
    writer.startSession({ ...session, sessionId: 'second', startedAt: '2026-01-01T00:00:03.200Z' });
    writer.endSession('second', { status: 'completed', endedAt: '2026-01-01T00:00:05.050Z' });
    const { url } = await server.start();
    const get = async (path: string) => (await fetch(new URL(path, url))).json();
    const { snapshot } = await get('/api/snapshot') as VisualizerPayload;
    expect(snapshot.stage4?.rounds).toEqual([]);
    const firstRounds = await get(`/api/convergence/4?limit=30&cursor=${snapshot.stage4?.nextRoundCursor}`) as {
      readonly rounds: readonly Stage4RoundView[]; readonly nextRoundCursor: string;
    };
    expect(firstRounds.rounds.map(row => row.round)).toEqual(Array.from({ length: 30 }, (_, i) => i + 4));
    const round = firstRounds.rounds.at(-1);
    expect(round).toMatchObject({ gateCount: 21, findingCount: 25 });
    expect(round?.gates).toHaveLength(20);
    expect(round?.gates.at(-1)?.findings).toHaveLength(20);
    const roundInspection = await get(`/api/inspect/round/${newestRound}?limit=2`) as EntityInspectionPayload;
    expect(roundInspection.gates.map(gate => gate.id)).toEqual(['round-gate-20', 'round-gate-19']);
    expect(roundInspection.gates[0]).toMatchObject({ findingCount: 25, decisionKind: 'assurance', spanId: newestRound });
    expect(roundInspection.gates[0]?.findings).toHaveLength(20);
    const gatePage = await get('/api/inspect/gate/round-gate-20?limit=20') as EntityInspectionPayload;
    expect(gatePage.gates[0]?.findings.map(finding => finding.id)).toEqual(Array.from({ length: 20 }, (_, n) => `finding-${n}`));
    const gateTail = await get(`/api/inspect/gate/round-gate-20?limit=20&cursor=${gatePage.nextCursor}`) as EntityInspectionPayload;
    expect(gateTail.gates[0]?.findings.map(finding => finding.id)).toEqual(Array.from({ length: 5 }, (_, n) => `finding-${20 + n}`));
    expect(gateTail.nextCursor).toBeUndefined();
    expect((await fetch(new URL(`/api/inspect/gate/round-gate-19?cursor=${gatePage.nextCursor}`, url))).status).toBe(400);
    expect(await get(`/api/inspect/round/${newestRound}?limit=2&cursor=${roundInspection.nextCursor}`))
      .toMatchObject({ gates: [{ id: 'round-gate-18' }, { id: 'round-gate-17' }] });
    expect((await fetch(new URL(`/api/inspect/round/${roundIds[0]}?cursor=${roundInspection.nextCursor}`, url))).status).toBe(400);
    const roundCursor = firstRounds.nextRoundCursor;
    expect(roundCursor).toEqual(expect.any(String));
    const older = await get(`/api/convergence/4?limit=2&cursor=${roundCursor}`) as {
      readonly rounds: readonly { readonly id: string }[]; readonly nextRoundCursor: string;
    };
    expect(older.rounds.map(round => round.id)).toEqual(roundIds.slice(1, 3));
    expect(await get(`/api/convergence/4?limit=2&cursor=${older.nextRoundCursor}`))
      .toMatchObject({ rounds: [{ id: roundIds[0] }] });
    const timeline = await get('/api/timeline?limit=1') as TimelinePayload;
    expect(timeline.units).toMatchObject([{ unitId: 'a-unit', spans: [] }]);
    expect(timeline).toMatchObject({
      sessions: [{ sessionId: 'second', index: 2, durationMs: 1850, pauseBeforeMs: 2100 }],
      activeWallTimeMs: 2925, pausedTimeMs: 2100, calendarSpanMs: 5025,
    });
    const timelineNext = await get(`/api/timeline?limit=1&cursor=${timeline.nextCursor}`) as TimelinePayload;
    expect(timelineNext.units[0]).toMatchObject({ unitId: 'z-unit', spanCount: 52 });
    expect(timelineNext.units[0]?.spans).toHaveLength(52);
    expect(timelineNext).toMatchObject({ sessions: [{ sessionId: 'first', index: 1 }], activeWallTimeMs: 2925, pausedTimeMs: 2100 });
    expect(await get('/api/inspect/unit/a-unit')).toMatchObject({ spans: [], invocations: [] });
    const history = await get('/api/history?limit=1') as HistoryPayload;
    expect(history.safePoints).toMatchObject([{ name: 'latest-cut' }]);
    expect(await get(`/api/history?limit=1&cursor=${history.nextCursor}`))
      .toMatchObject({ safePoints: [{ name: 'oldest-cut' }], invocations: [] });
    const html = await exportRecordedVisualization(snapshot, dir);
    expect(html).toContain(roundIds[0]);
    expect(html).toContain('round finding 24');
    expect(html).not.toContain('"nextRoundCursor":');
    writer.startSession({ ...session, sessionId: 'new-revision' });
    await expect(exportRecordedVisualization(snapshot, dir)).rejects.toThrow('Run changed while exporting');
  } finally {
    writer.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
