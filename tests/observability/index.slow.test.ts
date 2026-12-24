import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Script } from 'node:vm';
import { expect, test, vi } from 'vitest';
import { details } from '../../src/observability/detail.ts';
import { html, inspect, report, serve } from '../../src/observability/index.ts';
import { changed } from '../../src/observability/projection.ts';
import { parseExportManifest, parseExportPage, restoreExportRecords } from '../../src/policy/observations.ts';
import { claim, finish, open, write } from '../../src/state/schema.ts';
import { SEED_ACCEPTED_STREAMS, SEED_PRIVATE_DETAIL, SEED_PRIVATE_USAGE, SEED_RESTARTS } from '../sql.generated.ts';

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
    db.prepare(`INSERT INTO plan_revisions(revision,plan_id,kind,source_fingerprint,attempt,acceptance,plan_json,reason,created_at)
      VALUES(1,'current','plan','src',1,1,?,'init',1),(2,'obsolete','plan','src',3,3,?,'old',2)`)
      .run(JSON.stringify(plan), JSON.stringify(plan));
    db.exec(`UPDATE work_items SET plan='current' WHERE id='t';
      UPDATE decisions SET active=0 WHERE id=2;
      UPDATE decisions SET active=1,lineage_json='{"witnesses":[{"plan":"current","obligation":"rule","verification":1}]}' WHERE id=2`);
  });
  db.exec('BEGIN IMMEDIATE; UPDATE run SET revision=500; UPDATE decisions SET active=0');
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
  write(writer, db => db.exec('UPDATE decisions SET active=0 WHERE id=2'));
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
    db.prepare('UPDATE verifications SET ended=2,gates_json=? WHERE id=1')
      .run(JSON.stringify([{ name: 'test', passed: false, diagnostics: 'x'.repeat(40_000), durationMs: 5, exitCode: 1 }]));
    db.exec(`INSERT INTO attempts(id,work,session,started,ended,outcome) SELECT 2,'w',owner,3,4,'failed' FROM run`);
    for (let id = 10; id < 16; id++) {
      db.prepare(`INSERT INTO findings(id,attempt,work,alias,code,message,paths,obligations) VALUES(?,2,'w',?,?,?,'[]','[]')`)
        .run(id, `finding-${id}`, `noisy-${id}`, 'y'.repeat(40_000));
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
  expect(detail.gates[0].diagnostics).toMatch(/\n… 7232 more characters$/);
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
  db.exec(`PRAGMA foreign_keys=OFF;
    INSERT INTO findings(attempt,work,alias,code,message,paths,obligations) VALUES(999,'x','a','c','m','[]','[]');
    PRAGMA foreign_keys=ON`);
  expect(changed(file, run)).toBeNull();
  expect(() => inspect(file)).toThrow(/Corrupt/);
  db.exec('PRAGMA user_version=0');
  expect(() => changed(file, run)).toThrow(/Incompatible/);
});
