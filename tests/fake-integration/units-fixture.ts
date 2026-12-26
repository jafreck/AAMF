import { repository } from '../shared/migration.ts';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { onTestFinished } from 'vitest';
import { proposal, result, type Assignment, type Result, type Stop, type Verify } from '../../src/contracts.ts';
import { database, migrate, type Action } from '../../src/run.ts';
import { schema } from '../../src/spec.ts';
import { open } from '../../src/state/schema.ts';

export const task = (id: string, path: string, dependsOn: string[] = []) =>
  ({ id, description: `Port ${id}`, paths: [path], sources: [`${id}.ts`], dependsOn });

export const unit = (id: string, dependsOn: string[] = []) => ({
  id, root: id, tasks: [task(`make-${id}`, `${id}/module`)], dependsOn, contract: `${id} API`,
});

export const request = (unit: string) => result.parse({
  status: 'failed', summary: 'missing upstream function', apiChangeRequest: { unit, reason: 'Add a typed entry point' },
});

export async function fixture(units: unknown[], budget = 1, concurrency = 2, targetLanguage = 'typescript') {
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
    reconcile?: (cwd: string, changedPaths: readonly string[], signal: AbortSignal) => Promise<readonly string[]>;
  } = {};
  const execute = (action: Action, stop: Stop, signal = new AbortController().signal) =>
    migrate(spec, action, stop, signal, {
      index: async () => ({ files, root: spec.source.path, fingerprint: 'source', overview: 'test',
        context: async paths => paths.join(', ') }),
      verify: intercept.verify ?? (async subject => [{ name: subject.scope, passed: true, diagnostics: '', durationMs: 1 }]),
      reconcile: intercept.reconcile,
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
