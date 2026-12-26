import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckResult, Dispatch } from '../../src/contracts.ts';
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

      const updatedPlan = await replan(specV2, 'beta', { reason: 'Rename beta task' }, new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(updatedPlan.units.find(u => u.id === 'beta')?.tasks[0].id).toBe('beta-c2');
      expect(queryRun(database(specV2), readFacts)!.units.find(u => u.id === 'alpha')?.status).toBe('done');

      const rewound = await rewind(specV2, 'skeleton', new AbortController().signal, {
        index: async () => source,
        dispatch,
        check,
        git,
      });
      expect(rewound.discardedCheckpoints).toContain('unit:alpha');
      expect(queryRun(database(specV2), readFacts)!.units.find(u => u.id === 'alpha')?.status).toBe('pending');
      expect(await git.getRef(`${git.runPrefix}/units/alpha`)).toBeNull();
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
});
