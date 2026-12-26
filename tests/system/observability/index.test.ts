import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Script } from 'node:vm';
import { expect, test, vi } from 'vitest';
import { proposal } from '../../../src/contracts.ts';
import { details } from '../../../src/observability/detail.ts';
import { html, inspect, report, serve } from '../../../src/observability/index.ts';
import { changed } from '../../../src/observability/projection.ts';
import { parseExportManifest, parseExportPage, restoreExportRecords } from '../../../src/policy/observations.ts';
import { activatePlan, recordCheckpoint, recordProposal, recordSource } from '../../../src/state/checkpoints.ts';
import {
  completeStep,
  failStep,
  initTaskState,
  initUnitState,
  recordFindings,
  recordGateRuns,
  recordInvocation,
  recordOutOfScopeEdits,
  startStep,
  updateTaskState,
  updateUnitState,
} from '../../../src/state/execution.ts';
import { acquireAdvisoryLock } from '../../../src/advisory-lock.ts';
import { clearLiveStatus, writeLiveStatus } from '../../../src/state/live.ts';
import { recordAdoption, requestExport, retryTarget, rewindRun } from '../../../src/state/operator.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';

async function openEventReader(url: string) {
  const stream = await fetch(`${url}/events`, { signal: AbortSignal.timeout(4000) });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let data = '';
  return {
    async next() {
      while (!data.includes('\n\n')) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Unexpected end of stream');
        data += value;
      }
      const event = data.slice(0, data.indexOf('\n\n'));
      data = data.slice(event.length + 2);
      return JSON.parse(event.split('data: ')[1]);
    },
    cancel: () => reader.cancel(),
  };
}

function fixture(cleanup: (fn: () => void) => void) {
  const file = join(tmpdir(), `aamf-observability-${randomUUID()}.db`);
  const db = open(file);
  cleanup(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
  });
  const first = claim(db, {});
  finish(first, 'failed', 'PRIVATE');
  const writer = claim(db, {});
  return { file, db, first, writer };
}

test('a snapshot ignores uncommitted changes and projects active generation state', ({ onTestFinished }) => {
  const { file, db, writer } = fixture(onTestFinished);
  const base = { commit: 'main', tree: 'tree' };
  const after = { commit: 'done', tree: 'done-tree' };
  recordSource(writer, { fingerprint: 'src', baseline: null });
  const plan = proposal.parse({
    architecture: 'Modular layout',
    obligations: [{ id: 'rule', description: 'Preserve behavior' }],
    finalization: { tests: ['tests'], documentation: ['docs'] },
    units: [{
      id: 'unit',
      root: '.',
      contract: 'Public contract',
      tasks: [{ id: 'a', sources: ['source'], paths: ['out'], description: 'Port a', obligations: ['rule'] }],
    }],
  });
  const proposed = recordProposal(writer, { planId: 'current', plan });
  activatePlan(writer, proposed.revision);
  const initStep = startStep(writer, { stage: 0, kind: 'init', name: 'init', base });
  completeStep(writer, initStep.id, { result: base });
  const cp = recordCheckpoint(writer, { name: 'init', stage: 0, revision: base, stepId: initStep.id });
  initUnitState(writer, 'unit', base);
  initTaskState(writer, 'unit', 'a', base);
  const taskStep = startStep(writer, { stage: 3, kind: 'implement', name: 'task:a', unitId: 'unit', taskId: 'a', base });
  recordGateRuns(writer, taskStep.id, 'unit', [
    { name: 'build', severity: 'hard', passed: true, diagnostics: '', durationMs: 12 },
  ], 'unit');
  recordOutOfScopeEdits(writer, taskStep.id, { unitId: 'unit', taskId: 'a' }, [
    { path: 'shared/barrel.ts', justification: 'export helper' },
  ]);
  completeStep(writer, taskStep.id, { result: after });
  updateTaskState(writer, 'unit', 'a', { status: 'done', result: after });
  updateUnitState(writer, 'unit', { phase: 'done', current: after, merged: after });
  requestExport(db, 'head', cp, 'refs/heads/aamf', 'main');

  db.exec('BEGIN IMMEDIATE; UPDATE runs SET revision=500; DELETE FROM checkpoints');
  const run = inspect(file);
  db.exec('ROLLBACK');
  expect(run.head).toMatchObject({ id: cp.id, tree: 'tree', commit: 'main' });
  expect(run.activePlan).toMatchObject({ planId: 'current' });
  expect(run.unitStates).toMatchObject([{ unitId: 'unit', phase: 'done' }]);
  expect(run.taskStates).toMatchObject([{ unitId: 'unit', taskId: 'a', status: 'done' }]);
  expect(run.gateRuns).toMatchObject([{ gateName: 'build', durationMs: 12, passed: true, skipped: false }]);
  expect(run.outOfScopeEdits).toMatchObject([{ path: 'shared/barrel.ts', auditStatus: 'pending' }]);
  expect(run.exports).toMatchObject([{ oid: 'main', endedAt: null }]);
});

test('usage preserves partial measurements, session provenance and offline html round-trips cleanly', ({ onTestFinished }) => {
  const file = join(tmpdir(), `aamf-observability-${randomUUID()}.db`);
  const db = open(file);
  onTestFinished(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
  });
  const base = { commit: 'c0', tree: 't0' };
  const first = claim(db, {});
  const s1 = startStep(first, { stage: 1, kind: 'plan', name: 'plan', base });
  recordInvocation(first, {
    stepId: s1.id,
    id: 'inv-1',
    role: 'planner',
    job: 'proposal',
    model: 'model-a',
    prefixHash: 'p1',
    promptHash: 'q1',
    usage: { input: 100, output: 40, cacheRead: 70, cost: 0.2, coverage: 'partial' },
  });
  completeStep(first, s1.id, { result: base });
  finish(first, 'failed', 'PRIVATE');
  const writer = claim(db, {});
  const s2 = startStep(writer, { stage: 4, kind: 'parity-audit', name: 'parity:workspace', base });
  recordInvocation(writer, {
    stepId: s2.id,
    id: 'inv-2',
    role: 'auditor',
    job: 'parity',
    model: 'model-b',
    prefixHash: 'p2',
    promptHash: 'q2',
    usage: { input: 50, output: 10, coverage: 'partial' },
  });
  recordFindings(writer, s2.id, {}, [
    { code: 'bad', severity: 'major', category: 'parity', repairGroup: 'g1', message: '<script>alert(1)</script>', paths: ['a.ts'], obligations: [] },
  ]);
  failStep(writer, s2.id, 'Parity mismatch');
  const run = inspect(file);
  expect(run.usage).toMatchObject({
    calls: 2,
    cost: { total: 0.2, samples: 1 },
    cacheRead: { total: 70, samples: 1 },
    cacheWrite: { total: null, samples: 0 },
  });
  expect(run.bySession).toMatchObject([{ key: first.session, calls: 1 }, { key: writer.session, calls: 1 }]);
  expect(run.findings).toMatchObject([{ code: 'bad', repairGroup: 'g1', status: 'open' }]);
  const md = report(file);
  expect(md).toContain(first.session);
  const offline = html(file);
  expect(offline).toContain('data-live="false"');
  expect(offline).not.toContain('<script>alert');
  const embedded = offline.match(/id="snapshot">([^<]+)<\/script>/)![1];
  const manifest = parseExportManifest(JSON.parse(embedded));
  const pages = [...offline.matchAll(/data-export-page="\d+">([^<]+)<\/script>/g)].map(match => parseExportPage(JSON.parse(match[1])));
  expect(pages).toHaveLength(manifest.pages);
  expect(restoreExportRecords(pages.flatMap(page => page.records), manifest.shape)).toEqual(JSON.parse(JSON.stringify(run)));
  const script = offline.match(/<script>([\s\S]+?)<\/script>/)![1];
  expect(() => new Script(script)).not.toThrow();
});

test('a snapshot records rewind, retry and adopt generation transitions and interrupted sessions', ({ onTestFinished }) => {
  const file = join(tmpdir(), `aamf-observability-${randomUUID()}.db`);
  const db = open(file);
  onTestFinished(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
  });
  const crashed = claim(db, {});
  const writer = claim(db, {});
  const rev0 = { commit: 'c0', tree: 't0' };
  const rev1 = { commit: 'c1', tree: 't1' };
  const rev2 = { commit: 'c2', tree: 't2' };
  recordSource(writer, { fingerprint: 'src', baseline: null });
  const plan = proposal.parse({
    architecture: 'arch',
    obligations: [{ id: 'ob1', description: 'Preserve behavior' }],
    finalization: { tests: ['tests/app.test.ts'], documentation: ['README.md'] },
    units: [{ id: 'u', root: 'u', contract: 'c', tasks: [{ id: 'a', description: 'a', sources: ['a'], paths: ['u/a'], obligations: ['ob1'] }] }],
  });
  const prop = recordProposal(writer, { plan });
  activatePlan(writer, prop.revision);
  const cpInit = recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev0 });
  const cpSkel = recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev1, parent: cpInit.id });
  recordCheckpoint(writer, { name: 'unit:u', stage: 3, revision: rev2, parent: cpSkel.id });
  initUnitState(writer, 'u', rev1);
  updateUnitState(writer, 'u', { phase: 'done', current: rev2, merged: rev2 });
  initTaskState(writer, 'u', 'a', rev1);
  updateTaskState(writer, 'u', 'a', { status: 'done', result: rev2 });

  const w2 = rewindRun(writer, 'skeleton');
  const w3 = retryTarget(w2, 'task:a');
  recordAdoption(w3, { revision: rev2, boundary: 'adopted' });

  const run = inspect(file);
  const session = writer.session;
  expect(run.exports.map(e => ({ generation: e.generation, session: e.session, kind: e.kind, boundary: e.boundary }))).toEqual([
    { generation: 2, session, kind: 'rewind', boundary: 'skeleton' },
    { generation: 3, session, kind: 'retry', boundary: 'skeleton' },
    { generation: 4, session, kind: 'adopt', boundary: 'adopted' },
  ]);
  expect(run.sessions).toMatchObject([
    { id: crashed.session, ended: null, outcome: 'interrupted', interruptedAt: run.sessions[1].started },
    { id: session, ended: null, outcome: null, interruptedAt: null },
  ]);
});

test('loopback server rejects writes and streams complete revisions on commit', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { file, writer } = fixture(onTestFinished);
  const server = await serve(file, 0);
  try {
    const { address, port } = server.address() as AddressInfo;
    expect(address).toBe('127.0.0.1');
    const url = `http://${address}:${port}`;
    expect((await fetch(url, { method: 'POST' })).status).toBe(405);
    expect((await fetch(url, { headers: { Origin: 'https://example.org' } })).status).toBe(403);
    expect((await fetch(url + '/run.db')).status).toBe(404);
    expect(await (await fetch(url)).text()).toContain('data-live="true"');
    expect(await (await fetch(url + '/report.md')).text()).toBe(report(file));
    const snapshot = await (await fetch(url + '/api/snapshot')).json();
    const events = await openEventReader(url);
    expect(await events.next()).toEqual({ availability: 'ready', runId: snapshot.id, revision: snapshot.revision });
    finish(writer, 'completed');
    vi.advanceTimersToNextTimer();
    expect(await events.next()).toEqual({ availability: 'ready', runId: snapshot.id, revision: inspect(file).revision });
    await events.cancel();
  } finally {
    await server[Symbol.asyncDispose]();
  }
});

test('step detail is bounded and served on demand by the live server', async ({ onTestFinished }) => {
  const { file, writer } = fixture(onTestFinished);
  const s1 = startStep(writer, { stage: 3, kind: 'verify-repair', name: 'repair:1' });
  recordInvocation(writer, {
    stepId: s1.id,
    id: 'a',
    role: 'resolver',
    job: 'verify',
    model: 'test-model',
    prefixHash: 'p',
    promptHash: 'q',
    input: { task: 'BRIEF' },
    output: { status: 'failed', summary: 'failed', findings: [], outOfScopeEdits: [] },
    usage: { input: 30, output: 10 },
    metadata: { backend: 'claude', job: 'verify', retry: 'initial', toolsHash: 't1', environmentHash: 'e1' },
    error: 'BOOM',
  });
  recordGateRuns(writer, s1.id, 'unit', [
    { name: 'test', severity: 'hard', passed: false, diagnostics: 'x'.repeat(40_000), durationMs: 5, exitCode: 1 },
  ]);
  recordFindings(writer, s1.id, {}, [
    { code: 'bad', message: 'MESSAGE', severity: 'major', category: 'parity', paths: ['a.ts'], obligations: [] },
  ]);
  failStep(writer, s1.id, 'FEEDBACK');

  const s2 = startStep(writer, { stage: 3, kind: 'parity-audit', name: 'audit:noisy' });
  recordFindings(
    writer,
    s2.id,
    {},
    Array.from({ length: 6 }, (_, i) => ({
      code: `noisy-${i}`,
      message: 'y'.repeat(40_000),
      severity: 'major' as const,
      paths: [],
      obligations: [],
    })),
  );
  failStep(writer, s2.id, 'noisy');

  const [detail] = details(file, [s1.id]);
  expect(details(file, [s1.id, s2.id])[0]).toEqual(detail);
  const noisy = details(file, [s2.id])[0].findings.map(f => f.message.split('\n')[0].length);
  expect(noisy).toEqual([32_768, 32_768, 32_768, 32_768, 0, 0]);
  expect(details(file, [s2.id])[0].findings[5].message).toBe('\n… 40000 more characters');
  expect(detail.step.error).toBe('FEEDBACK');
  expect(detail.invocations[0]).toMatchObject({
    id: 'a',
    role: 'resolver',
    input: { task: 'BRIEF' },
    output: { status: 'failed' },
    error: 'BOOM',
    usage: { input: 30, output: 10 },
  });
  expect(detail.gateRuns[0]).toMatchObject({ gateName: 'test', passed: false, skipped: false, exitCode: 1 });
  expect(detail.gateRuns[0].diagnostics).toMatch(/^… 7232 earlier characters\n/);
  expect(detail.findings[0]).toMatchObject({ code: 'bad', message: 'MESSAGE', severity: 'major', paths: ['a.ts'] });
  expect(details(file, [])).toEqual([]);
  expect(details(file, [99])).toEqual([]);

  const server = await serve(file, 0);
  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    const served = await fetch(`${url}/api/attempts?ids=${s1.id}`);
    expect(served.status).toBe(200);
    expect(await served.json()).toMatchObject([{ step: { id: s1.id, error: 'FEEDBACK' } }]);
    const tooMany = Array.from({ length: 65 }, (_, i) => i + 1).join(',');
    for (const query of ['', '?ids=', '?ids=abc', '?ids=1,,2', '?ids=1;2', '?ids=-1', `?ids=${tooMany}`]) {
      expect((await fetch(`${url}/api/attempts${query}`)).status, query).toBe(400);
    }
    expect((await fetch(`${url}/api/attempts?ids=1`, { headers: { Origin: 'https://example.org' } })).status).toBe(403);
    expect((await fetch(`${url}/api/attempts?ids=1`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${url}/api/snapshot?ids=1`)).status).toBe(404);
    const response = { status: 0, setHeader() {}, writeHead(status: number) { this.status = status; return this; }, end() {} };
    server.emit('request', { headers: { host: `127.0.0.1:${port}` }, method: 'GET', url: 'http://[' }, response);
    expect(response.status).toBe(400);
    expect((await fetch(`${url}/api/attempts?ids=${s1.id}`)).status).toBe(200);
  } finally {
    await server[Symbol.asyncDispose]();
  }
});

test('inspection cannot initialize a missing state file', () => {
  const file = `.observability-${randomUUID()}.db`;
  expect(() => inspect(file)).toThrow();
  expect(existsSync(file)).toBe(false);
});

test('a live poll relies on the validation done at startup and still rejects a replaced ledger', ({ onTestFinished }) => {
  const { file, db } = fixture(onTestFinished);
  const run = inspect(file);
  db.exec("PRAGMA foreign_keys=OFF; INSERT INTO checkpoints(generation,name,stage,oid,created_at) VALUES(1,'bad',1,'missing-oid',1); PRAGMA foreign_keys=ON");
  expect(changed(file, run)).toBeNull();
  expect(() => inspect(file)).toThrow(/Corrupt/);
  db.exec('PRAGMA user_version=0');
  expect(() => changed(file, run)).toThrow(/Incompatible/);
});

test('loopback server streams liveness and phase changes without requiring a run.db revision bump', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const dir = mkdtempSync(join(tmpdir(), 'aamf-obs-live-'));
  const file = join(dir, 'run.db');
  const db = open(file);
  const first = claim(db, {});
  finish(first, 'failed', 'PRIVATE');
  const writer = claim(db, {});
  const releaseSession = acquireAdvisoryLock(join(dir, 'session.lock'), 'Migration session');
  let released = false;
  const unlock = () => {
    if (!released) {
      released = true;
      releaseSession();
    }
  };
  onTestFinished(() => {
    unlock();
    db.close();
    clearLiveStatus(file, process.pid);
    rmSync(dir, { recursive: true, force: true });
  });
  writeLiveStatus(file, {
    runId: writer.runId,
    session: writer.session,
    phase: 'indexing',
    stage: null,
    started: Date.now(),
    updated: Date.now(),
    pid: process.pid,
  });
  const server = await serve(file, 0);
  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    const initial = await (await fetch(`${url}/api/snapshot`)).json();
    expect(initial).toMatchObject({ liveness: 'running', live: { phase: 'indexing', stage: null } });
    const events = await openEventReader(url);
    expect(await events.next()).toEqual({
      availability: 'ready', runId: initial.id, revision: initial.revision,
      liveness: 'running', phase: 'indexing', stage: null,
    });
    writeLiveStatus(file, {
      runId: writer.runId,
      session: writer.session,
      phase: 'executing',
      stage: 1,
      started: Date.now(),
      updated: Date.now(),
      pid: process.pid,
    });
    vi.advanceTimersToNextTimer();
    expect(await events.next()).toEqual({
      availability: 'ready', runId: initial.id, revision: initial.revision,
      liveness: 'running', phase: 'executing', stage: 1,
    });
    unlock();
    vi.advanceTimersToNextTimer();
    expect(await events.next()).toEqual({
      availability: 'ready', runId: initial.id, revision: initial.revision,
      liveness: 'stopped', phase: null, stage: null,
    });
    const stopped = await (await fetch(`${url}/api/snapshot`)).json();
    expect(stopped).toMatchObject({ revision: initial.revision, liveness: 'stopped', live: null });
    await events.cancel();
  } finally {
    await server[Symbol.asyncDispose]();
  }
});

test('loopback server does not emit a duplicate SSE event when session.lock starts unlocked', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const dir = mkdtempSync(join(tmpdir(), 'aamf-obs-idle-'));
  const file = join(dir, 'run.db');
  const db = open(file);
  const writer = claim(db, {});
  finish(writer, 'completed');
  const releaseSession = acquireAdvisoryLock(join(dir, 'session.lock'), 'Migration session');
  releaseSession();
  onTestFinished(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const server = await serve(file, 0);
  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    const events = await openEventReader(url);
    const first = await events.next();
    expect(first).toEqual({
      availability: 'ready', runId: writer.runId, revision: inspect(file).revision,
      liveness: 'stopped', phase: null, stage: null,
    });
    vi.advanceTimersToNextTimer();
    finish(claim(db, {}), 'completed');
    vi.advanceTimersToNextTimer();
    const second = await events.next();
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(second.liveness).toBe('stopped');
    await events.cancel();
  } finally {
    await server[Symbol.asyncDispose]();
  }
});
