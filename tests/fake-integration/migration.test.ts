import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckResult, Dispatch } from '../../src/contracts.ts';
import { MigrationPausedError } from '../../src/migration/services.ts';
import { addRunGuidance, database, migrate, undo } from '../../src/run.ts';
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
});
