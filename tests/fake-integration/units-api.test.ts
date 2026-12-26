import { fixture, task, unit } from './units-fixture.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { result } from '../../src/contracts.ts';
import { checkpoint } from '../../src/state/checkpoints.ts';
import { readFacts } from '../../src/state/read-model.ts';
import { foreignKeyViolations, spilloverCount, unitPhaseOf } from '../shared/ledger-probes.ts';

it('captures justified outOfScopeEdits, confirms them in task audit, and merges them cleanly', async () => {
  const f = await fixture([{
    ...unit('lib'),
    tasks: [task('make-a', 'lib/a.ts'), task('make-b', 'lib/b.ts')],
  }], 2);
  let auditorReviewedSpillover = false;

  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await mkdir(join(cwd, 'lib'), { recursive: true });
      await writeFile(join(cwd, 'package.json'), '{"name":"units","private":true,"type":"module"}\n');
      await writeFile(join(cwd, 'lib/index.ts'), 'export const version = 1;\n');
      return result.parse({ status: 'pass', summary: 'scaffolded' });
    }
    if (a.job === 'task' && a.scope[0] === 'lib/a.ts') {
      await writeFile(join(cwd, 'lib/a.ts'), 'export const a = 1;\n');
      await writeFile(join(cwd, 'lib/index.ts'), 'export const version = 1;\nexport * from "./a.ts";\n');
      return result.parse({
        status: 'pass',
        summary: 'implemented a and registered export',
        outOfScopeEdits: [{ path: 'lib/index.ts', reason: 'export module a from unit barrel' }],
      });
    }
    return undefined;
  };
  f.intercept.auditor = async a => {
    if (a.job === 'task' && a.scope.includes('lib/a.ts')) {
      auditorReviewedSpillover = a.instructions.includes('lib/index.ts') || (a.evidence ?? '').includes('lib/index.ts');
      return result.parse({
        status: 'pass',
        summary: 'spillover approved',
        spilloverReview: [{ path: 'lib/index.ts', approved: true, note: 'barrel export needed' }],
      });
    }
    return undefined;
  };

  const head = await f.execute('run', 'unit:lib');
  expect(auditorReviewedSpillover).toBe(true);
  expect(f.show(head.commit, 'lib/index.ts')).toContain('export * from "./a.ts";');
  using db = f.read();
  expect(spilloverCount(db)).toBe(1);
  const facts = readFacts(db);
  expect(facts.outOfScopeEdits).toMatchObject([{
    unitId: 'lib',
    taskId: 'make-a',
    path: 'lib/index.ts',
    justification: 'export module a from unit barrel',
    auditStatus: 'confirmed',
    auditNote: 'barrel export needed',
  }]);
  expect(foreignKeyViolations(db)).toEqual([]);
});

const parityChangeSchema = z.object({
  key: z.string(),
  delta: z.object({
    path: z.string(),
    before: z.object({ blob: z.string(), mode: z.string() }).nullable(),
    after: z.object({ blob: z.string(), mode: z.string() }).nullable(),
  }).optional(),
  patch: z.string().optional(),
});

it('reviews single-task outOfScopeEdits with diff evidence in unit parity without task audit', async () => {
  const f = await fixture([unit('lib')], 1);
  let sawTaskAudit = false;
  let paritySpilloverChange: z.infer<typeof parityChangeSchema> | undefined;

  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await mkdir(join(cwd, 'lib'), { recursive: true });
      await writeFile(join(cwd, 'package.json'), '{"name":"units","private":true,"type":"module"}\n');
      await writeFile(join(cwd, 'shared.ts'), 'export const value = 1;\n');
      return result.parse({ status: 'pass', summary: 'scaffold' });
    }
    if (a.job === 'task') {
      await mkdir(join(cwd, 'lib'), { recursive: true });
      await writeFile(join(cwd, 'lib/module'), 'export const lib = 1;\n');
      await writeFile(join(cwd, 'shared.ts'), 'export const value = 2;\n');
      return result.parse({
        status: 'pass',
        summary: 'updated shared value',
        outOfScopeEdits: [{ path: 'shared.ts', reason: 'bump shared constant' }],
      });
    }
    return undefined;
  };
  f.intercept.auditor = async a => {
    if (a.job === 'task') {
      sawTaskAudit = true;
      return undefined;
    }
    if (a.job === 'parity') {
      const lines = (a.evidence ?? '').split('\n').slice(1).filter(Boolean);
      const changes = lines.map(line => parityChangeSchema.parse(JSON.parse(line)));
      paritySpilloverChange = changes.find(change => change.key === 'spillover:shared.ts');
      return result.parse({
        status: 'pass',
        summary: 'parity approved spillover',
        spilloverReview: [{ path: 'shared.ts', approved: true, note: 'reviewed in parity' }],
      });
    }
    return undefined;
  };

  const head = await f.execute('run', 'unit:lib');
  expect(sawTaskAudit).toBe(false);
  expect(paritySpilloverChange).toMatchObject({
    key: 'spillover:shared.ts',
    delta: { path: 'shared.ts' },
  });
  expect(paritySpilloverChange?.delta?.before).not.toBeNull();
  expect(paritySpilloverChange?.delta?.after).not.toBeNull();
  expect(paritySpilloverChange?.patch).toContain('shared.ts');
  expect(f.show(head.commit, 'shared.ts')).toBe('export const value = 2;\n');

  using db = f.read();
  const facts = readFacts(db);
  expect(facts.steps.some(s => s.kind === 'task-audit')).toBe(false);
  expect(facts.outOfScopeEdits).toMatchObject([{
    unitId: 'lib',
    taskId: 'make-lib',
    path: 'shared.ts',
    justification: 'bump shared constant',
    auditStatus: 'confirmed',
    auditNote: 'reviewed in parity',
  }]);
  expect(foreignKeyViolations(db)).toEqual([]);
});

it('rejects harmful spillover via task audit findings and repairs it in the bounded task repair loop', async () => {
  const f = await fixture([{
    ...unit('lib'),
    tasks: [task('make-lib', 'lib/module'), task('make-helper', 'lib/helper.ts')],
  }], 1);
  let repaired = false;

  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await mkdir(join(cwd, 'lib'), { recursive: true });
      await writeFile(join(cwd, 'package.json'), '{"name":"units","private":true,"type":"module"}\n');
      await writeFile(join(cwd, 'shared.ts'), 'export const safe = true;\n');
      return result.parse({ status: 'pass', summary: 'scaffold' });
    }
    if (a.job === 'task' && a.scope.includes('lib/module')) {
      await mkdir(join(cwd, 'lib'), { recursive: true });
      await writeFile(join(cwd, 'lib/module'), 'export const lib = 1;\n');
      if (a.findings.length === 0) {
        await writeFile(join(cwd, 'shared.ts'), 'export const safe = false;\n');
        return result.parse({
          status: 'pass',
          summary: 'modified shared',
          outOfScopeEdits: [{ path: 'shared.ts', reason: 'attempted shortcut' }],
        });
      }
      repaired = true;
      await writeFile(join(cwd, 'shared.ts'), 'export const safe = true;\n');
      return result.parse({
        status: 'pass',
        summary: 'reverted harmful spillover',
        outOfScopeEdits: [{ path: 'shared.ts', reason: 'reverted shortcut' }],
      });
    }
    return undefined;
  };
  f.intercept.auditor = async (a, cwd) => {
    if (a.job === 'task' && a.scope.includes('lib/module')) {
      const content = readFileSync(join(cwd, 'shared.ts'), 'utf8');
      if (content.includes('false')) {
        return result.parse({
          status: 'failed',
          summary: 'spillover breaks shared contract',
          findings: [{ id: 'bad-spill', message: 'revert shared.ts change', paths: ['shared.ts'], obligations: [], severity: 'major' }],
          spilloverReview: [{ path: 'shared.ts', approved: false, note: 'violates shared invariant' }],
        });
      }
      return result.parse({
        status: 'pass',
        summary: 'clean after revert',
        spilloverReview: [{ path: 'shared.ts', approved: true, note: 'reverted cleanly' }],
      });
    }
    return undefined;
  };

  const head = await f.execute('run', 'unit:lib');
  expect(repaired).toBe(true);
  expect(f.show(head.commit, 'shared.ts')).toBe('export const safe = true;\n');
  using db = f.read();
  const facts = readFacts(db);
  expect(facts.outOfScopeEdits.some(e => e.path === 'shared.ts' && e.auditStatus === 'rejected')).toBe(true);
  expect(facts.steps.some(s => s.kind === 'task-repair')).toBe(true);
});

it('eagerly reverifies and repairs a completed upstream unit when downstream spillover touches it', async () => {
  const f = await fixture([
    unit('lib'),
    unit('consumer', ['lib']),
    unit('downstream', ['consumer']),
  ], 1);
  const reverifiedUnits: string[] = [];
  let libRepaired = false;

  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'task' && a.scope[0] === 'consumer/module') {
      await mkdir(dirname(join(cwd, 'consumer/module')), { recursive: true });
      await writeFile(join(cwd, 'consumer/module'), 'consumer-uses-new-api');
      await writeFile(join(cwd, 'lib/module'), 'lib-broken-by-spillover');
      return result.parse({
        status: 'pass',
        summary: 'added helper in lib and implemented consumer',
        outOfScopeEdits: [{ path: 'lib/module', reason: 'expose helper needed by consumer' }],
      });
    }
    if (a.role === 'resolver' && a.job === 'verify') {
      libRepaired = true;
      await writeFile(join(cwd, 'lib/module'), 'lib-repaired-compatible');
      return result.parse({ status: 'pass', summary: 'repaired upstream lib' });
    }
    return undefined;
  };

  f.intercept.verify = async ({ scope, unit: targetUnit, cwd }) => {
    if (scope === 'unit' && targetUnit?.id === 'lib') {
      const content = existsSync(join(cwd, 'lib/module')) ? readFileSync(join(cwd, 'lib/module'), 'utf8') : '';
      if (content === 'lib-broken-by-spillover') {
        reverifiedUnits.push('lib:failed');
        return [{
          name: 'unit-test',
          passed: false,
          diagnostics: 'upstream lib test broke after spillover',
          durationMs: 1,
          findings: [{ id: 'lib-break', message: 'fix lib/module', paths: ['lib/module'], obligations: [] }],
        }];
      }
      if (content === 'lib-repaired-compatible') reverifiedUnits.push('lib:repaired');
    }
    return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
  };

  const head = await f.execute('run', 'unit:downstream');
  expect(reverifiedUnits).toEqual(['lib:failed', 'lib:repaired']);
  expect(libRepaired).toBe(true);
  expect(f.show(head.commit, 'lib/module')).toBe('lib-repaired-compatible');
  expect(f.show(head.commit, 'consumer/module')).toBe('consumer-uses-new-api');
  using db = f.read();
  expect(checkpoint(db, 'unit:lib')).toBeDefined();
  expect(checkpoint(db, 'unit:consumer')).toBeDefined();
  expect(checkpoint(db, 'unit:downstream')).toBeDefined();
  expect(unitPhaseOf(db, 'lib')).toBe('done');
  expect(readFacts(db).steps.some(s => s.name === 'reverify:lib:verify' && s.unitId === 'lib')).toBe(true);
  expect(foreignKeyViolations(db)).toEqual([]);
});

it('re-verifies already-completed sibling dependents in topological order and re-checks the merging unit after upstream repair', async () => {
  const f = await fixture([
    unit('lib'),
    { ...unit('sibling', ['lib']), tasks: [{ ...task('sibling-task', 'sibling/module'), estimatedLines: 100 }] },
    unit('consumer', ['lib']),
    unit('app', ['sibling', 'consumer']),
  ], 1);
  const events: string[] = [];

  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'task' && a.scope[0] === 'sibling/module') {
      await mkdir(dirname(join(cwd, 'sibling/module')), { recursive: true });
      await writeFile(join(cwd, 'sibling/module'), 'sibling-uses-v1');
      return result.parse({ status: 'pass', summary: 'sibling v1' });
    }
    if (a.job === 'task' && a.scope[0] === 'consumer/module') {
      await mkdir(dirname(join(cwd, 'consumer/module')), { recursive: true });
      await writeFile(join(cwd, 'consumer/module'), 'consumer-uses-v2');
      await writeFile(join(cwd, 'lib/module'), 'lib-v2-raw');
      return result.parse({
        status: 'pass',
        summary: 'updated lib to v2 for consumer',
        outOfScopeEdits: [{ path: 'lib/module', reason: 'bump lib API to v2' }],
      });
    }
    if (a.role === 'resolver' && a.job === 'verify' && a.scope[0] === 'lib/module') {
      await writeFile(join(cwd, 'lib/module'), 'lib-v2-fixed');
      return result.parse({ status: 'pass', summary: 'fixed lib v2' });
    }
    if (a.role === 'resolver' && a.job === 'verify' && a.scope[0] === 'sibling/module') {
      await writeFile(join(cwd, 'sibling/module'), 'sibling-uses-v2');
      return result.parse({ status: 'pass', summary: 'adapted sibling to lib v2' });
    }
    if (a.role === 'resolver' && a.job === 'verify' && a.scope[0] === 'consumer/module') {
      await writeFile(join(cwd, 'consumer/module'), 'consumer-uses-v2-fixed');
      return result.parse({ status: 'pass', summary: 'adapted consumer to lib v2 fixed' });
    }
    return undefined;
  };

  f.intercept.verify = async ({ scope, unit: targetUnit, cwd }) => {
    if (scope !== 'unit' || !targetUnit) return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
    const lib = existsSync(join(cwd, 'lib/module')) ? readFileSync(join(cwd, 'lib/module'), 'utf8') : '';
    const sibling = existsSync(join(cwd, 'sibling/module')) ? readFileSync(join(cwd, 'sibling/module'), 'utf8') : '';
    const consumer = existsSync(join(cwd, 'consumer/module')) ? readFileSync(join(cwd, 'consumer/module'), 'utf8') : '';
    if (targetUnit.id === 'lib' && lib === 'lib-v2-raw') {
      events.push('reverify:lib:fail');
      return [{
        name: 'unit-build',
        passed: false,
        diagnostics: 'lib v2 raw failed',
        durationMs: 1,
        findings: [{ id: 'lib-v2', message: 'fix lib', paths: ['lib/module'], obligations: [] }],
      }];
    }
    if (targetUnit.id === 'lib' && lib === 'lib-v2-fixed') events.push('reverify:lib:pass');
    if (targetUnit.id === 'sibling' && lib === 'lib-v2-fixed' && sibling === 'sibling-uses-v1') {
      events.push('reverify:sibling:fail');
      return [{
        name: 'unit-build',
        passed: false,
        diagnostics: 'sibling incompatible with lib v2',
        durationMs: 1,
        findings: [{ id: 'sibling-v2', message: 'update sibling to v2', paths: ['sibling/module'], obligations: [] }],
      }];
    }
    if (targetUnit.id === 'sibling' && lib === 'lib-v2-fixed' && sibling === 'sibling-uses-v2') {
      events.push('reverify:sibling:pass');
    }
    if (targetUnit.id === 'consumer' && lib === 'lib-v2-fixed' && consumer === 'consumer-uses-v2') {
      events.push('post-merge:consumer:fail');
      return [{
        name: 'unit-build',
        passed: false,
        diagnostics: 'consumer needs updated lib-v2-fixed signature',
        durationMs: 1,
        findings: [{ id: 'consumer-v2', message: 'update consumer', paths: ['consumer/module'], obligations: [] }],
      }];
    }
    if (targetUnit.id === 'consumer' && lib === 'lib-v2-fixed' && consumer === 'consumer-uses-v2-fixed') {
      events.push('post-merge:consumer:pass');
    }
    return [{ name: 'unit-build', passed: true, diagnostics: '', durationMs: 1 }];
  };

  const head = await f.execute('run', 'unit:app');
  expect(events).toEqual([
    'reverify:lib:fail',
    'reverify:lib:pass',
    'reverify:sibling:fail',
    'reverify:sibling:pass',
    'post-merge:consumer:fail',
    'post-merge:consumer:pass',
  ]);
  expect(f.show(head.commit, 'lib/module')).toBe('lib-v2-fixed');
  expect(f.show(head.commit, 'sibling/module')).toBe('sibling-uses-v2');
  expect(f.show(head.commit, 'consumer/module')).toBe('consumer-uses-v2-fixed');
  using db = f.read();
  const stepNames = readFacts(db).steps.map(s => s.name);
  expect(stepNames).toContain('reverify:lib:verify');
  expect(stepNames).toContain('reverify:sibling:verify');
  expect(stepNames).toContain('post-merge:consumer:verify');
});

it('runs post-merge verification on an in-flight sibling when its upstream dependency changed concurrently', async () => {
  const f = await fixture([
    unit('lib'),
    unit('fast', ['lib']),
    unit('slow', ['lib']),
    unit('app', ['fast', 'slow']),
  ], 2);
  let releaseSlow!: () => void;
  const slowWait = new Promise<void>(resolve => { releaseSlow = resolve; });
  let slowForked!: () => void;
  const slowStarted = new Promise<void>(resolve => { slowForked = resolve; });
  let slowAdapted = false;

  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'task' && a.scope[0] === 'slow/module') {
      slowForked();
      await slowWait;
      await mkdir(dirname(join(cwd, 'slow/module')), { recursive: true });
      await writeFile(join(cwd, 'slow/module'), 'slow-against-v1');
      return result.parse({ status: 'pass', summary: 'slow against v1' });
    }
    if (a.job === 'task' && a.scope[0] === 'fast/module') {
      await slowStarted;
      await mkdir(dirname(join(cwd, 'fast/module')), { recursive: true });
      await writeFile(join(cwd, 'fast/module'), 'fast-against-v2');
      await writeFile(join(cwd, 'lib/module'), 'lib-v2');
      return result.parse({
        status: 'pass',
        summary: 'fast bumped lib to v2',
        outOfScopeEdits: [{ path: 'lib/module', reason: 'bump lib to v2' }],
      });
    }
    if (a.role === 'resolver' && a.job === 'verify' && a.scope[0] === 'slow/module') {
      slowAdapted = true;
      await writeFile(join(cwd, 'slow/module'), 'slow-against-v2');
      return result.parse({ status: 'pass', summary: 'adapted slow to v2' });
    }
    return undefined;
  };

  f.intercept.verify = async ({ scope, unit: targetUnit, cwd }) => {
    const lib = existsSync(join(cwd, 'lib/module')) ? readFileSync(join(cwd, 'lib/module'), 'utf8') : '';
    if (scope === 'unit' && targetUnit?.id === 'lib' && lib === 'lib-v2') {
      releaseSlow();
    }
    if (scope === 'unit' && targetUnit?.id === 'slow') {
      const slow = existsSync(join(cwd, 'slow/module')) ? readFileSync(join(cwd, 'slow/module'), 'utf8') : '';
      if (lib === 'lib-v2' && slow === 'slow-against-v1') {
        return [{
          name: 'unit-build',
          passed: false,
          diagnostics: 'slow failed to compile against lib-v2',
          durationMs: 1,
          findings: [{ id: 'slow-drift', message: 'adapt slow to lib-v2', paths: ['slow/module'], obligations: [] }],
        }];
      }
    }
    return [{ name: scope, passed: true, diagnostics: '', durationMs: 1 }];
  };

  const head = await f.execute('run', 'unit:app');
  expect(slowAdapted).toBe(true);
  expect(f.show(head.commit, 'lib/module')).toBe('lib-v2');
  expect(f.show(head.commit, 'slow/module')).toBe('slow-against-v2');
  using db = f.read();
  expect(readFacts(db).steps.some(s => s.name === 'post-merge:slow:verify' && s.unitId === 'slow')).toBe(true);
});
