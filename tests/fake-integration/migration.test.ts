import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckResult, CommunityResolution, Dispatch, Source } from '../../src/contracts.ts';
import { validatePlan } from '../../src/knowledge/index.ts';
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

  it('forwards failed oracle logDir to workspace repair agents while keeping concise diagnostics', async () => {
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
      let observedOracleLogDir: string | undefined;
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
          observedOracleLogDir = env.oracleLogDir;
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
      expect(observedOracleLogDir).toBe(expectedLogDir);
      expect(observedDetails).toEqual({
        oracleLogDir: expectedLogDir,
        oracleLogDirs: [expectedLogDir],
      });
      expect(observedDiagnostics).toContain(`Logs: ${expectedLogDir}`);
      expect(observedDiagnostics).toContain('FAIL [case-a]');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('starts and closes host verifyMcp around workspace repair attempts with unified log-access contract', async () => {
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
      const expectedLogDir = join(root, 'state', 'oracle-logs', 'run-mcp');
      let oracleCalls = 0;
      let mcpStarted = 0;
      let mcpClosed = 0;
      let observedUrl: string | undefined;
      let observedOracleLogDir: string | undefined;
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
          observedOracleLogDir = env.oracleLogDir;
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
            ? [{ name: 'oracle', passed: false, severity: 'hard', exitCode: 1, durationMs: 10, output: 'FAIL', logDir: expectedLogDir }]
            : [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 10, output: 'PASS' }];
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      const head = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
        startVerifyMcp: async opts => {
          mcpStarted += 1;
          expect(opts.oracleLogDirs).toEqual([expectedLogDir]);
          return {
            url: 'http://127.0.0.1:43210/mcp',
            headers: { Authorization: 'Bearer fake-token' },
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
      expect(observedOracleLogDir).toBeUndefined();
      expect(observedDetails).toEqual({
        verifyMcp: true,
        oracleLogDirs: [expectedLogDir],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('persists finalize repair commits to head so resume continues from the repaired revision', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-finalize-persist-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2, onExhausted: 'pause' },
      });
      const source = makeSource(root, { 'main.ts': 'export const v = 3;\n' });
      const plan = {
        architecture: 'Single unit finalize resume test',
        skippedSources: [],
        units: [{
          id: 'core',
          root: 'src',
          contract: 'Export v = 3',
          dependsOn: [],
          tasks: [{
            id: 'core-main',
            description: 'Implement main',
            sources: ['main.ts'],
            paths: ['src/main.js'],
            dependsOn: [],
          }],
        }],
      };
      const git = new FakeGit('finalize-persist');
      let repairCalls = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') return { status: 'pass', summary: 'Planned', findings: [], plan };
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          await writeTargetFile(env.cwd, 'src/main.js', 'export const v = 1;\n');
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        if (assignment.job === 'repair') {
          repairCalls += 1;
          const currentContent = await readFile(join(env.cwd, 'src/main.js'), 'utf8');
          if (repairCalls === 1) {
            expect(currentContent).toContain('v = 1');
            await writeTargetFile(env.cwd, 'src/main.js', 'export const v = 2;\n');
            return { status: 'pass', summary: 'First finalize repair', findings: [] };
          }
          if (repairCalls === 2) {
            throw new Error('simulated crash on second finalize repair');
          }
          expect(currentContent).toContain('v = 2');
          await writeTargetFile(env.cwd, 'src/main.js', 'export const v = 3;\n');
          return { status: 'pass', summary: 'Second finalize repair after resume', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (req: { cwd: string; scope: string; includeOracle?: boolean }): Promise<CheckResult[]> => {
        if (req.scope === 'workspace' && req.includeOracle) {
          const content = await readFile(join(req.cwd, 'src/main.js'), 'utf8');
          return content.includes('v = 3')
            ? [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'PASS' }]
            : [{ name: 'oracle', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: `Expected v=3, got ${content.trim()}` }];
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
      ).rejects.toThrow(/simulated crash on second finalize repair/);

      const afterCrash = queryRun(database(spec), readFacts)!;
      expect(git.readFiles(afterCrash.run.headCommit!)['src/main.js']).toContain('v = 2');

      const finalCp = await migrate(spec, 'resume', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(finalCp.name).toBe('final');
      expect(git.readFiles(finalCp.commit)['src/main.js']).toContain('v = 3');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('splits a mega-file via Lore symbol communities, runs scoped JIT plan-unit with single-validation and skip-ref protection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-jit-split-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2, onExhausted: 'pause' },
      });
      const commOrder = 'c-111111111111';
      const commAuth = 'c-222222222222';
      const commHelper = 'c-333333333333';
      const godText = Array.from({ length: 20 }, (_, i) => `export const g${i + 1} = ${i + 1};`).join('\n') + '\n';
      const communities = new Map<string, CommunityResolution>([
        [commOrder, {
          id: commOrder,
          parentId: null,
          label: 'god.ts:order',
          kind: 'symbol_slice',
          level: 0,
          fileCount: 1,
          symbolCount: 1,
          totalLines: 10,
          hubSymbols: ['order'],
          sampleFiles: ['src/god.ts'],
          canDrillDown: false,
          wholeFiles: [],
          partialFiles: [{ filePath: 'src/god.ts', totalLines: 20, ownedLines: 10, ranges: [{ start: 1, end: 10 }] }],
          symbols: [{ id: 'sym-order', filePath: 'src/god.ts', name: 'order', kind: 'function', signature: null, startLine: 1, endLine: 10 }],
          truncatedSymbols: false,
        }],
        [commAuth, {
          id: commAuth,
          parentId: null,
          label: 'god.ts:auth',
          kind: 'symbol_slice',
          level: 0,
          fileCount: 1,
          symbolCount: 1,
          totalLines: 10,
          hubSymbols: ['auth'],
          sampleFiles: ['src/god.ts'],
          canDrillDown: false,
          wholeFiles: [],
          partialFiles: [{ filePath: 'src/god.ts', totalLines: 20, ownedLines: 10, ranges: [{ start: 11, end: 20 }] }],
          symbols: [{ id: 'sym-auth', filePath: 'src/god.ts', name: 'auth', kind: 'function', signature: null, startLine: 11, endLine: 20 }],
          truncatedSymbols: false,
        }],
        [commHelper, {
          id: commHelper,
          parentId: null,
          label: 'helper.ts',
          kind: 'file',
          level: 0,
          fileCount: 1,
          symbolCount: 1,
          totalLines: 1,
          hubSymbols: ['helper'],
          sampleFiles: ['src/helper.ts'],
          canDrillDown: false,
          wholeFiles: ['src/helper.ts'],
          partialFiles: [],
          symbols: [{ id: 'sym-helper', filePath: 'src/helper.ts', name: 'helper', kind: 'function', signature: null, startLine: 1, endLine: 1 }],
          truncatedSymbols: false,
        }],
      ]);
      const source = makeSource(
        root,
        {
          'src/god.ts': godText,
          'src/helper.ts': 'export const helper = 1;\n',
        },
        {
          communities,
          fileGraph: [{ sourceFile: 'src/god.ts', targetFile: 'src/helper.ts', weight: 1, kinds: { call: 1 } }],
          symbolEdges: [
            {
              fromFile: 'src/god.ts',
              fromSymbolId: 'sym-auth',
              fromLine: 15,
              toFile: 'src/god.ts',
              toSymbolId: 'sym-order',
              toStartLine: 1,
              toEndLine: 10,
              kind: 'call',
              name: 'order',
            },
            {
              fromFile: 'src/god.ts',
              fromSymbolId: 'sym-order',
              fromLine: 5,
              toFile: 'src/helper.ts',
              toSymbolId: 'sym-helper',
              toStartLine: 1,
              toEndLine: 1,
              kind: 'call',
              name: 'helper',
            },
          ],
        },
      );
      const git = new FakeGit('jit-split-run');
      let planValidateCalls = 0;
      let helperSkipRejected = false;
      const planUnitOrder: string[] = [];
      let authUnitGraphSeen = '';

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          const result = {
            status: 'pass' as const,
            summary: 'JIT community plan',
            findings: [],
            plan: {
              architecture: 'Split mega-file with JIT task planning',
              skippedSources: [],
              units: [
                { id: 'helper', root: 'out/helper', contract: 'Helper', dependsOn: [], clusters: [commHelper], tasks: [] },
                { id: 'order', root: 'out/order', contract: 'Order', dependsOn: [], clusters: [commOrder], tasks: [] },
                { id: 'auth', root: 'out/auth', contract: 'Auth', dependsOn: [], clusters: [commAuth], tasks: [] },
              ],
            },
          };
          await env.validateResponse?.(result);
          return result;
        }
        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          planUnitOrder.push(unitId);
          if (unitId === 'helper' && !helperSkipRejected) {
            helperSkipRejected = true;
            const badSkip = {
              status: 'pass' as const,
              summary: 'Try skipping referenced helper',
              findings: [],
              tasks: [{ id: 'helper-noop', description: 'Skip', sources: ['src/helper.ts'], paths: ['out/helper/h.js'], dependsOn: [] }],
              skippedSources: [{ path: 'src/helper.ts', reason: 'Attempt to skip referenced file' }],
            };
            await env.validateResponse?.(badSkip);
            return badSkip;
          }
          if (unitId === 'helper') {
            const ok = {
              status: 'pass' as const,
              summary: 'Planned helper',
              findings: [],
              tasks: [{ id: 'helper-t1', description: 'Port helper', sources: ['src/helper.ts'], paths: ['out/helper/h.js'], dependsOn: [] }],
              skippedSources: [],
            };
            await env.validateResponse?.(ok);
            return ok;
          }
          if (unitId === 'order') {
            const ok = {
              status: 'pass' as const,
              summary: 'Planned order slice',
              findings: [],
              tasks: [{
                id: 'order-t1',
                description: 'Port order slice',
                sources: ['src/god.ts'],
                paths: ['out/order/order.js'],
                dependsOn: [],
                ranges: [{ path: 'src/god.ts', start: 1, end: 10 }],
              }],
              skippedSources: [],
            };
            await env.validateResponse?.(ok);
            return ok;
          }
          authUnitGraphSeen = assignment.sourceContext ?? '';
          const ok = {
            status: 'pass' as const,
            summary: 'Planned auth slice',
            findings: [],
            tasks: [{
              id: 'auth-t1',
              description: 'Port auth slice',
              sources: ['src/god.ts'],
              paths: ['out/auth/auth.js'],
              dependsOn: [],
              ranges: [{ path: 'src/god.ts', start: 11, end: 20 }],
            }],
            skippedSources: [],
          };
          await env.validateResponse?.(ok);
          return ok;
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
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

      const cp = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
        validatePlan: (s, src, p, opts) => {
          planValidateCalls++;
          return validatePlan(s, src, p, opts);
        },
      });
      expect(cp.name).toBe('final');
      expect(planValidateCalls).toBe(1);
      expect(planUnitOrder).toEqual(['helper', 'helper', 'order', 'auth']);
      const parsedAuthGraph: unknown = JSON.parse(authUnitGraphSeen);
      expect(parsedAuthGraph).toMatchObject({
        files: [{ file: 'src/god.ts', lines: 20, ranges: [{ start: 11, end: 20 }] }],
      });

      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.units.find(u => u.id === 'order')?.dependsOn).toEqual(['helper']);
      expect(facts.units.find(u => u.id === 'auth')?.dependsOn).toEqual(['order']);
      expect(facts.attempts.filter(a => a.kind === 'plan-unit').length).toBeGreaterThanOrEqual(4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('replanUnit preserves done units with Lore edges to replanned units and passes scoped replan context', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-replan-locked-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
      });
      const source = makeSource(
        root,
        { 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' },
        { fileGraph: [{ sourceFile: 'a.ts', targetFile: 'b.ts', weight: 2, kinds: { call: 2 } }] },
      );
      const git = new FakeGit('replan-locked-run');
      let replanSeen: { sourceContext?: string; details?: Record<string, unknown> } = {};
      let replanValidateCalls = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          const result = {
            status: 'pass' as const,
            summary: 'Initial plan with inverted order so alpha completes before beta',
            findings: [],
            plan: {
              architecture: 'Alpha first, then beta',
              skippedSources: [],
              units: [
                {
                  id: 'alpha',
                  root: 'out/alpha',
                  contract: 'Alpha',
                  dependsOn: [],
                  tasks: [{ id: 'alpha-t1', description: 'Alpha', sources: ['a.ts'], paths: ['out/alpha/a.js'], dependsOn: [] }],
                },
                {
                  id: 'beta',
                  root: 'out/beta',
                  contract: 'Beta',
                  dependsOn: ['alpha'],
                  tasks: [{ id: 'beta-t1', description: 'Beta', sources: ['b.ts'], paths: ['out/beta/b.js'], dependsOn: [] }],
                },
              ],
            },
          };
          await env.validateResponse?.(result);
          return result;
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        if (assignment.job === 'replan') {
          replanSeen = { sourceContext: assignment.sourceContext, details: assignment.details };
          const result = {
            status: 'pass' as const,
            summary: 'Replanned beta without touching done alpha',
            findings: [],
            planPatch: {
              units: [{
                id: 'beta',
                root: 'out/beta',
                contract: 'Beta v2',
                dependsOn: ['alpha'],
                tasks: [{ id: 'beta-t2', description: 'Beta v2', sources: ['b.ts'], paths: ['out/beta/b2.js'], dependsOn: [] }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
            },
          };
          await env.validateResponse?.(result);
          return result;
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

      const updatedPlan = await replan(spec, 'beta', { reason: 'Refine beta' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
        validatePlan: (s, src, p, opts) => {
          replanValidateCalls++;
          return validatePlan(s, src, p, opts);
        },
      });
      expect(replanValidateCalls).toBe(1);
      expect(updatedPlan.units.find(u => u.id === 'alpha')?.dependsOn).toEqual([]);
      expect(updatedPlan.units.find(u => u.id === 'beta')?.tasks[0]?.id).toBe('beta-t2');
      expect('unitSummaries' in (replanSeen.details ?? {})).toBe(true);
      expect('currentPlan' in (replanSeen.details ?? {})).toBe(false);
      const parsedCtx: unknown = JSON.parse(replanSeen.sourceContext ?? '{}');
      expect(parsedCtx).toMatchObject({ files: [{ file: 'b.ts' }] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('pauses cleanly without aborting running sibling units when plan-unit exhausts retries under onExhausted pause', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-plan-unit-pause-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
      });
      const git = new FakeGit('plan-unit-pause-run');

      let releaseBeta!: () => void;
      const betaGate = new Promise<void>(resolve => { releaseBeta = resolve; });
      let betaStarted!: () => void;
      const betaStartedPromise = new Promise<void>(resolve => { betaStarted = resolve; });
      let alphaPlanAttempts = 0;
      let betaSawAbort = false;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          const result = {
            status: 'pass' as const,
            summary: 'Two independent JIT/inline sibling units',
            findings: [],
            plan: {
              architecture: 'Concurrent alpha (JIT) and beta (inline)',
              skippedSources: [],
              units: [
                { id: 'alpha', root: 'out/alpha', contract: 'Alpha JIT', dependsOn: [], sources: ['a.ts'], tasks: [] },
                {
                  id: 'beta',
                  root: 'out/beta',
                  contract: 'Beta inline',
                  dependsOn: [],
                  tasks: [{ id: 'beta-t1', description: 'Beta', sources: ['b.ts'], paths: ['out/beta/b.js'], dependsOn: [] }],
                },
              ],
            },
          };
          await env.validateResponse?.(result);
          return result;
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'plan-unit' && assignment.unit?.id === 'alpha') {
          await betaStartedPromise;
          alphaPlanAttempts++;
          if (alphaPlanAttempts >= 2) releaseBeta();
          return { status: 'failed', summary: 'Unable to plan alpha tasks', findings: [] };
        }
        if (assignment.job === 'task' && assignment.task?.id === 'beta-t1') {
          betaStarted();
          env.signal.addEventListener('abort', () => { betaSawAbort = true; }, { once: true });
          await betaGate;
          if (env.signal.aborted) betaSawAbort = true;
          await writeTargetFile(env.cwd, 'out/beta/b.js', 'export const b = 2;\n');
          return { status: 'pass', summary: 'Beta done', findings: [] };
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

      expect(alphaPlanAttempts).toBe(2);
      expect(betaSawAbort).toBe(false);
      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.run.status).toBe('paused');
      expect(facts.units.find(u => u.id === 'alpha')?.status).toBe('paused');
      expect(facts.units.find(u => u.id === 'beta')?.status).toBe('done');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retries concurrent plan-unit on TaskIdCollisionError with refreshed reservedTaskIds', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-plan-unit-collision-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 2, onExhausted: 'pause' },
        agents: { concurrency: 2 },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\n',
        'b.ts': 'export const b = 2;\n',
      });
      const git = new FakeGit('plan-unit-collision-run');

      let arrived = 0;
      let releaseBoth!: () => void;
      const bothValidated = new Promise<void>(resolve => { releaseBoth = resolve; });
      const attemptsByUnit = new Map<string, number>();
      const reservedOnRetry = new Map<string, string[]>();

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          const result = {
            status: 'pass' as const,
            summary: 'Two concurrent JIT sibling units',
            findings: [],
            plan: {
              architecture: 'Concurrent JIT alpha and beta',
              skippedSources: [],
              units: [
                { id: 'alpha', root: 'out/alpha', contract: 'Alpha', dependsOn: [], sources: ['a.ts'], tasks: [] },
                { id: 'beta', root: 'out/beta', contract: 'Beta', dependsOn: [], sources: ['b.ts'], tasks: [] },
              ],
            },
          };
          await env.validateResponse?.(result);
          return result;
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'plan-unit') {
          const unitId = assignment.unit!.id;
          const count = (attemptsByUnit.get(unitId) ?? 0) + 1;
          attemptsByUnit.set(unitId, count);
          const srcFile = unitId === 'alpha' ? 'a.ts' : 'b.ts';
          const outFile = `out/${unitId}/${unitId}.js`;
          if (count === 1) {
            const colliding = {
              status: 'pass' as const,
              summary: 'Pick colliding task ID',
              findings: [],
              tasks: [{ id: 'shared-task', description: `Port ${unitId}`, sources: [srcFile], paths: [outFile], dependsOn: [] }],
              skippedSources: [],
            };
            await env.validateResponse?.(colliding);
            arrived++;
            if (arrived === 2) releaseBoth();
            await bothValidated;
            return colliding;
          }
          const rawReserved = assignment.details?.reservedTaskIds;
          reservedOnRetry.set(
            unitId,
            Array.isArray(rawReserved) ? rawReserved.filter((item): item is string => typeof item === 'string') : [],
          );
          const unique = {
            status: 'pass' as const,
            summary: 'Pick unique task ID after collision',
            findings: [],
            tasks: [{ id: `${unitId}-unique`, description: `Port ${unitId}`, sources: [srcFile], paths: [outFile], dependsOn: [] }],
            skippedSources: [],
          };
          await env.validateResponse?.(unique);
          return unique;
        }
        if (assignment.job === 'task') {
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

      const cp = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(cp.name).toBe('final');
      expect((attemptsByUnit.get('alpha') ?? 0) + (attemptsByUnit.get('beta') ?? 0)).toBe(3);
      expect(reservedOnRetry.size).toBe(1);
      const [, reserved] = [...reservedOnRetry.entries()][0]!;
      expect(reserved).toContain('shared-task');

      const facts = queryRun(database(spec), readFacts)!;
      expect(facts.tasks.map(t => t.id)).toContain('shared-task');
      expect(facts.tasks.length).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('replanUnit succeeds after a completed JIT unit skipped files and alongside a completed 0-line unit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-jit-skip-replan-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'none' },
        budgets: { maxRepairAttempts: 1, onExhausted: 'pause' },
      });
      const source = makeSource(root, {
        'a.ts': 'export const a = 1;\nexport const a2 = 2;\n',
        'dead.ts': 'export const dead = 0;\nexport const dead2 = 0;\n',
        'empty.ts': '',
        'b.ts': 'export const b = 2;\n',
      });
      const git = new FakeGit('jit-skip-replan-run');

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          const result = {
            status: 'pass' as const,
            summary: 'JIT alpha with dead file, 0-line empty unit, and beta',
            findings: [],
            plan: {
              architecture: 'Alpha + empty + beta',
              skippedSources: [],
              units: [
                { id: 'alpha', root: 'out/alpha', contract: 'Alpha', dependsOn: [], sources: ['a.ts', 'dead.ts'], tasks: [] },
                {
                  id: 'empty-u',
                  root: 'out/empty',
                  contract: 'Empty',
                  dependsOn: [],
                  tasks: [{ id: 'empty-t1', description: 'Empty', sources: ['empty.ts'], paths: ['out/empty/e.js'], dependsOn: [] }],
                },
                {
                  id: 'beta',
                  root: 'out/beta',
                  contract: 'Beta',
                  dependsOn: ['alpha', 'empty-u'],
                  tasks: [{ id: 'beta-t1', description: 'Beta', sources: ['b.ts'], paths: ['out/beta/b.js'], dependsOn: [] }],
                },
              ],
            },
          };
          await env.validateResponse?.(result);
          return result;
        }
        if (assignment.job === 'plan-unit' && assignment.unit?.id === 'alpha') {
          const result = {
            status: 'pass' as const,
            summary: 'Skip dead.ts and port a.ts',
            findings: [],
            tasks: [{ id: 'alpha-t1', description: 'Port a', sources: ['a.ts'], paths: ['out/alpha/a.js'], dependsOn: [] }],
            skippedSources: [{ path: 'dead.ts', reason: 'Unreferenced dead file' }],
          };
          await env.validateResponse?.(result);
          return result;
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        if (assignment.job === 'replan') {
          const result = {
            status: 'pass' as const,
            summary: 'Replan beta cleanly after alpha JIT skip and empty-u completion',
            findings: [],
            planPatch: {
              units: [{
                id: 'beta',
                root: 'out/beta',
                contract: 'Beta v2',
                dependsOn: ['alpha', 'empty-u'],
                tasks: [{ id: 'beta-t2', description: 'Beta v2', sources: ['b.ts'], paths: ['out/beta/b2.js'], dependsOn: [] }],
              }],
              removeUnits: [],
              skippedSources: [],
              removeSkippedSources: [],
            },
          };
          await env.validateResponse?.(result);
          return result;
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
      await migrate(spec, 'resume', 'unit:empty-u', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });

      const updated = await replan(spec, 'beta', { reason: 'Adjust beta after JIT skip' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(updated.units.find(u => u.id === 'alpha')?.sourceLines).toBe(2);
      expect(updated.units.find(u => u.id === 'empty-u')?.sourceLines).toBe(0);
      expect(updated.units.find(u => u.id === 'beta')?.tasks[0]?.id).toBe('beta-t2');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scopes unit repair, review, and mixed whole+split tasks to owned ranges, excludes unit-skipped files, and avoids raw context on oversized units', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-fi-verify-scaling-'));
    try {
      const spec = makeSpec(root, {
        checks: { review: 'unit' },
        budgets: { maxRepairAttempts: 2, maxReviewRounds: 1, onExhausted: 'pause' },
      });
      const godLines = Array.from({ length: 20 }, (_, i) => `export const g${i + 1} = ${i + 1};`).join('\n') + '\n';
      const bigLines = `${'export const big = 1;\n'.repeat(4_100)}`;
      const baseSource = makeSource(root, {
        'src/god.ts': godLines,
        'src/helper.ts': 'export const helper = 42;\n',
        'src/dead.ts': 'export const dead = 0;\n',
        'src/big.ts': bigLines,
      });
      const contextCalls: Array<{ files: readonly string[]; ranges?: readonly unknown[] }> = [];
      const source: Source = {
        ...baseSource,
        async context(files, ranges) {
          contextCalls.push({ files, ranges });
          return baseSource.context(files, ranges);
        },
      };
      const git = new FakeGit('verify-scaling-run');

      let mixedTaskContext = '';
      let sliceRepairContext = '';
      let sliceReviewContext = '';
      let bigReviewContext = '';
      let sliceCheckCalls = 0;

      const dispatch: Dispatch = async (assignment, env) => {
        if (assignment.job === 'plan') {
          const result = {
            status: 'pass' as const,
            summary: 'Plan mixed whole+split unit (JIT with dead file) + large unit',
            findings: [],
            plan: {
              architecture: 'Split slice + helper + big unit',
              skippedSources: [],
              units: [
                {
                  id: 'slice-a',
                  root: 'out/slice-a',
                  contract: 'Slice A + whole helper + optional dead file',
                  dependsOn: [],
                  sources: ['src/god.ts', 'src/helper.ts', 'src/dead.ts'],
                  ranges: [{ path: 'src/god.ts', start: 1, end: 10 }],
                  tasks: [],
                },
                {
                  id: 'slice-b',
                  root: 'out/slice-b',
                  contract: 'Slice B',
                  dependsOn: [],
                  sources: ['src/god.ts'],
                  ranges: [{ path: 'src/god.ts', start: 11, end: 20 }],
                  tasks: [{
                    id: 'slice-b-t1',
                    description: 'Port slice B',
                    sources: ['src/god.ts'],
                    paths: ['out/slice-b/b.js'],
                    dependsOn: [],
                    ranges: [{ path: 'src/god.ts', start: 11, end: 20 }],
                  }],
                },
                {
                  id: 'big-u',
                  root: 'out/big',
                  contract: 'Big unit',
                  dependsOn: [],
                  sources: ['src/big.ts'],
                  tasks: [{
                    id: 'big-t1',
                    description: 'Port big',
                    sources: ['src/big.ts'],
                    paths: ['out/big/big.js'],
                    dependsOn: [],
                  }],
                },
              ],
            },
          };
          await env.validateResponse?.(result);
          return result;
        }
        if (assignment.job === 'plan-unit' && assignment.unit?.id === 'slice-a') {
          const result = {
            status: 'pass' as const,
            summary: 'Skip dead file and port whole helper + split slice A in one task',
            findings: [],
            tasks: [{
              id: 'slice-a-t1',
              description: 'Port slice A and helper',
              sources: ['src/god.ts', 'src/helper.ts'],
              paths: ['out/slice-a/a.js'],
              dependsOn: [],
              ranges: [{ path: 'src/god.ts', start: 1, end: 10 }],
            }],
            skippedSources: [{ path: 'src/dead.ts', reason: 'Unused legacy file' }],
          };
          await env.validateResponse?.(result);
          return result;
        }
        if (assignment.job === 'scaffold') {
          await writeTargetFile(env.cwd, 'package.json', '{"type":"module"}\n');
          return { status: 'pass', summary: 'Scaffolded', findings: [] };
        }
        if (assignment.job === 'task') {
          if (assignment.task?.id === 'slice-a-t1') mixedTaskContext = assignment.sourceContext ?? '';
          for (const file of assignment.scope) {
            await writeTargetFile(env.cwd, file, `export const id = "${assignment.task!.id}";\n`);
          }
          return { status: 'pass', summary: 'Implemented', findings: [] };
        }
        if (assignment.job === 'repair' && assignment.unit?.id === 'slice-a') {
          sliceRepairContext = assignment.sourceContext ?? '';
          await writeTargetFile(env.cwd, 'out/slice-a/a.js', 'export const repaired = true;\n');
          return { status: 'pass', summary: 'Repaired slice A', findings: [] };
        }
        if (assignment.job === 'review') {
          if (assignment.unit?.id === 'slice-a') sliceReviewContext = assignment.sourceContext ?? '';
          if (assignment.unit?.id === 'big-u') bigReviewContext = assignment.sourceContext ?? '';
          return { status: 'pass', summary: 'Reviewed OK', findings: [] };
        }
        return { status: 'pass', summary: 'OK', findings: [] };
      };

      const check = async (params: { scope: string; unit?: { id: string } }): Promise<CheckResult[]> => {
        if (params.scope === 'unit' && params.unit?.id === 'slice-a') {
          sliceCheckCalls++;
          if (sliceCheckCalls === 1) {
            return [{ name: 'build', passed: false, severity: 'hard', exitCode: 1, durationMs: 5, output: 'Fix slice-a' }];
          }
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 5, output: 'OK' }];
      };

      const cp = await migrate(spec, 'run', 'final', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(cp.name).toBe('final');

      const expectedMixedContext = [
        expect.objectContaining({
          file: 'src/god.ts',
          ranges: [{ path: 'src/god.ts', start: 1, end: 10 }],
          text: expect.stringContaining('g1 = 1'),
        }),
        expect.objectContaining({
          file: 'src/helper.ts',
          ranges: [{ path: 'src/helper.ts', start: 1, end: 1 }],
          text: 'export const helper = 42;\n',
        }),
      ];
      expect(JSON.parse(mixedTaskContext)).toEqual(expectedMixedContext);
      expect(mixedTaskContext).not.toContain('g11 = 11');
      expect(JSON.parse(sliceRepairContext)).toEqual(expectedMixedContext);
      expect(sliceRepairContext).not.toContain('g11 = 11');
      expect(sliceRepairContext).not.toContain('src/dead.ts');
      expect(JSON.parse(sliceReviewContext)).toEqual(expectedMixedContext);
      expect(sliceReviewContext).not.toContain('g11 = 11');

      expect(JSON.parse(bigReviewContext)).toMatchObject({
        files: [{ file: 'src/big.ts', lines: 4_100 }],
      });
      const bigRawContextCalls = contextCalls.filter(call => call.files.includes('src/big.ts'));
      expect(bigRawContextCalls).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
