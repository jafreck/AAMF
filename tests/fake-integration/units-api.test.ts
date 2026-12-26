import { fixture, task, unit } from './units-fixture.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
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
      return result.parse({ status: 'pass', summary: 'scaffolded', outputFiles: ['package.json', 'lib/index.ts'] });
    }
    if (a.job === 'task' && a.scope[0] === 'lib/a.ts') {
      await writeFile(join(cwd, 'lib/a.ts'), 'export const a = 1;\n');
      await writeFile(join(cwd, 'lib/index.ts'), 'export const version = 1;\nexport * from "./a.ts";\n');
      return result.parse({
        status: 'pass',
        summary: 'implemented a and registered export',
        outputFiles: ['lib/a.ts'],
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
        witnessed: a.obligations,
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

it('rejects harmful spillover via task audit findings and repairs it in the bounded task repair loop', async () => {
  const f = await fixture([unit('lib')], 1);
  let repaired = false;

  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') {
      await mkdir(join(cwd, 'lib'), { recursive: true });
      await writeFile(join(cwd, 'package.json'), '{"name":"units","private":true,"type":"module"}\n');
      await writeFile(join(cwd, 'shared.ts'), 'export const safe = true;\n');
      return result.parse({ status: 'pass', summary: 'scaffold', outputFiles: ['package.json', 'shared.ts'] });
    }
    if (a.job === 'task') {
      await mkdir(join(cwd, 'lib'), { recursive: true });
      await writeFile(join(cwd, 'lib/module'), 'export const lib = 1;\n');
      if (a.findings.length === 0) {
        await writeFile(join(cwd, 'shared.ts'), 'export const safe = false;\n');
        return result.parse({
          status: 'pass',
          summary: 'modified shared',
          outputFiles: ['lib/module'],
          outOfScopeEdits: [{ path: 'shared.ts', reason: 'attempted shortcut' }],
        });
      }
      repaired = true;
      await writeFile(join(cwd, 'shared.ts'), 'export const safe = true;\n');
      return result.parse({
        status: 'pass',
        summary: 'reverted harmful spillover',
        outputFiles: ['lib/module'],
        outOfScopeEdits: [{ path: 'shared.ts', reason: 'reverted shortcut' }],
      });
    }
    return undefined;
  };
  f.intercept.auditor = async (a, cwd) => {
    if (a.job === 'task') {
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
        witnessed: a.obligations,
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
        outputFiles: ['consumer/module'],
        outOfScopeEdits: [{ path: 'lib/module', reason: 'expose helper needed by consumer' }],
      });
    }
    if (a.role === 'resolver' && a.job === 'verify') {
      libRepaired = true;
      await writeFile(join(cwd, 'lib/module'), 'lib-repaired-compatible');
      return result.parse({ status: 'pass', summary: 'repaired upstream lib', outputFiles: ['lib/module'] });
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
