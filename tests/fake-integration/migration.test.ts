import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckResult, Dispatch } from '../../src/contracts.ts';
import { checkDependencyPolicy, language } from '../../src/languages/index.ts';
import { MigrationPausedError } from '../../src/migration/services.ts';
import { addRunGuidance, database, migrate, replan, rewind, undo } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import { FakeGit } from '../shared/fake-git.ts';
import { makeMultiUnitPlan, makeSource, makeSpec } from '../shared/fixtures.ts';

async function writeTargetFile(cwd: string, relPath: string, content: string) {
  const dest = join(cwd, relPath);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, content, 'utf8');
}

describe('end-to-end vNext migration engine', () => {
  it('completes plan -> scaffold -> parallel units -> default unit review -> finalize', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-e2e-'));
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-pause-'));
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-undo-'));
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-task-undo-'));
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
      expect(undone.invalidatedTasks).toEqual(['alpha-b']);
      expect(undone.preservedTasks).toEqual(['alpha-a']);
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-lifecycle-'));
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-task-review-'));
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-conflict-reverify-'));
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-reanchor-'));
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-task-retry-'));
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-manifest-repair-'));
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-fi-concurrent-merge-'));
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
});
