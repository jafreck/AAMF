import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Script } from 'node:vm';
import { expect, test, vi } from 'vitest';
import { details } from '../../../src/observability/detail.ts';
import { html, inspect, report, serve } from '../../../src/observability/index.ts';
import { changed } from '../../../src/observability/projection.ts';
import { parseExportManifest, parseExportPage, restoreExportRecords } from '../../../src/policy/observations.ts';
import { acquireSessionLock, clearLiveStatus, writeLiveStatus } from '../../../src/state/live.ts';
import { claim, finish, open, write } from '../../../src/state/schema.ts';
import { SEED_ACCEPTED_STREAMS, SEED_PRIVATE_DETAIL, SEED_PRIVATE_USAGE, SEED_RESTARTS } from '../../sql.generated.ts';

function fixture(cleanup: (fn: () => void) => void) {
  const file = `.observability-${randomUUID()}.db`;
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

test('a snapshot ignores uncommitted changes and follows accepted streams, not insertion order', ({ onTestFinished }) => {
  const { file, db, writer } = fixture(onTestFinished);
  write(writer, db => {
    db.exec(SEED_ACCEPTED_STREAMS);
    const plan = { architecture: 'PRIVATE', obligations: [{ id: 'rule', description: 'PRIVATE' }],
      finalization: { tests: ['tests'], documentation: ['docs'] },
      units: [{ id: 'unit', mode: 'wide', root: '.', contract: 'PRIVATE', wiring: { a: 'PRIVATE' },
        tasks: [{ id: 'a', sources: ['source'], paths: ['out'], description: 'PRIVATE', obligations: ['rule'] }] }] };
    db.prepare(`INSERT INTO plans VALUES('current','src',?,1),('obsolete','src',?,3)`)
      .run(JSON.stringify(plan), JSON.stringify(plan));
    db.exec(`UPDATE work SET plan='current' WHERE id='t';
      INSERT INTO obligations VALUES('current','rule','PRIVATE'),('obsolete','rule','PRIVATE');
      INSERT INTO witnesses VALUES(2,'current','rule',1)`);
  });
  db.exec('BEGIN IMMEDIATE; UPDATE run SET revision=500; DELETE FROM applicable');
  const run = inspect(file);
  db.exec('ROLLBACK');
  expect(run.revision).toBe(4);
  expect(run.head).toMatchObject({ id: 1, tree: 'tree', oid: 'main' });
  expect(run.plan).toMatchObject({ id: 'current', units: [{ published: null, tasks: [{ id: 'a', acceptance: 2 }] }] });
  expect(run.dependencies).toMatchObject([{ work: 't', version: 1 }]);
  expect(run.verifications).toMatchObject([{ subject: 'pure', actual: 'actual' }]);
  expect(run.gates).toMatchObject([{ durationMs: 12, passed: 1 }]);
  expect(run.exports).toMatchObject([{ oid: 'main', ended: null }]);
  expect(run.assurance).toEqual([{ name: 'rule', witnessed: true, atHead: false }]);
  expect(JSON.stringify(run)).not.toContain('PRIVATE');
  write(writer, db => db.exec('DELETE FROM applicable WHERE acceptance=2'));
  const after = inspect(file);
  expect(after.assurance[0].witnessed).toBe(false);
  expect(after.plan?.units[0].tasks[0].acceptance).toBeNull();
});

test('usage preserves partial measurements and session provenance without leaking private data', ({ onTestFinished }) => {
  const { file, writer, first } = fixture(onTestFinished);
  write(writer, db => db.exec(SEED_PRIVATE_USAGE));
  const run = inspect(file);
  expect(run.usage).toMatchObject({ calls: 2, cost: { total: 0.2, samples: 1 },
    cacheRead: { total: 70, samples: 1 }, cacheWrite: { total: null, samples: 0 } });
  expect(run.bySession).toMatchObject([{ key: first.session, calls: 1 }, { key: writer.session, calls: 1 }]);
  expect(run.repairs).toMatchObject([{ finding: 1, acceptance: null }]);
  expect(run.convergence).toMatchObject([{ attempt: 1, findings: ['bad'] }, { attempt: 2, resolvers: [2] }]);
  const md = report(file);
  expect(md).toContain(first.session);
  expect(md).toContain('Convergence');
  const offline = html(file);
  expect(offline).toContain('data-live="false"');
  for (const output of [md, offline]) {
    expect(output).not.toContain('PRIVATE');
    expect(output).not.toContain('<script>alert');
  }
  const embedded = offline.match(/id="snapshot">([^<]+)<\/script>/)![1];
  const manifest = parseExportManifest(JSON.parse(embedded));
  const pages = [...offline.matchAll(/data-export-page="\d+">([^<]+)<\/script>/g)].map(match => parseExportPage(JSON.parse(match[1])));
  expect(pages).toHaveLength(manifest.pages);
  expect(restoreExportRecords(pages.flatMap(page => page.records), manifest.shape)).toEqual(JSON.parse(JSON.stringify(run)));
  const script = offline.match(/<script>([\s\S]+?)<\/script>/)![1];
  expect(() => new Script(script)).not.toThrow();
});

test('a snapshot names how each generation started and when a session was found interrupted', ({ onTestFinished }) => {
  const file = `.observability-${randomUUID()}.db`;
  const db = open(file);
  onTestFinished(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
  });
  const crashed = claim(db, {});
  const writer = claim(db, {});
  write(writer, db => db.exec(SEED_RESTARTS));
  const run = inspect(file);
  const session = writer.session;
  expect(run.invalidations).toEqual([
    { generation: 2, session, kind: 'rewind', boundary: 'skeleton', acceptance: 1, selected: null },
    { generation: 3, session, kind: 'retry', boundary: 'skeleton', acceptance: 1, selected: 'task:a' },
    { generation: 4, session, kind: 'adopt', boundary: 'cut:u', acceptance: 2, selected: 'adopt:u' },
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
    const stream = await fetch(url + '/events', { signal: AbortSignal.timeout(4000) });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let data = '';
    async function next() {
      while (!data.includes('\n\n')) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Unexpected end of stream');
        data += value;
      }
      const event = data.slice(0, data.indexOf('\n\n'));
      data = data.slice(event.length + 2);
      return JSON.parse(event.split('data: ')[1]);
    }
    expect(await next()).toEqual({ availability: 'ready', runId: snapshot.id, revision: snapshot.revision });
    finish(writer, 'completed');
    vi.advanceTimersToNextTimer();
    expect(await next()).toEqual({ availability: 'ready', runId: snapshot.id, revision: inspect(file).revision });
    await reader.cancel();
  } finally {
    await server[Symbol.asyncDispose]();
  }
});

test('attempt detail is bounded private text served only on demand by the live server', async ({ onTestFinished }) => {
  const { file, writer } = fixture(onTestFinished);
  write(writer, db => {
    db.exec(SEED_PRIVATE_DETAIL);
    db.prepare(`INSERT INTO gates(verification,name,passed,diagnostics,duration,exitCode) VALUES(1,'test',0,?,5,1)`)
      .run('x'.repeat(40_000));
    db.exec(`INSERT INTO attempts SELECT 2,'w',owner,3,4,'failed',NULL,NULL FROM run`);
    for (let id = 10; id < 16; id++) {
      db.prepare(`INSERT INTO findings(id,attempt,code,message,paths,obligations) VALUES(?,2,?,?,'[]','[]')`).run(id, `noisy-${id}`, 'y'.repeat(40_000));
    }
  });
  const [detail] = details(file, [1]);
  expect(details(file, [1, 2])[0]).toEqual(detail);
  const noisy = details(file, [2])[0].findings.map(f => f.message.split('\n')[0].length);
  expect(noisy).toEqual([32_768, 32_768, 32_768, 32_768, 0, 0]);
  expect(details(file, [2])[0].findings[5].message).toBe('\n… 40000 more characters');
  expect(detail.feedback).toBe('FEEDBACK');
  expect(detail.assignments[0]).toMatchObject({ role: 'resolver', input: { task: 'BRIEF' }, result: { status: 'failed' },
    invocations: [{ id: 'a', error: 'BOOM', metadata: { retries: 2 }, usage: { turns: 3 } }] });
  expect(JSON.stringify(detail.assignments[0].input)).not.toContain('HIDDEN');
  expect(detail.gates[0]).toMatchObject({ name: 'test', passed: false, exitCode: 1 });
  expect(detail.gates[0].diagnostics).toMatch(/^… 7232 earlier characters\n/);
  expect(detail.findings[0]).toMatchObject({ code: 'bad', message: 'MESSAGE', severity: 'high', paths: ['a.ts'] });
  expect(details(file, [])).toEqual([]);
  expect(details(file, [99])).toEqual([]);

  const server = await serve(file, 0);
  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    const served = await fetch(`${url}/api/attempts?ids=1`);
    expect(served.status).toBe(200);
    expect(await served.json()).toMatchObject([{ id: 1, feedback: 'FEEDBACK' }]);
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
    expect((await fetch(`${url}/api/attempts?ids=1`)).status).toBe(200);
    for (const path of ['/api/snapshot', '/report.md', '/']) {
      expect(await (await fetch(url + path)).text(), path).not.toMatch(/FEEDBACK|BRIEF|BOOM|MESSAGE|xxxx/);
    }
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
  db.exec("PRAGMA foreign_keys=OFF; INSERT INTO effects VALUES(999,'head'); PRAGMA foreign_keys=ON");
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
  const releaseSession = acquireSessionLock(file);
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
    const stream = await fetch(`${url}/events`, { signal: AbortSignal.timeout(4000) });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let data = '';
    async function next() {
      while (!data.includes('\n\n')) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Unexpected end of stream');
        data += value;
      }
      const event = data.slice(0, data.indexOf('\n\n'));
      data = data.slice(event.length + 2);
      return JSON.parse(event.split('data: ')[1]);
    }
    expect(await next()).toEqual({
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
    expect(await next()).toEqual({
      availability: 'ready', runId: initial.id, revision: initial.revision,
      liveness: 'running', phase: 'executing', stage: 1,
    });
    unlock();
    vi.advanceTimersToNextTimer();
    expect(await next()).toEqual({
      availability: 'ready', runId: initial.id, revision: initial.revision,
      liveness: 'stopped', phase: null, stage: null,
    });
    const stopped = await (await fetch(`${url}/api/snapshot`)).json();
    expect(stopped).toMatchObject({ revision: initial.revision, liveness: 'stopped', live: null });
    await reader.cancel();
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
  const releaseSession = acquireSessionLock(file);
  releaseSession();
  onTestFinished(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const server = await serve(file, 0);
  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    const stream = await fetch(`${url}/events`, { signal: AbortSignal.timeout(4000) });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let data = '';
    async function next() {
      while (!data.includes('\n\n')) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Unexpected end of stream');
        data += value;
      }
      const event = data.slice(0, data.indexOf('\n\n'));
      data = data.slice(event.length + 2);
      return JSON.parse(event.split('data: ')[1]);
    }
    const first = await next();
    expect(first).toEqual({
      availability: 'ready', runId: writer.runId, revision: 2,
      liveness: 'stopped', phase: null, stage: null,
    });
    vi.advanceTimersToNextTimer();
    const updated = writer.session;
    expect(updated).toBeTruthy();
    finish(claim(db, {}), 'completed');
    vi.advanceTimersToNextTimer();
    const second = await next();
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(second.liveness).toBe('stopped');
    await reader.cancel();
  } finally {
    await server[Symbol.asyncDispose]();
  }
});
