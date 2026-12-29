import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckRequest, CheckResult, Dispatch } from '../../src/contracts.ts';
import { checkDependencyPolicy, language } from '../../src/languages/index.ts';
import { MigrationPausedError, TokenBudgetExceededError } from '../../src/migration/services.ts';
import { addRunGuidance, database, migrate, replan, rewind, undo } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { claim, open } from '../../src/state/schema.ts';
import { setRunHead } from '../../src/state/store.ts';
import { FakeGit } from '../shared/fake-git.ts';
import { makeMultiUnitPlan, makeSource, makeSpec, planToArchitecturePlan } from '../shared/fixtures.ts';

async function writeTargetFile(cwd: string, relPath: string, content: string) {
  const dest = join(cwd, relPath);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, content, 'utf8');
}

async function readOptionalFile(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

describe('end-to-end vNext migration engine', () => {
  it('completes plan -> scaffold -> parallel units -> default unit review -> finalize', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-e2e-'));
    try {
      const spec = makeSpec(root, { guidance: ['Use strict ESM exports'] });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('e2e-run');
      const seenReviews: string[] = [];

      const dispatch: Dispatch = async (assignment, env, accounting) => {
        const inv = accounting.start('fake-model', `hash:${assignment.workId}`);
        accounting.finish(inv, { input: 500, output: 100, cost: 0.01 });
        if (assignment.job === 'plan-architecture') {
          return { status: 'pass', summary: 'Planned 3 units', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          expect(assignment.guidance).toContain('Use strict ESM exports');
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = ${JSON.stringify(assignment.task!.id)};\n`);
          }
          return { status: 'pass', summary: `Done ${assignment.task!.id}`, findings: [] };
        }
        if (assignment.job === 'review') {
          seenReviews.push(assignment.workId);
          return { status: 'pass', summary: 'Looks good', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(head.name).toBe('final');
      const files = git.readFiles(head.commit);
      expect(Object.keys(files)).toEqual([
        'package.json',
        'src/alpha/a.js',
        'src/alpha/b.js',
        'src/app/main.js',
        'src/beta/c.js',
      ]);
      expect(seenReviews.some(id => id.startsWith('unit:alpha:review'))).toBe(true);
      expect(seenReviews.some(id => id.startsWith('unit:beta:review'))).toBe(true);
      expect(seenReviews.some(id => id.startsWith('unit:app:review'))).toBe(true);

      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('completed');
      expect(facts.units.every(u => u.status === 'done')).toBe(true);
      expect(facts.tasks.every(t => t.status === 'done')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('pauses on exhausted repair budget, accepts persistent DB guidance, and succeeds on resume', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-pause-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('pause-run');
      let seenOperatorGuidance = false;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const v = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        if (assignment.job === 'repair') {
          if (assignment.guidance.includes('Fix beta by exporting fixed=true')) {
            seenOperatorGuidance = true;
            await writeTargetFile(env.cwd, 'src/beta/c.js', 'export const fixed = true;\n');
          }
          return { status: 'pass', summary: 'Repaired', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: { cwd: string; scope: string; unit?: { id: string } }): Promise<CheckResult[]> => {
        if (req.scope === 'unit' && req.unit?.id === 'beta') {
          const text = await readFile(join(req.cwd, 'src/beta/c.js'), 'utf8').catch(() => '');
          const passed = text.includes('fixed = true');
          return [{
            name: 'test',
            passed,
            severity: 'hard',
            exitCode: passed ? 0 : 1,
            durationMs: 5,
            output: passed ? 'OK' : 'AssertionError: expected fixed = true',
          }];
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(MigrationPausedError);

      await addRunGuidance(spec, {
        scope: 'unit',
        targetId: 'beta',
        body: 'Fix beta by exporting fixed=true',
      });

      const resumed = await migrate(spec, 'resume', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(seenOperatorGuidance).toBe(true);
      expect(resumed.name).toBe('final');
      expect(git.readFiles(resumed.commit)['src/beta/c.js']).toContain('fixed = true');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('selectively undoes a unit while preserving independent sibling units and auto-resolving conflicts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-undo-'));
    try {
      const spec = makeSpec(root, { checks: { review: 'none' }, agents: { concurrency: 1 } });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('undo-run');
      let alphaVersion = 1;
      let conflictResolvedCount = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(
              env.cwd,
              file,
              `export const tag = "${assignment.task!.id}:v${alphaVersion}";\n`,
            );
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        if (assignment.job === 'conflict') {
          conflictResolvedCount++;
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, 'export const resolved = true;\n');
          }
          return { status: 'pass', summary: 'Resolved conflict', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      const undone = await undo(spec, 'unit:alpha', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(undone.invalidatedUnits).toEqual(['alpha', 'app']);
      expect(undone.preservedUnits).toEqual(['beta']);
      expect(undone.preservedTasks).toEqual(['beta-c']);
      expect(undone.archiveRef).toContain('/archive/undo-');
      const filesAfterUndo = git.readFiles(undone.head.commit);
      expect(filesAfterUndo['src/beta/c.js']).toBeDefined();
      expect(filesAfterUndo['src/alpha/a.js']).toBeUndefined();
      expect(filesAfterUndo['src/app/main.js']).toBeUndefined();
      expect(conflictResolvedCount).toBe(0);

      alphaVersion = 2;
      const retried = await migrate(
        spec,
        { retry: 'unit:alpha', guidance: ['Use v2 implementation'] },
        'final',
        new AbortController().signal,
        { index: async () => source, dispatch, check, git },
      );

      expect(retried.name).toBe('final');
      const finalFiles = git.readFiles(retried.commit);
      expect(finalFiles['src/alpha/a.js']).toContain('alpha-a:v2');
      expect(finalFiles['src/beta/c.js']).toContain('beta-c:v1');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('undoes a single task inside an already-merged unit while preserving sibling tasks and units', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-task-undo-'));
    try {
      const spec = makeSpec(root, { checks: { review: 'none' }, agents: { concurrency: 1 } });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('task-undo-run');
      let version = 1;
      const executedTasks: string[] = [];

      const dispatch: Dispatch = async (assignment, env, accounting) => {
        const inv = accounting.start('fake-model', `hash:${assignment.workId}`);
        accounting.finish(inv, { input: 100, output: 20, cost: 0.001 });
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          executedTasks.push(`${assignment.task!.id}:v${version}`);
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const v = "${assignment.task!.id}:v${version}";\n`);
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      const undone = await undo(spec, 'task:alpha-b', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(undone.targetKind).toBe('task');
      expect(undone.invalidatedTasks).toEqual(['alpha-b', 'app-main']);
      expect(undone.preservedTasks).toEqual(['alpha-a', 'beta-c']);
      expect(undone.preservedUnits).toEqual(['beta']);

      const alphaBranch = await git.getRef(`${git.runPrefix}/units/alpha`);
      expect(alphaBranch).not.toBeNull();
      const branchFiles = git.readFiles(alphaBranch!.commit);
      expect(branchFiles['src/alpha/a.js']).toContain('alpha-a:v1');
      expect(branchFiles['src/alpha/b.js']).toBeUndefined();

      const headFiles = git.readFiles(undone.head.commit);
      expect(headFiles['src/beta/c.js']).toContain('beta-c:v1');
      expect(headFiles['src/alpha/a.js']).toBeUndefined();
      expect(headFiles['src/app/main.js']).toBeUndefined();

      version = 2;
      executedTasks.length = 0;
      const resumed = await migrate(spec, 'resume', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(executedTasks).toEqual(['alpha-b:v2', 'app-main:v2']);
      const finalFiles = git.readFiles(resumed.commit);
      expect(finalFiles['src/alpha/a.js']).toContain('alpha-a:v1');
      expect(finalFiles['src/alpha/b.js']).toContain('alpha-b:v2');
      expect(finalFiles['src/beta/c.js']).toContain('beta-c:v1');
      expect(finalFiles['src/app/main.js']).toContain('app-main:v2');

      const facts = queryRun(database(spec), readFacts)!;
      const taskAttempt = facts.attempts.find(a => a.kind === 'task' && a.taskId === 'alpha-b' && a.status === 'passed');
      expect(taskAttempt?.resultCommit).toBeTruthy();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves resting statuses, syncs updated config guidance, rejects source drift, and supports rewind and replan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-lifecycle-'));
    try {
      const specV1 = makeSpec(root, { guidance: ['Rule v1'], checks: { review: 'none' }, agents: { concurrency: 1 } });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('lifecycle-run');
      const observedGuidance: string[][] = [];

      const dispatch: Dispatch = async (assignment, env) => {
        observedGuidance.push([...assignment.guidance]);
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'replan') {
          return {
            status: 'pass',
            summary: 'Updated beta',
            findings: [],
            planPatch: {
              units: [{
                id: 'beta',
                root: 'src/beta',
                contract: 'Updated beta contract',
                dependsOn: [],
                sources: ['c.ts'],
                tasks: [{ id: 'beta-c2', description: 'Port c v2', sources: ['c.ts'], paths: ['src/beta/c2.js'], dependsOn: [] }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
              skippedSymbols: [],
              removeSkippedSymbols: [],
              dependencyBreaks: [],
              removeDependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await migrate(specV1, 'run', 'plan', new AbortController().signal, { index: async () => source, dispatch, check, git });
      expect(queryRun(database(specV1), readFacts)!.run.status).toBe('planned');

      const changedSource = makeSource(root, {
        'a.ts': 'export const a = 999;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      await expect(
        migrate(specV1, 'resume', 'skeleton', new AbortController().signal, {
          index: async () => changedSource,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(/Source identity changed/);

      const specV2 = makeSpec(root, { guidance: ['Rule v2'], checks: { review: 'none' }, agents: { concurrency: 1 } });
      await migrate(specV2, 'resume', 'unit:alpha', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(observedGuidance.at(-1)).toEqual(['Rule v2']);

      await addRunGuidance(specV2, { scope: 'unit', targetId: 'beta', body: 'Keep beta unit guidance' });
      await addRunGuidance(specV2, { scope: 'task', targetId: 'beta-c', body: 'Stale beta-c task guidance' });

      const updatedPlan = await replan(specV2, 'beta', { reason: 'Rename beta task' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(updatedPlan.units.find(u => u.id === 'beta')?.tasks[0].id).toBe('beta-c2');
      const factsAfterReplan = queryRun(database(specV2), readFacts)!;
      expect(factsAfterReplan.units.find(u => u.id === 'alpha')?.status).toBe('done');
      expect(factsAfterReplan.guidance.some(g => g.scope === 'task' && g.targetId === 'beta-c')).toBe(false);
      expect(factsAfterReplan.guidance.some(g => g.scope === 'unit' && g.targetId === 'beta')).toBe(true);

      const rewound = await rewind(specV2, 'skeleton', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(rewound.discardedCheckpoints).toContain('unit:alpha');
      const factsAfterRewind = queryRun(database(specV2), readFacts)!;
      expect(factsAfterRewind.run.status).toBe('scaffolded');
      expect(factsAfterRewind.units.find(u => u.id === 'alpha')?.status).toBe('pending');
      expect(await git.getRef(`${git.runPrefix}/units/alpha`)).toBeNull();

      await rewind(specV2, 'init', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      const factsAfterInitRewind = queryRun(database(specV2), readFacts)!;
      expect(factsAfterInitRewind.run.status).toBe('init');
      expect(factsAfterInitRewind.guidance.some(g => g.scope === 'unit' || g.scope === 'task')).toBe(false);
      expect(factsAfterInitRewind.guidance.some(g => g.scope === 'global')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('handles task-level review failure without findings and accumulates retry usage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-task-review-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'task' },
        budgets: { maxReviewRounds: 0, onExhausted: 'pause' },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('task-review-run');

      const dispatch: Dispatch = async (assignment, env, accounting) => {
        const inv1 = accounting.start('fake-model', `hash:${assignment.workId}:1`);
        accounting.finish(inv1, { input: 50, output: 10, cost: 0.002 });
        const inv2 = accounting.start('fake-model', `hash:${assignment.workId}:2`);
        accounting.finish(inv2, { input: 70, output: 30, cost: 0.003 });
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, 'export const v = 1;\n');
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        if (assignment.job === 'review') {
          return { status: 'failed', summary: 'Missing edge case handling', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(/Missing edge case handling/);

      const facts = queryRun(database(spec), readFacts)!;
      const pausedTask = facts.tasks.find(t => t.status === 'paused');
      expect(pausedTask?.commitSha).toBeNull();
      const planAttempt = facts.attempts.find(a => a.kind === 'plan')!;
      expect(planAttempt.inputTokens).toBe(120);
      expect(planAttempt.outputTokens).toBe(40);
      expect(planAttempt.cost).toBeCloseTo(0.005);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves merge conflicts with a worker, triggers reverify on resume, and preserves branchCommit on reverify pause', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-conflict-reverify-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('conflict-reverify-run');
      let conflictCalls = 0;
      let allowBetaReverifyPass = false;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"name":"demo","type":"module"}\n');
          await writeTargetFile(env.cwd, 'src/shared.js', 'export const entries = [];\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          if (assignment.unit?.id === 'alpha' && assignment.task?.id === 'alpha-a') {
            await writeTargetFile(env.cwd, 'src/shared.js', 'export const entries = ["alpha"];\n');
          }
          if (assignment.unit?.id === 'beta') {
            await writeTargetFile(env.cwd, 'src/shared.js', 'export const entries = ["alpha", "beta"];\n');
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        if (assignment.job === 'conflict') {
          conflictCalls++;
          await writeTargetFile(env.cwd, 'src/shared.js', 'export const entries = ["beta-only"];\n');
          return { status: 'pass', summary: 'Resolved replay conflict', findings: [] };
        }
        if (assignment.job === 'repair') {
          if (allowBetaReverifyPass) {
            await writeTargetFile(env.cwd, 'src/shared.js', 'export const entries = ["beta-verified"];\n');
          }
          return { status: 'pass', summary: 'Attempted repair', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: { cwd: string; scope: string; unit?: { id: string } }): Promise<CheckResult[]> => {
        if (req.scope === 'unit' && req.unit?.id === 'beta') {
          const text = await readFile(join(req.cwd, 'src/shared.js'), 'utf8').catch(() => '');
          if (text.includes('beta-only')) {
            return [{ name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'Reverify failed' }];
          }
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      const undone = await undo(spec, 'unit:alpha', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(conflictCalls).toBe(2);
      expect(undone.conflictResolved).toContain('beta');

      const afterUndoFacts = queryRun(database(spec), readFacts)!;
      const betaAfterUndo = afterUndoFacts.units.find(u => u.id === 'beta')!;
      expect(betaAfterUndo.status).toBe('done');
      expect(betaAfterUndo.needsReverify).toBe(true);
      const originalBetaBranch = betaAfterUndo.branchCommit;
      expect(originalBetaBranch).toBeTruthy();
      expect(git.readFiles(originalBetaBranch!)['src/shared.js']).toContain('beta-only');

      await expect(
        migrate(spec, 'resume', 'unit:beta', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(MigrationPausedError);

      const afterPauseFacts = queryRun(database(spec), readFacts)!;
      const betaAfterPause = afterPauseFacts.units.find(u => u.id === 'beta')!;
      expect(afterPauseFacts.run.status).toBe('paused');
      expect(betaAfterPause.status).toBe('done');
      expect(betaAfterPause.needsReverify).toBe(true);
      expect(betaAfterPause.branchCommit).toBe(originalBetaBranch);

      allowBetaReverifyPass = true;
      await migrate(spec, 'resume', 'unit:beta', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      const afterResumeFacts = queryRun(database(spec), readFacts)!;
      const betaAfterResume = afterResumeFacts.units.find(u => u.id === 'beta')!;
      expect(betaAfterResume.status).toBe('done');
      expect(betaAfterResume.needsReverify).toBe(false);
      expect(betaAfterResume.branchCommit).toBe(originalBetaBranch);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('re-anchors preserved sibling unit branches after undo so later task undo does not leak undone sibling files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-reanchor-'));
    try {
      const spec = makeSpec(root, { checks: { review: 'none' }, agents: { concurrency: 1 } });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n'.repeat(10),
        'main.ts': 'export const main = 4;\n',
      });
      const plan = {
        architecture: 'beta runs before alpha so alpha forks from beta head',
        skippedSources: [],
        skippedSymbols: [],
        dependencyBreaks: [],
        units: [
          {
            id: 'beta',
            root: 'src/beta',
            contract: 'Beta module',
            dependsOn: [],
            sources: ['c.ts'],
            sourceLines: 10,
            planState: 'planned' as const,
            tasks: [{ id: 'beta-c', description: 'Port c', sources: ['c.ts'], paths: ['src/beta/c.js'], dependsOn: [], estimatedLines: 100 }],
          },
          {
            id: 'alpha',
            root: 'src/alpha',
            contract: 'Alpha module',
            dependsOn: [],
            sources: ['a.ts', 'b.ts'],
            sourceLines: 2,
            planState: 'planned' as const,
            tasks: [
              { id: 'alpha-a', description: 'Port a', sources: ['a.ts'], paths: ['src/alpha/a.js'], dependsOn: [], estimatedLines: 10 },
              { id: 'alpha-b', description: 'Port b', sources: ['b.ts'], paths: ['src/alpha/b.js'], dependsOn: ['alpha-a'], estimatedLines: 10 },
            ],
          },
          {
            id: 'app',
            root: 'src/app',
            contract: 'App module',
            dependsOn: ['alpha', 'beta'],
            sources: ['main.ts'],
            sourceLines: 1,
            planState: 'planned' as const,
            tasks: [{ id: 'app-main', description: 'Port main', sources: ['main.ts'], paths: ['src/app/main.js'], dependsOn: [], estimatedLines: 5 }],
          },
        ],
      };
      const git = new FakeGit('reanchor-run');

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      const factsBefore = queryRun(database(spec), readFacts)!;
      const betaBefore = factsBefore.units.find(u => u.id === 'beta')!;
      const alphaBefore = factsBefore.units.find(u => u.id === 'alpha')!;
      expect(alphaBefore.baseCommit).toBe(betaBefore.mergedCommit);

      await undo(spec, 'unit:beta', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      const alphaBranchAfterUnitUndo = await git.getRef(`${git.runPrefix}/units/alpha`);
      expect(alphaBranchAfterUnitUndo).not.toBeNull();
      expect(git.readFiles(alphaBranchAfterUnitUndo!.commit)['src/beta/c.js']).toBeUndefined();

      await undo(spec, 'task:alpha-b', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      const alphaBranchAfterTaskUndo = await git.getRef(`${git.runPrefix}/units/alpha`);
      expect(alphaBranchAfterTaskUndo).not.toBeNull();
      const files = git.readFiles(alphaBranchAfterTaskUndo!.commit);
      expect(files['src/alpha/a.js']).toBeDefined();
      expect(files['src/alpha/b.js']).toBeUndefined();
      expect(files['src/beta/c.js']).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retries failed task workers with previousError, pauses when exhausted, and marks failed status on terminal error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-task-retry-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('task-retry-run');
      const seenPreviousErrors: (string | undefined)[] = [];
      let failAlphaB = true;
      let throwOnBeta = false;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task!.id === 'alpha-b' && failAlphaB) {
            seenPreviousErrors.push(assignment.previousError);
            return { status: 'failed', summary: 'Could not compile helper', findings: [] };
          }
          if (assignment.task!.id === 'beta-c' && throwOnBeta) {
            throw new Error('Fatal provider crash');
          }
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(MigrationPausedError);

      expect(seenPreviousErrors).toEqual([undefined, 'Could not compile helper']);
      const pausedFacts = queryRun(database(spec), readFacts)!;
      expect(pausedFacts.run.status).toBe('paused');
      expect(pausedFacts.tasks.find(t => t.id === 'alpha-b')?.status).toBe('paused');
      expect(pausedFacts.units.find(u => u.id === 'alpha')?.status).toBe('paused');

      failAlphaB = false;
      throwOnBeta = true;
      await expect(
        migrate(spec, 'resume', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(/Fatal provider crash/);

      const failedFacts = queryRun(database(spec), readFacts)!;
      expect(failedFacts.run.status).toBe('failed');
      expect(failedFacts.tasks.find(t => t.id === 'beta-c')?.status).toBe('failed');
      expect(failedFacts.units.find(u => u.id === 'beta')?.status).toBe('failed');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('routes malformed target manifest errors through the repair loop and succeeds after repair', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-manifest-repair-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2, onExhausted: 'pause' },
        policy: { allowExternalDependencies: false },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('manifest-repair-run');
      let repairSawManifestError = false;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{ broken json');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'repair') {
          if (assignment.diagnostics?.includes('package.json')) {
            repairSawManifestError = true;
            await writeTargetFile(env.cwd, 'package.json', '{"name":"demo","type":"module"}\n');
          }
          return { status: 'pass', summary: 'Fixed manifest', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const adapter = language(spec, spec.target.language);
      const check = async (req: { cwd: string }): Promise<CheckResult[]> => {
        const dep = await checkDependencyPolicy(spec, adapter, req.cwd, ['package.json']);
        return [
          { name: 'dependencies', passed: dep.ok, severity: 'hard', exitCode: dep.ok ? 0 : 1, durationMs: 5, output: dep.output },
          { name: 'build', passed: dep.ok, severity: 'hard', exitCode: dep.ok ? 0 : 1, durationMs: 5, output: dep.ok ? 'OK' : 'Skipped' },
        ];
      };

      const head = await migrate(spec, 'run', 'skeleton', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(repairSawManifestError).toBe(true);
      expect(head.name).toBe('skeleton');
      expect(git.readFiles(head.commit)['package.json']).toContain('"name":"demo"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves concurrent unit merge conflicts with a worker without corrupting branchCommit during post-merge repair', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-concurrent-merge-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2, onExhausted: 'pause' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('concurrent-merge-run');
      let resolveBarrier: (() => void) | undefined;
      const bothForked = new Promise<void>(resolve => { resolveBarrier = resolve; });
      let startedUnits = 0;
      let mergeConflictCalls = 0;
      let postMergeRepairs = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          await writeTargetFile(env.cwd, 'src/registry.js', 'export const items = [];\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task!.id === 'alpha-a' || assignment.task!.id === 'beta-c') {
            startedUnits++;
            if (startedUnits >= 2) resolveBarrier?.();
            await bothForked;
          }
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          if (assignment.task!.id === 'alpha-a') {
            await writeTargetFile(env.cwd, 'src/registry.js', 'export const items = ["alpha"];\n');
          }
          if (assignment.task!.id === 'beta-c') {
            await writeTargetFile(env.cwd, 'src/registry.js', 'export const items = ["beta"];\n');
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        if (assignment.job === 'conflict') {
          mergeConflictCalls++;
          await writeTargetFile(env.cwd, 'src/registry.js', 'export const items = ["alpha", "beta", "needs-post-merge"];\n');
          return { status: 'pass', summary: 'Merged registry', findings: [] };
        }
        if (assignment.job === 'repair' && assignment.workId.startsWith('post-merge:')) {
          postMergeRepairs++;
          await writeTargetFile(env.cwd, 'src/registry.js', 'export const items = ["alpha", "beta"];\n');
          return { status: 'pass', summary: 'Post-merge fixed', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: { cwd: string }): Promise<CheckResult[]> => {
        const reg = await readFile(join(req.cwd, 'src/registry.js'), 'utf8').catch(() => '');
        const passed = !reg.includes('needs-post-merge');
        return [{
          name: 'test',
          passed,
          severity: 'hard',
          exitCode: passed ? 0 : 1,
          durationMs: 5,
          output: passed ? 'OK' : 'Remove needs-post-merge marker',
        }];
      };

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(mergeConflictCalls).toBe(1);
      expect(postMergeRepairs).toBe(1);
      expect(git.readFiles(head.commit)['src/registry.js']).toBe('export const items = ["alpha", "beta"];\n');

      const facts = queryRun(database(spec), readFacts)!;
      const alphaUnit = facts.units.find(u => u.id === 'alpha')!;
      const betaUnit = facts.units.find(u => u.id === 'beta')!;
      expect(git.readFiles(alphaUnit.branchCommit!)['src/beta/c.js']).toBeUndefined();
      expect(git.readFiles(betaUnit.branchCommit!)['src/alpha/a.js']).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('marks unit failed without merging under onExhausted continue for task, check, and review failures', async () => {
    for (const mode of ['task', 'verify', 'review'] as const) {
      const root = await mkdtemp(join(tmpdir(), `raa-fi-continue-${mode}-`));
      try {
        const spec = makeSpec(root, {
          checks: { review: mode === 'review' ? 'unit' : 'none' },
          budgets: { maxRepairAttempts: 0, maxReviewRounds: 0, onExhausted: 'continue' },
          agents: { concurrency: 1 },
        });
        const source = makeSource(root, {
          'a.ts': 'export const a = 1;\n',
          'b.ts': 'export const b = 2;\n',
          'c.ts': 'export const c = 3;\n',
          'main.ts': 'export const main = 4;\n',
        });
        const plan = makeMultiUnitPlan();
        const git = new FakeGit(`continue-${mode}`);

        const dispatch: Dispatch = async (assignment, env) => {
          if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
          if (assignment.job === 'scaffold') {
            await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
            return { status: 'pass', summary: 'Scaffolded', findings: [] };
          }
          if (assignment.job === 'task') {
            if (mode === 'task' && assignment.task?.id === 'alpha-b') {
              return { status: 'failed', summary: 'Task alpha-b failed', findings: [] };
            }
            for (const file of assignment.scope) {
              await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
            }
            return { status: 'pass', summary: 'Done', findings: [] };
          }
          if (assignment.job === 'review' && assignment.unit?.id === 'alpha') {
            return {
              status: 'failed',
              summary: 'Alpha parity gap',
              findings: [{ id: 'gap-1', message: 'Missing behavior', paths: ['src/alpha/a.js'], severity: 'major' }],
            };
          }
          return { status: 'pass', summary: 'OK', findings: [] };
        };

        const check = async (req: { scope: string; unit?: { id: string } }): Promise<CheckResult[]> => {
          if (mode === 'verify' && req.scope === 'unit' && req.unit?.id === 'alpha') {
            return [{ name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'Alpha failed' }];
          }
          return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
        };

        await expect(
          migrate(spec, 'run', 'final', new AbortController().signal, {
            index: async () => source,
            dispatch,
            check,
            git,
          }),
        ).rejects.toThrow(/failed/i);

        const facts = queryRun(database(spec), readFacts)!;
        expect(facts.run.status).toBe('failed');
        expect(facts.units.find(u => u.id === 'alpha')?.status).toBe('failed');
        expect(facts.units.find(u => u.id === 'alpha')?.mergedCommit).toBeNull();
        expect(facts.checkpoints.some(cp => cp.name === 'unit:alpha')).toBe(false);
        const headFiles = git.readFiles(facts.run.headCommit!);
        expect(headFiles['src/alpha/a.js']).toBeUndefined();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  it('propagates concurrent fatal errors instead of swallowing them when another unit requests replan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-fatal-replan-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 0, tokenBudget: 100 },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('fatal-replan-run');
      let bothReady: (() => void) | undefined;
      const barrier = new Promise<void>(resolve => { bothReady = resolve; });
      let entered = 0;

      const dispatch: Dispatch = async (assignment, env, accounting) => {
        const inv = accounting.start('fake-model', `hash:${assignment.workId}`);
        if (assignment.job === 'plan-architecture') {
          accounting.finish(inv, { input: 10, output: 10 });
          return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        }
        if (assignment.job === 'scaffold') {
          accounting.finish(inv, { input: 10, output: 10 });
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task?.id === 'alpha-a' || assignment.task?.id === 'beta-c') {
            entered++;
            if (entered >= 2) bothReady?.();
            await barrier;
          }
          if (assignment.task?.id === 'alpha-a') {
            accounting.finish(inv, { input: 80, output: 10 });
            return { status: 'failed', summary: 'Need replan', findings: [], replanReason: 'Wrong decomposition' };
          }
          if (assignment.task?.id === 'beta-c') {
            accounting.finish(inv, { input: 5, output: 5 });
            throw new TokenBudgetExceededError(120, 100);
          }
        }
        accounting.finish(inv, { input: 1, output: 1 });
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(TokenBudgetExceededError);

      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.events.some(e => e.kind === 'replan')).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('passes assignment.task to task review-fix and preserves initial task attempt resultCommit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-task-review-fix-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'task' },
        budgets: { maxReviewRounds: 1, onExhausted: 'pause' },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('task-review-fix-run');
      const seenReviewFixTasks: (string | undefined)[] = [];
      let alphaAReviewCalls = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const v = "initial:${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        if (assignment.job === 'review' && assignment.task?.id === 'alpha-a') {
          alphaAReviewCalls++;
          if (alphaAReviewCalls === 1) {
            return {
              status: 'failed',
              summary: 'Needs fix',
              findings: [{ id: 'f1', message: 'Use reviewed value', paths: ['src/alpha/a.js'], severity: 'major' }],
            };
          }
        }
        if (assignment.job === 'repair' && assignment.workId.includes('alpha-a:review-fix')) {
          seenReviewFixTasks.push(assignment.task?.id);
          await writeTargetFile(env.cwd, 'src/alpha/a.js', 'export const v = "fixed:alpha-a";\n');
          return { status: 'pass', summary: 'Fixed alpha-a', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await migrate(spec, 'run', 'unit:alpha', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(seenReviewFixTasks).toEqual(['alpha-a']);
      const facts = queryRun(database(spec), readFacts)!;
      const initialAttempt = facts.attempts.find(a => a.kind === 'task' && a.taskId === 'alpha-a')!;
      const fixAttempt = facts.attempts.find(a => a.kind === 'repair' && a.taskId === 'alpha-a')!;
      const taskRec = facts.tasks.find(t => t.id === 'alpha-a')!;
      expect(initialAttempt.resultCommit).toBeTruthy();
      expect(fixAttempt.resultCommit).toBeTruthy();
      expect(initialAttempt.resultCommit).not.toBe(fixAttempt.resultCommit);
      expect(initialAttempt.resultCommit).not.toBe(taskRec.commitSha);
      expect(git.readFiles(initialAttempt.resultCommit!)['src/alpha/a.js']).toContain('initial:alpha-a');
      expect(git.readFiles(taskRec.commitSha!)['src/alpha/a.js']).toContain('fixed:alpha-a');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects rewinding to final, discards post-rewind zero-diff checkpoints, and runs undo/rewind without source indexing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-rewind-edge-'));
    try {
      const spec = makeSpec(root, { checks: { review: 'none' }, agents: { concurrency: 1 } });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('rewind-edge-run');

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.unit?.id !== 'beta') {
            for (const file of assignment.scope) {
              await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
            }
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      const factsCompleted = queryRun(database(spec), readFacts)!;
      const alphaCp = factsCompleted.checkpoints.find(cp => cp.name === 'unit:alpha')!;
      const betaCp = factsCompleted.checkpoints.find(cp => cp.name === 'unit:beta')!;
      expect(betaCp.commit).toBe(alphaCp.commit);

      await expect(
        rewind(spec, 'final', new AbortController().signal, { git }),
      ).rejects.toThrow(/Cannot rewind to final/);

      const factsAfterBadRewind = queryRun(database(spec), readFacts)!;
      expect(factsAfterBadRewind.run.status).toBe('completed');
      expect(factsAfterBadRewind.run.error).toBeNull();

      const rewoundToAlpha = await rewind(spec, 'unit:alpha', new AbortController().signal, { git });
      expect(rewoundToAlpha.discardedCheckpoints).toContain('unit:beta');
      expect(rewoundToAlpha.discardedCheckpoints).toContain('unit:app');
      expect(rewoundToAlpha.discardedCheckpoints).toContain('final');

      const factsAfterAlphaRewind = queryRun(database(spec), readFacts)!;
      expect(factsAfterAlphaRewind.units.find(u => u.id === 'alpha')?.status).toBe('done');
      expect(factsAfterAlphaRewind.units.find(u => u.id === 'beta')?.status).toBe('pending');

      const undoneWithoutIndex = await undo(spec, 'unit:alpha', new AbortController().signal, { git, dispatch });
      expect(undoneWithoutIndex.invalidatedUnits).toEqual(['alpha', 'app']);

      await expect(
        rewind(spec, 'does-not-exist', new AbortController().signal, { git }),
      ).rejects.toThrow(/Unknown checkpoint/);
      const factsAfterUnknownRewind = queryRun(database(spec), readFacts)!;
      expect(factsAfterUnknownRewind.run.status).toBe('paused');
      expect(factsAfterUnknownRewind.run.error).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('invalidates unfinished transitive dependents on replan and honors injected validatePlan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-replan-deps-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 0, onExhausted: 'pause' },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('replan-deps-run');
      let failApp = true;
      let customValidateCalls = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task?.id === 'app-main' && failApp) {
            return { status: 'failed', summary: 'Paused app', findings: [] };
          }
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        if (assignment.job === 'replan') {
          return {
            status: 'pass',
            summary: 'Revise beta',
            findings: [],
            planPatch: {
              units: [{
                id: 'beta',
                root: 'src/beta',
                contract: 'Revised beta contract',
                dependsOn: [],
                sources: ['c.ts'],
                tasks: [{ id: 'beta-c-v2', description: 'Port c v2', sources: ['c.ts'], paths: ['src/beta/c.js'], dependsOn: [] }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
              skippedSymbols: [],
              removeSkippedSymbols: [],
              dependencyBreaks: [],
              removeDependencyBreaks: [],
            },
          };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(MigrationPausedError);

      await undo(spec, 'unit:beta', new AbortController().signal, { git, dispatch });
      await expect(
        migrate(spec, 'resume', 'unit:alpha', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).resolves.toBeDefined();

      failApp = true;
      await replan(spec, 'beta', { reason: 'Change beta contract' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
        validatePlan: (_spec, _source, candidate) => {
          customValidateCalls++;
          return candidate;
        },
      });

      expect(customValidateCalls).toBeGreaterThanOrEqual(1);
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.units.find(u => u.id === 'alpha')?.status).toBe('done');
      expect(facts.units.find(u => u.id === 'app')?.status).toBe('pending');
      expect(facts.units.find(u => u.id === 'app')?.branchCommit).toBeNull();
      expect(await git.getRef(`${git.runPrefix}/units/app`)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('accumulates repairAttempts across resumes, provides round-0 finalize diff, preserves post-merge pause commits, and catches shared root overlap', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-polish-invariants-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('polish-invariants-run');
      let resolveBarrier: (() => void) | undefined;
      const bothForked = new Promise<void>(resolve => { resolveBarrier = resolve; });
      let resolveAlphaMerged: (() => void) | undefined;
      const alphaMerged = new Promise<void>(resolve => { resolveAlphaMerged = resolve; });
      const origSetRef = git.setRef.bind(git);
      git.setRef = async (ref, rev) => {
        await origSetRef(ref, rev);
        if (ref.endsWith('/checkpoints/unit/alpha')) resolveAlphaMerged?.();
      };
      let started = 0;
      let allowWorkspacePass = false;
      let finalizeRepairDiff: string | undefined;
      let postMergeTriggered = false;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          await writeTargetFile(env.cwd, 'shared.config.js', 'export const mode = "init";\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task?.id === 'alpha-a' || assignment.task?.id === 'beta-c') {
            started++;
            if (started >= 2) resolveBarrier?.();
            await bothForked;
          }
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          if (assignment.task?.id === 'alpha-a') {
            await writeTargetFile(env.cwd, 'shared.config.js', 'export const mode = "alpha-updated";\n');
          }
          if (assignment.task?.id === 'beta-c') {
            await alphaMerged;
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        if (assignment.job === 'repair' && assignment.workId.startsWith('post-merge:beta')) {
          postMergeTriggered = true;
          await writeTargetFile(env.cwd, 'src/beta/c.js', 'export const repaired = "post-merge-step";\n');
          return { status: 'pass', summary: 'Post-merge repair', findings: [] };
        }
        if (assignment.job === 'repair' && assignment.unit?.id === 'beta') {
          const currentBeta = await readFile(join(env.cwd, 'src/beta/c.js'), 'utf8');
          expect(currentBeta).toContain('post-merge-step');
          await writeTargetFile(env.cwd, 'src/beta/c.js', 'export const repaired = "beta-fixed";\n');
          return { status: 'pass', summary: 'Beta repair', findings: [] };
        }
        if (assignment.job === 'repair' && assignment.workId.startsWith('workspace:')) {
          finalizeRepairDiff = assignment.targetDiff;
          allowWorkspacePass = true;
          await writeTargetFile(env.cwd, 'src/app/main.js', 'export const finalOk = true;\n');
          return { status: 'pass', summary: 'Workspace repair', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: { cwd: string; scope: string; unit?: { id: string } }): Promise<CheckResult[]> => {
        if (req.scope === 'unit' && req.unit?.id === 'beta') {
          const shared = await readOptionalFile(join(req.cwd, 'shared.config.js'));
          const betaCode = await readOptionalFile(join(req.cwd, 'src/beta/c.js'));
          if (shared.includes('alpha-updated') && !betaCode.includes('beta-fixed')) {
            return [{ name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'Shared root changed' }];
          }
        }
        if (req.scope === 'workspace' && !allowWorkspacePass) {
          return [{ name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'Workspace check failed' }];
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(MigrationPausedError);

      expect(postMergeTriggered).toBe(true);
      const pausedFacts = queryRun(database(spec), readFacts)!;
      const betaPaused = pausedFacts.units.find(u => u.id === 'beta')!;
      expect(betaPaused.status).toBe('paused');
      expect(betaPaused.repairAttempts).toBe(1);
      expect(git.readFiles(betaPaused.branchCommit!)['src/beta/c.js']).toContain('post-merge-step');

      const resumed = await migrate(spec, 'resume', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(resumed.name).toBe('final');
      expect(finalizeRepairDiff).toBeTruthy();
      expect(finalizeRepairDiff).toContain('src/app/main.js');
      const finalFacts = queryRun(database(spec), readFacts)!;
      const betaFinal = finalFacts.units.find(u => u.id === 'beta')!;
      expect(betaFinal.repairAttempts).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retries merge conflict resolution when unresolved conflict markers remain and allows markdown setext headings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-conflict-retry-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('conflict-retry-run');
      let resolveBarrier: (() => void) | undefined;
      const bothForked = new Promise<void>(resolve => { resolveBarrier = resolve; });
      let started = 0;
      const conflictPreviousErrors: (string | undefined)[] = [];

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          await writeTargetFile(env.cwd, 'NOTES.md', 'Notes\n=======\n\ninitial\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task?.id === 'alpha-a' || assignment.task?.id === 'beta-c') {
            started++;
            if (started >= 2) resolveBarrier?.();
            await bothForked;
          }
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          if (assignment.task?.id === 'alpha-a') {
            await writeTargetFile(env.cwd, 'NOTES.md', 'Notes\n=======\n\nalpha\n');
          }
          if (assignment.task?.id === 'beta-c') {
            await writeTargetFile(env.cwd, 'NOTES.md', 'Notes\n=======\n\nbeta\n');
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        if (assignment.job === 'conflict') {
          conflictPreviousErrors.push(assignment.previousError);
          if (conflictPreviousErrors.length === 1) {
            await writeTargetFile(env.cwd, 'NOTES.md', '<<<<<<< ours\nalpha\n=======\nbeta\n>>>>>>> theirs\n');
          } else {
            await writeTargetFile(env.cwd, 'NOTES.md', 'Notes\n=======\n\nalpha and beta\n');
          }
          return { status: 'pass', summary: 'Attempted conflict resolution', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(head.name).toBe('final');
      expect(conflictPreviousErrors).toHaveLength(2);
      expect(conflictPreviousErrors[0]).toBeUndefined();
      expect(conflictPreviousErrors[1]).toContain('NOTES.md');
      expect(git.readFiles(head.commit)['NOTES.md']).toBe('Notes\n=======\n\nalpha and beta\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lets independent siblings complete under onExhausted continue while skipping failed dependents', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-continue-parallel-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 0, onExhausted: 'continue' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('continue-parallel-run');
      const alphaFailed = Promise.withResolvers<void>();
      const executedTasks: string[] = [];

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          const taskId = assignment.task!.id;
          executedTasks.push(taskId);
          if (taskId === 'alpha-a') {
            alphaFailed.resolve();
            return { status: 'failed', summary: 'Alpha exhausted', findings: [] };
          }
          if (taskId === 'beta-c') {
            await alphaFailed.promise;
            await new Promise<void>(resolve => globalThis.setImmediate(resolve));
          }
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${taskId}";\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(/Migration failed for 2 unit\(s\)/);

      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('failed');
      expect(facts.units.find(u => u.id === 'alpha')?.status).toBe('failed');
      expect(facts.units.find(u => u.id === 'alpha')?.mergedCommit).toBeNull();
      expect(facts.units.find(u => u.id === 'beta')?.status).toBe('done');
      expect(facts.units.find(u => u.id === 'beta')?.mergedCommit).toBeTruthy();
      expect(facts.units.find(u => u.id === 'app')?.status).toBe('failed');
      expect(facts.units.find(u => u.id === 'app')?.mergedCommit).toBeNull();
      expect(executedTasks).not.toContain('app-main');
      const headFiles = git.readFiles(facts.run.headCommit!);
      expect(headFiles['src/beta/c.js']).toContain('beta-c');
      expect(headFiles['src/alpha/a.js']).toBeUndefined();
      expect(headFiles['src/app/main.js']).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('clamps running status on pre-mutation error, records mid-mutation failures, and clears stale error on recovery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-preserve-run-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 0, onExhausted: 'pause' },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('preserve-run-cases');

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (req: { scope: string; unit?: { id: string } }): Promise<CheckResult[]> => {
        if (req.scope === 'unit' && req.unit?.id === 'beta') {
          return [{ name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'Beta paused' }];
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(MigrationPausedError);

      const pausedFacts = queryRun(database(spec), readFacts)!;
      expect(pausedFacts.run.status).toBe('paused');
      expect(pausedFacts.run.error).toContain('Beta paused');

      await undo(spec, 'unit:alpha', new AbortController().signal, { dispatch, git });
      const afterUndoFacts = queryRun(database(spec), readFacts)!;
      expect(afterUndoFacts.run.status).toBe('paused');
      expect(afterUndoFacts.run.error).toBeNull();

      const headRev = await git.resolveCommit(afterUndoFacts.run.headCommit!);
      {
        using db = open(database(spec));
        const writer = claim(db, spec);
        setRunHead(writer, headRev, 'running');
      }

      await expect(
        rewind(spec, 'does-not-exist', new AbortController().signal, { git }),
      ).rejects.toThrow(/Unknown checkpoint/);
      const clampedFacts = queryRun(database(spec), readFacts)!;
      expect(clampedFacts.run.status).toBe('paused');
      expect(clampedFacts.run.owner).toBeNull();

      const origDeleteRef = git.deleteRef.bind(git);
      git.deleteRef = async () => {
        throw new Error('simulated mid-rewind deleteRef failure');
      };
      try {
        await expect(
          rewind(spec, 'plan', new AbortController().signal, { git }),
        ).rejects.toThrow(/simulated mid-rewind deleteRef failure/);
      } finally {
        git.deleteRef = origDeleteRef;
      }
      const midFailureFacts = queryRun(database(spec), readFacts)!;
      expect(midFailureFacts.run.status).toBe('failed');
      expect(midFailureFacts.run.error).toContain('simulated mid-rewind deleteRef failure');

      await rewind(spec, 'init', new AbortController().signal, { git });
      const afterRewindFacts = queryRun(database(spec), readFacts)!;
      expect(afterRewindFacts.run.status).toBe('init');
      expect(afterRewindFacts.run.error).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('ignores aborted sibling check failure during concurrent replan and syncs unit branch refs mid-loop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-replan-check-abort-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'unit' },
        budgets: { maxRepairAttempts: 1, maxReviewRounds: 1, onExhausted: 'pause' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('replan-check-abort-run');
      const betaInCheck = Promise.withResolvers<void>();
      let replanned = false;
      let alphaCheckCalls = 0;
      let alphaReviewCalls = 0;
      let repairRefMatched = false;
      let reviewRefMatched = false;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task?.id === 'alpha-a' && !replanned) {
            await betaInCheck.promise;
            return { status: 'failed', summary: 'Need replan', findings: [], replanReason: 'Split alpha differently' };
          }
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        if (assignment.job === 'replan') {
          replanned = true;
          const alpha = plan.units.find(u => u.id === 'alpha')!;
          return {
            status: 'pass',
            summary: 'Replanned alpha',
            findings: [],
            planPatch: {
              units: [{
                id: alpha.id,
                root: alpha.root,
                contract: `${alpha.contract} (revised)`,
                dependsOn: alpha.dependsOn,
                sources: alpha.sources,
                tasks: alpha.tasks,
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
              skippedSymbols: [],
              removeSkippedSymbols: [],
              dependencyBreaks: [],
              removeDependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'repair' && assignment.unit?.id === 'alpha') {
          const facts = queryRun(database(spec), readFacts)!;
          const dbBranch = facts.units.find(u => u.id === 'alpha')?.branchCommit;
          const refTip = (await git.getRef(`${git.runPrefix}/units/alpha`))?.commit;
          if (assignment.workId.includes('review-fix')) {
            reviewRefMatched = Boolean(dbBranch && refTip === dbBranch);
          } else {
            repairRefMatched = Boolean(dbBranch && refTip === dbBranch);
          }
          await writeTargetFile(env.cwd, 'src/alpha/a.js', `export const fixed = "${assignment.workId}";\n`);
          return { status: 'pass', summary: 'Repaired', findings: [] };
        }
        if (assignment.job === 'review' && assignment.unit?.id === 'alpha') {
          alphaReviewCalls++;
          if (alphaReviewCalls === 1) {
            return {
              status: 'failed',
              summary: 'Needs tweak',
              findings: [{ id: 'rev-1', message: 'Adjust alpha', paths: ['src/alpha/a.js'], severity: 'major' }],
            };
          }
          return { status: 'pass', summary: 'Approved', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: { scope: string; unit?: { id: string }; signal: AbortSignal }): Promise<CheckResult[]> => {
        if (req.scope === 'unit' && req.unit?.id === 'beta' && !replanned) {
          betaInCheck.resolve();
          await new Promise<void>(resolve => {
            if (req.signal.aborted) resolve();
            else req.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return [{ name: 'test', passed: false, severity: 'hard', exitCode: 143, durationMs: 5, output: 'Terminated' }];
        }
        if (req.scope === 'unit' && req.unit?.id === 'alpha') {
          alphaCheckCalls++;
          if (alphaCheckCalls === 1) {
            return [{ name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'First check failed' }];
          }
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(head.name).toBe('final');
      expect(replanned).toBe(true);
      expect(repairRefMatched).toBe(true);
      expect(reviewRefMatched).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves paused status for aborted sibling under onExhausted continue when another unit hits TokenBudgetExceededError', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-continue-budget-abort-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 0, onExhausted: 'continue', tokenBudget: 100 },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const basePlan = makeMultiUnitPlan();
      const plan = {
        ...basePlan,
        units: basePlan.units.map(u => u.id !== 'alpha'
          ? u
          : {
              ...u,
              tasks: u.tasks.map(t => t.id === 'alpha-b' ? { ...t, dependsOn: ['alpha-a'] } : t),
            }),
      };
      const git = new FakeGit('continue-budget-abort-run');
      const betaInFlight = Promise.withResolvers<void>();

      const dispatch: Dispatch = async (assignment, env, accounting) => {
        const inv = accounting.start('fake-model', `hash:${assignment.workId}`);
        if (assignment.job === 'plan-architecture') {
          accounting.finish(inv, { input: 5, output: 5 });
          return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        }
        if (assignment.job === 'scaffold') {
          accounting.finish(inv, { input: 5, output: 5 });
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task?.id === 'beta-c') {
            betaInFlight.resolve();
            await new Promise<never>((_resolve, reject) => {
              const abort = () => reject(new DOMException('Aborted', 'AbortError'));
              if (env.signal.aborted) abort();
              else env.signal.addEventListener('abort', abort, { once: true });
            });
          }
          if (assignment.task?.id === 'alpha-a') {
            await betaInFlight.promise;
            accounting.finish(inv, { input: 90, output: 20 });
            for (const file of assignment.scope) {
              await writeTargetFile(env.cwd, file, `export const id = "${assignment.task.id}";\n`);
            }
            return { status: 'pass', summary: 'Done alpha-a', findings: [] };
          }
        }
        accounting.finish(inv, { input: 1, output: 1 });
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(TokenBudgetExceededError);

      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.units.find(u => u.id === 'beta')?.status).toBe('paused');
      expect(facts.tasks.find(t => t.id === 'beta-c')?.status).toBe('paused');
      expect(facts.units.find(u => u.id === 'alpha')?.status).toBe('failed');
      const betaAttempt = facts.attempts.find(a => a.kind === 'task' && a.taskId === 'beta-c')!;
      expect(betaAttempt.status).toBe('cancelled');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('records aborted sibling dispatch resolving as failed during concurrent replan as cancelled without killing replan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-replan-dispatch-abort-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 0, onExhausted: 'pause' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const basePlan = makeMultiUnitPlan();
      const plan = {
        ...basePlan,
        units: basePlan.units.map(u => u.id !== 'alpha'
          ? u
          : {
              ...u,
              tasks: u.tasks.map(t => t.id === 'alpha-b' ? { ...t, dependsOn: ['alpha-a'] } : t),
            }),
      };
      const git = new FakeGit('replan-dispatch-abort-run');
      const betaInDispatch = Promise.withResolvers<void>();
      let replanned = false;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') return { status: 'pass', summary: 'Planned', findings: [], architecturePlan: planToArchitecturePlan(plan) };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task?.id === 'beta-c' && !replanned) {
            betaInDispatch.resolve();
            await new Promise<void>(resolve => {
              if (env.signal.aborted) resolve();
              else env.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return { status: 'failed', summary: 'Aborted by signal', findings: [] };
          }
          if (assignment.task?.id === 'alpha-a' && !replanned) {
            await betaInDispatch.promise;
            return { status: 'failed', summary: 'Need replan', findings: [], replanReason: 'Restructure alpha' };
          }
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        if (assignment.job === 'replan') {
          replanned = true;
          const alpha = plan.units.find(u => u.id === 'alpha')!;
          return {
            status: 'pass',
            summary: 'Replanned alpha',
            findings: [],
            planPatch: {
              units: [{
                id: alpha.id,
                root: alpha.root,
                contract: `${alpha.contract} (revised)`,
                dependsOn: alpha.dependsOn,
                sources: alpha.sources,
                tasks: alpha.tasks,
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
              skippedSymbols: [],
              removeSkippedSymbols: [],
              dependencyBreaks: [],
              removeDependencyBreaks: [],
            },
          };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(head.name).toBe('final');
      expect(replanned).toBe(true);
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('completed');
      const betaAttempts = facts.attempts.filter(a => a.kind === 'task' && a.taskId === 'beta-c');
      expect(betaAttempts.some(a => a.status === 'cancelled')).toBe(true);
      expect(betaAttempts.some(a => a.status === 'failed')).toBe(false);
      expect(betaAttempts.some(a => a.status === 'passed')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs multi-level recursive split-unit, batched parallel scaffold, and JIT plan-unit on merged head', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-hier-split-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxUnitFiles: 2, maxUnitLines: 50, maxSplitDepth: 4, scaffoldBatchSize: 2 },
        agents: { concurrency: 2 },
      });
      const source = makeSource(
        root,
        {
          'core/a.ts': 'export const a = 1;\n',
          'core/b.ts': 'export const b = 2;\n',
          'core/c.ts': 'export const c = 3;\n',
          'core/d.ts': 'export const d = 4;\n',
          'app/main.ts': 'export const main = 5;\n',
        },
        {
          edges: [
            { from: 'core/b.ts', to: 'core/a.ts', kind: 'call', name: 'a', line: 1 },
            { from: 'core/c.ts', to: 'core/b.ts', kind: 'call', name: 'b', line: 1 },
            { from: 'core/d.ts', to: 'core/c.ts', kind: 'call', name: 'c', line: 1 },
            { from: 'app/main.ts', to: 'core/d.ts', kind: 'call', name: 'd', line: 1 },
          ],
        },
      );
      const git = new FakeGit('hier-split-run');
      const seenJobs: string[] = [];
      const scaffoldModes: string[] = [];

      const dispatch: Dispatch = async (assignment, env) => {
        seenJobs.push(`${assignment.job}:${assignment.unit?.id ?? assignment.workId}`);
        if (assignment.job === 'plan-architecture') {
          return {
            status: 'pass',
            summary: 'Coarse partition',
            findings: [],
            architecturePlan: {
              architecture: 'Layered workspace split recursively',
              units: [
                {
                  id: 'core',
                  root: 'src/core',
                  contract: 'Core subsystem',
                  dependsOn: [],
                  sourceScopes: [{ include: ['core/**'], exclude: [] }],
                },
                {
                  id: 'app',
                  root: 'src/app',
                  contract: 'App entry',
                  dependsOn: ['core'],
                  sourceScopes: [{ include: ['app/**'], exclude: [] }],
                },
              ],
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'split-unit') {
          if (assignment.unit?.id === 'core') {
            return {
              status: 'pass',
              summary: 'Split core into low and high',
              findings: [],
              unitSplit: {
                units: [
                  {
                    id: 'core-low',
                    root: 'src/core/low',
                    contract: 'Core low',
                    dependsOn: [],
                    sourceScopes: [{ include: ['core/a.ts', 'core/b.ts', 'core/c.ts'], exclude: [] }],
                  },
                  {
                    id: 'core-high',
                    root: 'src/core/high',
                    contract: 'Core high',
                    dependsOn: ['core-low'],
                    sourceScopes: [{ include: ['core/d.ts'], exclude: [] }],
                  },
                ],
                skippedScopes: [],
                skippedSymbols: [],
                dependencyBreaks: [],
              },
            };
          }
          if (assignment.unit?.id === 'core-low') {
            return {
              status: 'pass',
              summary: 'Split core-low at depth 2',
              findings: [],
              unitSplit: {
                units: [
                  {
                    id: 'core-ab',
                    root: 'src/core/low/ab',
                    contract: 'Core A+B',
                    dependsOn: [],
                    sourceScopes: [{ include: ['core/a.ts', 'core/b.ts'], exclude: [] }],
                  },
                  {
                    id: 'core-c',
                    root: 'src/core/low/c',
                    contract: 'Core C',
                    dependsOn: ['core-ab'],
                    sourceScopes: [{ include: ['core/c.ts'], exclude: [] }],
                  },
                ],
                skippedScopes: [],
                skippedSymbols: [],
                dependencyBreaks: [],
              },
            };
          }
        }
        if (assignment.job === 'scaffold') {
          const mode = typeof assignment.details?.mode === 'string' ? assignment.details.mode : 'unknown';
          scaffoldModes.push(mode);
          if (mode === 'workspace-root') {
            await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          } else {
            for (const rootPath of assignment.scope) {
              await writeTargetFile(env.cwd, `${rootPath}/index.js`, 'export const stub = true;\n');
            }
          }
          return { status: 'pass', summary: `Scaffold ${mode}`, findings: [] };
        }
        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          const unitRoot = assignment.unit!.root;
          const unitSources = assignment.details?.unitSources as string[];
          if (unitId === 'app') {
            const upstreamFile = await readOptionalFile(join(env.cwd, 'src/core/high/d.js'));
            expect(upstreamFile).toContain('core-high');
          }
          return {
            status: 'pass',
            summary: `JIT tasks for ${unitId}`,
            findings: [],
            unitTaskPlan: {
              tasks: unitSources.map((src, idx) => ({
                id: `${unitId}-t${idx + 1}`,
                description: `Port ${src}`,
                sources: [src],
                paths: [`${unitRoot}/${src.split('/').at(-1)!.replace('.ts', '.js')}`],
                dependsOn: [],
              })),
              skippedSources: [],
              skippedSymbols: [],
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

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(head.name).toBe('final');
      expect(seenJobs).toContain('split-unit:core');
      expect(seenJobs).toContain('split-unit:core-low');
      expect(scaffoldModes[0]).toBe('workspace-root');
      expect(scaffoldModes.filter(m => m === 'batch')).toHaveLength(2);
      expect(seenJobs.filter(j => j.startsWith('plan-unit:')).sort()).toEqual([
        'plan-unit:app',
        'plan-unit:core-ab',
        'plan-unit:core-c',
        'plan-unit:core-high',
      ]);
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('completed');
      expect(facts.units.map(u => u.id).sort()).toEqual(['app', 'core-ab', 'core-c', 'core-high']);
      expect(facts.units.every(u => u.planState === 'planned' && u.status === 'done')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('supports shared-file nested-method splitting via sourceSymbols, auto-slices worker/review context without task.ranges, and forwards dependencyBreaks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-shared-breaks-'));
    try {
      const spec = makeSpec(root, { checks: { review: 'unit' }, agents: { concurrency: 1 } });
      const serviceLines = Array.from({ length: 40 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n';
      const source = makeSource(
        root,
        { 'service.ts': serviceLines },
        {
          declarations: {
            'service.ts': [
              { id: 'cls', name: 'Engine', qualifiedName: 'Engine', kind: 'class', signature: null, startLine: 1, endLine: 40, parentId: null },
              { id: 'm1', name: 'read', qualifiedName: 'Engine.read', kind: 'method', signature: null, startLine: 2, endLine: 18, parentId: 'cls' },
              { id: 'm2', name: 'write', qualifiedName: 'Engine.write', kind: 'method', signature: null, startLine: 21, endLine: 38, parentId: 'cls' },
            ],
          },
          edges: [
            { from: 'service.ts', to: 'service.ts', kind: 'call', name: 'write', line: 10, targetId: 'm2' },
          ],
        },
      );
      const git = new FakeGit('shared-breaks-run');
      const seenPlanUnitBreaks: unknown[] = [];
      const seenTaskBreaks: unknown[] = [];
      const taskContexts = new Map<string, string>();
      const reviewContexts = new Map<string, string>();

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') {
          return {
            status: 'pass',
            summary: 'Split Engine methods across reader and writer',
            findings: [],
            architecturePlan: {
              architecture: 'Separate reader and writer units',
              units: [
                {
                  id: 'reader',
                  root: 'src/reader',
                  contract: 'Reader slice',
                  dependsOn: [],
                  sourceScopes: [{ include: ['service.ts'], exclude: [] }],
                  sourceSymbols: [{ path: 'service.ts', symbols: ['Engine.read'] }],
                },
                {
                  id: 'writer',
                  root: 'src/writer',
                  contract: 'Writer slice',
                  dependsOn: ['reader'],
                  sourceScopes: [{ include: ['service.ts'], exclude: [] }],
                  sourceSymbols: [{ path: 'service.ts', symbols: ['Engine.write'] }],
                },
              ],
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [{ fromUnit: 'reader', toUnit: 'writer', reason: 'Use event callback instead of direct write call' }],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'plan-unit') {
          seenPlanUnitBreaks.push(assignment.details?.dependencyBreaks);
          const unitId = assignment.unit!.id;
          return {
            status: 'pass',
            summary: `Tasks for ${unitId}`,
            findings: [],
            unitTaskPlan: {
              tasks: [{
                id: `${unitId}-impl`,
                description: `Port ${unitId}`,
                sources: ['service.ts'],
                paths: [`src/${unitId}/index.js`],
                dependsOn: [],
              }],
              skippedSources: [],
              skippedSymbols: [],
            },
          };
        }
        if (assignment.job === 'task') {
          seenTaskBreaks.push(assignment.details?.dependencyBreaks);
          taskContexts.set(assignment.unit!.id, assignment.sourceContext ?? '');
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const slice = ${JSON.stringify(assignment.unit!.id)};\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        if (assignment.job === 'review' && assignment.unit) {
          reviewContexts.set(assignment.unit.id, assignment.sourceContext ?? '');
          return { status: 'pass', summary: 'Reviewed', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(head.name).toBe('final');
      expect(seenPlanUnitBreaks).toHaveLength(2);
      expect(seenTaskBreaks).toHaveLength(2);
      for (const list of [...seenPlanUnitBreaks, ...seenTaskBreaks]) {
        expect(list).toEqual([{ fromUnit: 'reader', toUnit: 'writer', reason: 'Use event callback instead of direct write call' }]);
      }
      expect(taskContexts.get('reader')).toContain('line2');
      expect(taskContexts.get('reader')).toContain('line18');
      expect(taskContexts.get('reader')).not.toContain('line21');
      expect(taskContexts.get('writer')).toContain('line21');
      expect(taskContexts.get('writer')).not.toContain('line10');
      expect(reviewContexts.get('reader')).toContain('line2');
      expect(reviewContexts.get('reader')).not.toContain('line21');
      expect(reviewContexts.get('writer')).toContain('line21');
      expect(reviewContexts.get('writer')).not.toContain('line10');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('expands sourceScopes in replanUnit planPatch and automatically splits oversized replanned units', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-replan-scopes-split-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxUnitFiles: 1, maxUnitLines: 50, maxReplans: 2, maxSplitDepth: 3 },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
      });
      const git = new FakeGit('replan-scopes-split');
      let replanRequested = false;
      const splitParentIds: string[] = [];

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') {
          return {
            status: 'pass',
            summary: 'Initial 3 leaf units',
            findings: [],
            architecturePlan: {
              architecture: 'Three single-file units',
              units: [
                {
                  id: 'u-a',
                  root: 'src/a',
                  contract: 'A',
                  dependsOn: [],
                  sourceScopes: [{ include: ['a.ts'], exclude: [] }],
                  tasks: [{ id: 't-a', description: 'Port a', sources: ['a.ts'], paths: ['src/a/a.js'], dependsOn: [] }],
                },
                {
                  id: 'u-b',
                  root: 'src/b',
                  contract: 'B',
                  dependsOn: ['u-a'],
                  sourceScopes: [{ include: ['b.ts'], exclude: [] }],
                  tasks: [{ id: 't-b', description: 'Port b', sources: ['b.ts'], paths: ['src/b/b.js'], dependsOn: [] }],
                },
                {
                  id: 'u-c',
                  root: 'src/c',
                  contract: 'C',
                  dependsOn: ['u-b'],
                  sourceScopes: [{ include: ['c.ts'], exclude: [] }],
                  tasks: [{ id: 't-c', description: 'Port c', sources: ['c.ts'], paths: ['src/c/c.js'], dependsOn: [] }],
                },
              ],
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task' && assignment.unit?.id === 'u-b' && !replanRequested) {
          replanRequested = true;
          return {
            status: 'failed',
            summary: 'Need to reorganize b and c together before splitting',
            findings: [],
            replanReason: 'Reorganize b and c under unified module',
          };
        }
        if (assignment.job === 'replan') {
          return {
            status: 'pass',
            summary: 'Merge u-b and u-c via sourceScopes into coarse combined unit',
            findings: [],
            planPatch: {
              units: [{
                id: 'u-bc',
                root: 'src/bc',
                contract: 'Combined BC module',
                dependsOn: ['u-a'],
                sourceScopes: [{ include: ['b.ts', 'c.ts'], exclude: [] }],
                tasks: [],
              }],
              removeUnits: ['u-b', 'u-c'],
              skippedSources: [],
              removeSkippedSources: [],
              skippedSymbols: [],
              removeSkippedSymbols: [],
              dependencyBreaks: [],
              removeDependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'split-unit') {
          splitParentIds.push(assignment.unit!.id);
          return {
            status: 'pass',
            summary: 'Split u-bc into u-b2 and u-c2',
            findings: [],
            unitSplit: {
              units: [
                {
                  id: 'u-b2',
                  root: 'src/bc/b',
                  contract: 'B v2',
                  dependsOn: ['u-a'],
                  sourceScopes: [{ include: ['b.ts'], exclude: [] }],
                  tasks: [{ id: 't-b2', description: 'Port b', sources: ['b.ts'], paths: ['src/bc/b/b.js'], dependsOn: [] }],
                },
                {
                  id: 'u-c2',
                  root: 'src/bc/c',
                  contract: 'C v2',
                  dependsOn: ['u-b2'],
                  sourceScopes: [{ include: ['c.ts'], exclude: [] }],
                  tasks: [{ id: 't-c2', description: 'Port c', sources: ['c.ts'], paths: ['src/bc/c/c.js'], dependsOn: [] }],
                },
              ],
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const unit = ${JSON.stringify(assignment.unit!.id)};\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      expect(head.name).toBe('final');
      expect(splitParentIds).toEqual(['u-bc']);
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.units.map(u => u.id)).toEqual(['u-a', 'u-b2', 'u-c2']);
      expect(facts.units.every(u => u.status === 'done')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resumes cleanly after crash mid-split and mid-JIT without repeating committed planning work, and scopes replanUnit context', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-crash-resume-hier-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxUnitFiles: 1, maxUnitLines: 50, maxRepairAttempts: 0 },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
      });
      const git = new FakeGit('crash-resume-hier');
      let archCalls = 0;
      let splitCalls = 0;
      const planUnitCalls: string[] = [];
      let failSplitOnce = true;
      let failJitOnce = true;
      let replanDetails: Record<string, unknown> | undefined;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') {
          archCalls += 1;
          return {
            status: 'pass',
            summary: 'Coarse',
            findings: [],
            architecturePlan: {
              architecture: 'Split and JIT test',
              units: [
                { id: 'pair', root: 'src/pair', contract: 'Pair', dependsOn: [], sourceScopes: [{ include: ['a.ts', 'b.ts'], exclude: [] }] },
                { id: 'solo', root: 'src/solo', contract: 'Solo', dependsOn: ['pair'], sourceScopes: [{ include: ['c.ts'], exclude: [] }] },
              ],
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'split-unit') {
          splitCalls += 1;
          if (failSplitOnce) {
            failSplitOnce = false;
            throw new Error('Simulated crash during split-unit');
          }
          return {
            status: 'pass',
            summary: 'Split pair',
            findings: [],
            unitSplit: {
              units: [
                { id: 'u-a', root: 'src/pair/a', contract: 'A', dependsOn: [], sourceScopes: [{ include: ['a.ts'], exclude: [] }] },
                { id: 'u-b', root: 'src/pair/b', contract: 'B', dependsOn: [], sourceScopes: [{ include: ['b.ts'], exclude: [] }] },
              ],
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          await writeTargetFile(env.cwd, 'src/solo/existing.js', 'export const s = 1;\n');
          await writeTargetFile(env.cwd, 'src/pair/a/other.js', 'export const o = 1;\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          planUnitCalls.push(unitId);
          if (unitId === 'solo' && failJitOnce) {
            failJitOnce = false;
            throw new Error('Simulated crash during JIT plan-unit');
          }
          const unitSources = Array.isArray(assignment.details?.unitSources)
            ? assignment.details.unitSources.filter((item): item is string => typeof item === 'string')
            : [];
          const src = unitSources[0]!;
          return {
            status: 'pass',
            summary: `Tasks for ${unitId}`,
            findings: [],
            unitTaskPlan: {
              tasks: [{
                id: `${unitId}-t1`,
                description: `Port ${src}`,
                sources: [src],
                paths: [`${assignment.unit!.root}/impl.js`],
                dependsOn: [],
              }],
              skippedSources: [],
              skippedSymbols: [],
            },
          };
        }
        if (assignment.job === 'replan') {
          replanDetails = assignment.details;
          return {
            status: 'pass',
            summary: 'Updated solo',
            findings: [],
            planPatch: {
              units: [{
                id: 'solo',
                root: 'src/solo',
                contract: 'Solo v2',
                dependsOn: ['u-a', 'u-b'],
                sources: ['c.ts'],
                tasks: [{
                  id: 'solo-t2',
                  description: 'Port c v2',
                  sources: ['c.ts'],
                  paths: ['src/solo/impl.js'],
                  dependsOn: [],
                }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
              skippedSymbols: [],
              removeSkippedSymbols: [],
              dependencyBreaks: [],
              removeDependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const v = ${JSON.stringify(assignment.task!.id)};\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, { index: async () => source, dispatch, check, git }),
      ).rejects.toThrow(/Simulated crash during split-unit/);
      expect(archCalls).toBe(1);
      expect(splitCalls).toBe(1);

      await expect(
        migrate(spec, 'resume', 'final', new AbortController().signal, { index: async () => source, dispatch, check, git }),
      ).rejects.toThrow(/Simulated crash during JIT plan-unit/);
      expect(archCalls).toBe(1);
      expect(splitCalls).toBe(2);
      expect(planUnitCalls).toEqual(['u-a', 'u-b', 'solo']);

      await replan(spec, 'solo', { reason: 'Scoped replan check' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(replanDetails).toBeDefined();
      expect('currentPlan' in replanDetails!).toBe(false);
      const summaries = replanDetails!.unitSummaries as Array<Record<string, unknown>>;
      expect(summaries.every(u => !('tasks' in u))).toBe(true);
      expect(replanDetails!.targetFiles).toEqual(['src/solo/existing.js']);

      const finalCp = await migrate(spec, 'resume', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(finalCp.name).toBe('final');
      expect(planUnitCalls).toEqual(['u-a', 'u-b', 'solo']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('orders transitive oversized splits, retries concurrent plan-unit task-ID collisions, and keeps leaf units plannable after replanUnit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-concurrency-leaf-replan-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxUnitFiles: 1, maxUnitLines: 50, maxRepairAttempts: 2 },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'base/a.ts': 'export const a = 1;\n',
        'base/b.ts': 'export const b = 2;\n',
        'mid/m.ts': 'export const m = 3;\n',
        'top/x.ts': 'export const x = 4;\n',
        'top/y.ts': 'export const y = 5;\n',
      });
      const git = new FakeGit('concurrency-leaf-replan');
      const splitOrder: string[] = [];
      let bothPlanUnitsStarted: (() => void) | undefined;
      const planUnitBarrier = new Promise<void>(resolve => { bothPlanUnitsStarted = resolve; });
      let enteredPlanUnits = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') {
          expect(assignment.details?.canInlineTasks).toBe(true);
          return {
            status: 'pass',
            summary: 'Transitive coarse chain',
            findings: [],
            architecturePlan: {
              architecture: 'base -> mid -> top',
              units: [
                { id: 'base', root: 'src/base', contract: 'Base', dependsOn: [], sourceScopes: [{ include: ['base/**'], exclude: [] }] },
                { id: 'mid', root: 'src/mid', contract: 'Mid', dependsOn: ['base'], sourceScopes: [{ include: ['mid/**'], exclude: [] }] },
                { id: 'top', root: 'src/top', contract: 'Top', dependsOn: ['mid'], sourceScopes: [{ include: ['top/**'], exclude: [] }] },
              ],
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'split-unit') {
          const parentId = assignment.unit!.id;
          splitOrder.push(parentId);
          if (parentId === 'base') {
            return {
              status: 'pass',
              summary: 'Split base',
              findings: [],
              unitSplit: {
                units: [
                  { id: 'base-a', root: 'src/base/a', contract: 'A', dependsOn: [], sourceScopes: [{ include: ['base/a.ts'], exclude: [] }] },
                  { id: 'base-b', root: 'src/base/b', contract: 'B', dependsOn: [], sourceScopes: [{ include: ['base/b.ts'], exclude: [] }] },
                ],
                skippedScopes: [],
                skippedSymbols: [],
                dependencyBreaks: [],
              },
            };
          }
          if (parentId === 'top') {
            return {
              status: 'pass',
              summary: 'Split top',
              findings: [],
              unitSplit: {
                units: [
                  { id: 'top-x', root: 'src/top/x', contract: 'X', dependsOn: ['mid'], sourceScopes: [{ include: ['top/x.ts'], exclude: [] }] },
                  { id: 'top-y', root: 'src/top/y', contract: 'Y', dependsOn: ['mid'], sourceScopes: [{ include: ['top/y.ts'], exclude: [] }] },
                ],
                skippedScopes: [],
                skippedSymbols: [],
                dependencyBreaks: [],
              },
            };
          }
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'replan') {
          return {
            status: 'pass',
            summary: 'Update leaf mid contract without emitting tasks',
            findings: [],
            planPatch: {
              units: [{
                id: 'mid',
                root: 'src/mid',
                contract: 'Mid v2',
                dependsOn: ['base-a', 'base-b'],
                sources: ['mid/m.ts'],
                tasks: [],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
              skippedSymbols: [],
              removeSkippedSymbols: [],
              dependencyBreaks: [],
              removeDependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          const unitSources = assignment.details?.unitSources as string[];
          if ((unitId === 'base-a' || unitId === 'base-b') && assignment.attempt === 1) {
            enteredPlanUnits += 1;
            if (enteredPlanUnits >= 2) bothPlanUnitsStarted?.();
            await planUnitBarrier;
            return {
              status: 'pass',
              summary: `Collide task ID for ${unitId}`,
              findings: [],
              unitTaskPlan: {
                tasks: [{
                  id: 'shared-colliding-task',
                  description: `Port ${unitSources[0]!}`,
                  sources: [unitSources[0]!],
                  paths: [`${assignment.unit!.root}/impl.js`],
                  dependsOn: [],
                }],
                skippedSources: [],
                skippedSymbols: [],
              },
            };
          }
          return {
            status: 'pass',
            summary: `Unique task for ${unitId}`,
            findings: [],
            unitTaskPlan: {
              tasks: [{
                id: `${unitId}-task`,
                description: `Port ${unitSources[0]!}`,
                sources: [unitSources[0]!],
                paths: [`${assignment.unit!.root}/impl.js`],
                dependsOn: [],
              }],
              skippedSources: [],
              skippedSymbols: [],
            },
          };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const unit = ${JSON.stringify(assignment.unit!.id)};\n`);
          }
          return { status: 'pass', summary: 'Done', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await migrate(spec, 'run', 'skeleton', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(splitOrder).toEqual(['base', 'top']);

      const updatedPlan = await replan(spec, 'mid', { reason: 'Refine mid leaf contract' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(updatedPlan.units.find(u => u.id === 'mid')?.planState).toBe('leaf');

      const finalCp = await migrate(spec, 'resume', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(finalCp.name).toBe('final');
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('completed');
      expect(facts.units.every(u => u.status === 'done' && u.planState === 'planned')).toBe(true);
      expect(facts.tasks.some(t => t.id === 'mid-task' && t.status === 'done')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resumes crashed batched scaffold from saved root and batch refs and cleans up temporary refs after skeleton checkpoint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-batched-scaffold-resume-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { scaffoldBatchSize: 2, maxUnitFiles: 10, maxUnitLines: 500 },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'u1.ts': 'export const u1 = 1;\n',
        'u2.ts': 'export const u2 = 2;\n',
        'u3.ts': 'export const u3 = 3;\n',
        'u4.ts': 'export const u4 = 4;\n',
      });
      const git = new FakeGit('batched-scaffold-resume');
      const scaffoldCalls: string[] = [];
      let failBatch2Once = true;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') {
          return {
            status: 'pass',
            summary: 'Four units for batched scaffold',
            findings: [],
            architecturePlan: {
              architecture: 'Four independent units',
              units: ['u1', 'u2', 'u3', 'u4'].map(id => ({
                id,
                root: `src/${id}`,
                contract: `Unit ${id}`,
                dependsOn: [],
                sourceScopes: [{ include: [`${id}.ts`], exclude: [] }],
                tasks: [{ id: `${id}-t1`, description: `Port ${id}`, sources: [`${id}.ts`], paths: [`src/${id}/index.js`], dependsOn: [] }],
              })),
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          scaffoldCalls.push(assignment.workId);
          if (assignment.details?.mode === 'workspace-root') {
            await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
            return { status: 'pass', summary: 'Root scaffolded', findings: [] };
          }
          if (assignment.workId === 'skeleton:batch-2' && failBatch2Once) {
            failBatch2Once = false;
            return { status: 'failed', summary: 'Simulated crash on batch 2', findings: [] };
          }
          for (const dir of assignment.scope) {
            await writeTargetFile(env.cwd, `${dir}/index.js`, 'export const stub = true;\n');
          }
          return { status: 'pass', summary: `Scaffolded ${assignment.workId}`, findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };
      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await expect(
        migrate(spec, 'run', 'skeleton', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(/Scaffold batch 2 failed/);

      expect(scaffoldCalls).toEqual(['skeleton:root', 'skeleton:batch-1', 'skeleton:batch-2']);
      expect(await git.getRef(`${git.runPrefix}/scaffold/root`)).not.toBeNull();
      expect(await git.getRef(`${git.runPrefix}/scaffold/batch-1`)).not.toBeNull();
      expect(await git.getRef(`${git.runPrefix}/scaffold/batch-2`)).toBeNull();

      scaffoldCalls.length = 0;
      const cp = await migrate(spec, 'resume', 'skeleton', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(cp.name).toBe('skeleton');
      expect(scaffoldCalls).toEqual(['skeleton:batch-2']);
      expect(await git.getRef(`${git.runPrefix}/scaffold/root`)).toBeNull();
      expect(await git.getRef(`${git.runPrefix}/scaffold/batch-1`)).toBeNull();
      expect(await git.getRef(`${git.runPrefix}/scaffold/batch-2`)).toBeNull();

      const files = git.readFiles(cp.commit);
      expect(Object.keys(files).sort()).toEqual([
        'package.json',
        'src/u1/index.js',
        'src/u2/index.js',
        'src/u3/index.js',
        'src/u4/index.js',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('excludes unit-skipped files from verify sourceContext and forwards dependencyBreaks to repair and review', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-verify-skips-breaks-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'unit' },
        budgets: { maxRepairAttempts: 2, maxReviewRounds: 1 },
      });
      const source = makeSource(
        root,
        {
          'a/live.ts': 'export function liveA() { return 1; }\n',
          'a/unused.ts': 'export function skippedSecretMarker() { return 2; }\n',
          'b/main.ts': 'export function runB() { return 3; }\n',
        },
        {
          edges: [
            { from: 'a/live.ts', to: 'b/main.ts', kind: 'call', name: 'runB', line: 1 },
            { from: 'b/main.ts', to: 'a/live.ts', kind: 'call', name: 'liveA', line: 1 },
          ],
        },
      );
      const git = new FakeGit('verify-skips-breaks');
      let unitAFailedCheckOnce = true;
      let unitAFailedReviewOnce = true;
      const observedRepairContexts: Array<{ sourceContext?: string; details?: Record<string, unknown> }> = [];
      const observedReviewContexts: Array<{ sourceContext?: string; details?: Record<string, unknown> }> = [];

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') {
          return {
            status: 'pass',
            summary: 'Two leaf units with dependencyBreak',
            findings: [],
            architecturePlan: {
              architecture: 'Unit b depends on unit a; legacy back-edge inverted',
              units: [
                { id: 'unit-a', root: 'src/a', contract: 'A', dependsOn: [], sourceScopes: [{ include: ['a/**'], exclude: [] }] },
                { id: 'unit-b', root: 'src/b', contract: 'B', dependsOn: ['unit-a'], sourceScopes: [{ include: ['b/**'], exclude: [] }] },
              ],
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [{ fromUnit: 'unit-a', toUnit: 'unit-b', reason: 'Callback inversion' }],
            },
          };
        }
        if (assignment.job === 'plan-unit') {
          if (assignment.unit?.id === 'unit-a') {
            return {
              status: 'pass',
              summary: 'Port live.ts and skip unused.ts',
              findings: [],
              unitTaskPlan: {
                tasks: [{ id: 'a-t1', description: 'Port live.ts', sources: ['a/live.ts'], paths: ['src/a/live.js'], dependsOn: [] }],
                skippedSources: [{ path: 'a/unused.ts', reason: 'Unused helper' }],
                skippedSymbols: [],
              },
            };
          }
          return {
            status: 'pass',
            summary: 'Port main.ts',
            findings: [],
            unitTaskPlan: {
              tasks: [{ id: 'b-t1', description: 'Port main.ts', sources: ['b/main.ts'], paths: ['src/b/main.js'], dependsOn: [] }],
              skippedSources: [],
              skippedSymbols: [],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, 'export const ok = true;\n');
          }
          return { status: 'pass', summary: 'Task done', findings: [] };
        }
        if (assignment.job === 'repair' && assignment.unit?.id === 'unit-a') {
          observedRepairContexts.push({ sourceContext: assignment.sourceContext, details: assignment.details });
          await writeTargetFile(env.cwd, 'src/a/live.js', 'export const ok = true;\nexport const fixed = true;\n');
          return { status: 'pass', summary: 'Repaired unit-a', findings: [] };
        }
        if (assignment.job === 'review' && assignment.unit?.id === 'unit-a') {
          observedReviewContexts.push({ sourceContext: assignment.sourceContext, details: assignment.details });
          if (unitAFailedReviewOnce) {
            unitAFailedReviewOnce = false;
            return {
              status: 'pass',
              summary: 'Needs minor adjustment',
              findings: [{ id: 'f1', message: 'Fix export', paths: ['src/a/live.js'], severity: 'major' }],
            };
          }
          return { status: 'pass', summary: 'Looks good', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: CheckRequest): Promise<CheckResult[]> => {
        if (req.scope === 'unit' && req.unit?.id === 'unit-a' && unitAFailedCheckOnce) {
          unitAFailedCheckOnce = false;
          return [{ name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'unit-a test failed' }];
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      const finalCp = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(finalCp.name).toBe('final');
      expect(observedRepairContexts.length).toBeGreaterThanOrEqual(2);
      expect(observedReviewContexts.length).toBeGreaterThanOrEqual(2);
      for (const ctx of [...observedRepairContexts, ...observedReviewContexts]) {
        expect(ctx.sourceContext).toContain('a/live.ts');
        expect(ctx.sourceContext).not.toContain('a/unused.ts');
        expect(ctx.sourceContext).not.toContain('skippedSecretMarker');
        expect(ctx.details?.dependencyBreaks).toEqual([
          { fromUnit: 'unit-a', toUnit: 'unit-b', reason: 'Callback inversion' },
        ]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs workspace finalize review as a cross-unit boundary seam review with inline metadata, incremental round diffs, recheck formatting, and head persistence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-workspace-seam-review-'));
    try {
      const spec = makeSpec(root, {
        source: {
          path: join(root, 'src'),
          languages: ['typescript'],
          entryPoints: ['b/main.ts'],
        },
        target: {
          path: join(root, 'out'),
          language: 'javascript',
          oracle: { command: 'node oracle.mjs' },
        },
        checks: { review: 'unit' },
        budgets: { maxRepairAttempts: 1, maxReviewRounds: 2, onExhausted: 'pause' },
      });
      const source = makeSource(
        root,
        {
          'a/core.ts': 'export function coreApi() { return 1; }\n',
          'b/main.ts': 'export function mainEntry() { return 2; }\n',
          'c/unused.ts': 'export function deadCode() { return 0; }\n',
          'c/referenced-skip.ts': 'export function stdlibReplaced() { return 9; }\n',
        },
        {
          edges: [
            { from: 'b/main.ts', to: 'a/core.ts', kind: 'call', name: 'coreApi', line: 1 },
            { from: 'a/core.ts', to: 'b/main.ts', kind: 'call', name: 'mainEntry', line: 1 },
            { from: 'b/main.ts', to: 'c/referenced-skip.ts', kind: 'call', name: 'stdlibReplaced', line: 1 },
          ],
        },
      );
      const git = new FakeGit('workspace-seam-review');
      const workspaceReviewPayloads: Array<{
        sourceContext?: string;
        targetDiff?: string;
        details?: Record<string, unknown>;
      }> = [];
      const workspaceFixPayloads: Array<{
        sourceContext?: string;
        details?: Record<string, unknown>;
      }> = [];
      const workspaceCheckRequests: Array<Pick<CheckRequest, 'includeLint' | 'includeFormatCheck' | 'includeOracle'>> = [];
      const formattedPaths: string[][] = [];
      let workspaceReviewRound = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') {
          return {
            status: 'pass',
            summary: 'Two units with dependencyBreak and skipped files',
            findings: [],
            architecturePlan: {
              architecture: 'unit-b depends on unit-a; legacy callback inverted',
              units: [
                {
                  id: 'unit-a',
                  root: 'src/a',
                  contract: 'Core API exports coreApi()',
                  dependsOn: [],
                  sourceScopes: [{ include: ['a/**'], exclude: [] }],
                  tasks: [{ id: 'a-t1', description: 'Port core', sources: ['a/core.ts'], paths: ['src/a/core.js'], dependsOn: [] }],
                },
                {
                  id: 'unit-b',
                  root: 'src/b',
                  contract: 'Entry point wires mainEntry() with coreApi()',
                  dependsOn: ['unit-a'],
                  sourceScopes: [{ include: ['b/**'], exclude: [] }],
                  tasks: [{ id: 'b-t1', description: 'Port main', sources: ['b/main.ts'], paths: ['src/b/main.js'], dependsOn: [] }],
                },
              ],
              skippedScopes: [{ pattern: 'c/**', reason: 'Stdlib replaced or dead' }],
              skippedSymbols: [],
              dependencyBreaks: [{ fromUnit: 'unit-a', toUnit: 'unit-b', reason: 'Inject callback instead of direct import' }],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, 'export const ok = true;\n');
          }
          for (let i = 0; i < 30; i++) {
            await writeTargetFile(env.cwd, `${assignment.unit!.root}/extra-${i}.js`, `export const n = ${i};\n`);
          }
          if (assignment.unit!.id === 'unit-b') {
            await writeTargetFile(env.cwd, 'deep/nested/shared.js', 'export const nested = true;\n');
            await writeTargetFile(env.cwd, 'workspace-wire.js', 'export const wired = false;\n');
          }
          return { status: 'pass', summary: 'Task done', findings: [] };
        }
        if (assignment.job === 'review' && assignment.workId.startsWith('workspace:review')) {
          workspaceReviewRound += 1;
          workspaceReviewPayloads.push({
            sourceContext: assignment.sourceContext,
            targetDiff: assignment.targetDiff,
            details: assignment.details,
          });
          if (workspaceReviewRound === 1) {
            return {
              status: 'pass',
              summary: 'Callback wiring mismatch across unit-a/unit-b boundary',
              findings: [{ id: 'seam-1', message: 'Wire callback in workspace-wire.js', paths: ['workspace-wire.js'], severity: 'major' }],
            };
          }
          if (workspaceReviewRound === 2) {
            return {
              status: 'pass',
              summary: 'Confirm no-op fix skips redundant recheck',
              findings: [{ id: 'seam-2', message: 'Double check export', paths: ['src/b/main.js'], severity: 'major' }],
            };
          }
          return { status: 'pass', summary: 'All seams aligned', findings: [] };
        }
        if (assignment.job === 'repair' && assignment.workId.startsWith('workspace:review-fix')) {
          workspaceFixPayloads.push({
            sourceContext: assignment.sourceContext,
            details: assignment.details,
          });
          if (assignment.workId === 'workspace:review-fix:1') {
            await writeTargetFile(env.cwd, 'workspace-wire.js', 'export const wired = true;\n');
          }
          return { status: 'pass', summary: 'Handled workspace review finding', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      let oracleCall = 0;
      const longOracleOutput = `HEADER ${'A'.repeat(2_000)}\nTAIL SUMMARY: 42/42 oracle checks green`;
      const check = async (req: CheckRequest): Promise<CheckResult[]> => {
        if (req.scope === 'workspace') {
          workspaceCheckRequests.push({
            includeLint: req.includeLint,
            includeFormatCheck: req.includeFormatCheck,
            includeOracle: req.includeOracle,
          });
          oracleCall += 1;
          return [
            { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'build ok' },
            { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: '12 passed (12)' },
            ...(req.includeOracle
              ? [{ name: 'oracle' as const, passed: true, severity: 'hard' as const, exitCode: 0, durationMs: 12, output: `${longOracleOutput} #${oracleCall}` }]
              : []),
          ];
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      const finalCp = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
        format: async (_cwd, paths) => {
          formattedPaths.push([...paths]);
        },
      });
      expect(finalCp.name).toBe('final');
      expect(workspaceReviewPayloads).toHaveLength(3);
      expect(workspaceCheckRequests).toEqual([
        { includeLint: true, includeFormatCheck: true, includeOracle: true },
        { includeLint: true, includeFormatCheck: true, includeOracle: true },
      ]);
      expect(formattedPaths).toContainEqual(['workspace-wire.js']);

      const first = workspaceReviewPayloads[0]!;
      expect(first.details?.mode).toBe('workspace-integration');
      expect(first.details?.totalUnits).toBe(2);
      expect(first.details?.totalDependencyBreaks).toBe(1);
      expect(first.details?.totalBoundarySeams).toBe(1);
      expect(first.details?.unitContracts).toBeUndefined();
      const firstOracle = first.details?.oracleCoverage as { configured: boolean; status: string; outputExcerpt?: string };
      expect(firstOracle.configured).toBe(true);
      expect(firstOracle.status).toBe('passed');
      expect(firstOracle.outputExcerpt).toContain('HEADER');
      expect(firstOracle.outputExcerpt).toContain('TAIL SUMMARY: 42/42 oracle checks green #1');
      const firstChecks = first.details?.checks as Array<{ name: string; outputExcerpt?: string }>;
      expect(firstChecks.find(c => c.name === 'oracle')?.outputExcerpt).toBeUndefined();
      expect(firstChecks.find(c => c.name === 'test')?.outputExcerpt).toBe('12 passed (12)');

      expect(first.targetDiff).toContain('Changed files by unit: unit-a: 31 file(s), unit-b: 31 file(s)');
      expect(first.targetDiff).toContain('Workspace-root/shared changed files (2 total):\nworkspace-wire.js\ndeep/nested/shared.js');

      const parsedSourceContext = JSON.parse(first.sourceContext!) as {
        totalFiles: number;
        entryPoints: Array<{ source: string; units: Array<{ id: string; root: string }> }>;
        unitContracts: Array<{ id: string; root: string; hasEntryPoint?: boolean }>;
        dependencyBreaks: Array<{ fromUnit: string; toUnit: string; edgeCount: number; topSymbols: string[] }>;
        boundarySeams: Array<{ fromUnit: string; toUnit: string; relation: string; edgeCount: number; topSymbols: string[] }>;
        skippedSummary: {
          skippedFilesCount: number;
          referencedSkippedFilesCount: number;
          sampleSkippedFiles: Array<{ path: string; inboundRefs?: number }>;
        };
      };
      expect(parsedSourceContext.totalFiles).toBe(4);
      expect(parsedSourceContext.entryPoints).toEqual([
        { source: 'b/main.ts', units: [{ id: 'unit-b', root: 'src/b' }] },
      ]);
      expect(parsedSourceContext.unitContracts.map(u => u.id)).toEqual(['unit-a', 'unit-b']);
      expect(parsedSourceContext.dependencyBreaks).toEqual([
        expect.objectContaining({ fromUnit: 'unit-a', toUnit: 'unit-b', edgeCount: 1, topSymbols: ['mainEntry'] }),
      ]);
      expect(parsedSourceContext.boundarySeams).toEqual([
        { fromUnit: 'unit-b', toUnit: 'unit-a', relation: 'direct-dep', edgeCount: 1, topSymbols: ['coreApi'] },
      ]);
      expect(parsedSourceContext.skippedSummary.referencedSkippedFilesCount).toBe(1);
      expect(parsedSourceContext.skippedSummary.sampleSkippedFiles[0]).toEqual(
        expect.objectContaining({ path: 'c/referenced-skip.ts', inboundRefs: 1 }),
      );

      expect(workspaceFixPayloads[0]?.details?.mode).toBeUndefined();
      expect(workspaceFixPayloads[0]?.details?.dependencyBreaks).toHaveLength(1);
      expect(workspaceFixPayloads[0]?.sourceContext).toContain('unit-a');
      expect(workspaceFixPayloads[0]?.sourceContext).toContain('unit-b');
      expect(workspaceFixPayloads[1]?.sourceContext).toContain('unit-b');

      const second = workspaceReviewPayloads[1]!;
      expect(second.targetDiff).toContain('workspace-wire.js');
      expect(second.targetDiff).toContain('wired = true');
      expect(second.details?.previousFindings).toEqual([
        { id: 'seam-1', message: 'Wire callback in workspace-wire.js', paths: ['workspace-wire.js'], severity: 'major' },
      ]);
      expect((second.details?.oracleCoverage as { outputExcerpt?: string })?.outputExcerpt).toContain('#2');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('persists workspace review-fix head across pause/resume and falls back to directory summary for root-"." plans', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-workspace-pause-dot-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'unit' },
        budgets: { maxRepairAttempts: 0, maxReviewRounds: 1, onExhausted: 'pause' },
      });
      const source = makeSource(root, { 'app.ts': 'export const app = 1;\n' });
      const git = new FakeGit('workspace-pause-dot');
      let seenDotDiff = '';
      let allowPass = false;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan-architecture') {
          return {
            status: 'pass',
            summary: 'Single root-. unit',
            findings: [],
            architecturePlan: {
              architecture: 'Single root unit',
              units: [{
                id: 'app',
                root: '.',
                contract: 'App',
                dependsOn: [],
                sourceScopes: [{ include: ['app.ts'], exclude: [] }],
                tasks: [{ id: 'app-t1', description: 'Port app', sources: ['app.ts'], paths: ['src/app.js'], dependsOn: [] }],
              }],
              skippedScopes: [],
              skippedSymbols: [],
              dependencyBreaks: [],
            },
          };
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          await writeTargetFile(env.cwd, 'src/app.js', 'export const app = 1;\n');
          for (let i = 0; i < 55; i++) {
            await writeTargetFile(env.cwd, `src/gen/f-${i}.js`, `export const f = ${i};\n`);
          }
          return { status: 'pass', summary: 'Task done', findings: [] };
        }
        if (assignment.job === 'review' && assignment.workId.startsWith('workspace:review')) {
          if (!seenDotDiff) seenDotDiff = assignment.targetDiff ?? '';
          if (allowPass) return { status: 'pass', summary: 'Approved after resume', findings: [] };
          return {
            status: 'pass',
            summary: 'Needs marker',
            findings: [{ id: 'w1', message: 'Add persisted marker', paths: ['src/app.js'], severity: 'major' }],
          };
        }
        if (assignment.job === 'repair' && assignment.workId.startsWith('workspace:review-fix')) {
          await writeTargetFile(env.cwd, 'src/app.js', 'export const app = 2;\nexport const persisted = true;\n');
          return { status: 'pass', summary: 'Added marker', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (): Promise<CheckResult[]> => [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
      ];

      await expect(
        migrate(spec, 'run', 'final', new AbortController().signal, {
          index: async () => source,
          dispatch,
          check,
          git,
        }),
      ).rejects.toThrow(MigrationPausedError);

      expect(seenDotDiff).toContain('Changed directories: src/gen: 55 file(s)');
      expect(seenDotDiff).not.toContain('Workspace-root/shared changed files');

      const headBeforeResume = await git.getRef(`${git.runPrefix}/head`);
      expect(headBeforeResume).not.toBeNull();
      expect(git.readFiles(headBeforeResume!.commit)['src/app.js']).toContain('persisted = true');

      allowPass = true;
      const resumed = await migrate(spec, 'resume', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(resumed.name).toBe('final');
      expect(git.readFiles(resumed.commit)['src/app.js']).toContain('persisted = true');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
