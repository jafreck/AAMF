import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckResult, Dispatch } from '../../src/contracts.ts';
import { checkDependencyPolicy, language } from '../../src/languages/index.ts';
import { MigrationPausedError, TokenBudgetExceededError } from '../../src/migration/services.ts';
import { addRunGuidance, database, migrate, replan, rewind, undo } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { claim, open } from '../../src/state/schema.ts';
import { setRunHead } from '../../src/state/store.ts';
import { FakeGit } from '../shared/fake-git.ts';
import { makeMultiUnitPlan, makeSource, makeSpec } from '../shared/fixtures.ts';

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
        if (assignment.job === 'plan') {
          return { status: 'pass', summary: 'Planned 3 units', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
                tasks: [{ id: 'beta-c2', description: 'Port c v2', sources: ['c.ts'], paths: ['src/beta/c2.js'], dependsOn: [] }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = {
        architecture: 'beta runs before alpha so alpha forks from beta head',
        skippedSources: [],
        units: [
          {
            id: 'beta',
            root: 'src/beta',
            contract: 'Beta module',
            dependsOn: [],
            tasks: [{ id: 'beta-c', description: 'Port c', sources: ['c.ts'], paths: ['src/beta/c.js'], dependsOn: [], estimatedLines: 100 }],
          },
          {
            id: 'alpha',
            root: 'src/alpha',
            contract: 'Alpha module',
            dependsOn: [],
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
            tasks: [{ id: 'app-main', description: 'Port main', sources: ['main.ts'], paths: ['src/app/main.js'], dependsOn: [], estimatedLines: 5 }],
          },
        ],
      };
      const git = new FakeGit('reanchor-run');

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
          if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') {
          accounting.finish(inv, { input: 10, output: 10 });
          return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
                tasks: [{ id: 'beta-c-v2', description: 'Port c v2', sources: ['c.ts'], paths: ['src/beta/c.js'], dependsOn: [] }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
              units: [{ ...alpha, contract: `${alpha.contract} (revised)` }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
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
        if (assignment.job === 'plan') {
          accounting.finish(inv, { input: 5, output: 5 });
          return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
              units: [{ ...alpha, contract: `${alpha.contract} (revised)` }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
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

  it('forwards failed oracle logDir as read-only readableRoots and oracleLogDir to workspace repair agents', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-oracle-logdir-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2 },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('oracle-logdir-run');
      const expectedLogDir = join(root, 'state', 'oracle-logs', 'run-abc');
      let oracleCalls = 0;
      let observedEnv: { readableRoots?: readonly string[]; oracleLogDir?: string } | undefined;
      let observedDetails: Record<string, unknown> | undefined;
      let observedDiagnostics: string | undefined;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'repair') {
          observedEnv = { readableRoots: env.readableRoots, oracleLogDir: env.oracleLogDir };
          observedDetails = assignment.details;
          observedDiagnostics = assignment.diagnostics;
          await writeTargetFile(env.cwd, 'src/main.js', 'export const v = 2;\n');
          return { status: 'pass', summary: 'Repaired oracle failure', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: { scope: string; includeOracle?: boolean }): Promise<CheckResult[]> => {
        if (req.scope === 'workspace' && req.includeOracle) {
          oracleCalls += 1;
          if (oracleCalls === 1) {
            return [
              { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
              {
                name: 'oracle',
                passed: false,
                severity: 'hard',
                exitCode: 1,
                durationMs: 25,
                output: 'FAIL [case-a]',
                logDir: expectedLogDir,
              },
            ];
          }
          return [
            { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' },
            { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 20, output: 'PASS' },
          ];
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
      expect(observedEnv).toEqual({
        readableRoots: [expectedLogDir],
        oracleLogDir: expectedLogDir,
      });
      expect(observedDetails).toEqual({
        oracleLogDir: expectedLogDir,
        oracleLogDirs: [expectedLogDir],
      });
      expect(observedDiagnostics).toContain(`Logs: ${expectedLogDir}`);
      expect(observedDiagnostics).not.toContain('FAIL [case-a]');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('starts and closes host verifyMcp around workspace repair attempts when configured', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-verify-mcp-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2 },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('verify-mcp-run');
      let oracleCalls = 0;
      let mcpStarted = 0;
      let mcpClosed = 0;
      let observedUrl: string | undefined;
      let observedDetails: Record<string, unknown> | undefined;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'repair') {
          observedUrl = env.verifyMcp?.url;
          observedDetails = assignment.details;
          await writeTargetFile(env.cwd, 'src/main.js', 'export const v = 2;\n');
          return { status: 'pass', summary: 'Repaired with verify MCP', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: { scope: string; includeOracle?: boolean }): Promise<CheckResult[]> => {
        if (req.scope === 'workspace' && req.includeOracle) {
          oracleCalls += 1;
          return oracleCalls === 1
            ? [{ name: 'oracle', passed: false, severity: 'hard', exitCode: 1, durationMs: 10, output: 'FAIL' }]
            : [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 10, output: 'PASS' }];
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
        startVerifyMcp: async () => {
          mcpStarted += 1;
          const headers = { Authorization: 'Bearer fake-token' };
          const url = 'http://127.0.0.1:43210/mcp';
          return {
            url,
            headers,
            endpoint: { url, headers },
            close: async () => {
              mcpClosed += 1;
            },
          };
        },
      });

      expect(head.name).toBe('final');
      expect(mcpStarted).toBe(1);
      expect(mcpClosed).toBe(1);
      expect(observedUrl).toBe('http://127.0.0.1:43210/mcp');
      expect(observedDetails).toEqual({ verifyMcp: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('iterates with default oracle mode during repair and runs final oracle gate once fast checks pass', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-final-oracle-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 3 },
        agents: { concurrency: 1 },
        target: {
          path: join(root, 'target'),
          language: 'javascript',
          oracle: {
            command: 'node fast-oracle.mjs',
            finalCommand: 'node release-oracle.mjs',
          },
        },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('final-oracle-run');
      const workspaceModes: Array<string | undefined> = [];
      let defaultRuns = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'repair') {
          await writeTargetFile(env.cwd, 'src/main.js', 'export const v = 2;\n');
          return { status: 'pass', summary: 'Fixed fast oracle failure', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: { scope: string; includeOracle?: boolean; oracleMode?: string }): Promise<CheckResult[]> => {
        if (req.scope === 'workspace' && req.includeOracle) {
          workspaceModes.push(req.oracleMode);
          if (req.oracleMode === 'default') {
            defaultRuns += 1;
            return [{ name: 'oracle', passed: defaultRuns >= 2, severity: 'hard', exitCode: defaultRuns >= 2 ? 0 : 1, durationMs: 5, output: defaultRuns >= 2 ? 'PASS' : 'FAIL' }];
          }
          return [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'FINAL PASS' }];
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
      expect(workspaceModes).toEqual(['default', 'default', 'final']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('re-runs previously failed oracle scenarios fail-fast and reports regressions in repair diagnostics', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-oracle-failfast-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 4 },
        agents: { concurrency: 1 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
        'c.ts': 'export const c = 3;\n',
        'main.ts': 'export const main = 4;\n',
      });
      const plan = makeMultiUnitPlan();
      const git = new FakeGit('oracle-failfast-run');
      const seenFilters: Array<string | undefined> = [];
      const seenSummaries: Array<Record<string, unknown> | undefined> = [];
      const seenDiagnostics: Array<string | undefined> = [];
      let repairRound = 0;
      let workspaceOracleCall = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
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
        if (assignment.job === 'repair') {
          repairRound += 1;
          seenSummaries.push(assignment.details?.oracleSummary as Record<string, unknown> | undefined);
          seenDiagnostics.push(assignment.diagnostics);
          await writeTargetFile(env.cwd, 'src/main.js', `export const v = ${repairRound + 1};\n`);
          return { status: 'pass', summary: `Repair ${repairRound}`, findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: {
        scope: string;
        includeOracle?: boolean;
        failFastOracleFilter?: string;
      }): Promise<CheckResult[]> => {
        if (req.scope === 'workspace' && req.includeOracle) {
          seenFilters.push(req.failFastOracleFilter);
          workspaceOracleCall += 1;
          const logDir = join(root, 'state', 'oracle-logs', `run-${workspaceOracleCall}`);
          if (workspaceOracleCall === 1) {
            return [{
              name: 'oracle',
              passed: false,
              severity: 'hard',
              exitCode: 1,
              durationMs: 10,
              output: 'Exit 1',
              logDir,
              oracleReport: {
                summary: { selected: 2, executed: 2, passed: 1, failed: 1 },
                scenarios: [
                  { id: 'case-a', ok: true },
                  { id: 'case-b', ok: false, message: 'broken' },
                ],
              },
            }];
          }
          if (workspaceOracleCall === 2) {
            return [{
              name: 'oracle',
              passed: false,
              severity: 'hard',
              exitCode: 1,
              durationMs: 10,
              output: 'Exit 1',
              logDir,
              oracleReport: {
                summary: { selected: 2, executed: 2, passed: 1, failed: 1 },
                scenarios: [
                  { id: 'case-a', ok: false, message: 'regressed' },
                  { id: 'case-b', ok: true },
                ],
              },
            }];
          }
          if (workspaceOracleCall === 3) {
            return [{
              name: 'build',
              passed: false,
              severity: 'hard',
              exitCode: 1,
              durationMs: 10,
              output: 'compile error',
            }];
          }
          return [{
            name: 'oracle',
            passed: true,
            severity: 'hard',
            exitCode: 0,
            durationMs: 10,
            output: 'Oracle passed (2/2)',
            oracleReport: {
              summary: { selected: 2, executed: 2, passed: 2, failed: 0 },
              scenarios: [
                { id: 'case-a', ok: true },
                { id: 'case-b', ok: true },
              ],
            },
          }];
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
      expect(seenFilters).toEqual([undefined, 'case-b', 'case-a', undefined]);
      expect(seenSummaries[0]).toMatchObject({ failedIds: ['case-b'], regressions: [] });
      expect(seenSummaries[1]).toMatchObject({ failedIds: ['case-a'], regressions: ['case-a'] });
      expect(seenDiagnostics[1]).toContain('Regressions (previously passing): case-a');
      expect(seenSummaries[2]).toBeUndefined();
      expect(seenDiagnostics[2]).toContain('compile error');
      expect(seenDiagnostics[2]).not.toContain('Regressions');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
