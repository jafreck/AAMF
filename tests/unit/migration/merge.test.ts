import { Scheduler } from '@cadre-dev/framework/graph';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { jobInstruction } from '../../../src/agents/roles.ts';
import type { AgentResult, CheckResult, Plan, Revision, Unit } from '../../../src/contracts.ts';
import { hasConflictMarkers } from '../../../src/migration/dispatch.ts';
import { CommitQueue, FileLockManager } from '../../../src/migration/locks.ts';
import { listScopedTargetFiles } from '../../../src/migration/planning.ts';
import { replanUnit } from '../../../src/migration/recovery.ts';
import { mergeUnitToHead } from '../../../src/migration/runner.ts';
import { MigrationPausedError, type Services } from '../../../src/migration/services.ts';
import { readFacts } from '../../../src/state/read-model.ts';
import { claim, open } from '../../../src/state/schema.ts';
import { savePlan, setRunHead } from '../../../src/state/store.ts';
import { FakeGit } from '../../shared/fake-git.ts';
import { makeSource, makeSpec } from '../../shared/fixtures.ts';

async function commitFile(
  git: FakeGit,
  parent: Revision,
  relPath: string,
  content: string,
  message: string,
): Promise<Revision> {
  return git.checkout(parent, async cwd => {
    const dest = join(cwd, relPath);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, 'utf8');
    return (await git.commitWorktree(cwd, parent, message)).revision;
  });
}

describe('hasConflictMarkers', () => {
  it('allows standalone markdown setext headings when no conflict boundaries exist', () => {
    expect(hasConflictMarkers('Title\n=======\n\nBody text\n')).toBe(false);
    expect(hasConflictMarkers('=======\n')).toBe(false);
    expect(hasConflictMarkers('<<<<<<<not-a-marker\n')).toBe(false);
  });

  it('rejects dangling opening or closing conflict markers', () => {
    expect(hasConflictMarkers('<<<<<<< ours\nonly opening\n')).toBe(true);
    expect(hasConflictMarkers('=======\n>>>>>>> theirs\n')).toBe(true);
    expect(hasConflictMarkers('>>>>>>> theirs\n=======\n<<<<<<< ours\n')).toBe(true);
    expect(hasConflictMarkers('<<<<<<<\n')).toBe(true);
    expect(hasConflictMarkers('>>>>>>>\n')).toBe(true);
  });

  it('detects complete 3-way and diff3 conflict blocks', () => {
    expect(hasConflictMarkers('<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n')).toBe(true);
    expect(hasConflictMarkers('<<<<<<< HEAD\na\n||||||| base\nc\n=======\nb\n>>>>>>> branch\n')).toBe(true);
    expect(hasConflictMarkers('<<<<<<<\na\n=======\nb\n>>>>>>>\n')).toBe(true);
  });
});

describe('mergeUnitToHead attempt status and retry fallback', () => {
  const unitAlpha: Unit = {
    id: 'alpha',
    root: 'packages/alpha',
    contract: 'Alpha',
    dependsOn: [],
    sources: ['a.ts'],
    tasks: [],
  };
  const unitBeta: Unit = {
    id: 'beta',
    root: 'packages/beta',
    contract: 'Beta',
    dependsOn: [],
    sources: ['b.ts'],
    tasks: [],
  };
  const plan: Plan = {
    architecture: 'Two independent packages',
    units: [unitAlpha, unitBeta],
    skippedSources: [],
  };

  async function setupMergeScenario(onExhausted: 'continue' | 'pause') {
    const spec = makeSpec('/tmp/merge-unit-test', {
      budgets: { maxRepairAttempts: 0, onExhausted },
    });
    const source = makeSource('/tmp/merge-unit-test', {
      'a.ts': 'export const a = 1;\n',
      'b.ts': 'export const b = 2;\n',
    });
    const git = new FakeGit('merge-test', {
      'package.json': '{"version":"1"}\n',
      'packages/alpha/a.js': 'export const a = 0;\n',
      'packages/beta/b.js': 'export const b = 0;\n',
    });
    const base = await git.initial();
    const branchTip = await commitFile(git, base, 'packages/alpha/a.js', 'export const a = 1;\n', 'alpha work');
    const concurrentHead = await commitFile(git, base, 'package.json', '{"version":"2"}\n', 'root manifest update');
    await git.setRef(`${git.runPrefix}/head`, concurrentHead);
    const db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, plan);
    setRunHead(writer, concurrentHead, 'running');
    return { spec, source, git, db, writer, base, branchTip, concurrentHead };
  }

  it('records failed or paused merge attempt status instead of passed when post-merge verification fails', async () => {
    const failCheck = async (): Promise<CheckResult[]> => [
      { name: 'build', passed: false, severity: 'hard', exitCode: 1, durationMs: 1, output: 'broken build' },
    ];

    {
      const env = await setupMergeScenario('continue');
      using _db = env.db;
      const services: Services = {
        spec: env.spec,
        writer: env.writer,
        git: env.git,
        source: env.source,
        dispatch: async () => ({ status: 'pass', summary: 'ok', findings: [] }),
        check: failCheck,
        scheduler: new Scheduler({ concurrency: 2, lanes: { unit: 2, task: 2, work: 2 } }),
        locks: new FileLockManager(),
        mainQueue: new CommitQueue(),
      };
      await expect(
        mergeUnitToHead(services, plan, unitAlpha, env.base, env.branchTip, 1, new AbortController().signal),
      ).rejects.toThrow(/Post-merge verification failed/);

      const facts = readFacts(env.db)!;
      const mergeAttempts = facts.attempts.filter(a => a.kind === 'merge');
      expect(mergeAttempts.map(a => a.status)).toEqual(['failed']);
      expect(facts.run.headCommit).toBe(env.concurrentHead.commit);
    }

    {
      const env = await setupMergeScenario('pause');
      using _db = env.db;
      const services: Services = {
        spec: env.spec,
        writer: env.writer,
        git: env.git,
        source: env.source,
        dispatch: async () => ({ status: 'pass', summary: 'ok', findings: [] }),
        check: failCheck,
        scheduler: new Scheduler({ concurrency: 2, lanes: { unit: 2, task: 2, work: 2 } }),
        locks: new FileLockManager(),
        mainQueue: new CommitQueue(),
      };
      await expect(
        mergeUnitToHead(services, plan, unitAlpha, env.base, env.branchTip, 1, new AbortController().signal),
      ).rejects.toThrow(MigrationPausedError);

      const facts = readFacts(env.db)!;
      const mergeAttempts = facts.attempts.filter(a => a.kind === 'merge');
      expect(mergeAttempts.map(a => a.status)).toEqual(['paused']);
      expect(facts.run.headCommit).toBe(env.concurrentHead.commit);
    }
  });

  it('caps optimistic merge retries and falls back to serialized verification under mainQueue without fake passed attempts', async () => {
    const env = await setupMergeScenario('continue');
    using _db = env.db;
    const mainQueue = new CommitQueue();
    let currentHead = env.concurrentHead;
    let checkCalls = 0;
    let contenderRanDuringSerializedCheck = false;
    let contenderPromise: Promise<void> | undefined;
    const signal = new AbortController().signal;

    const services: Services = {
      spec: env.spec,
      writer: env.writer,
      git: env.git,
      source: env.source,
      dispatch: async () => ({ status: 'pass', summary: 'ok', findings: [] }),
      check: async () => {
        checkCalls++;
        if (checkCalls <= 2) {
          currentHead = await commitFile(
            env.git,
            currentHead,
            'package.json',
            `{"version":"${checkCalls + 2}"}\n`,
            `concurrent root change ${checkCalls}`,
          );
          await env.git.setRef(`${env.git.runPrefix}/head`, currentHead);
          setRunHead(env.writer, currentHead, 'running');
        } else {
          contenderPromise = mainQueue.run(async () => {
            contenderRanDuringSerializedCheck = true;
          }, signal);
          await new Promise<void>(resolve => globalThis.setImmediate(resolve));
          expect(contenderRanDuringSerializedCheck).toBe(false);
        }
        return [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 1, output: 'OK' }];
      },
      scheduler: new Scheduler({ concurrency: 2, lanes: { unit: 2, task: 2, work: 2 } }),
      locks: new FileLockManager(),
      mainQueue,
    };

    await mergeUnitToHead(services, plan, unitAlpha, env.base, env.branchTip, 1, signal);
    await contenderPromise;

    expect(checkCalls).toBe(3);
    expect(contenderRanDuringSerializedCheck).toBe(true);
    const facts = readFacts(env.db)!;
    expect(facts.attempts.filter(a => a.kind === 'merge').map(a => a.status)).toEqual([
      'cancelled',
      'cancelled',
      'passed',
    ]);
    expect(facts.units.find(u => u.id === 'alpha')?.status).toBe('done');
  });
});

describe('scoped targetFiles and large-plan replan context', () => {
  it('unions shallow root files with prefix-scoped unit files and normalizes FakeGit prefixes', async () => {
    const git = new FakeGit('scoped-files', {
      'package.json': '{}\n',
      'tsconfig.json': '{}\n',
      'packages/alpha/a.js': 'export const a = 1;\n',
      'packages/alpha/sub/b.js': 'export const b = 2;\n',
      'packages/alpha-extra/c.js': 'export const c = 3;\n',
      'packages/beta/d.js': 'export const d = 4;\n',
    });
    const rev = await git.initial();

    expect(await git.listRootFiles(rev)).toEqual(['package.json', 'tsconfig.json']);
    expect(await git.listFiles(rev, 'packages/alpha')).toEqual([
      'packages/alpha/a.js',
      'packages/alpha/sub/b.js',
    ]);
    await expect(git.listFiles(rev, '../escape')).rejects.toThrow(/Expected a relative POSIX path/);
    expect(await listScopedTargetFiles(git, rev, 'packages/alpha')).toEqual([
      'package.json',
      'packages/alpha/a.js',
      'packages/alpha/sub/b.js',
      'tsconfig.json',
    ]);
    expect(await listScopedTargetFiles(git, rev, '.')).toEqual([
      'package.json',
      'packages/alpha-extra/c.js',
      'packages/alpha/a.js',
      'packages/alpha/sub/b.js',
      'packages/beta/d.js',
      'tsconfig.json',
    ]);
  });

  it('passes compact existingUnitRoots and root manifests in replanUnit when >50 units exist and documents taskIdPrefixHint', async () => {
    const unitCount = 55;
    const files: Record<string, string> = {};
    const units: Unit[] = [];
    for (let i = 0; i < unitCount; i++) {
      const id = `u${String(i).padStart(2, '0')}`;
      const src = `src/${id}.ts`;
      files[src] = `export const ${id} = ${i};\n`;
      units.push({
        id,
        root: `packages/${id}`,
        contract: `Contract ${id}`,
        dependsOn: i === 1 ? ['u00'] : i === 2 ? ['u01'] : [],
        sources: [src],
        tasks: [],
      });
    }
    const spec = makeSpec('/tmp/replan-large-test');
    const source = makeSource('/tmp/replan-large-test', files);
    const git = new FakeGit('replan-large', {
      'package.json': '{"name":"mono"}\n',
      'packages/u01/mod.js': 'export const u01 = 1;\n',
      'packages/u02/mod.js': 'export const u02 = 2;\n',
    });
    const head = await git.initial();
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, { architecture: 'Large workspace', units, skippedSources: [] });
    setRunHead(writer, head, 'running');

    let capturedDetails: Record<string, unknown> | undefined;
    const services: Services = {
      spec,
      writer,
      git,
      source,
      dispatch: async (assignment, env) => {
        capturedDetails = assignment.details;
        const result: AgentResult = {
          status: 'pass',
          summary: 'Updated u01',
          findings: [],
          planPatch: {
            units: [{
              id: 'u01',
              root: 'packages/u01',
              contract: 'Contract u01 v2',
              dependsOn: ['u00'],
              sources: ['src/u01.ts'],
              tasks: [],
            }],
            removeUnits: [],
            skippedSources: [],
            removeSkippedSources: [],
          },
        };
        await env.validateResponse?.(result);
        return result;
      },
      check: async () => [],
      scheduler: new Scheduler({ concurrency: 1, lanes: { unit: 1, task: 1, work: 1 } }),
      locks: new FileLockManager(),
      mainQueue: new CommitQueue(),
    };

    await replanUnit(services, 'u01', 'Refine u01', new AbortController().signal);
    const summaries = capturedDetails?.unitSummaries;
    expect(Array.isArray(summaries)).toBe(true);
    expect(summaries).toEqual([
      expect.objectContaining({ id: 'u00' }),
      expect.objectContaining({ id: 'u01' }),
      expect.objectContaining({ id: 'u02' }),
    ]);
    const existingRoots = capturedDetails?.existingUnitRoots;
    expect(existingRoots).toMatchObject({
      u00: 'packages/u00',
      u01: 'packages/u01',
      u54: 'packages/u54',
    });
    expect(existingRoots && typeof existingRoots === 'object' ? Object.keys(existingRoots) : []).toHaveLength(unitCount);
    expect(capturedDetails?.targetFiles).toEqual(['package.json', 'packages/u01/mod.js']);
    expect(jobInstruction('plan-unit')).toContain('taskIdPrefixHint');
  });
});
