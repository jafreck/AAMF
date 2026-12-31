import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Plan, Revision } from '../../../src/contracts.ts';
import {
  advanceHeadCheckpoint,
  applyRecovery,
  archiveGitRef,
  checkpointRef,
  deleteGitRefs,
  headRef,
  reconcileGitRefs,
  recordCheckpointRef,
  recordMergedUnit,
  recordUnitBranch,
  setHeadRef,
  unitRef,
} from '../../../src/migration/ref-sync.ts';
import { readFacts } from '../../../src/state/read-model.ts';
import { claim, open } from '../../../src/state/schema.ts';
import { savePlan, startAttempt, updateTask } from '../../../src/state/store.ts';
import { FakeGit } from '../../shared/fake-git.ts';
import { makeSpec } from '../../shared/fixtures.ts';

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

const samplePlan: Plan = {
  architecture: 'Two units',
  units: [
    {
      id: 'alpha',
      root: 'packages/alpha',
      contract: 'Alpha',
      dependsOn: [],
      sources: ['a.ts'],
      tasks: [
        { id: 'alpha-1', description: 'Task 1', sources: ['a.ts'], paths: ['packages/alpha/a.js'], dependsOn: [] },
      ],
    },
    {
      id: 'beta',
      root: 'packages/beta',
      contract: 'Beta',
      dependsOn: ['alpha'],
      sources: ['b.ts'],
      tasks: [
        { id: 'beta-1', description: 'Task 2', sources: ['b.ts'], paths: ['packages/beta/b.js'], dependsOn: [] },
      ],
    },
  ],
  skippedSources: [],
};

describe('migration ref-sync', () => {
  it('formats head, checkpoint, and unit ref names consistently', () => {
    const prefix = 'refs/raa/run-1';
    expect(headRef(prefix)).toBe('refs/raa/run-1/head');
    expect(checkpointRef(prefix, 'init')).toBe('refs/raa/run-1/checkpoints/init');
    expect(checkpointRef(prefix, 'unit:alpha')).toBe('refs/raa/run-1/checkpoints/unit/alpha');
    expect(unitRef(prefix, 'alpha')).toBe('refs/raa/run-1/units/alpha');
  });

  it('atomically coordinates head checkpoints, unit branches, merged units, and head resets across Git and SQLite', async () => {
    const spec = makeSpec('/tmp/ref-sync-unit');
    const git = new FakeGit('coord-1', { 'README.md': 'init\n' });
    const initRev = await git.initial();
    const skelRev = await commitFile(git, initRev, 'package.json', '{}\n', 'skeleton');
    const alphaRev = await commitFile(git, skelRev, 'packages/alpha/a.js', 'export const a = 1;\n', 'alpha');
    const finalRev = await commitFile(git, alphaRev, 'packages/beta/b.js', 'export const b = 2;\n', 'beta');

    using db = open(':memory:');
    const writer = claim(db, spec);
    const ctx = { writer, git };

    await advanceHeadCheckpoint(ctx, { name: 'init', stage: 0, revision: initRev, runStatus: 'init' });
    savePlan(writer, samplePlan);
    await recordCheckpointRef(ctx, { name: 'plan', stage: 1, revision: initRev });
    await advanceHeadCheckpoint(ctx, { name: 'skeleton', stage: 2, revision: skelRev, runStatus: 'scaffolded' });
    await recordUnitBranch(ctx, 'alpha', alphaRev, { status: 'running', baseCommit: skelRev.commit });

    const mergeAttemptId = startAttempt(writer, { unitId: 'alpha', kind: 'merge', baseCommit: skelRev.commit });
    const revisionBeforeMerge = readFacts(db)!.run.revision;
    await recordMergedUnit(ctx, { unitId: 'alpha', mergeAttemptId, baseHead: skelRev, finalRev: alphaRev });
    expect(readFacts(db)!.run.revision).toBe(revisionBeforeMerge + 1);

    const noopMergeAttemptId = startAttempt(writer, { unitId: 'beta', kind: 'merge', baseCommit: alphaRev.commit });
    await recordMergedUnit(ctx, { unitId: 'beta', mergeAttemptId: noopMergeAttemptId, baseHead: alphaRev, finalRev: alphaRev });

    const facts = readFacts(db)!;
    expect(facts.run.headCommit).toBe(alphaRev.commit);
    expect(facts.run.status).toBe('running');
    expect(facts.checkpoints.map(cp => cp.name)).toEqual(['init', 'plan', 'skeleton', 'unit:alpha', 'unit:beta']);
    expect(facts.units.find(u => u.id === 'alpha')).toMatchObject({
      status: 'done',
      baseCommit: skelRev.commit,
      branchCommit: alphaRev.commit,
      mergedCommit: alphaRev.commit,
      needsReverify: false,
    });
    expect(facts.units.find(u => u.id === 'beta')).toMatchObject({
      status: 'done',
      mergedCommit: null,
    });
    expect(facts.attempts).toHaveLength(2);
    for (const attempt of facts.attempts) {
      expect(attempt.status).toBe('passed');
      expect(attempt.resultCommit).toBe(alphaRev.commit);
      expect(attempt.endedAt).toBeGreaterThanOrEqual(attempt.startedAt);
      expect(attempt.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(facts.attempts.map(a => a.summary)).toEqual(['Merged unit alpha', 'Merged unit beta']);

    const refs = await git.listRefs(git.runPrefix);
    expect(refs.get(headRef(git.runPrefix))).toBe(alphaRev.commit);
    expect(refs.get(checkpointRef(git.runPrefix, 'plan'))).toBe(initRev.commit);
    expect(refs.get(checkpointRef(git.runPrefix, 'unit:alpha'))).toBe(alphaRev.commit);
    expect(refs.get(unitRef(git.runPrefix, 'alpha'))).toBe(alphaRev.commit);

    const archived = await archiveGitRef(git, headRef(git.runPrefix), 'rewind');
    expect(archived).toMatch(/^refs\/raa\/coord-1\/archive\/rewind-\d+-[a-f0-9]{6}$/);
    expect(await archiveGitRef(git, unitRef(git.runPrefix, 'missing'), 'undo')).toBeNull();

    await setHeadRef(ctx, finalRev, 'paused');
    expect((await git.getRef(headRef(git.runPrefix)))?.commit).toBe(finalRev.commit);
    expect(readFacts(db)!.run).toMatchObject({ headCommit: finalRev.commit, status: 'paused' });
  });

  it('rolls back SQLite state when recordMergedUnit or applyRecovery encounters an unknown ID', async () => {
    const spec = makeSpec('/tmp/ref-sync-rollback');
    const git = new FakeGit('coord-rollback', { 'README.md': 'init\n' });
    const initRev = await git.initial();
    const alphaRev = await commitFile(git, initRev, 'packages/alpha/a.js', 'export const a = 1;\n', 'alpha');

    using db = open(':memory:');
    const writer = claim(db, spec);
    const ctx = { writer, git };

    await advanceHeadCheckpoint(ctx, { name: 'init', stage: 0, revision: initRev, runStatus: 'init' });
    savePlan(writer, samplePlan);
    await recordUnitBranch(ctx, 'alpha', alphaRev, { status: 'running', baseCommit: initRev.commit });
    updateTask(writer, 'alpha-1', { status: 'done', baseCommit: initRev.commit, commitSha: alphaRev.commit, attempts: 1 });

    const revBeforeBadMerge = readFacts(db)!.run.revision;
    await expect(
      recordMergedUnit(ctx, { unitId: 'alpha', mergeAttemptId: 999_999, baseHead: initRev, finalRev: alphaRev }),
    ).rejects.toThrow('Unknown attempt: 999999');
    const afterBadMerge = readFacts(db)!;
    expect(afterBadMerge.run.revision).toBe(revBeforeBadMerge);
    expect(afterBadMerge.run.headCommit).toBe(initRev.commit);
    expect(afterBadMerge.units.find(u => u.id === 'alpha')?.status).toBe('running');
    expect(afterBadMerge.checkpoints.map(cp => cp.name)).toEqual(['init']);

    await advanceHeadCheckpoint(ctx, { name: 'unit:alpha', stage: 3, revision: alphaRev, unitId: 'alpha', runStatus: 'running' });
    const revBeforeBadRecovery = readFacts(db)!.run.revision;
    await expect(
      applyRecovery(ctx, {
        resetUnits: ['alpha', 'unknown-unit'],
        deleteCheckpoints: ['unit:alpha'],
        head: { revision: initRev, status: 'paused' },
      }),
    ).rejects.toThrow('Unknown unit: unknown-unit');
    const afterBadRecovery = readFacts(db)!;
    expect(afterBadRecovery.run.revision).toBe(revBeforeBadRecovery);
    expect(afterBadRecovery.run.headCommit).toBe(alphaRev.commit);
    expect(afterBadRecovery.units.find(u => u.id === 'alpha')?.status).toBe('running');
    expect(afterBadRecovery.tasks.find(t => t.id === 'alpha-1')?.status).toBe('done');
    expect(afterBadRecovery.checkpoints.map(cp => cp.name)).toEqual(['init', 'unit:alpha']);
  });

  it('atomically applies recovery mutations and reconciles drifted or stale Git refs from SQLite', async () => {
    const spec = makeSpec('/tmp/ref-sync-reconcile');
    const git = new FakeGit('coord-2', { 'README.md': 'init\n' });
    const initRev = await git.initial();
    const alphaRev = await commitFile(git, initRev, 'packages/alpha/a.js', 'export const a = 1;\n', 'alpha');

    using db = open(':memory:');
    const writer = claim(db, spec);
    const ctx = { writer, git };

    await advanceHeadCheckpoint(ctx, { name: 'init', stage: 0, revision: initRev, runStatus: 'init' });
    savePlan(writer, samplePlan);
    await recordUnitBranch(ctx, 'alpha', alphaRev, { status: 'running', baseCommit: initRev.commit });
    updateTask(writer, 'alpha-1', { status: 'done', baseCommit: initRev.commit, commitSha: alphaRev.commit, attempts: 1 });
    await advanceHeadCheckpoint(ctx, { name: 'unit:alpha', stage: 3, revision: alphaRev, unitId: 'alpha', runStatus: 'running' });

    const archiveRef = `${git.runPrefix}/archive/undo-keep`;
    await git.setRef(archiveRef, initRev);
    await git.setRef(unitRef(git.runPrefix, 'stale-unit'), initRev);
    await git.setRef(checkpointRef(git.runPrefix, 'unit:stale-unit'), initRev);
    await git.deleteRef(checkpointRef(git.runPrefix, 'unit:alpha'));
    await git.setRef(headRef(git.runPrefix), initRev);

    let listRefsCalls = 0;
    let getRefCalls = 0;
    const origListRefs = git.listRefs.bind(git);
    const origGetRef = git.getRef.bind(git);
    git.listRefs = async prefix => {
      listRefsCalls += 1;
      return origListRefs(prefix);
    };
    git.getRef = async ref => {
      getRefCalls += 1;
      return origGetRef(ref);
    };

    await reconcileGitRefs(db, git);
    expect(listRefsCalls).toBe(1);
    expect(getRefCalls).toBe(0);

    const reconciledRefs = await origListRefs(git.runPrefix);
    expect(reconciledRefs.get(headRef(git.runPrefix))).toBe(alphaRev.commit);
    expect(reconciledRefs.get(checkpointRef(git.runPrefix, 'unit:alpha'))).toBe(alphaRev.commit);
    expect(reconciledRefs.get(unitRef(git.runPrefix, 'alpha'))).toBe(alphaRev.commit);
    expect(reconciledRefs.get(archiveRef)).toBe(initRev.commit);
    expect(reconciledRefs.has(unitRef(git.runPrefix, 'stale-unit'))).toBe(false);
    expect(reconciledRefs.has(checkpointRef(git.runPrefix, 'unit:stale-unit'))).toBe(false);

    const revBeforeReset = readFacts(db)!.run.revision;
    const resetTasks = await applyRecovery(ctx, {
      resetUnits: ['alpha'],
      deleteCheckpoints: ['unit:alpha'],
      head: { revision: initRev, status: 'paused' },
    });
    expect(resetTasks).toEqual(['alpha-1']);
    expect(readFacts(db)!.run.revision).toBe(revBeforeReset + 1);
    const afterReset = readFacts(db)!;
    expect(afterReset.run).toMatchObject({ headCommit: initRev.commit, status: 'paused' });
    expect(afterReset.units.find(u => u.id === 'alpha')).toMatchObject({
      status: 'pending',
      baseCommit: null,
      branchCommit: null,
      mergedCommit: null,
    });
    expect(afterReset.tasks.find(t => t.id === 'alpha-1')).toMatchObject({
      status: 'pending',
      commitSha: null,
      attempts: 0,
    });
    expect(afterReset.checkpoints.map(cp => cp.name)).toEqual(['init']);
    expect(await origGetRef(unitRef(git.runPrefix, 'alpha'))).toBeNull();
    expect(await origGetRef(checkpointRef(git.runPrefix, 'unit:alpha'))).toBeNull();

    await git.setRef(unitRef(git.runPrefix, 'beta'), initRev);
    await deleteGitRefs(git, { units: ['beta'] });
    expect(await origGetRef(unitRef(git.runPrefix, 'beta'))).toBeNull();

    await applyRecovery(ctx, {
      clearAllPlanState: true,
      deleteUnitRefs: ['beta'],
      head: { revision: initRev, status: 'init' },
    });
    const afterClear = readFacts(db)!;
    expect(afterClear.units).toEqual([]);
    expect(afterClear.tasks).toEqual([]);
    expect(afterClear.run.architecture).toBeNull();
  });
});
