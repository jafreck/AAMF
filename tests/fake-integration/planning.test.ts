import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckRequest, CheckResult, Dispatch } from '../../src/contracts.ts';
import { database, migrate, replan } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { FakeGit } from '../shared/fake-git.ts';
import { makeSource, makeSpec } from '../shared/fixtures.ts';

async function writeTargetFile(cwd: string, relPath: string, content: string) {
  const dest = join(cwd, relPath);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, content, 'utf8');
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

const okChecks = async (): Promise<CheckResult[]> => [
  { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
];

describe('glob-scoped planning, JIT plan-unit, and scoped replanning', () => {
  it('expands glob sources, derives acyclic Lore deps, and runs JIT plan-unit against merged upstream code', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-jit-plan-'));
    try {
      const spec = makeSpec(root, { checks: { review: 'none' }, agents: { concurrency: 2 } });
      const source = makeSource(
        root,
        {
          'core/a.ts': 'export const a = 1;\n',
          'core/dead.ts': 'export const dead = 0;\n',
          'app/main.ts': 'export const main = 2;\n',
        },
        {
          edges: [{ from: 'app/main.ts', to: 'core/a.ts', kind: 'call', name: 'a', line: 1 }],
        },
      );
      const git = new FakeGit('jit-plan-run');
      const seenPlanUnits: string[] = [];

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          return {
            status: 'pass',
            summary: 'Glob-partitioned JIT units without explicit app dependsOn',
            findings: [],
            plan: {
              architecture: 'Two JIT units with auto-derived Lore dependency',
              skippedSources: [],
              units: [
                { id: 'core', root: 'src/core', contract: 'Core', dependsOn: [], sources: ['core/**'], tasks: [] },
                { id: 'app', root: 'src/app', contract: 'App', dependsOn: [], sources: ['app/**'], tasks: [] },
              ],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          seenPlanUnits.push(unitId);
          if (unitId === 'core') {
            return {
              status: 'pass',
              summary: 'Plan core and skip unused file',
              findings: [],
              unitTaskPlan: {
                tasks: [{ id: 'core-a', description: 'Port a', sources: ['core/a.ts'], paths: ['src/core/a.js'], dependsOn: [] }],
                skippedSources: [{ path: 'core/dead.ts', reason: 'Unused helper' }],
              },
            };
          }
          const upstream = await readOptionalFile(join(env.cwd, 'src/core/a.js'));
          expect(upstream).toContain('core');
          return {
            status: 'pass',
            summary: 'Plan app against merged core',
            findings: [],
            unitTaskPlan: {
              tasks: [{ id: 'app-main', description: 'Port main', sources: ['app/main.ts'], paths: ['src/app/main.js'], dependsOn: [] }],
              skippedSources: [],
            },
          };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const owner = ${JSON.stringify(assignment.unit!.id)};\n`);
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: okChecks,
        git,
      });

      expect(head.name).toBe('final');
      expect(seenPlanUnits).toEqual(['core', 'app']);
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('completed');
      expect(facts.units.find(u => u.id === 'app')?.dependsOn).toEqual(['core']);
      expect(facts.units.find(u => u.id === 'core')?.sources).toEqual(['core/a.ts']);
      expect(facts.run.skippedSources).toEqual([{ path: 'core/dead.ts', reason: 'Unused helper' }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retries concurrent plan-unit task-ID collisions, resumes without repeating JIT planning, and scopes replanUnit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-jit-resume-replan-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2 },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a/one.ts': 'export const one = 1;\n',
        'b/two.ts': 'export const two = 2;\n',
        'c/three.ts': 'export const three = 3;\n',
      });
      const git = new FakeGit('jit-resume-replan');
      let releaseBarrier: (() => void) | undefined;
      const barrier = new Promise<void>(resolve => { releaseBarrier = resolve; });
      let entered = 0;
      let failUnitCOnce = true;
      const planUnitCalls: string[] = [];
      let replanDetails: Record<string, unknown> | undefined;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          return {
            status: 'pass',
            summary: 'Three JIT units',
            findings: [],
            plan: {
              architecture: 'Parallel a, b feeding c',
              skippedSources: [],
              units: [
                { id: 'u-a', root: 'src/a', contract: 'A', dependsOn: [], sources: ['a/**'], tasks: [] },
                { id: 'u-b', root: 'src/b', contract: 'B', dependsOn: [], sources: ['b/**'], tasks: [] },
                { id: 'u-c', root: 'src/c', contract: 'C', dependsOn: ['u-a', 'u-b'], sources: ['c/**'], tasks: [] },
              ],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          await writeTargetFile(env.cwd, 'src/a/keep.js', 'export const a = 1;\n');
          await writeTargetFile(env.cwd, 'src/c/existing.js', 'export const c = 1;\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          planUnitCalls.push(unitId);
          const unitSources = assignment.details?.unitSources as string[];
          if ((unitId === 'u-a' || unitId === 'u-b') && assignment.attempt === 1) {
            entered += 1;
            if (entered >= 2) releaseBarrier?.();
            await barrier;
            return {
              status: 'pass',
              summary: 'Colliding task ID',
              findings: [],
              unitTaskPlan: {
                tasks: [{ id: 'shared-task-id', description: 'Port', sources: [unitSources[0]!], paths: [`${assignment.unit!.root}/impl.js`], dependsOn: [] }],
                skippedSources: [],
              },
            };
          }
          if (unitId === 'u-c' && failUnitCOnce) {
            failUnitCOnce = false;
            throw new Error('Simulated crash during u-c plan-unit');
          }
          return {
            status: 'pass',
            summary: `Unique task for ${unitId}`,
            findings: [],
            unitTaskPlan: {
              tasks: [{ id: `${unitId}-t1`, description: 'Port', sources: [unitSources[0]!], paths: [`${assignment.unit!.root}/impl.js`], dependsOn: [] }],
              skippedSources: [],
            },
          };
        }
        if (assignment.job === 'replan') {
          replanDetails = assignment.details;
          return {
            status: 'pass',
            summary: 'Replanned u-c via glob without inline tasks',
            findings: [],
            planPatch: {
              units: [{ id: 'u-c', root: 'src/c', contract: 'C v2', dependsOn: ['u-a', 'u-b'], sources: ['c/**'], tasks: [] }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
            },
          };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = ${JSON.stringify(assignment.task!.id)};\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, { index: async () => source, dispatch, check: okChecks, git }),
      ).rejects.toThrow(/Simulated crash during u-c plan-unit/);

      const beforeResumeCalls = planUnitCalls.filter(id => id === 'u-a' || id === 'u-b').length;
      expect(beforeResumeCalls).toBe(3);

      await replan(spec, 'u-c', { reason: 'Refine C contract' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: okChecks,
        git,
      });
      expect(replanDetails).toBeDefined();
      expect('currentPlan' in replanDetails!).toBe(false);
      expect(replanDetails!.targetFiles).toEqual(['src/c/existing.js']);
      const summaries = replanDetails!.unitSummaries as Array<Record<string, unknown>>;
      expect(summaries.every(u => !('tasks' in u))).toBe(true);

      const finalCp = await migrate(spec, 'resume', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: okChecks,
        git,
      });
      expect(finalCp.name).toBe('final');
      expect(planUnitCalls.filter(id => id === 'u-a' || id === 'u-b').length).toBe(beforeResumeCalls);
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('completed');
      expect(facts.units.every(u => u.status === 'done')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs batched parallel scaffolding and scopes scaffold merge conflicts under setup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-batched-scaffold-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { scaffoldBatchSize: 1 },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, { 'u1.ts': 'export const a = 1;\n', 'u2.ts': 'export const b = 2;\n' });
      const git = new FakeGit('batched-scaffold');
      const scaffoldModes: string[] = [];

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          return {
            status: 'pass',
            summary: 'Two units',
            findings: [],
            plan: {
              architecture: 'Two units',
              skippedSources: [],
              units: [
                { id: 'u1', root: 'src/u1', contract: 'U1', dependsOn: [], sources: ['u1.ts'], tasks: [] },
                { id: 'u2', root: 'src/u2', contract: 'U2', dependsOn: [], sources: ['u2.ts'], tasks: [] },
              ],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          const mode = typeof assignment.details?.mode === 'string' ? assignment.details.mode : 'unknown';
          scaffoldModes.push(mode);
          if (mode === 'workspace-root') {
            await writeTargetFile(env.cwd, 'package.json', '{"name":"root"}\n');
            return { status: 'pass', summary: 'Root', findings: [] };
          }
          if (assignment.workId === 'skeleton:batch-1') {
            await writeTargetFile(env.cwd, 'package.json', '{"name":"batch-1"}\n');
            await writeTargetFile(env.cwd, 'src/u1/index.js', 'export const a = 1;\n');
            return { status: 'pass', summary: 'Batch 1', findings: [] };
          }
          await writeTargetFile(env.cwd, 'package.json', '{"name":"batch-2"}\n');
          await writeTargetFile(env.cwd, 'src/u2/index.js', 'export const b = 2;\n');
          return { status: 'pass', summary: 'Batch 2', findings: [] };
        }
        if (assignment.job === 'conflict') {
          await writeTargetFile(env.cwd, 'package.json', '{"name":"merged"}\n');
          return { status: 'pass', summary: 'Resolved scaffold conflict', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const skelCp = await migrate(spec, 'run', 'skeleton', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check: okChecks,
        git,
      });
      expect(skelCp.name).toBe('skeleton');
      expect(scaffoldModes[0]).toBe('workspace-root');
      expect(scaffoldModes.filter(m => m === 'batch')).toHaveLength(2);
      const facts = queryRun(database(spec), readFacts)!;
      const conflictAttempts = facts.attempts.filter(a => a.kind === 'conflict');
      expect(conflictAttempts).toHaveLength(1);
      expect(conflictAttempts[0]!.scope).toBe('setup');
      expect(facts.attempts.filter(a => a.scope === 'finalization')).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('excludes unit-skipped files from verify context and summarizes diffs exceeding the byte bound', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-bounded-verify-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'unit' },
        budgets: { maxRepairAttempts: 1, maxReviewRounds: 1 },
      });
      const source = makeSource(root, {
        'a/live.ts': 'export const live = 1;\n',
        'a/unused.ts': 'export const secretSkipped = 2;\n',
      });
      const git = new FakeGit('bounded-verify');
      let failCheckOnce = true;
      let observedRepairContext = '';
      let observedRepairDiff = '';
      let observedReviewContext = '';
      let observedReviewDiff = '';

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          return {
            status: 'pass',
            summary: 'Single JIT unit',
            findings: [],
            plan: {
              architecture: 'Single unit',
              skippedSources: [],
              units: [{ id: 'u', root: 'src/u', contract: 'U', dependsOn: [], sources: ['a/**'], tasks: [] }],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'plan-unit') {
          return {
            status: 'pass',
            summary: 'Skip unused',
            findings: [],
            unitTaskPlan: {
              tasks: [{ id: 'u-t1', description: 'Port live', sources: ['a/live.ts'], paths: ['src/u/live.js'], dependsOn: [] }],
              skippedSources: [{ path: 'a/unused.ts', reason: 'Dead code' }],
            },
          };
        }
        if (assignment.job === 'task') {
          await writeTargetFile(env.cwd, 'src/u/live.js', `export const big = ${JSON.stringify('x'.repeat(140_000))};\n`);
          return { status: 'pass', summary: 'Wrote large file', findings: [] };
        }
        if (assignment.job === 'repair' && assignment.unit) {
          observedRepairContext = assignment.sourceContext ?? '';
          observedRepairDiff = assignment.targetDiff ?? '';
          return { status: 'pass', summary: 'Repaired', findings: [] };
        }
        if (assignment.job === 'review' && assignment.unit) {
          observedReviewContext = assignment.sourceContext ?? '';
          observedReviewDiff = assignment.targetDiff ?? '';
          return { status: 'pass', summary: 'Reviewed', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: CheckRequest): Promise<CheckResult[]> => {
        if (req.scope === 'unit' && failCheckOnce) {
          failCheckOnce = false;
          return [{ name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'failed once' }];
        }
        return okChecks();
      };

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(head.name).toBe('final');
      for (const ctx of [observedRepairContext, observedReviewContext]) {
        expect(ctx).toContain('a/live.ts');
        expect(ctx).not.toContain('secretSkipped');
      }
      for (const diff of [observedRepairDiff, observedReviewDiff]) {
        expect(diff).toContain('Diff omitted');
        expect(diff).toContain('src/u/live.js');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
