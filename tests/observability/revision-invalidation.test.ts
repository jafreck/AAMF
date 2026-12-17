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
import type { VisualizerPayload } from '../../src/observability/visualizer-html.js';
import { writeSseFrame } from '../../src/observability/server-sse.js';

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
  } finally {
    first?.close();
    second?.close();
    ledger?.close();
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
    expect(await (await get('/api/history?limit=1')).json()).toMatchObject({
      runId: 'views', revision, nextOffset: 1, invocations: [{ id: 'two' }],
    });
    expect(await (await get('/api/history?limit=1&offset=1')).json()).toMatchObject({ invocations: [{ id: 'one' }] });
    expect(await (await get('/api/inspect/unit/u')).json()).toMatchObject({
      revision, invocations: [{ id: 'two' }, { id: 'one' }],
      breakdown: [expect.objectContaining({ count: 2 })],
    });
    expect(await (await get('/api/timeline?limit=1')).json()).toMatchObject({ revision, units: [{ unitId: 'u' }] });
    expect(await (await get('/api/inspect/stage/4?limit=1')).json()).toMatchObject({ revision, nextOffset: 1, invocations: [{ id: 'two' }] });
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
    expect((await get('/api/inspect/no-such-kind/u')).status).toBe(400);
    expect((await get('/api/state')).status).toBe(404);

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
