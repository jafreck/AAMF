import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { blockingFinding, type Plan } from '../../src/contracts.ts';
import { validatePlan } from '../../src/knowledge/index.ts';
import { dispatchAttempt, resolveMergeConflict } from '../../src/migration/dispatch.ts';
import { replanUnit } from '../../src/migration/recovery.ts';
import { planMigration } from '../../src/migration/runner.ts';
import { preflight } from '../../src/preflight.ts';
import { getCheckpoint, loadPlan, updateUnit } from '../../src/state/store.ts';
import {
  commitFiles,
  makeSeededJsPlan,
  openSeededScenario,
  requireLiveEnv,
} from './scenarios.ts';

const baseSkeleton: Record<string, string> = {
  'package.json': '{"name":"live-scenario-out","type":"module"}\n',
  'src/math/math.js': 'export function add() { return 0; }\nexport function clamp() { return 0; }\n',
  'src/format/format.js': 'export function label() { return ""; }\n',
  'src/validator/validator.js': 'export function requireFinite(n) { return n; }\n',
  'src/app/app.js': 'export function summary() { return ""; }\n',
};

describe('tight single-invocation live agent scenarios', () => {
  it('verifies preflight, OS confinement, Lore MCP lookup, and read-only enforcement', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-s1-mcp-'));
    const signal = new AbortController().signal;
    const ctx = await openSeededScenario(root, env, {
      maxCalls: 1,
      plan: makeSeededJsPlan(),
      skeletonFiles: baseSkeleton,
    }, signal);
    try {
      const health = await preflight(ctx.spec, false, signal);
      expect(health.ok).toBe(true);
      expect(health.agent.runtime).toBe(env.runtime);

      const skel = getCheckpoint(ctx.services.writer.db, 'skeleton')!;
      const skelRev = { commit: skel.commit, tree: skel.tree };
      const { output } = await ctx.git.checkout(skelRev, async cwd => {
        const res = await dispatchAttempt(ctx.services, {
          kind: 'review',
          unitId: 'math',
          base: skelRev,
          cwd,
          signal,
          assignment: {
            role: 'reviewer',
            job: 'review',
            workId: 'live:mcp-readonly',
            attempt: 1,
            architecture: 'ESM JS migration',
            unit: { id: 'math', root: 'src/math', contract: 'Exports add(a, b) and clamp(value, min, max)', dependsOn: [] },
            scope: ['src/math'],
            guidance: ['Use the Lore MCP tool lore_lookup to inspect math.ts symbols. Do not modify any files.'],
          },
        });
        const after = await ctx.git.commitWorktree(cwd, skelRev, 'readonly-check');
        expect(after.changed).toEqual([]);
        return res;
      });

      expect(['pass', 'failed']).toContain(output.status);
      expect(ctx.session.stats.physicalCalls).toBe(1);
    } finally {
      await ctx.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('produces a valid initial migration plan with complete source accounting', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-s2-plan-'));
    const signal = new AbortController().signal;
    const ctx = await openSeededScenario(root, env, { maxCalls: 2 }, signal);
    try {
      await planMigration(ctx.services, signal);
      const plan = loadPlan(ctx.services.writer.db);
      expect(plan).not.toBeNull();
      const validated = validatePlan(ctx.spec, ctx.source, plan!);
      expect(validated.units.length).toBeGreaterThanOrEqual(1);
      expect(validated.skippedSources.some(s => s.path === 'app.ts')).toBe(false);
      expect(ctx.session.stats.physicalCalls).toBeLessThanOrEqual(2);
    } finally {
      await ctx.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('implements a single task inside scope and passes real build and test checks', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-s3-task-'));
    const signal = new AbortController().signal;
    const plan = makeSeededJsPlan();
    const ctx = await openSeededScenario(root, env, {
      maxCalls: 1,
      plan,
      skeletonFiles: baseSkeleton,
      buildCommand: 'node --check src/math/math.js',
      testCommand: 'node --test src/math/math.test.js',
    }, signal);
    try {
      const skel = getCheckpoint(ctx.services.writer.db, 'skeleton')!;
      const skelRev = { commit: skel.commit, tree: skel.tree };
      const unit = plan.units[0];
      const task = unit.tasks[0];
      const sourceContext = await ctx.source.context(task.sources);

      const produced = await ctx.git.checkout(skelRev, async cwd => {
        const { output } = await dispatchAttempt(ctx.services, {
          kind: 'task',
          unitId: unit.id,
          taskId: task.id,
          base: skelRev,
          cwd,
          signal,
          assignment: {
            role: 'worker',
            job: 'task',
            workId: `task:${task.id}`,
            attempt: 1,
            architecture: plan.architecture,
            unit: { id: unit.id, root: unit.root, contract: unit.contract, dependsOn: unit.dependsOn },
            task: { id: task.id, description: task.description, sources: task.sources, paths: task.paths, dependsOn: [] },
            scope: task.paths,
            guidance: ctx.spec.guidance,
            sourceContext,
          },
        });
        expect(output.status).toBe('pass');
        return ctx.git.commitWorktree(cwd, skelRev, 'live:task:math-impl', { unitId: unit.id, taskId: task.id, kind: 'task' });
      });

      expect(produced.changed.length).toBeGreaterThan(0);
      expect(produced.changed.every(file => file.startsWith('src/math/'))).toBe(true);

      const checks = await ctx.git.checkout(produced.revision, cwd => ctx.services.check({
        cwd,
        sourceRoot: ctx.source.root,
        signal,
        scope: 'unit',
        unit,
      }));
      expect(checks.every(check => check.passed)).toBe(true);
      expect(ctx.session.stats.physicalCalls).toBe(1);
    } finally {
      await ctx.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('repairs a real failing unit test without weakening the assertion', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-s4-repair-'));
    const signal = new AbortController().signal;
    const plan = makeSeededJsPlan();
    const brokenFiles: Record<string, string> = {
      ...baseSkeleton,
      'src/math/math.js': [
        'export function add(a, b) {',
        '  return a + b + 1;',
        '}',
        'export function clamp(value, min, max) {',
        '  return Math.min(max, Math.max(min, value));',
        '}',
      ].join('\n') + '\n',
      'src/math/math.test.js': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { add, clamp } from './math.js';",
        "test('add sums two numbers', () => {",
        '  assert.equal(add(4, 6), 10);',
        '});',
        "test('clamp bounds value', () => {",
        '  assert.equal(clamp(12, 0, 10), 10);',
        '});',
      ].join('\n') + '\n',
    };
    const ctx = await openSeededScenario(root, env, {
      maxCalls: 1,
      plan,
      skeletonFiles: brokenFiles,
      buildCommand: 'node --check src/math/math.js',
      testCommand: 'node --test src/math/math.test.js',
    }, signal);
    try {
      const skel = getCheckpoint(ctx.services.writer.db, 'skeleton')!;
      const brokenRev = { commit: skel.commit, tree: skel.tree };
      const unit = plan.units[0];

      const beforeChecks = await ctx.git.checkout(brokenRev, cwd => ctx.services.check({
        cwd,
        sourceRoot: ctx.source.root,
        signal,
        scope: 'unit',
        unit,
      }));
      const failingTest = beforeChecks.find(c => c.name === 'test');
      expect(failingTest?.passed).toBe(false);

      const repairedRev = await ctx.git.checkout(brokenRev, async cwd => {
        const { output } = await dispatchAttempt(ctx.services, {
          kind: 'repair',
          unitId: unit.id,
          base: brokenRev,
          cwd,
          signal,
          assignment: {
            role: 'worker',
            job: 'repair',
            workId: 'unit:math:repair:1',
            attempt: 1,
            architecture: plan.architecture,
            unit: { id: unit.id, root: unit.root, contract: unit.contract, dependsOn: [] },
            scope: [unit.root],
            guidance: ctx.spec.guidance,
            sourceContext: await ctx.source.context(['math.ts']),
            diagnostics: `[test (hard, exit ${failingTest?.exitCode})]\n${failingTest?.output ?? ''}`,
          },
        });
        expect(output.status).toBe('pass');
        return (await ctx.git.commitWorktree(cwd, brokenRev, 'live:repair:math', { unitId: unit.id, kind: 'repair' })).revision;
      });

      const afterChecks = await ctx.git.checkout(repairedRev, async cwd => {
        const testFile = await readFile(join(cwd, 'src/math/math.test.js'), 'utf8');
        expect(testFile).toContain('assert.equal(add(4, 6), 10)');
        return ctx.services.check({ cwd, sourceRoot: ctx.source.root, signal, scope: 'unit', unit });
      });
      expect(afterChecks.every(check => check.passed)).toBe(true);
      expect(ctx.session.stats.physicalCalls).toBe(1);
    } finally {
      await ctx.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves a real 3-way Git merge conflict while preserving both branches', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-s5-conflict-'));
    const signal = new AbortController().signal;
    const plan = makeSeededJsPlan();
    const baseFiles: Record<string, string> = {
      ...baseSkeleton,
      'src/registry.js': 'export const registered = [];\n',
      'src/registry.test.js': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { registered } from './registry.js';",
        "test('preserves both math and format entries', () => {",
        "  assert.ok(registered.includes('math'));",
        "  assert.ok(registered.includes('format'));",
        '});',
      ].join('\n') + '\n',
    };
    const ctx = await openSeededScenario(root, env, {
      maxCalls: 1,
      plan,
      skeletonFiles: baseFiles,
      buildCommand: 'node --check src/registry.js',
      testCommand: 'node --test src/registry.test.js',
    }, signal);
    try {
      const skel = getCheckpoint(ctx.services.writer.db, 'skeleton')!;
      const baseRev = { commit: skel.commit, tree: skel.tree };
      const oursRev = await commitFiles(ctx.git, baseRev, {
        'src/registry.js': "export const registered = ['math'];\n",
      }, 'unit(math): register math', { unitId: 'math', kind: 'merge' });
      const theirsRev = await commitFiles(ctx.git, baseRev, {
        'src/registry.js': "export const registered = ['format'];\n",
      }, 'unit(format): register format', { unitId: 'format', kind: 'merge' });

      const merged = await ctx.git.merge(baseRev, oursRev, theirsRev, 'unit(format): merge', { unitId: 'format', kind: 'merge' });
      expect(merged.conflicts).toEqual(['src/registry.js']);

      const resolvedRev = await resolveMergeConflict(ctx.services, {
        base: baseRev,
        ours: oursRev,
        theirs: theirsRev,
        conflictRevision: merged.revision,
        conflicts: merged.conflicts,
        unit: plan.units[1],
        unitId: 'format',
        plan,
        message: 'resolve registry conflict',
        signal,
      });

      const checks = await ctx.git.checkout(resolvedRev, async cwd => {
        const text = await readFile(join(cwd, 'src/registry.js'), 'utf8');
        expect(text).not.toMatch(/^(?:<{7}|={7}|>{7})/m);
        return ctx.services.check({ cwd, sourceRoot: ctx.source.root, signal, scope: 'workspace' });
      });
      expect(checks.every(check => check.passed)).toBe(true);
      expect(ctx.session.stats.physicalCalls).toBe(1);
    } finally {
      await ctx.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('detects a planted semantic parity bug in review without editing files', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-s6-review-'));
    const signal = new AbortController().signal;
    const plan = makeSeededJsPlan();
    const ctx = await openSeededScenario(root, env, {
      maxCalls: 1,
      plan,
      skeletonFiles: baseSkeleton,
    }, signal);
    try {
      const skel = getCheckpoint(ctx.services.writer.db, 'skeleton')!;
      const skelRev = { commit: skel.commit, tree: skel.tree };
      const buggyRev = await commitFiles(ctx.git, skelRev, {
        'src/math/math.js': [
          'export function add(a, b) {',
          '  return a - b;',
          '}',
          'export function clamp(value, min, max) {',
          '  return Math.min(max, Math.max(min, value));',
          '}',
        ].join('\n') + '\n',
      }, 'task(math/math-impl): buggy add', { unitId: 'math', taskId: 'math-impl', kind: 'task' });

      const unit = plan.units[0];
      const diff = await ctx.git.diff(skelRev, buggyRev, [unit.root]);
      const sourceContext = await ctx.source.context(['math.ts']);

      const { output } = await ctx.git.checkout(buggyRev, async cwd => {
        const res = await dispatchAttempt(ctx.services, {
          kind: 'review',
          unitId: unit.id,
          base: buggyRev,
          cwd,
          signal,
          assignment: {
            role: 'reviewer',
            job: 'review',
            workId: 'unit:math:review:1',
            attempt: 1,
            architecture: plan.architecture,
            unit: { id: unit.id, root: unit.root, contract: unit.contract, dependsOn: [] },
            scope: [unit.root],
            guidance: ctx.spec.guidance,
            sourceContext,
            targetDiff: diff,
          },
        });
        const after = await ctx.git.commitWorktree(cwd, buggyRev, 'review-unchanged');
        expect(after.changed).toEqual([]);
        return res;
      });

      const blocking = output.findings.filter(blockingFinding);
      expect(output.status === 'failed' || blocking.length > 0).toBe(true);
      expect(ctx.session.stats.physicalCalls).toBe(1);
    } finally {
      await ctx.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('replans an unfinished unit while preserving completed units byte-for-byte', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-s7-replan-'));
    const signal = new AbortController().signal;
    const initialPlan: Plan = makeSeededJsPlan();
    const ctx = await openSeededScenario(root, env, {
      maxCalls: 2,
      plan: initialPlan,
      skeletonFiles: baseSkeleton,
    }, signal);
    try {
      const skel = getCheckpoint(ctx.services.writer.db, 'skeleton')!;
      updateUnit(ctx.services.writer, 'math', {
        status: 'done',
        baseCommit: skel.commit,
        branch: { commit: skel.commit, tree: skel.tree },
        mergedCommit: skel.commit,
      });
      updateUnit(ctx.services.writer, 'format', { status: 'paused' });

      const nextPlan = await replanUnit(
        ctx.services,
        'format',
        'Split format implementation and tests into two sequential tasks inside src/format.',
        signal,
      );

      expect(nextPlan.units.find(u => u.id === 'math')).toEqual(initialPlan.units.find(u => u.id === 'math'));
      const updatedFormat = nextPlan.units.find(u => u.id === 'format');
      expect(updatedFormat).toBeDefined();
      expect(updatedFormat!.root).toBe('src/format');
      expect(ctx.session.stats.physicalCalls).toBeLessThanOrEqual(2);
    } finally {
      await ctx.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reads >64 KiB diagnostics spilled to $AAMF_INPUT_PATH inside confinement and repairs the bug', async () => {
    const env = requireLiveEnv();
    const root = await mkdtemp(join(tmpdir(), 'aamf-live-s8-attachment-'));
    const signal = new AbortController().signal;
    const plan = makeSeededJsPlan();
    const brokenFiles: Record<string, string> = {
      ...baseSkeleton,
      'src/format/format.js': 'export function label(name, value) {\n  return `${name}:${value}`;\n}\n',
      'src/format/format.test.js': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { label } from './format.js';",
        "test('label formats key=value', () => {",
        "  assert.equal(label('sum', 10), 'sum=10');",
        '});',
      ].join('\n') + '\n',
    };
    const ctx = await openSeededScenario(root, env, {
      maxCalls: 1,
      plan,
      skeletonFiles: brokenFiles,
      buildCommand: 'node --check src/format/format.js',
      testCommand: 'node --test src/format/format.test.js',
    }, signal);
    try {
      const skel = getCheckpoint(ctx.services.writer.db, 'skeleton')!;
      const brokenRev = { commit: skel.commit, tree: skel.tree };
      const unit = plan.units[1];
      const oversizedDiagnostics = [
        'verbose log line '.repeat(4500),
        'AssertionError: Expected label("sum", 10) to equal "sum=10" but got "sum:10" in src/format/format.js',
      ].join('\n');

      const repairedRev = await ctx.git.checkout(brokenRev, async cwd => {
        const { output } = await dispatchAttempt(ctx.services, {
          kind: 'repair',
          unitId: unit.id,
          base: brokenRev,
          cwd,
          signal,
          assignment: {
            role: 'worker',
            job: 'repair',
            workId: 'unit:format:repair:attachment',
            attempt: 1,
            architecture: plan.architecture,
            unit: { id: unit.id, root: unit.root, contract: unit.contract, dependsOn: [] },
            scope: [unit.root],
            guidance: [...ctx.spec.guidance, 'Read the full diagnostics file referenced in $AAMF_INPUT_PATH to find the assertion error at the end.'],
            sourceContext: await ctx.source.context(['format.ts']),
            diagnostics: oversizedDiagnostics,
          },
        });
        expect(output.status).toBe('pass');
        return (await ctx.git.commitWorktree(cwd, brokenRev, 'live:repair:attachment', { unitId: unit.id, kind: 'repair' })).revision;
      });

      const afterChecks = await ctx.git.checkout(repairedRev, cwd => ctx.services.check({
        cwd,
        sourceRoot: ctx.source.root,
        signal,
        scope: 'unit',
        unit,
      }));
      expect(afterChecks.every(check => check.passed)).toBe(true);
      expect(ctx.session.stats.physicalCalls).toBe(1);
    } finally {
      await ctx.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
