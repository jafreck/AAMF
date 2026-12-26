import { fixture, request, task, unit } from './units-fixture.ts';
import * as decisions from '../../src/state/accept.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { materialize } from '../../src/agents/roles.ts';
import { result } from '../../src/contracts.ts';
import { accepted, required, tip } from '../../src/state/identity.ts';
import { readAttemptDetails, readFacts } from '../../src/state/read-facts.ts';
import { readSpillovers } from '../../src/state/spillovers.ts';

it('limits implementation context to the assigned task even when the unit has dependencies', async () => {
  const f = await fixture([unit('library'), unit('consumer', ['library'])]);
  await f.execute('run', 'unit:consumer');
  const request = f.calls.find(a => a.role === 'implementer' && a.scope.includes('consumer/module'));
  expect(request?.context).toBe('make-consumer.ts');
  expect(request?.instructions).toContain('consumer API');
  expect(request?.instructions).not.toContain('library API');
});

it('shares the same architecture and role bytes across sibling units and resumed work', async () => {
  const run = async (resume: boolean) => {
    const f = await fixture([unit('first'), unit('second', ['first'])]);
    if (resume) await f.execute('run', 'unit:first');
    await f.execute(resume ? 'resume' : 'run', 'unit:second');
    const prompts = f.calls.map(a => materialize(f.spec, a));
    for (const request of prompts.filter(p => p.work.role !== 'planner')) {
      expect(request.work.architecture).toBe('Keep public entry points');
    }
    const [first, second] = prompts.filter(p => p.work.role === 'implementer' && p.work.job === 'task');
    expect(first.work.target).not.toBe(second.work.target);
    expect(first.prefix).toBe(second.prefix);
    expect(first.prefix).not.toContain('first API');
    return second.prefix;
  };
  expect(await run(true)).toBe(await run(false));
});

it('scopes retry guidance to the retry session as an explicit assignment instruction', async () => {
  const f = await fixture([unit('lib')]);
  f.spec.guidance = ['Design one crate for the library.'];
  await f.execute('run', 'unit:lib');
  const initial = f.calls.map(a => materialize(f.spec, a));
  expect(initial.find(p => p.work.role === 'planner')?.prompt).toContain('Design one crate for the library.');
  expect(initial.find(p => p.work.role === 'implementer' && p.work.job === 'scaffold')?.prompt).toContain('Design one crate for the library.');
  expect(initial.find(p => p.work.role === 'implementer' && p.work.job === 'task')?.prompt).not.toContain('Design one crate for the library.');

  const before = f.calls.length;
  await f.execute({ retry: 'unit:lib', guidance: ['Prefer atomic file replacement.'] }, 'unit:lib');
  const retried = f.calls.slice(before).map(a => materialize(f.spec, a));
  expect(retried.length).toBeGreaterThan(0);
  for (const request of retried) {
    expect(request.work.retryGuidance).toEqual(['Prefer atomic file replacement.']);
  }
  expect(retried[0].prompt).toContain('Prefer atomic file replacement.');
  expect(f.spec.guidance).toEqual(['Design one crate for the library.']);
});

it('carries a rejected implementation question exactly once without treating it as resolver authority', async () => {
  const f = await fixture([unit('lib'), unit('unrelated')]);
  f.intercept.writer = async a => {
    if (a.job === 'scaffold') return undefined;
    if (a.attempt === 1) return result.parse({ status: 'failed', summary: 'Clarify',
      findings: [{ id: 'rounding', message: 'Round fractions?', paths: ['lib/module'], obligations: ['behavior'] }] });
    expect(a.role).toBe('implementer');
    expect(a.previous).toMatchObject({ error: 'Edit rejected: Clarify', findings: [{ message: 'Round fractions?' }] });
    expect(a.findings).toEqual([]);
    expect(a.instructions).not.toContain('unrelated');
  };
  await f.execute('run', 'unit:lib');
  expect(f.calls.filter(a => a.role === 'implementer' && a.job === 'task')).toHaveLength(2);
});

it('shows a re-auditor the repaired file, not the full local repair grant', async () => {
  const f = await fixture([{ ...unit('lib'), tasks: [
    { ...task('make-lib', 'lib/module'), paths: ['lib/module', 'lib/unused'] },
  ] }]);
  let rejected = false;
  f.intercept.auditor = async a => {
    if (a.job === 'audit' && !rejected) {
      rejected = true;
      return result.parse({
        status: 'failed', summary: 'missing edge case', checkedFiles: a.scope,
        findings: [{ id: 'edge', message: 'handle edge case', paths: ['lib/module', 'lib/unused'], obligations: [] }],
      });
    }
    return undefined;
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.role !== 'resolver') return undefined;
    await writeFile(join(cwd, 'lib/module'), 'fixed');
    return result.parse({ status: 'pass', summary: 'fixed', outputFiles: ['lib/module'] });
  };
  await f.execute('run', 'unit:lib');
  expect(f.calls.find(a => a.role === 'resolver')?.scope).toEqual(['lib/module', 'lib/unused']);
  expect(f.calls.find(a => a.job === 'confirmation')).toMatchObject({
    scope: ['lib/module'], findings: [{ id: 'finding-1', paths: ['lib/module'] }],
  });
});

it('replays real recorded leaf assignments at width one after reversed parallel acceptance', async () => {
  const units = [{ ...unit('lib'), tasks: [
    { ...task('heavy', 'lib/heavy'), estimatedLines: 100 }, task('light', 'lib/light'),
  ] }, unit('sibling'), unit('finish', ['lib', 'sibling'])];
  const parallel = await fixture(units);
  const light = Promise.withResolvers<void>();
  const accept = decisions.accept;
  const listener = vi.spyOn(decisions, 'accept').mockImplementation((...args) => {
    const decision = accept(...args);
    if (decision.name === 'task:light') light.resolve();
    return decision;
  });
  parallel.intercept.writer = async work => {
    if (work.scope[0] === 'lib/heavy') await light.promise;
  };
  const expected = await parallel.execute('run', 'unit:finish');
  listener.mockRestore();
  using db = parallel.read();
  expect(accepted(db, 'task:light')!.id).toBeLessThan(accepted(db, 'task:heavy')!.id);
  const replayDir = join(parallel.spec.pipeline.stateDir, 'recordings');
  await mkdir(replayDir);
  const records = db.prepare('SELECT input,result FROM assignments').all();
  for (const row of records) {
    const prompt = materialize(parallel.spec, JSON.parse(String(row.input)));
    const answer = result.parse(JSON.parse(String(row.result)));
    const files = Object.fromEntries((answer.outputFiles ?? []).map(path => [path, parallel.show(expected.commit, path)]));
    await writeFile(join(replayDir, `${prompt.promptHash}.json`), JSON.stringify({ result: answer, files }));
  }

  const serial = await fixture(units, 1, 1);
  serial.spec.agents.runtime = 'replay';
  serial.spec.agents.replayDir = replayDir;
  const replayed = await serial.execute('run', 'unit:finish');
  using replay = serial.read();
  expect(accepted(replay, 'task:heavy')!.id).toBeLessThan(accepted(replay, 'task:light')!.id);
  for (const ledger of [db, replay]) {
    const skeleton = accepted(ledger, 'skeleton')!;
    expect(accepted(ledger, 'task:make-sibling')!.base).toBe(skeleton.id);
  }
  expect(replayed.tree).toBe(expected.tree);
  expect(readFacts(replay).invocations.filter(row => row.hasError === 0)).toHaveLength(records.length);
});

it('overlaps independent units, joins a wide diamond with ordered overlapping paths, and stops at its closure', async () => {
  const f = await fixture([
    { ...unit('a'), tasks: [
      task('seed', 'a/value'), task('left', 'a/value', ['seed']), task('right', 'a/right', ['seed']),
      task('join', 'a/join', ['right', 'left']),
    ] },
    unit('b'), unit('finish', ['a', 'b']), unit('later', ['finish']),
  ]);
  const started = Promise.withResolvers<void>();
  const fast = Promise.withResolvers<void>();
  f.intercept.writer = async (a, cwd) => {
    const [file] = a.scope;
    const read = (file: string) => readFileSync(join(cwd, file), 'utf8');
    if (file === 'a/value' && !existsSync(join(cwd, file))) {
      started.resolve();
      await fast.promise;
      return 'seed';
    }
    if (file === 'b/module') {
      await started.promise;
      fast.resolve();
    }
    if (file === 'a/value' || file === 'a/right') expect(read('a/value')).toBe('seed');
    if (file === 'a/join') expect([read('a/value'), read('a/right')]).toEqual(['a/value', 'a/right']);
    if (file === 'finish/module') expect([read('a/join'), read('b/module')]).toEqual(['a/join', 'b/module']);
    return undefined;
  };
  const head = await f.execute('run', 'unit:finish');
  expect(f.peak()).toBe(2);
  expect(f.show(head.commit, 'a/value')).toBe('a/value');
  expect(f.calls.some(a => a.job === 'integrate')).toBe(false);
  using db = f.read();
  const facts = readFacts(db);
  expect(accepted(db, 'publish:later')).toBeUndefined();
  expect(tip(db, 'leaf:seed')).toBeUndefined();
  expect(facts.boundaries.filter(row => row.name.startsWith('cut:')).map(row => row.name))
    .toEqual(['cut:a', 'cut:b', 'cut:finish']);
  expect(facts.compositions.filter(row => row.work === accepted(db, 'integrate:a')!.work)).toHaveLength(4);
});

it('prioritizes the weighted leaf at width one and allows deliverable content without byte-inequality rejection', async () => {
  const f = await fixture([{
    ...unit('lib'), wiring: { 'lib/index.ts': 'temporary' },
    tasks: [task('light', 'lib/light'), { ...task('heavy', 'lib/heavy'), estimatedLines: 100 }],
  }], 1, 1);
  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await mkdir(join(cwd, 'lib'), { recursive: true });
      await writeFile(join(cwd, 'lib/index.ts'), 'export {};\n');
      await writeFile(join(cwd, 'package.json'), '{"name":"units","private":true,"type":"module"}\n');
      return result.parse({ status: 'pass', summary: 'scaffolded', outputFiles: ['package.json', 'lib/index.ts'] });
    }
    if (a.job === 'integrate' && a.scope.length === 1 && a.scope[0] === 'lib/index.ts') return 'temporary';
    if (a.job === 'integrate' && a.scope[0] === 'lib') {
      return result.parse({ status: 'pass', summary: 'ready to publish', outputFiles: [] });
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:lib');
  expect(f.show(head.commit, 'lib/index.ts')).toBe('temporary');
  expect(f.edits).toEqual(['lib/heavy', 'lib/light', 'lib/index.ts']);
  using db = f.read();
  const facts = readFacts(db);
  expect(required(db).name).toBe('publish:lib');
  expect(facts.verifications.filter(row => row.subject !== row.actual && row.kind === 'task')).toHaveLength(2);
  expect(facts.work.find(row => row.name === 'task:heavy')?.policy).toBe('task');
  expect(db.prepare(`SELECT path FROM audit_files f JOIN verifications v ON v.id=f.verification
    WHERE v.attempt=? AND path='lib/heavy'`).get(accepted(db, 'integrate:lib')!.attempt)).toEqual({ path: 'lib/heavy' });
});

it('recovers an interrupted API reservation, rechecks dependents and advances certificates without inventing edits', async () => {
  const f = await fixture([unit('lib'), unit('client', ['lib']), unit('consumer', ['client', 'lib'])]);
  const abort = new AbortController();
  f.intercept.writer = async (a, cwd) => {
    if (a.scope[0] === 'consumer/module' && !existsSync(join(cwd, 'lib/api'))) {
      return { ...request('lib'), findings: [{ id: 'missing', message: 'needs a typed export', paths: ['consumer/module'], obligations: [] }] };
    }
    if (a.job === 'integrate' && JSON.parse(a.instructions).requester && !abort.signal.aborted) abort.abort();
    return undefined;
  };
  await expect(f.execute('run', 'unit:consumer', abort.signal)).rejects.toThrow();
  {
    using db = f.read();
    expect(required(db).name).toBe('publish:client');
    expect(db.prepare('SELECT upstream FROM api_requests JOIN api_reservations ON request=id').all())
      .toEqual([{ upstream: 'lib' }]);
  }
  const final = await f.execute('resume', 'unit:consumer');
  const resumed = f.calls.filter(a => a.job === 'integrate' && JSON.parse(a.instructions).requester).at(-1);
  expect(JSON.parse(resumed!.instructions)).toMatchObject({
    reason: 'Add a typed entry point',
    proposal: { summary: 'missing upstream function', findings: [{ id: 'missing', message: 'needs a typed export' }] },
  });
  expect(resumed?.findings).toEqual([]);
  expect(f.show(final.commit, 'lib/api')).toBe('lib/api');
  using db = f.read();
  expect(required(db, 'unit:lib').id).toBe(final.id);
  expect(required(db, 'unit:client').id).toBe(final.id);
  expect(db.prepare("SELECT version FROM certificates WHERE unit='client' AND acceptance=?").get(final.id)?.version)
    .toBe(accepted(db, 'publish:client')!.id);
  expect(db.prepare("SELECT certificate FROM certificate_dependencies WHERE acceptance=? AND unit='client'").get(final.id))
    .toEqual({ certificate: final.id });
  expect(db.prepare('SELECT count(*) n FROM api_reservations').get()?.n).toBe(1);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it.each(['unrelated', 'exhausted'])('does not convert a blocked %s API request to a local retry', async reason => {
  const f = await fixture([unit('lib'), unit('client', ['lib'])], 0);
  f.intercept.writer = async a => a.scope[0] === 'client/module' ? request(reason === 'unrelated' ? 'client' : 'lib') : undefined;
  for (const action of ['run', 'resume'] as const) {
    await expect(f.execute(action, 'unit:client')).rejects.toThrow(reason === 'unrelated' ? /Unauthorized API/ : /API evolution budget/);
  }
  expect(f.calls.filter(a => a.role === 'implementer' && a.scope[0] === 'client/module')).toHaveLength(1);
  expect(f.edits).toEqual(['lib/module']);
  using db = f.read();
  expect(accepted(db, 'publish:client')).toBeUndefined();
  expect(db.prepare('SELECT count(*) n FROM api_reservations').get()?.n).toBe(0);
});

it('does not overwrite a newer upstream when resuming a conflicting retained proposal', async () => {
  const f = await fixture([unit('lib'), { ...unit('a', ['lib']), evolves: ['lib'] },
    { ...unit('b', ['lib']), evolves: ['lib'] }], 2);
  const abort = new AbortController();
  f.intercept.writer = async a => {
    if (a.scope[0] === 'a/module' && !abort.signal.aborted) abort.abort();
    return a.job === 'integrate' && JSON.parse(a.instructions).requester ? (abort.signal.aborted ? 'new' : 'old') : undefined;
  };
  await expect(f.execute('run', 'unit:a', abort.signal)).rejects.toThrow();
  const head = await f.execute('resume', 'unit:b');
  await expect(f.execute('resume', 'unit:a')).rejects.toThrow(/preimage conflict/i);
  using db = f.read();
  expect(required(db).id).toBe(head.id);
  expect(f.show(head.commit, 'lib/api')).toBe('new');
  expect(accepted(db, 'publish:a')).toBeUndefined();
});

it('rejects a stop boundary behind the current head while keeping the exact boundary idempotent', async () => {
  const f = await fixture([unit('lib')]);
  await f.execute('run', 'unit:lib');
  await expect(f.execute('resume', 'plan'))
    .rejects.toThrow(/Requested boundary plan is behind the current head publish:lib/);
  expect((await f.execute('resume', 'unit:lib')).name).toBe('publish:lib');
});

it('resets an exhausted Stage 3 task retry budget on resume without retry or rewind', async () => {
  const f = await fixture([unit('core')], 1, 1);
  f.spec.verification.maxTaskRetries = 1;
  let taskCalls = 0;
  let succeedAt = Infinity;
  const attemptNumbers: number[] = [];
  f.intercept.writer = async a => {
    if (a.job === 'scaffold' || a.job === 'integrate') return;
    attemptNumbers.push(a.attempt);
    if (taskCalls++ < succeedAt) return result.parse({ status: 'failed', summary: `task-fail-${taskCalls}` });
    return 'recovered';
  };

  await expect(f.execute('run', 'unit:core')).rejects.toThrow(/task:make-core exhausted \(round limit\)/);
  expect(taskCalls).toBe(2);
  expect(attemptNumbers).toEqual([1, 2]);

  await expect(f.execute('resume', 'unit:core')).rejects.toThrow(/task:make-core exhausted \(round limit\)/);
  expect(taskCalls).toBe(4);
  expect(attemptNumbers).toEqual([1, 2, 3, 4]);

  succeedAt = 4;
  const head = await f.execute('resume', 'unit:core');
  expect(head.name).toBe('publish:core');
  expect(taskCalls).toBe(5);
  expect(attemptNumbers).toEqual([1, 2, 3, 4, 5]);
  using db = f.read();
  expect(accepted(db, 'task:make-core')).toBeDefined();
  const rows = readFacts(db).attempts.filter(row => row.name === 'task:make-core');
  expect(rows.map(row => row.outcome)).toEqual(['failed', 'failed', 'failed', 'failed', 'accepted']);
  expect(new Set(rows.map(row => row.session)).size).toBe(3);
});

it('records spillover and re-certifies a published unit with strict dependency binding', async () => {
  const f = await fixture([unit('core'), unit('api', ['core'])], 1, 1);
  let failedOnce = false;
  const rechecked: string[] = [];
  f.intercept.verify = async subject => {
    if (subject.unit) rechecked.push(`${subject.unit.id}:${subject.tree?.slice(0, 8) ?? ''}`);
    if (!failedOnce && subject.unit?.id === 'api' && subject.scope === 'unit') {
      failedOnce = true;
      return [{
        name: 'unit-test', passed: false, durationMs: 1, exitCode: 1, diagnostics: 'api failed',
        findings: [{ id: 'api-bug', message: 'fix api', paths: ['api/module'], obligations: [] }],
      }];
    }
    return [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'resolver') {
      await mkdir(join(cwd, 'api'), { recursive: true });
      await mkdir(join(cwd, 'core'), { recursive: true });
      await writeFile(join(cwd, 'api/module'), 'api-fixed');
      await writeFile(join(cwd, 'core/module'), 'core-adjusted');
      return result.parse({ status: 'pass', summary: 'fixed api and core', outputFiles: ['api/module', 'core/module'] });
    }
    return undefined;
  };
  await f.execute('run', 'unit:core');
  let coreBefore: number;
  {
    using db = f.read();
    coreBefore = tip(db, 'unit:core')!.id;
  }
  await f.execute('resume', 'unit:api');
  using db = f.read();
  const apiPub = accepted(db, 'publish:api')!;
  expect(tip(db, 'unit:core')!.id).toBe(apiPub.id);
  expect(tip(db, 'unit:core')!.id).not.toBe(coreBefore);
  expect(rechecked.filter(entry => entry.startsWith('core:')).length).toBeGreaterThanOrEqual(2);
  expect(readSpillovers(db, apiPub.attempt)).toMatchObject({
    spillovers: [{ role: 'resolver', paths: ['core/module'] }],
    affectedUnits: ['core'],
  });
  expect(readAttemptDetails(db, [apiPub.attempt]).gates.some(gate => gate.name === 'scope-spillover')).toBe(false);
  expect(f.show(apiPub.commit, 'core/module')).toBe('core-adjusted');
});

it('re-runs publish with expanded dependencies on in-publish spillover into another published unit', async () => {
  const f = await fixture([unit('core'), unit('api', ['core'])], 1, 1);
  let apiUnitChecks = 0;
  f.intercept.verify = async subject => {
    if (subject.unit?.id === 'api' && subject.scope === 'unit' && ++apiUnitChecks === 2) {
      return [{
        name: 'unit-test', passed: false, durationMs: 1, exitCode: 1, diagnostics: 'publish api failed',
        findings: [{ id: 'pub-bug', message: 'fix api', paths: ['api/module'], obligations: [] }],
      }];
    }
    return [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'resolver') {
      await mkdir(join(cwd, 'api'), { recursive: true });
      await mkdir(join(cwd, 'core'), { recursive: true });
      await writeFile(join(cwd, 'api/module'), 'api-pub-fixed');
      await writeFile(join(cwd, 'core/module'), 'core-pub-adjusted');
      return result.parse({ status: 'pass', summary: 'fixed publish api and core', outputFiles: ['api/module', 'core/module'] });
    }
    return undefined;
  };
  await f.execute('run', 'unit:core');
  await f.execute('resume', 'unit:api');
  using db = f.read();
  const apiPub = accepted(db, 'publish:api')!;
  expect(tip(db, 'unit:core')!.id).toBe(apiPub.id);
  expect(readSpillovers(db, apiPub.attempt)).toMatchObject({
    spillovers: [{ role: 'resolver', paths: ['core/module'] }],
    affectedUnits: ['core'],
  });
  expect(f.show(apiPub.commit, 'core/module')).toBe('core-pub-adjusted');
});

it('requires workspace verification when publish spillover edits a non-unit root file', async () => {
  const f = await fixture([unit('api')], 1, 1);
  let failedOnce = false;
  const scopes: string[] = [];
  f.intercept.verify = async subject => {
    scopes.push(subject.scope);
    if (!failedOnce && subject.unit?.id === 'api' && subject.scope === 'unit') {
      failedOnce = true;
      return [{
        name: 'unit-test', passed: false, durationMs: 1, exitCode: 1, diagnostics: 'api failed',
        findings: [{ id: 'api-bug', message: 'fix api', paths: ['api/module'], obligations: [] }],
      }];
    }
    return [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'resolver') {
      await mkdir(join(cwd, 'api'), { recursive: true });
      await writeFile(join(cwd, 'api/module'), 'api-fixed');
      await writeFile(join(cwd, 'root-shared.cfg'), 'enabled=true');
      return result.parse({ status: 'pass', summary: 'fixed with root edit', outputFiles: ['api/module', 'root-shared.cfg'] });
    }
    return undefined;
  };
  await f.execute('run', 'unit:api');
  expect(scopes).toContain('workspace');
  using db = f.read();
  const apiPub = accepted(db, 'publish:api')!;
  expect(readSpillovers(db, apiPub.attempt).spillovers).toMatchObject([
    { role: 'resolver', paths: ['root-shared.cfg'] },
  ]);
  expect(f.show(apiPub.commit, 'root-shared.cfg')).toBe('enabled=true');
});

it('does not flag Language Pack reconcile outputs as spillovers', async () => {
  const f = await fixture([unit('api')], 1, 1);
  f.intercept.reconcile = async cwd => {
    await writeFile(join(cwd, 'reconciled.meta'), 'synced');
    return ['reconciled.meta'];
  };
  await f.execute('run', 'unit:api');
  using db = f.read();
  const apiPub = accepted(db, 'publish:api')!;
  expect(readSpillovers(db, apiPub.attempt)).toEqual({ spillovers: [], affectedUnits: [] });
  expect(f.show(apiPub.commit, 'reconciled.meta')).toBe('synced');
});
