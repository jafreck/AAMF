import { repository } from '../shared/migration.ts';
import * as decisions from '../../src/state/accept.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { materialize } from '../../src/agents/roles.ts';
import { proposal, result, type Assignment, type Result, type Stop, type Verify } from '../../src/contracts.ts';
import { database, migrate, type Action } from '../../src/run.ts';
import { schema } from '../../src/spec.ts';
import { accepted, frozen, required, tip } from '../../src/state/identity.ts';
import { latestPlanRevision } from '../../src/state/plan-revisions.ts';
import { readFacts } from '../../src/state/read-facts.ts';
import { open } from '../../src/state/schema.ts';

const task = (id: string, path: string, dependsOn: string[] = []) =>
  ({ id, description: `Port ${id}`, paths: [path], sources: [`${id}.ts`], dependsOn });
const unit = (id: string, dependsOn: string[] = []) => ({
  id, root: id, tasks: [task(`make-${id}`, `${id}/module`)], dependsOn, contract: `${id} API`,
});

async function fixture(units: unknown[], budget = 1, concurrency = 2, targetLanguage = 'typescript') {
  const root = await mkdtemp(resolve('.unit-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const spec = schema.parse({
    projectName: 'units', source: { language: 'typescript', path: join(root, 'source') },
    target: { language: targetLanguage, outputPath: join(root, 'target') },
    verification: { maxApiEvolutionsPerUnit: budget },
    pipeline: { stateDir: join(root, 'state') }, agents: { concurrency },
  });
  await mkdir(spec.source.path);
  const plan = proposal.parse({
    units, architecture: 'Keep public entry points',
    obligations: [{ id: 'behavior', description: 'preserve behavior' }],
    finalization: {
      tests: [targetLanguage === 'rust' ? 'tests/end_test.rs' : 'tests/end.test.ts'],
      documentation: ['README.md'],
    },
  });
  plan.units[0].tasks[0].obligations.push('behavior');
  const files = plan.units.flatMap(u => u.tasks.flatMap(t => t.sources));
  const calls: Assignment[] = [];
  const edits: string[] = [];
  let active = 0;
  let peak = 0;
  const intercept: {
    writer?: (assignment: Assignment, cwd: string) => Promise<Result | string | undefined>;
    auditor?: (assignment: Assignment, cwd: string) => Promise<Result | undefined>;
    verify?: Verify;
  } = {};
  const execute = (action: Action, stop: Stop, signal = new AbortController().signal) =>
    migrate(spec, action, stop, signal, {
      index: async () => ({ files, root: spec.source.path, fingerprint: 'source', overview: 'test',
        context: async paths => paths.join(', ') }),
      verify: intercept.verify ?? (async subject => [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }]),
      dispatch: spec.agents.runtime === 'replay' ? undefined : async (a, { cwd }) => {
        calls.push(a);
        if (a.role === 'planner') {
          if (a.job === 'replan') {
            const custom = await intercept.writer?.(a, cwd);
            if (typeof custom === 'object') return custom;
          }
          return result.parse({ status: 'pass', summary: 'plan', plan });
        }
        if (a.role === 'auditor') {
          const custom = await intercept.auditor?.(a, cwd);
          if (custom) return custom;
          return result.parse({ status: 'pass', summary: 'checked', checkedFiles: a.scope, witnessed: a.obligations,
            confirmed: a.findings.map(f => f.id), citations: [
              ...a.obligations.map(id => ({ id, path: a.scope[0], reason: 'checked against source' })),
              ...a.findings.map(f => ({ id: f.id, path: f.paths[0], reason: 'checked repaired path' })),
            ] });
        }
        peak = Math.max(peak, ++active);
        try {
          if (a.job === 'scaffold') {
            const custom = await intercept.writer?.(a, cwd);
            if (typeof custom === 'object') return custom;
            await writeFile(join(cwd, 'package.json'), '{"name":"units","private":true,"type":"module"}\n');
            return result.parse({ status: 'pass', summary: 'scaffolded', outputFiles: ['package.json'] });
          }
          const instructions = a.instructions ? JSON.parse(a.instructions) as { requester?: string } : {};
          const isApi = a.job === 'integrate' && Boolean(instructions.requester);
          const isPublish = a.job === 'integrate' && a.scope.length === 1 && !a.scope[0].includes('/') && !isApi && edits.includes(`${a.scope[0]}/barrel`);
          if (isPublish) {
            return result.parse({ status: 'pass', summary: 'ready to publish', outputFiles: [] });
          }
          const custom = await intercept.writer?.(a, cwd);
          if (typeof custom === 'object') return custom;
          const file = isApi ? `${a.scope[0]}/api` : a.scope[0];
          await mkdir(dirname(join(cwd, file)), { recursive: true });
          await writeFile(join(cwd, file), custom ?? file);
          edits.push(file);
          return result.parse({ status: 'pass', summary: 'edit', outputFiles: [file] });
        } finally {
          active--;
        }
      },
    });
  return { execute, calls, edits, spec, plan, files, intercept, peak: () => peak, read: () => open(database(spec), true),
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
    for (const request of prompts.filter(p => p.work.role !== 'planner')) {
      expect(request.prompt.split('Keep public entry points')).toHaveLength(2);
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
    expect(JSON.stringify(a).match(/Round fractions/g)).toHaveLength(1);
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
  expect(replay.prepare('SELECT count(*) n FROM invocations WHERE error IS NULL').get()?.n).toBe(records.length);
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
  expect(accepted(db, 'publish:later')).toBeUndefined();
  expect(tip(db, 'leaf:seed')).toBeUndefined();
  expect(db.prepare("SELECT name FROM boundaries WHERE name LIKE 'cut:%' ORDER BY acceptance").all())
    .toEqual([{ name: 'cut:a' }, { name: 'cut:b' }, { name: 'cut:finish' }]);
  expect(db.prepare('SELECT count(*) n FROM composition_inputs WHERE work=?')
    .get(accepted(db, 'integrate:a')!.work)?.n).toBe(4);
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
  expect(required(db).name).toBe('publish:lib');
  expect(db.prepare("SELECT count(*) n FROM verifications WHERE subject<>actual AND kind='task'").get()?.n).toBe(2);
  expect(db.prepare('SELECT policy FROM work WHERE name=?').get('task:heavy')?.policy).toBe('task');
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

it('orders retained replay by the publication chain after out-of-order unit checkpoints', async () => {
  const f = await fixture([unit('later', ['a', 'b']), unit('lib'), { ...unit('a', ['lib']), evolves: ['lib'] },
    { ...unit('b', ['lib']), evolves: ['lib'] }], 2);
  f.intercept.writer = async a => a.job === 'integrate' && JSON.parse(a.instructions).requester ? `api:${JSON.parse(a.instructions).requester}` : undefined;
  await f.execute('run', 'unit:b');
  await f.execute('resume', 'unit:a');
  const before = f.calls.length;
  const head = await f.execute({ retry: 'task:make-later' }, 'unit:later');
  expect(f.show(head.commit, 'lib/api')).toBe('api:a');
  expect(f.calls.slice(before).some(a => a.role === 'implementer' && a.scope[0] === 'later/module')).toBe(true);
});

it('repairs a failing wide join preimage manifest-policy check without auditor confirmation', async () => {
  const f = await fixture([{ ...unit('a'), tasks: [
    { ...task('seed', 'a/seed'), paths: ['a/package.json', 'a/seed'] },
    task('left', 'a/left', ['seed']), task('right', 'a/right', ['seed']), task('join', 'a/join', ['right', 'left']),
  ] }]);
  f.intercept.verify = async ({ scope, cwd }) => {
    const combined = existsSync(join(cwd, 'a/left')) && existsSync(join(cwd, 'a/right'));
    const passed = scope !== 'task' || !combined || readFileSync(join(cwd, 'a/package.json'), 'utf8') === 'fixed';
    return [{ name: scope === 'task' ? 'manifest-policy' : scope, passed, diagnostics: 'combined preimage fails manifest-policy', durationMs: 1 }];
  };
  const scopes: string[][] = [];
  f.intercept.writer = async (a, cwd) => {
    if (a.role !== 'resolver') return undefined;
    scopes.push([...a.scope]);
    await writeFile(join(cwd, 'a/package.json'), 'fixed');
    return result.parse({ status: 'pass', summary: 'fixed the preimage', outputFiles: ['a/package.json'] });
  };
  const head = await f.execute('run', 'unit:a');
  expect(scopes).toEqual([['a/package.json', 'a/seed', 'a/left', 'a/right']]);
  expect(f.show(head.commit, 'a/package.json')).toBe('fixed');
  expect(f.show(head.commit, 'a/join')).toBe('a/join');
  expect(f.calls.some(a => a.role === 'implementer' && a.scope.includes('a/join'))).toBe(true);
  expect(f.calls.filter(a => a.job === 'confirmation')).toHaveLength(0);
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

it('canaries high-fan-out dependents before releasing the remaining wave and persists plan revisions', async () => {
  const f = await fixture([
    unit('core'),
    unit('d1', ['core']), unit('d2', ['core']), unit('d3', ['core']), unit('d4', ['core']),
    unit('top', ['d1', 'd2', 'd3', 'd4']),
  ], 1, 4);
  f.spec.verification.canaryFanOutThreshold = 4;
  f.spec.verification.canaryCount = 1;
  const startedOrder: string[] = [];
  let canaryPublished = false;
  const accept = decisions.accept;
  const spy = vi.spyOn(decisions, 'accept').mockImplementation((...args) => {
    const dec = accept(...args);
    if (dec.name === 'publish:d1') canaryPublished = true;
    return dec;
  });
  f.intercept.writer = async a => {
    const name = a.scope[0].split('/')[0];
    if (name.startsWith('d')) {
      startedOrder.push(`${name}:${canaryPublished ? 'after' : 'before'}`);
    }
    return undefined;
  };
  try {
    await f.execute('run', 'unit:top');
  } finally {
    spy.mockRestore();
  }
  expect(startedOrder[0]).toBe('d1:before');
  expect(startedOrder.slice(1).every(entry => entry.endsWith(':after'))).toBe(true);
  using db = f.read();
  expect(latestPlanRevision(db)?.revision).toBeGreaterThanOrEqual(1);
});

it('coalesces parallel apiChangeRequests from sibling dependents into a single upstream evolution', async () => {
  const f = await fixture([
    unit('lib'),
    unit('a', ['lib']),
    unit('b', ['lib']),
    unit('top', ['a', 'b']),
  ], 1, 2);
  const bothStarted = Promise.withResolvers<void>();
  let waiting = 0;
  const apiReasons: string[] = [];
  f.intercept.writer = async (a, cwd) => {
    const [file] = a.scope;
    if ((file === 'a/module' || file === 'b/module') && !existsSync(join(cwd, 'lib/api'))) {
      if (++waiting === 2) bothStarted.resolve();
      await bothStarted.promise;
      return result.parse({
        status: 'failed', summary: `need api for ${file}`,
        apiChangeRequest: { unit: 'lib', reason: `Add export for ${file}` },
      });
    }
    if (a.job === 'integrate' && JSON.parse(a.instructions).requester) {
      apiReasons.push(JSON.parse(a.instructions).reason);
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:top');
  expect(f.show(head.commit, 'lib/api')).toBe('lib/api');
  expect(apiReasons).toHaveLength(1);
  expect(apiReasons[0]).toContain('Add export for a/module');
  expect(apiReasons[0]).toContain('Add export for b/module');
  using db = f.read();
  expect(db.prepare('SELECT count(*) n FROM api_reservations').get()?.n).toBe(1);
});

it('handles a Stage 3 replanRequest by invoking planner.replan on the live target, splitting a unit, and carrying forward done units', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('app', ['lib']), tasks: [
      task('make-a', 'app/a'),
      task('make-b', 'app/b'),
    ] },
  ], 1, 2);
  const retired = { path: 'jvm/Platform.java', reason: 'JVM-only helper' };
  f.files.push(retired.path);
  f.plan.retiredSources = [retired];
  let replanned = false;
  let plannerSawLib = false;
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'planner' && a.job === 'replan') {
      plannerSawLib = existsSync(join(cwd, 'lib/module'));
      const info = JSON.parse(a.instructions);
      expect(info.replan.triggerUnit).toBe('app');
      expect(info.replan.reason).toContain('Split app');
      expect(info.replan.upstreamFiles).toContain('lib/module');
      expect(info.retiredSources).toEqual([retired]);
      replanned = true;
      return result.parse({
        status: 'pass',
        summary: 'split app into app-a and app-b',
        planPatch: {
          removeUnits: ['app'],
          units: [
            { id: 'app-a', root: 'app-a', dependsOn: ['lib'], contract: 'app-a API',
              tasks: [{ id: 'make-a', description: 'Port a', paths: ['app-a/a'], sources: ['make-a.ts'], dependsOn: [], obligations: [] }] },
            { id: 'app-b', root: 'app-b', dependsOn: ['lib', 'app-a'], contract: 'app-b API',
              tasks: [{ id: 'make-b', description: 'Port b', paths: ['app-b/b'], sources: ['make-b.ts'], dependsOn: [], obligations: [] }] },
          ],
        },
      });
    }
    if (a.role === 'implementer' && a.scope[0] === 'app/a' && !replanned) {
      return result.parse({ status: 'failed', summary: 'too coupled', replanRequest: { reason: 'Split app into app-a and app-b' } });
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:app');
  expect(plannerSawLib).toBe(true);
  expect(f.show(head.commit, 'lib/module')).toBe('lib/module');
  expect(f.show(head.commit, 'app-a/a')).toBe('app-a/a');
  expect(f.show(head.commit, 'app-b/b')).toBe('app-b/b');
  expect(f.calls.filter(c => c.role === 'implementer' && c.scope[0] === 'lib/module')).toHaveLength(1);
  using db = f.read();
  expect(latestPlanRevision(db)?.revision).toBe(2);
  expect(frozen(db).plan.units.map(u => u.id)).toEqual(['lib', 'app-a', 'app-b']);
  expect(accepted(db, 'publish:lib')).toBeDefined();
  expect(accepted(db, 'publish:app-a')).toBeDefined();
  expect(accepted(db, 'publish:app-b')).toBeDefined();
  const oracleHead = await f.execute('resume', 'oracle');
  expect(oracleHead.name).toBe('oracle');
  expect(f.calls.filter(c => c.role === 'implementer' && c.scope[0] === 'lib/module')).toHaveLength(1);
  expect(f.calls.filter(c => c.role === 'implementer' && c.scope[0] === 'app-a/a')).toHaveLength(1);
  expect(f.calls.filter(c => c.role === 'implementer' && c.scope[0] === 'app-b/b')).toHaveLength(1);
});

it('extracts a new shared dependency mid-migration via replanRequest and enforces maxReplansPerUnit', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('consumer', ['lib']), tasks: [
      task('make-shared', 'consumer/shared'),
      task('make-consumer', 'consumer/module', ['make-shared']),
    ] },
  ], 1, 2);
  f.spec.verification.maxReplansPerUnit = 1;
  let extracted = false;
  let consumerSawShared = false;
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'planner' && a.job === 'replan') {
      extracted = true;
      return result.parse({
        status: 'pass',
        summary: 'extract shared unit',
        planPatch: {
          units: [
            { id: 'shared', root: 'shared', dependsOn: ['lib'], contract: 'shared API',
              tasks: [{ id: 'make-shared', description: 'Port shared', paths: ['shared/module'], sources: ['make-shared.ts'], dependsOn: [], obligations: [] }] },
            { id: 'consumer', root: 'consumer', dependsOn: ['lib', 'shared'], contract: 'consumer API',
              tasks: [{ id: 'make-consumer', description: 'Port consumer', paths: ['consumer/module'], sources: ['make-consumer.ts'], dependsOn: [], obligations: [] }] },
          ],
        },
      });
    }
    if (a.role === 'implementer' && a.scope[0] === 'consumer/shared' && !extracted) {
      return result.parse({ status: 'failed', summary: 'cycle', replanRequest: { reason: 'Extract shared dependency unit' } });
    }
    if (a.role === 'implementer' && a.scope[0] === 'consumer/module') {
      consumerSawShared = existsSync(join(cwd, 'shared/module'));
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:consumer');
  expect(consumerSawShared).toBe(true);
  expect(f.show(head.commit, 'shared/module')).toBe('shared/module');
  expect(f.show(head.commit, 'consumer/module')).toBe('consumer/module');
  using db = f.read();
  expect(latestPlanRevision(db)?.revision).toBe(2);
  expect(accepted(db, 'publish:shared')).toBeDefined();
  expect(accepted(db, 'publish:consumer')).toBeDefined();

  const exhausted = await fixture([unit('lib'), unit('app', ['lib'])], 1, 1);
  exhausted.spec.verification.maxReplansPerUnit = 0;
  exhausted.intercept.writer = async a => a.role === 'implementer' && a.scope[0] === 'app/module'
    ? result.parse({ status: 'failed', summary: 'replan', replanRequest: { reason: 'Needs split' } }) : undefined;
  await expect(exhausted.execute('run', 'unit:app')).rejects.toThrow(/replan budget exhausted/i);
});

it('runs agent scaffolding with guidance and retries on verification failure', async () => {
  const f = await fixture([unit('lib')]);
  f.spec.guidance = ['Use strict ESM workspace layout'];
  let scaffoldAttempts = 0;
  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope === 'scaffold') {
      const ok = existsSync(join(cwd, 'tsconfig.json'));
      return [{ name: 'scaffold-build', passed: ok, diagnostics: ok ? '' : 'Missing tsconfig.json', durationMs: 1 }];
    }
    return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.job !== 'scaffold') return undefined;
    scaffoldAttempts++;
    const prompt = materialize(f.spec, a).prompt;
    expect(prompt).toContain('Use strict ESM workspace layout');
    await writeFile(join(cwd, 'package.json'), '{"name":"units","private":true,"type":"module"}\n');
    if (scaffoldAttempts === 1) {
      return result.parse({ status: 'pass', summary: 'partial scaffold', outputFiles: ['package.json'] });
    }
    expect(a.previous?.error).toContain('Missing tsconfig.json');
    await writeFile(join(cwd, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n');
    return result.parse({ status: 'pass', summary: 'fixed scaffold', outputFiles: ['tsconfig.json'] });
  };
  const head = await f.execute('run', 'skeleton');
  expect(scaffoldAttempts).toBe(2);
  expect(f.show(head.commit, 'tsconfig.json')).toContain('"strict":true');
});

it('syncs workspace manifests on replan, allows replanned units to request API changes, and reverts plan on rewind', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('app', ['lib']), tasks: [task('make-a', 'app/a'), task('make-b', 'app/b')] },
  ], 2, 2);
  let replanned = false;
  let sawSync = false;
  let splitSawSyncedManifest = false;
  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      const details = JSON.parse(a.instructions).scaffold;
      if (details.mode === 'replan') {
        sawSync = true;
        expect(details.addedUnits).toEqual(['app-a', 'app-b']);
        expect(details.removedUnits).toEqual(['app']);
        expect(details.preservedUnits).toEqual(['lib']);
        await writeFile(join(cwd, 'workspace-manifest.json'), JSON.stringify({ members: ['lib', 'app-a', 'app-b'] }));
        return result.parse({ status: 'pass', summary: 'synced workspace', outputFiles: ['workspace-manifest.json'] });
      }
      await writeFile(join(cwd, 'workspace-manifest.json'), JSON.stringify({ members: ['lib', 'app'] }));
      return result.parse({ status: 'pass', summary: 'initial scaffold', outputFiles: ['workspace-manifest.json'] });
    }
    if (a.role === 'planner' && a.job === 'replan') {
      replanned = true;
      return result.parse({
        status: 'pass', summary: 'split app',
        planPatch: {
          removeUnits: ['app'],
          units: [
            { id: 'app-a', root: 'app-a', dependsOn: ['lib'], contract: 'app-a API',
              tasks: [{ id: 'make-a', description: 'Port a', paths: ['app-a/a'], sources: ['make-a.ts'], dependsOn: [], obligations: [] }] },
            { id: 'app-b', root: 'app-b', dependsOn: ['lib', 'app-a'], contract: 'app-b API',
              tasks: [{ id: 'make-b', description: 'Port b', paths: ['app-b/b'], sources: ['make-b.ts'], dependsOn: [], obligations: [] }] },
          ],
        },
      });
    }
    if (a.scope[0] === 'app/a' && !replanned) {
      return result.parse({ status: 'failed', summary: 'split', replanRequest: { reason: 'Split app' } });
    }
    if (a.scope[0] === 'app-a/a') {
      splitSawSyncedManifest = existsSync(join(cwd, 'workspace-manifest.json'))
        && readFileSync(join(cwd, 'workspace-manifest.json'), 'utf8').includes('app-a');
      if (!existsSync(join(cwd, 'lib/api'))) {
        return result.parse({ status: 'failed', summary: 'need helper', apiChangeRequest: { unit: 'lib', reason: 'Add helper for app-a' } });
      }
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:app');
  expect(sawSync).toBe(true);
  expect(splitSawSyncedManifest).toBe(true);
  expect(f.show(head.commit, 'lib/api')).toBe('lib/api');
  {
    using db = f.read();
    expect(accepted(db, 'sync:r2')).toBeDefined();
    const facts = readFacts(db);
    const active = JSON.parse(facts.plan!.definition) as { units: { id: string }[] };
    expect(active.units.map(u => u.id)).toEqual(['lib', 'app-a', 'app-b']);
  }

  await f.execute({ rewind: 'skeleton' }, 'skeleton');
  using dbAfterRewind = f.read();
  expect(frozen(dbAfterRewind).plan.units.map(u => u.id)).toEqual(['lib', 'app']);
});

it('invalidates completed tasks in a rebuilt unit on replan', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('app', ['lib']), tasks: [
      task('make-a', 'app/a'),
      task('make-b', 'app/b', ['make-a']),
    ] },
  ], 1, 1);
  let replanned = false;
  let aRuns = 0;
  f.intercept.writer = async a => {
    if (a.job === 'scaffold') return undefined;
    if (a.role === 'planner' && a.job === 'replan') {
      replanned = true;
      return result.parse({
        status: 'pass', summary: 'revise app contract',
        planPatch: {
          units: [{
            id: 'app', root: 'app', dependsOn: ['lib'], contract: 'app v2 API',
            tasks: [
              { id: 'make-a', description: 'Port a v2', paths: ['app/a'], sources: ['make-a.ts'], dependsOn: [], obligations: [] },
              { id: 'make-b', description: 'Port b v2', paths: ['app/b'], sources: ['make-b.ts'], dependsOn: ['make-a'], obligations: [] },
            ],
          }],
        },
      });
    }
    if (a.scope[0] === 'app/a') {
      aRuns++;
      return replanned ? 'a-v2' : 'a-v1';
    }
    if (a.scope[0] === 'app/b' && !replanned) {
      return result.parse({ status: 'failed', summary: 'need v2', replanRequest: { reason: 'Revise app contract' } });
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:app');
  expect(aRuns).toBe(2);
  expect(f.show(head.commit, 'app/a')).toBe('a-v2');
});

it('does not skip later-wave apiChangeRequests on an upstream previously coalesced in an earlier wave', async () => {
  const f = await fixture([
    unit('lib'),
    unit('a', ['lib']),
    unit('b', ['lib']),
    unit('c', ['lib', 'a', 'b']),
  ], 2, 2);
  const bothStarted = Promise.withResolvers<void>();
  let waiting = 0;
  const apiReasons: string[] = [];
  let apiCount = 0;
  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') return undefined;
    const [file] = a.scope;
    if ((file === 'a/module' || file === 'b/module') && !existsSync(join(cwd, 'lib/api'))) {
      if (++waiting === 2) bothStarted.resolve();
      await bothStarted.promise;
      return result.parse({
        status: 'failed', summary: `need wave1 api for ${file}`,
        apiChangeRequest: { unit: 'lib', reason: `Wave 1 export for ${file}` },
      });
    }
    if (file === 'c/module' && apiCount < 2) {
      return result.parse({
        status: 'failed', summary: 'need wave2 api for c',
        apiChangeRequest: { unit: 'lib', reason: 'Wave 2 export for c' },
      });
    }
    if (a.job === 'integrate' && JSON.parse(a.instructions).requester) {
      apiCount++;
      apiReasons.push(JSON.parse(a.instructions).reason);
      await mkdir(dirname(join(cwd, 'lib/api')), { recursive: true });
      await writeFile(join(cwd, 'lib/api'), `v${apiCount}`);
      return result.parse({ status: 'pass', summary: `api v${apiCount}`, outputFiles: ['lib/api'] });
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:c');
  expect(apiReasons).toHaveLength(2);
  expect(apiReasons[0]).toContain('Wave 1 export for a/module');
  expect(apiReasons[0]).toContain('Wave 1 export for b/module');
  expect(apiReasons[1]).toContain('Wave 2 export for c');
  expect(f.show(head.commit, 'lib/api')).toBe('v2');
});

it('schedules a targeted non-first dependent under high-fan-out canarying without deadlocking', async () => {
  const f = await fixture([
    unit('core'),
    unit('d1', ['core']), unit('d2', ['core']), unit('d3', ['core']), unit('d4', ['core']),
  ], 1, 2);
  f.spec.verification.canaryFanOutThreshold = 4;
  f.spec.verification.canaryCount = 1;
  const head = await f.execute('run', 'unit:d2');
  expect(head.name).toBe('publish:d2');
  using db = f.read();
  expect(accepted(db, 'publish:d2')).toBeDefined();
  expect(accepted(db, 'publish:d1')).toBeUndefined();
});

it.each(['sequential', 'parallel'] as const)('grants unowned shared module entries to integrate for %s Rust units', async shape => {
  const f = await fixture([{
    id: 'cfg', root: 'crates/cfg', dependsOn: [],
    contract: 'cfg API',
    tasks: [
      task('enums', 'crates/cfg/src/enums.rs'),
      task('service', 'crates/cfg/src/service.rs', shape === 'sequential' ? ['enums'] : []),
    ],
  }], 1, 2, 'rust');
  let integrateScope: readonly string[] = [];
  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope === 'unit') {
      const lib = readFileSync(join(cwd, 'crates/cfg/src/lib.rs'), 'utf8');
      const passed = lib.includes('pub mod enums;') && lib.includes('pub mod service;');
      return [{ name: scope, passed, diagnostics: passed ? '' : 'missing mod declarations', durationMs: 1 }];
    }
    return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await mkdir(join(cwd, 'crates/cfg/src'), { recursive: true });
      await writeFile(join(cwd, 'crates/cfg/src/lib.rs'), '#![forbid(unsafe_code)]\n');
      return result.parse({ status: 'pass', summary: 'scaffold', outputFiles: ['crates/cfg/src/lib.rs'] });
    }
    if (a.job === 'integrate') {
      integrateScope = a.scope;
      await writeFile(join(cwd, 'crates/cfg/src/lib.rs'), '#![forbid(unsafe_code)]\npub mod enums;\npub mod service;\n');
      return result.parse({ status: 'pass', summary: 'integrate', outputFiles: ['crates/cfg/src/lib.rs'] });
    }
    return `pub fn ${a.scope[0].split('/').at(-1)!.replace('.rs', '')}() {}\n`;
  };
  const head = await f.execute('run', 'unit:cfg');
  expect(integrateScope).toEqual(['crates/cfg/src/lib.rs']);
  expect(f.show(head.commit, 'crates/cfg/src/lib.rs')).toBe('#![forbid(unsafe_code)]\npub mod enums;\npub mod service;\n');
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
  const rows = db.prepare(`SELECT a.outcome, a.session FROM attempts a JOIN work w ON w.id=a.work
    WHERE w.name='task:make-core' ORDER BY a.id`).all();
  expect(rows.map(row => row.outcome)).toEqual(['failed', 'failed', 'failed', 'failed', 'accepted']);
  expect(new Set(rows.map(row => row.session)).size).toBe(3);
});

it('repairs path-disjoint Stage 3 single-task findings in one resolver while unit integration fans out', async () => {
  const f = await fixture([{ ...unit('core'), tasks: [
    { ...task('make-core', 'core/a'), paths: ['core/package.json', 'core/b'] },
  ] }]);
  let taskFailed = false;
  let unitFailed = false;
  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope === 'task' && !taskFailed && readFileSync(join(cwd, 'core/package.json'), 'utf8') === 'initial') {
      taskFailed = true;
      return [{
        name: 'manifest-policy', passed: false, durationMs: 1, diagnostics: 'two task defects',
        findings: [
          { id: 'task-a', message: 'fix a', paths: ['core/package.json'], obligations: [] },
          { id: 'task-b', message: 'fix b', paths: ['core/b'], obligations: [] },
        ],
      }];
    }
    if (scope === 'unit' && !unitFailed) {
      unitFailed = true;
      return [{
        name: 'unit-check', passed: false, durationMs: 1, diagnostics: 'two unit defects',
        findings: [
          { id: 'unit-a', message: 'fix unit a', paths: ['core/package.json'], obligations: [] },
          { id: 'unit-b', message: 'fix unit b', paths: ['core/b'], obligations: [] },
        ],
      }];
    }
    return [{ name: scope === 'task' ? 'manifest-policy' : 'unit-check', passed: true, diagnostics: '', durationMs: 1 }];
  };
  const taskResolvers: Assignment[] = [];
  const unitResolvers: Assignment[] = [];
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'implementer' && a.job === 'task') {
      for (const file of a.scope) {
        await mkdir(dirname(join(cwd, file)), { recursive: true });
        await writeFile(join(cwd, file), 'initial');
      }
      return result.parse({ status: 'pass', summary: 'initial', outputFiles: a.scope });
    }
    if (a.role === 'resolver') {
      const isTask = a.findings.some(finding => finding.rawId?.startsWith('task-'));
      (isTask ? taskResolvers : unitResolvers).push(a);
      for (const file of a.scope) await writeFile(join(cwd, file), `${isTask ? 'task' : 'unit'}-fixed-${file}`);
      return result.parse({ status: 'pass', summary: 'fixed', outputFiles: a.scope });
    }
    return undefined;
  };
  await f.execute('run', 'unit:core');
  expect(taskResolvers).toHaveLength(1);
  expect(taskResolvers[0].scope).toEqual(['core/package.json', 'core/b']);
  expect(taskResolvers[0].findings.map(finding => finding.rawId)).toEqual(['task-a', 'task-b']);
  expect(unitResolvers.map(resolver => resolver.scope).sort((a, b) => a[0].localeCompare(b[0])))
    .toEqual([['core/b'], ['core/package.json']]);
});

it('skips task manifest-policy verification when no manifest or lockfile changed and passes gate outcomes to auditor', async () => {
  const f = await fixture([unit('lib')]);
  const verifyScopes: string[] = [];
  f.intercept.verify = async ({ scope }) => {
    verifyScopes.push(scope);
    return [{ name: scope === 'task' ? 'manifest-policy' : scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  await f.execute('run', 'unit:lib');
  expect(verifyScopes).not.toContain('task');
  expect(verifyScopes).toContain('unit');
  const auditor = f.calls.find(call => call.role === 'auditor' && call.job === 'audit')!;
  expect(JSON.parse(auditor.evidence!)).toMatchObject({
    gates: [{ gate: 'unit', passed: true }],
  });
});

it('closes task manifest-policy findings with passing gate evidence without calling auditor or witnessing obligations', async () => {
  const f = await fixture([{ ...unit('lib'), tasks: [
    { ...task('make-lib', 'lib/module'), paths: ['lib/package.json', 'lib/module'] },
  ] }]);
  let failed = false;
  f.intercept.verify = async ({ scope, cwd }) => {
    if (scope === 'task' && !failed && existsSync(join(cwd, 'lib/package.json'))) {
      failed = true;
      return [{ name: 'manifest-policy', passed: false, diagnostics: 'Disallowed dependency: bad', durationMs: 1, exitCode: 1 }];
    }
    return [{ name: scope === 'task' ? 'manifest-policy' : scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'resolver') {
      await writeFile(join(cwd, 'lib/package.json'), '{"name":"lib"}');
      return result.parse({ status: 'pass', summary: 'removed bad dep', outputFiles: ['lib/package.json'] });
    }
    return undefined;
  };
  await f.execute('run', 'unit:lib');
  const taskAudits = f.calls.filter(call => call.role === 'auditor' && call.scope.includes('lib/package.json') && call.job === 'confirmation');
  expect(taskAudits).toHaveLength(0);
  using db = f.read();
  const taskAttempt = accepted(db, 'task:make-lib')!.attempt;
  expect(db.prepare("SELECT count(*) n FROM assignments WHERE attempt=? AND role='auditor'").get(taskAttempt)?.n).toBe(0);
  expect(db.prepare('SELECT count(*) n FROM pending_confirmations').get()?.n).toBe(0);
  expect(db.prepare(`SELECT v.kind FROM confirmations c JOIN verifications v ON v.id=c.verification
    JOIN attempts a ON a.id=v.attempt JOIN work w ON w.id=a.work WHERE w.name='task:make-lib'`).all()).toEqual([{ kind: 'task' }]);
});

it('skips task audit when verification is manifest-only and audits at integrate', async () => {
  const f = await fixture([{ ...unit('lib'), tasks: [
    { ...task('make-lib', 'lib/module'), paths: ['lib/package.json', 'lib/module'] },
  ] }]);
  const verifyScopes: string[] = [];
  const auditedScopes: string[] = [];
  f.intercept.verify = async ({ scope }) => {
    verifyScopes.push(scope);
    return [{ name: scope === 'task' ? 'manifest-policy' : scope, passed: true, diagnostics: '', durationMs: 1 }];
  };
  await f.execute('run', 'unit:lib');
  for (const call of f.calls) {
    if (call.role === 'auditor') auditedScopes.push(`${call.job}:${call.scope.join(',')}`);
  }
  using db = f.read();
  expect(verifyScopes).toContain('task');
  expect(db.prepare("SELECT policy FROM work WHERE name='task:make-lib'").get()?.policy).toBe('task');
  expect(db.prepare("SELECT count(*) n FROM verifications WHERE kind='audit' AND attempt IN (SELECT a.id FROM attempts a JOIN work w ON w.id=a.work WHERE w.name='task:make-lib')").get()?.n).toBe(0);
  expect(auditedScopes).toEqual(['audit:lib/package.json']);
});
