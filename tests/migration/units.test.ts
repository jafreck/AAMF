import { repository } from '../helpers/migration.ts';
import * as decisions from '../../src/state/accept.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { materialize } from '../../src/agents/roles.ts';
import { proposal, result, type Assignment, type Result, type Stop, type Verify } from '../../src/contracts.ts';
import { database, migrate, type Action } from '../../src/run.ts';
import { schema } from '../../src/spec.ts';
import { accepted, required, tip } from '../../src/state/identity.ts';
import { open } from '../../src/state/schema.ts';

const task = (id: string, path: string, dependsOn: string[] = []) =>
  ({ id, description: `Port ${id}`, paths: [path], sources: [`${id}.ts`], dependsOn });
const unit = (id: string, dependsOn: string[] = []) => ({
  id, root: id, mode: 'serial', tasks: [task(`make-${id}`, `${id}/module`)], dependsOn, contract: `${id} API`,
});

async function fixture(units: unknown[], budget = 1, concurrency = 2, targetLanguage = 'typescript') {
  const root = await mkdtemp(resolve('.unit-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const spec = schema.parse({
    projectName: 'units', source: { language: 'typescript', path: join(root, 'source') },
    target: { language: targetLanguage, outputPath: join(root, 'target') },
    verification: { sampleRate: 0, maxApiEvolutionsPerUnit: budget },
    pipeline: { stateDir: join(root, 'state') }, agents: { concurrency },
  });
  await mkdir(spec.source.path);
  const plan = proposal.parse({
    units, architecture: 'Keep public entry points',
    obligations: [{ id: 'behavior', description: 'preserve behavior' }],
    finalization: { tests: [targetLanguage === 'rust' ? 'tests/end_test.rs' : 'tests/end.test.ts'], documentation: ['README.md'] },
  });
  plan.units[0].tasks[0].obligations.push('behavior');
  const files = plan.units.flatMap(u => u.tasks.flatMap(t => t.sources));
  const calls: Assignment[] = [];
  const edits: string[] = [];
  let active = 0;
  let peak = 0;
  const intercept: {
    writer?: (assignment: Assignment, cwd: string) => Promise<Result | string | undefined>;
    verify?: Verify;
  } = {};
  const execute = (action: Action, stop: Stop, signal = new AbortController().signal) =>
    migrate(spec, action, stop, signal, {
      index: async () => ({ files, root: spec.source.path, fingerprint: 'source', overview: 'test',
        context: async paths => paths.join(', ') }),
      verify: intercept.verify ?? (async subject => [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }]),
      dispatch: spec.agents.runtime === 'replay' ? undefined : async (a, { cwd }) => {
        calls.push(a);
        if (a.role === 'architect') return result.parse({ status: 'pass', summary: 'plan', plan });
        if (a.role === 'auditor') {
          return result.parse({ status: 'pass', summary: 'checked', checkedFiles: a.scope, witnessed: a.obligations,
            confirmed: a.findings.map(f => f.id), citations: [
              ...a.obligations.map(id => ({ id, path: a.scope[0], reason: 'checked against source' })),
              ...a.findings.map(f => ({ id: f.id, path: f.paths[0], reason: 'checked repaired path' })),
            ] });
        }
        peak = Math.max(peak, ++active);
        try {
          if (a.role === 'integrator' && a.job === 'publish') {
            return result.parse({ status: 'pass', summary: 'ready to publish', outputFiles: [] });
          }
          const custom = await intercept.writer?.(a, cwd);
          if (typeof custom === 'object') return custom;
          const file = a.job === 'api' ? `${a.scope[0]}/api` : a.scope[0];
          await mkdir(dirname(join(cwd, file)), { recursive: true });
          await writeFile(join(cwd, file), custom ?? file);
          edits.push(file);
          return result.parse({ status: 'pass', summary: 'edit', outputFiles: [file] });
        } finally {
          active--;
        }
      },
    });
  return { execute, calls, edits, spec, intercept, peak: () => peak, read: () => open(database(spec), true),
    show: repository(spec).show };
}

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
    for (const request of prompts.filter(p => p.work.role !== 'architect')) {
      expect(request.prompt.split('Keep public entry points')).toHaveLength(2);
    }
    const [first, second] = prompts.filter(p => p.work.role === 'implementer');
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
  expect(initial.find(p => p.work.role === 'architect')?.prompt).toContain('Design one crate for the library.');
  expect(initial.find(p => p.work.role === 'implementer')?.prompt).not.toContain('Design one crate for the library.');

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
    if (a.attempt === 1) return result.parse({ status: 'failed', summary: 'Clarify',
      findings: [{ id: 'rounding', message: 'Round fractions?', paths: ['lib/module'], obligations: ['behavior'] }] });
    expect(a.role).toBe('implementer');
    expect(a.previous).toMatchObject({ error: 'Edit rejected: Clarify', findings: [{ message: 'Round fractions?' }] });
    expect(JSON.stringify(a).match(/Round fractions/g)).toHaveLength(1);
    expect(a.instructions).not.toContain('unrelated');
  };
  await f.execute('run', 'unit:lib');
  expect(f.calls.filter(a => a.role === 'implementer')).toHaveLength(2);
});

it('shows a task re-auditor the repaired file, not the full local repair grant', async () => {
  const f = await fixture([{ ...unit('lib'), tasks: [
    { ...task('make-lib', 'lib/module'), paths: ['lib/module', 'lib/unused'] },
  ] }]);
  f.intercept.verify = async ({ scope, cwd }) => [{
    name: scope, durationMs: 1, diagnostics: 'local check',
    passed: scope !== 'task' || readFileSync(join(cwd, 'lib/module'), 'utf8') === 'fixed',
  }];
  f.intercept.writer = async a => a.role === 'resolver' ? 'fixed' : undefined;
  await f.execute('run', 'unit:lib');
  expect(f.calls.find(a => a.role === 'resolver')?.scope).toEqual(['lib/module', 'lib/unused']);
  expect(f.calls.find(a => a.job === 'confirmation')).toMatchObject({
    scope: ['lib/module'], findings: [{ id: 'finding-1', paths: ['lib/module'] }],
  });
});

it('replays real recorded leaf assignments at width one after reversed parallel acceptance', async () => {
  const units = [{ ...unit('lib'), mode: 'wide', tasks: [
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
  expect(replay.prepare('SELECT count(*) n FROM invocations WHERE error IS NULL').get()?.n).toBe(records.length);
});

it('overlaps independent units, joins a zero-spine diamond with ordered overlapping paths, and stops at its closure', async () => {
  const f = await fixture([
    { ...unit('a'), mode: 'wide', tasks: [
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
  expect(f.calls.some(a => a.role === 'integrator')).toBe(false);
  using db = f.read();
  expect(accepted(db, 'publish:later')).toBeUndefined();
  expect(tip(db, 'leaf:seed')).toBeUndefined();
  expect(db.prepare("SELECT name FROM boundaries WHERE name LIKE 'cut:%' ORDER BY acceptance").all())
    .toEqual([{ name: 'cut:a' }, { name: 'cut:b' }, { name: 'cut:finish' }]);
  expect(db.prepare('SELECT count(*) n FROM composition_inputs WHERE work=?')
    .get(accepted(db, 'integrate:a')!.work)?.n).toBe(4);
});

it('prioritizes the weighted leaf at width one and rejects temporary bytes copied into permanent wiring', async () => {
  const f = await fixture([{
    ...unit('lib'), mode: 'wide', spine: ['lib/barrel'], wiring: { 'lib/barrel': 'temporary' },
    tasks: [task('light', 'lib/light'), { ...task('heavy', 'lib/heavy'), estimatedLines: 100 }],
  }], 1, 1);
  f.intercept.writer = async a => a.job === 'integration' ? 'temporary' : undefined;
  await expect(f.execute('run', 'unit:lib')).rejects.toThrow(/Temporary verification wiring/);
  expect(f.edits).toEqual(['lib/barrel', 'lib/heavy', 'lib/light', 'lib/barrel']);
  using db = f.read();
  expect(required(db).name).toBe('skeleton');
  expect(db.prepare("SELECT count(*) n FROM verifications WHERE subject<>actual AND kind='task'").get()?.n).toBe(2);
  expect(db.prepare('SELECT policy FROM work WHERE name=?').get('task:heavy')?.policy).toBe('defer-audit');
  expect(db.prepare(`SELECT path FROM audit_files f JOIN verifications v ON v.id=f.verification
    WHERE v.attempt=? AND path='lib/heavy'`).get(accepted(db, 'integrate:lib')!.attempt)).toEqual({ path: 'lib/heavy' });
});

const request = (unit: string) => result.parse({
  status: 'failed', summary: 'missing upstream function', apiChangeRequest: { unit, reason: 'Add a typed entry point' },
});

it('recovers an interrupted API reservation, rechecks dependents and advances certificates without inventing edits', async () => {
  const f = await fixture([unit('lib'), unit('client', ['lib']), unit('consumer', ['client', 'lib'])]);
  const abort = new AbortController();
  f.intercept.writer = async (a, cwd) => {
    if (a.scope[0] === 'consumer/module' && !existsSync(join(cwd, 'lib/api'))) {
      return { ...request('lib'), findings: [{ id: 'missing', message: 'needs a typed export', paths: ['consumer/module'], obligations: [] }] };
    }
    if (a.job === 'api' && !abort.signal.aborted) abort.abort();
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
  const resumed = f.calls.filter(a => a.job === 'api').at(-1);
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

it('repairs a breaking API in an already published sibling and replays the coordinated versions together', async () => {
  const f = await fixture([unit('lib'), unit('client', ['lib']), { ...unit('consumer', ['lib']), evolves: ['lib'] }, unit('later')]);
  await f.execute('run', 'unit:client');
  f.intercept.verify = async ({ scope, unit, cwd }) => {
    const broken = scope === 'unit' && unit?.id === 'client' && existsSync(join(cwd, 'lib/api')) &&
      readFileSync(join(cwd, 'client/module'), 'utf8') !== 'compatible';
    return [{ name: scope, passed: !broken, diagnostics: 'signature changed', durationMs: 1,
      findings: broken ? [{ id: 'call', message: 'stale call', paths: ['client/module'], obligations: [] }] : [] }];
  };
  f.intercept.writer = async a => {
    if (a.role !== 'resolver') return undefined;
    expect(a.scope).toEqual(['client/module']);
    return 'compatible';
  };
  const head = await f.execute('resume', 'unit:consumer');
  expect(f.show(head.commit, 'client/module')).toBe('compatible');
  {
    using db = f.read();
    expect(db.prepare('SELECT unit FROM unit_versions WHERE acceptance=? ORDER BY unit').all(head.id))
      .toEqual([{ unit: 'client' }, { unit: 'consumer' }, { unit: 'lib' }]);
    expect(db.prepare('SELECT count(*) n FROM confirmations WHERE acceptance=?').get(head.id)?.n).toBe(1);
  }
  const authored = [...f.edits];
  const replay = await f.execute({ retry: 'later' }, 'unit:consumer');
  expect(replay.tree).toBe(head.tree);
  expect(f.edits).toEqual(authored);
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
    return a.job === 'api' ? (abort.signal.aborted ? 'new' : 'old') : undefined;
  };
  await expect(f.execute('run', 'unit:a', abort.signal)).rejects.toThrow();
  const head = await f.execute('resume', 'unit:b');
  await expect(f.execute('resume', 'unit:a')).rejects.toThrow(/preimage conflict/i);
  using db = f.read();
  expect(required(db).id).toBe(head.id);
  expect(f.show(head.commit, 'lib/api')).toBe('new');
  expect(accepted(db, 'publish:a')).toBeUndefined();
});

it('orders retained replay by the publication chain after out-of-order unit checkpoints', async () => {
  const f = await fixture([unit('later', ['a', 'b']), unit('lib'), { ...unit('a', ['lib']), evolves: ['lib'] },
    { ...unit('b', ['lib']), evolves: ['lib'] }], 2);
  f.intercept.writer = async a => a.job === 'api' ? `api:${JSON.parse(a.instructions).requester}` : undefined;
  await f.execute('run', 'unit:b');
  await f.execute('resume', 'unit:a');
  const before = f.calls.length;
  const head = await f.execute({ retry: 'task:make-later' }, 'unit:later');
  expect(f.show(head.commit, 'lib/api')).toBe('api:a');
  expect(f.calls.slice(before).some(a => a.role === 'implementer' && a.scope[0] === 'later/module')).toBe(true);
});

it('repairs a failing wide join preimage with the composed dependency scope', async () => {
  const f = await fixture([{ ...unit('a'), mode: 'wide', tasks: [
    task('seed', 'a/seed'), task('left', 'a/left', ['seed']), task('right', 'a/right', ['seed']), task('join', 'a/join', ['right', 'left']),
  ] }]);
  f.intercept.verify = async ({ scope, cwd }) => {
    const combined = existsSync(join(cwd, 'a/left')) && existsSync(join(cwd, 'a/right'));
    const passed = !combined || readFileSync(join(cwd, 'a/left'), 'utf8') === 'fixed';
    return [{ name: scope, passed, diagnostics: 'combined preimage fails task gate', durationMs: 1 }];
  };
  const scopes: string[][] = [];
  f.intercept.writer = async (a, cwd) => {
    if (a.role !== 'resolver') return undefined;
    scopes.push([...a.scope]);
    await writeFile(join(cwd, 'a/left'), 'fixed');
    return result.parse({ status: 'pass', summary: 'fixed the preimage', outputFiles: ['a/left'] });
  };
  const head = await f.execute('run', 'unit:a');
  expect(scopes).toEqual([['a/seed', 'a/left', 'a/right']]);
  expect(f.show(head.commit, 'a/left')).toBe('fixed');
  expect(f.show(head.commit, 'a/join')).toBe('a/join');
  expect(f.calls.some(a => a.role === 'implementer' && a.scope.includes('a/join'))).toBe(true);
  const confirmation = f.calls.find(a => a.job === 'confirmation');
  expect(JSON.parse(confirmation!.instructions).units[0].tasks.map((t: { id: string }) => t.id))
    .toEqual(['seed', 'left', 'right']);
  expect((await f.execute('resume', 'unit:a')).name).toBe('publish:a');
});

it.each(['compatible', 'rewritten'])('retries a client task after a coordinated API revision with %s content', async content => {
  const f = await fixture([unit('lib'), unit('client', ['lib']), { ...unit('consumer', ['lib', 'client']), evolves: ['lib'] },
    unit('later')]);
  await f.execute('run', 'unit:client');
  let repaired = 'compatible';
  f.intercept.verify = async ({ scope, unit, cwd }) => {
    const broken = scope === 'unit' && unit?.id === 'client' && existsSync(join(cwd, 'lib/api')) &&
      readFileSync(join(cwd, 'client/module'), 'utf8') !== repaired;
    return [{ name: scope, passed: !broken, diagnostics: 'signature changed', durationMs: 1,
      findings: broken ? [{ id: 'call', message: 'stale call', paths: ['client/module'], obligations: [] }] : [] }];
  };
  f.intercept.writer = async a => {
    if (a.role !== 'resolver') return undefined;
    expect(a.scope).toEqual(['client/module']);
    return repaired;
  };
  const head = await f.execute('resume', 'unit:consumer');
  expect(f.show(head.commit, 'client/module')).toBe('compatible');
  repaired = content;
  const retried = await f.execute({ retry: 'task:make-client' }, 'unit:consumer');
  expect(f.show(retried.commit, 'client/module')).toBe(content);
  using db = f.read();
  expect(db.prepare('SELECT unit FROM unit_versions WHERE acceptance=? ORDER BY unit').all(retried.id))
    .toEqual([{ unit: 'client' }, { unit: 'consumer' }, { unit: 'lib' }]);
  expect(db.prepare("SELECT version FROM certificates WHERE acceptance=? AND unit='client'").get(retried.id)?.version)
    .toBe(retried.id);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('rejects a dynamic API request to a transitive ancestor', async () => {
  const f = await fixture([unit('lib'), unit('mid', ['lib']), unit('consumer', ['mid'])]);
  f.intercept.writer = async a => a.scope[0] === 'consumer/module' ? request('lib') : undefined;
  await expect(f.execute('run', 'unit:consumer'))
    .rejects.toThrow(/Unauthorized API request from consumer to lib.*direct dependency/);
  using db = f.read();
  expect(accepted(db, 'publish:consumer')).toBeUndefined();
  expect(db.prepare('SELECT count(*) n FROM api_reservations').get()?.n).toBe(0);
});

it('rejects a stop boundary behind the current head while keeping the exact boundary idempotent', async () => {
  const f = await fixture([unit('lib')]);
  await f.execute('run', 'unit:lib');
  await expect(f.execute('resume', 'plan'))
    .rejects.toThrow(/Requested boundary plan is behind the current head publish:lib/);
  expect((await f.execute('resume', 'unit:lib')).name).toBe('publish:lib');
});

it('runs spine with build-only policy and empty source context before serial Rust tasks and scopes integration edits to spine', async () => {
  const f = await fixture([{
    ...unit('lib'), mode: 'serial',
    tasks: [task('first', 'lib/src/nested/a.rs'), task('second', 'lib/src/nested/b.rs', ['first'])],
  }], 1, 1, 'rust');
  const scopes: string[] = [];
  f.intercept.verify = async subject => {
    scopes.push(subject.scope);
    return [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  let rejectedOutside = false;
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'integrator' && a.job === 'spine') {
      expect(a.scope).toEqual(['lib/src/lib.rs', 'lib/src/nested/mod.rs']);
      expect(a.ownedPaths).toEqual(['lib/src/lib.rs', 'lib/src/nested/mod.rs']);
      expect(a.obligations).toEqual([]);
      expect(a.context).toBe('');
      expect(readFileSync(join(cwd, 'lib/src/lib.rs'), 'utf8')).toContain('#![forbid(unsafe_code)]');
      expect(readFileSync(join(cwd, 'lib/src/lib.rs'), 'utf8')).toContain('pub mod nested;');
      expect(readFileSync(join(cwd, 'lib/src/nested/mod.rs'), 'utf8')).toBe('pub mod a;\npub mod b;\n');
      expect(materialize(f.spec, a).grants).toMatchObject({ read: true, write: true, shell: false });
      return result.parse({ status: 'pass', summary: 'kept scaffolded root', outputFiles: [] });
    }
    if (a.role === 'integrator' && a.job === 'integration') {
      expect(a.scope).toEqual(['lib/src/lib.rs', 'lib/src/nested/mod.rs']);
      expect(a.ownedPaths).toEqual(['lib/src/lib.rs', 'lib/src/nested/mod.rs']);
      if (!rejectedOutside) {
        rejectedOutside = true;
        return result.parse({ status: 'pass', summary: 'attempted leaf edit', outputFiles: ['lib/src/nested/a.rs'] });
      }
      await writeFile(join(cwd, 'lib/src/lib.rs'), '#![forbid(unsafe_code)]\npub mod nested;\npub use nested::a;\n');
      return result.parse({ status: 'pass', summary: 're-exported nested module', outputFiles: ['lib/src/lib.rs'] });
    }
    return undefined;
  };
  await expect(f.execute('run', 'unit:lib')).rejects.toThrow(/outside assignment scope/);
  expect(scopes).toEqual(['scaffold', 'spine', 'task', 'task']);
  const spineCalls = f.calls.filter(a => a.role === 'integrator' && a.job === 'spine');
  expect(spineCalls).toHaveLength(1);
  expect(f.calls.map(a => `${a.role}.${a.job}`)).toEqual([
    'architect.proposal',
    'integrator.spine',
    'implementer.serial',
    'auditor.audit',
    'implementer.serial',
    'auditor.audit',
    'integrator.integration',
  ]);
  const head = await f.execute('resume', 'unit:lib');
  expect(f.calls.filter(a => a.role === 'integrator' && a.job === 'spine')).toHaveLength(1);
  expect(f.show(head.commit, 'lib/src/lib.rs')).toBe('#![forbid(unsafe_code)]\npub mod nested;\npub use nested::a;\n');
  expect(f.calls.slice(7).map(a => `${a.role}.${a.job}`)).toEqual([
    'integrator.integration',
    'auditor.audit',
    'integrator.publish',
  ]);
  expect(f.calls.at(-1)).toMatchObject({ role: 'integrator', job: 'publish', scope: ['lib'] });
});
