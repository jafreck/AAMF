import { fixture, task, unit } from './units-fixture.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { materialize } from '../../src/agents/roles.ts';
import { result } from '../../src/contracts.ts';
import { ParityBudgetPausedError, TaskBudgetPausedError } from '../../src/migration/services.ts';
import { checkpoint } from '../../src/state/checkpoints.ts';
import { readFacts } from '../../src/state/read-model.ts';
import { taskStatusOf, unitPhaseOf } from '../shared/ledger-probes.ts';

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

it('runs edit-only implementer -> semantic auditor -> bounded repair loop, pauses cleanly on exhaustion, and resumes', async () => {
  const f = await fixture([{
    ...unit('core'),
    tasks: [task('make-core', 'core/module'), task('make-helper', 'core/helper')],
  }], 1);
  f.spec.verification.maxTaskAuditFailures = 3;
  f.spec.verification.escalationPolicy = 'pause';
  let taskWrites = 0;
  let auditCalls = 0;
  let allowPass = false;

  f.intercept.writer = async (a, cwd) => {
    if (a.role === 'implementer' && a.job === 'task' && a.scope.includes('core/module')) {
      const req = materialize(f.spec, a);
      expect(req.grants).toEqual({ read: true, write: true, shell: false, delegate: false });
      taskWrites++;
      await mkdir(join(cwd, 'core'), { recursive: true });
      await writeFile(join(cwd, 'core/module'), allowPass ? 'fixed-v4' : `draft-${taskWrites}`);
      return result.parse({ status: 'pass', summary: `write ${taskWrites}` });
    }
    return undefined;
  };
  f.intercept.auditor = async a => {
    if (a.job === 'task' && a.scope.includes('core/module')) {
      auditCalls++;
      if (!allowPass) {
        return result.parse({
          status: 'failed',
          summary: `semantic bug #${auditCalls}`,
          findings: [{ id: `bug-${auditCalls}`, message: `missing edge case ${auditCalls}`, paths: ['core/module'], obligations: ['behavior'], severity: 'major' }],
        });
      }
    }
    return undefined;
  };

  await expect(f.execute('run', 'unit:core')).rejects.toBeInstanceOf(TaskBudgetPausedError);
  expect(taskWrites).toBe(3);
  expect(auditCalls).toBe(3);
  {
    using db = f.read();
    expect(taskStatusOf(db, 'core', 'make-core')).toBe('paused');
    expect(unitPhaseOf(db, 'core')).toBe('paused');
    expect(checkpoint(db, 'unit:core')).toBeUndefined();
    const facts = readFacts(db);
    expect(facts.steps.filter(s => s.kind === 'task-repair')).toHaveLength(2);
    expect(facts.sessions.at(-1)?.outcome).toBe('paused');
  }

  allowPass = true;
  const resumed = await f.execute('resume', 'unit:core');
  expect(resumed.name).toBe('unit:core');
  expect(f.show(resumed.commit, 'core/module')).toBe('fixed-v4');
  using db = f.read();
  expect(taskStatusOf(db, 'core', 'make-core')).toBe('done');
  expect(unitPhaseOf(db, 'core')).toBe('done');
});

it('supports opt-in escalate policy when task audit budget exhausts and carries findings into unit parity', async () => {
  const f = await fixture([{
    ...unit('core'),
    tasks: [task('make-core', 'core/module'), task('make-helper', 'core/helper')],
  }], 1);
  f.spec.verification.maxTaskAuditFailures = 1;
  f.spec.verification.escalationPolicy = 'escalate';
  let paritySawOpenDebt = false;

  f.intercept.auditor = async a => {
    if (a.job === 'task' && a.scope.includes('core/module')) {
      return result.parse({
        status: 'failed',
        summary: 'unresolved task edge case',
        findings: [{ id: 'task-debt', message: 'needs unit-level fix', paths: ['core/module'], obligations: ['behavior'], severity: 'major' }],
      });
    }
    if (a.job === 'parity') {
      paritySawOpenDebt = a.findings.some(item => item.message.includes('needs unit-level fix'));
      return result.parse({ status: 'pass', summary: 'parity clean' });
    }
    return undefined;
  };

  const head = await f.execute('run', 'unit:core');
  expect(head.name).toBe('unit:core');
  expect(paritySawOpenDebt).toBe(true);
  using db = f.read();
  expect(taskStatusOf(db, 'core', 'make-core')).toBe('escalated');
  expect(unitPhaseOf(db, 'core')).toBe('done');
});

it('overlaps independent units, joins a diamond DAG with exclusive file locking, and stops at closure', async () => {
  const f = await fixture([
    {
      ...unit('a'),
      tasks: [
        task('seed', 'a/value'),
        task('left', 'a/value', ['seed']),
        task('right', 'a/right', ['seed']),
        task('join', 'a/join', ['right', 'left']),
      ],
    },
    unit('b'),
    unit('finish', ['a', 'b']),
    unit('later', ['finish']),
  ], 2);
  const started = Promise.withResolvers<void>();
  const fast = Promise.withResolvers<void>();
  let concurrentOnSameFile = false;
  const activeFiles = new Set<string>();

  f.intercept.writer = async (a, cwd) => {
    const [file] = a.scope;
    if (a.job === 'task') {
      if (activeFiles.has(file)) concurrentOnSameFile = true;
      activeFiles.add(file);
    }
    try {
      const read = (target: string) => readFileSync(join(cwd, target), 'utf8');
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
    } finally {
      activeFiles.delete(file);
    }
  };

  const head = await f.execute('run', 'unit:finish');
  expect(f.peak()).toBe(2);
  expect(concurrentOnSameFile).toBe(false);
  expect(f.show(head.commit, 'a/value')).toBe('a/value');
  using db = f.read();
  expect(checkpoint(db, 'unit:a')).toBeDefined();
  expect(checkpoint(db, 'unit:b')).toBeDefined();
  expect(checkpoint(db, 'unit:finish')).toBeDefined();
  expect(checkpoint(db, 'unit:later')).toBeUndefined();
});

it('rejects a stop boundary behind the current head while keeping the exact boundary idempotent', async () => {
  const f = await fixture([unit('lib')]);
  await f.execute('run', 'unit:lib');
  await expect(f.execute('resume', 'plan'))
    .rejects.toThrow(/Requested boundary plan is behind the current head unit:lib/);
  expect((await f.execute('resume', 'unit:lib')).name).toBe('unit:lib');
});

it('marks unit escalated when unit verification fails under escalate policy and skips verify on parity pause resume', async () => {
  const f = await fixture([unit('core')], 1);
  f.spec.verification.maxUnitVerifyRepairs = 0;
  f.spec.verification.escalationPolicy = 'escalate';
  f.intercept.verify = async subject => [{ name: 'unit-build', passed: subject.scope !== 'unit', diagnostics: subject.scope === 'unit' ? 'broken' : 'ok', durationMs: 1 }];
  await f.execute('run', 'unit:core');
  {
    using db = f.read();
    expect(unitPhaseOf(db, 'core')).toBe('escalated');
  }

  const p = await fixture([unit('par')], 1);
  p.spec.verification.maxUnitParityRounds = 0;
  p.spec.verification.escalationPolicy = 'pause';
  let verifyCalls = 0;
  let allowParityPass = false;
  p.intercept.verify = async subject => {
    if (subject.scope === 'unit') verifyCalls++;
    return [{ name: 'unit-build', passed: true, diagnostics: 'ok', durationMs: 1 }];
  };
  p.intercept.auditor = async a => {
    if (a.job === 'parity' && !allowParityPass) {
      return result.parse({
        status: 'failed',
        summary: 'parity bug',
        findings: [{ id: 'p-bug', message: 'mismatch', paths: ['par/module'], obligations: ['behavior'], severity: 'major' }],
      });
    }
    return undefined;
  };
  await expect(p.execute('run', 'unit:par')).rejects.toBeInstanceOf(ParityBudgetPausedError);
  expect(verifyCalls).toBe(1);
  allowParityPass = true;
  await p.execute('resume', 'unit:par');
  expect(verifyCalls).toBe(1);
});
