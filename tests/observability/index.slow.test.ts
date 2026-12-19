import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { Script } from 'node:vm';
import { expect, test, vi } from 'vitest';
import { details } from '../../src/observability/detail.ts';
import { html, inspect, report, serve } from '../../src/observability/index.ts';
import { changed } from '../../src/observability/projection.ts';
import { claim, finish, open, write } from '../../src/state/schema.ts';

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
    db.exec(`
      INSERT INTO sources(fingerprint,baseline,digest) VALUES('src',NULL,'digest');
      INSERT INTO objects VALUES('main','tree'),('feature','pure'),('wired','actual');
      INSERT INTO work VALUES
        ('p',1,1,'plan','head',NULL,NULL,NULL,'plan','[]','profile'),
        ('t',1,3,'task:a','private:unit',NULL,NULL,NULL,'task','[]','profile'),
        ('x',2,1,'plan','head',NULL,NULL,NULL,'plan','[]','profile');
      INSERT INTO attempts SELECT 1,'p',owner,1,2,'accepted',NULL,'main' FROM run;
      INSERT INTO attempts SELECT 2,'t',owner,3,4,'accepted',NULL,'feature' FROM run;
      INSERT INTO attempts SELECT 3,'x',owner,5,6,'accepted',NULL,'wired' FROM run;
      INSERT INTO acceptances VALUES(1,1,'administrative','main',2),(2,2,'retain','feature',4),(3,3,'administrative','wired',6);
      INSERT INTO effects VALUES(1,'head'),(2,'private:unit'),(3,'head');
      INSERT INTO applicable VALUES(1),(2);
      INSERT INTO candidates(attempt,oid,wired) VALUES(2,'feature','wired');
      INSERT INTO verifications(id,attempt,kind,subject,actual,started,ended,profile)
        VALUES(1,2,'audit','pure','actual',3,4,'profile');
      INSERT INTO gates(verification,name,passed,diagnostics,duration) VALUES(1,'audit',1,'PRIVATE',12);
      INSERT INTO exports(id,oid,ref,started) VALUES(1,'main','refs/heads/result',1);
      INSERT INTO dependencies VALUES('t','head',1);
    `);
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
  write(writer, db => {
    db.exec(`
      INSERT INTO work VALUES('w',1,4,'oracle','head',NULL,NULL,NULL,'workspace','[]','profile');
      INSERT INTO attempts SELECT 1,'w',id,1,2,'failed','PRIVATE',NULL FROM sessions WHERE ended IS NOT NULL;
      INSERT INTO attempts SELECT 2,'w',owner,3,NULL,NULL,NULL,NULL FROM run;
      INSERT INTO assignments VALUES(1,1,'auditor','tree','PRIVATE','{"status":"failed","summary":"PRIVATE"}'),
        (2,2,'resolver','tree','PRIVATE',NULL);
      INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt,input,output,cacheRead,cacheWrite,cost,error) VALUES
        ('a',1,1,2,'</script><script>alert(1)</script>','PRIVATE','PRIVATE',100,12,70,NULL,0.2,'PRIVATE'),
        ('b',2,3,NULL,'model','PRIVATE','PRIVATE',NULL,NULL,NULL,NULL,NULL,NULL);
      INSERT INTO findings(id,attempt,code,message,paths,obligations) VALUES(1,1,'bad','PRIVATE','["file"]','[]');
      INSERT INTO repairs VALUES('w',1);
    `);
  });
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
  expect(JSON.parse(embedded)).toEqual(JSON.parse(JSON.stringify(run)));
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
  write(writer, db => {
    db.exec(`
      INSERT INTO objects VALUES('o','tree');
      INSERT INTO work VALUES('w',1,2,'skeleton','head',NULL,NULL,NULL,'scaffold','[]','profile');
      INSERT INTO attempts SELECT 1,'w',owner,1,2,'accepted',NULL,'o' FROM run;
      INSERT INTO attempts SELECT 2,'w',owner,3,4,'accepted',NULL,'o' FROM run;
      INSERT INTO acceptances VALUES(1,1,'publish','o',2),(2,2,'publish','o',4);
      INSERT INTO boundaries VALUES(1,'skeleton',NULL),(2,'cut:u',1);
      INSERT INTO recovery_intents SELECT 2,1,NULL,owner,1,'profile','installed',NULL FROM run;
      INSERT INTO recovery_intents SELECT 3,1,'task:a',owner,1,'profile','installed',NULL FROM run;
      INSERT INTO invalidations SELECT 2,1,NULL,owner FROM run;
      INSERT INTO invalidations SELECT 3,1,'task:a',owner FROM run;
      INSERT INTO invalidations SELECT 4,2,'adopt:u',owner FROM run;
    `);
  });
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
    expect(await next()).toEqual(snapshot);
    finish(writer, 'completed');
    vi.advanceTimersToNextTimer();
    expect(await next()).toMatchObject({ revision: inspect(file).revision, owner: null });
    await reader.cancel();
  } finally {
    await server[Symbol.asyncDispose]();
  }
});

test('attempt detail is bounded private text served only on demand by the live server', async ({ onTestFinished }) => {
  const { file, writer } = fixture(onTestFinished);
  write(writer, db => {
    db.exec(`
      INSERT INTO objects VALUES('main','tree'),('feature','pure'),('wired','actual');
      INSERT INTO work VALUES('w',1,4,'oracle','head',NULL,NULL,NULL,'workspace','[]','profile');
      INSERT INTO attempts SELECT 1,'w',owner,1,2,'failed','FEEDBACK',NULL FROM run;
      INSERT INTO assignments VALUES(1,1,'resolver','tree','{"task":"BRIEF","context":"HIDDEN"}','{"status":"failed"}');
      INSERT INTO invocations(id,assignment,started,ended,model,prefix,prompt,input,output,cost,error,metadata,usage)
        VALUES('a',1,1,2,'model','p','q',1,2,0.1,'BOOM','{"retries":2}','{"turns":3}');
      INSERT INTO candidates(attempt,oid,wired) VALUES(1,'feature','wired');
      INSERT INTO verifications(id,attempt,kind,subject,actual,started,ended,profile)
        VALUES(1,1,'oracle','pure','actual',1,2,'profile');
      INSERT INTO findings(id,attempt,code,message,paths,obligations,severity) VALUES(1,1,'bad','MESSAGE','["a.ts"]','[]','high');
    `);
    db.prepare(`INSERT INTO gates(verification,name,passed,diagnostics,duration,exitCode) VALUES(1,'test',0,?,5,1)`)
      .run('x'.repeat(40_000));
    db.exec(`INSERT INTO attempts SELECT 2,'w',owner,3,4,'failed',NULL,NULL FROM run`);
    for (let id = 10; id < 16; id++) {
      db.prepare(`INSERT INTO findings(id,attempt,code,message,paths,obligations) VALUES(?,2,?,?,'[]','[]')`).run(id, `noisy-${id}`, 'y'.repeat(40_000));
    }
  });
  const [detail] = details(file, [1]);
  expect(details(file, [1, 2])[0]).toEqual(detail);
  // Each attempt's text is bounded on its own; what is left out is counted.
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
    // A request target that is not a URL is rejected without disturbing the server.
    const raw = await new Promise<string>((resolve, reject) => {
      let data = '';
      const socket = connect(port, '127.0.0.1', () => socket.write(`GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
      socket.on('data', chunk => { data += String(chunk); }).on('end', () => resolve(data)).on('error', reject);
    });
    expect(raw).toMatch(/^HTTP\/1\.1 400 /);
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
