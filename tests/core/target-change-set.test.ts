import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ActiveTransactionError,
  TargetChangeSetManager,
  UnexpectedGitMutationError,
  UnsupportedTargetEntryError,
} from '../../src/core/target-change-set.js';
import {
  finalizeAcceptedTransaction,
  finalizeEpochTransaction,
  finalizePhaseTransaction,
  GitPublicationError,
  publishAcceptedTransaction,
} from '../../src/flow/steps/git-automation.js';
import { FlowRunner, defineFlow, step } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import { SubflowCheckpointAdapter } from '../../src/flow/checkpoint-adapter.js';
import { CheckpointManager } from '../../src/core/checkpoint.js';
import { NativeGitRun } from '../../src/core/native-git-run.js';
import { SYNC_EPOCH_FLOW_ID } from '../../src/flow/steps/phase4-sync-epoch.js';
import { launchAgentWithEvents, buildInvocation } from '../../src/flow/steps/model-routing.js';
import { PHASE } from '../../src/flow/phases.js';
import { createSilentLogger } from '../helpers/mocks.js';
import { setupFlowTest } from '../helpers/flow-mocks.js';
import { fileExists } from '../../src/util/fs.js';

const dirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

async function initRepo(targetDir: string): Promise<string> {
  await mkdir(targetDir, { recursive: true });
  git(targetDir, 'init', '--quiet');
  git(targetDir, 'config', 'user.name', 'AAMF Test');
  git(targetDir, 'config', 'user.email', 'aamf-test@local.invalid');
  await writeFile(join(targetDir, 'base.txt'), 'baseline\n');
  git(targetDir, 'add', '-A');
  git(targetDir, 'commit', '--quiet', '-m', 'initial');
  return git(targetDir, 'rev-parse', 'HEAD');
}

async function openNativeManager(root: string, options: { initWithCommit?: boolean } = {}) {
  const repoDir = join(root, 'target');
  const stateDir = join(root, 'state');
  let initialHead: string | undefined;
  if (options.initWithCommit) {
    initialHead = await initRepo(repoDir);
  }
  const nativeGit = await NativeGitRun.open({
    targetRoot: repoDir,
    stateDir,
    projectName: 'tx-test',
    authorName: 'AAMF Test',
    authorEmail: 'aamf-test@local.invalid',
    autoInit: true,
  }, false);
  const mgr = new TargetChangeSetManager(
    nativeGit.controlDir,
    stateDir,
    createSilentLogger(root),
    undefined,
    nativeGit,
  );
  const verified = await nativeGit.verified();
  await mgr.materializeTreeToDirectory(verified.tree, nativeGit.controlDir, verified.commit);
  return { repoDir, targetDir: nativeGit.controlDir, stateDir, nativeGit, mgr, initialHead };
}

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('TargetChangeSetManager (native Git transaction engine)', () => {
  it('snapshots and rolls back managed files, symlinks, executable bits, and path-type swaps', async () => {
    const root = await makeTempDir('aamf-native-tx-');
    const { targetDir, mgr } = await openNativeManager(root);
    await mkdir(join(targetDir, 'dir-to-file'), { recursive: true });
    await writeFile(join(targetDir, 'keep.txt'), 'original\r\nbytes\n');
    await writeFile(join(targetDir, '.gitattributes'), '* text=auto eol=lf\n');
    await writeFile(join(targetDir, 'script.sh'), '#!/bin/sh\necho hi\n');
    await chmod(join(targetDir, 'script.sh'), 0o755);
    await writeFile(join(targetDir, 'dir-to-file', 'nested.txt'), 'inside\n');
    await writeFile(join(targetDir, 'file-to-dir'), 'was-a-file\n');
    await symlink('keep.txt', join(targetDir, 'link.txt'));

    await mgr.begin('tx-1');

    // Mutate everything: edit, delete, flip exec bit, swap file<->dir, swap symlink, add new file
    await writeFile(join(targetDir, 'keep.txt'), 'corrupted\n');
    await rm(join(targetDir, 'script.sh'));
    await writeFile(join(targetDir, 'script.sh'), 'not-exec\n');
    await chmod(join(targetDir, 'script.sh'), 0o644);
    await rm(join(targetDir, 'dir-to-file'), { recursive: true, force: true });
    await writeFile(join(targetDir, 'dir-to-file'), 'now-a-file\n');
    await rm(join(targetDir, 'file-to-dir'));
    await mkdir(join(targetDir, 'file-to-dir'), { recursive: true });
    await writeFile(join(targetDir, 'file-to-dir', 'child.txt'), 'child\n');
    await rm(join(targetDir, 'link.txt'));
    await writeFile(join(targetDir, 'link.txt'), 'regular-file-now\n');
    await writeFile(join(targetDir, 'added.txt'), 'should-disappear\n');

    await mgr.rollback('tx-1');

    // Exact raw bytes (CRLF preserved despite .gitattributes!), exec bit, symlinks, swaps restored
    expect(await readFile(join(targetDir, 'keep.txt'), 'utf-8')).toBe('original\r\nbytes\n');
    expect(await readFile(join(targetDir, 'script.sh'), 'utf-8')).toBe('#!/bin/sh\necho hi\n');
    expect((await stat(join(targetDir, 'script.sh'))).mode & 0o111).not.toBe(0);
    expect(await readFile(join(targetDir, 'dir-to-file', 'nested.txt'), 'utf-8')).toBe('inside\n');
    expect((await lstat(join(targetDir, 'file-to-dir'))).isFile()).toBe(true);
    expect(await readFile(join(targetDir, 'file-to-dir'), 'utf-8')).toBe('was-a-file\n');
    expect((await lstat(join(targetDir, 'link.txt'))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(targetDir, 'link.txt'))).toBe('keep.txt');
    expect(await fileExists(join(targetDir, 'added.txt'))).toBe(false);
  });

  it('leaves operator Git HEAD, index, and working tree completely untouched across snapshot and rollback', async () => {
    const root = await makeTempDir('aamf-native-untouched-');
    const { repoDir, targetDir, mgr, initialHead } = await openNativeManager(root, { initWithCommit: true });

    await writeFile(join(repoDir, 'base.txt'), 'operator-dirty\n');
    await writeFile(join(repoDir, 'untracked-operator.txt'), 'keep-me\n');
    const indexBefore = await readFile(join(repoDir, '.git', 'index'));
    const headBefore = await readFile(join(repoDir, '.git', 'HEAD'), 'utf-8');

    await mgr.begin('tx-git');
    await writeFile(join(targetDir, 'base.txt'), 'mutated-in-control\n');
    await writeFile(join(targetDir, 'ephemeral.txt'), 'temp\n');
    await mgr.rollback('tx-git');

    expect(git(repoDir, 'rev-parse', 'HEAD')).toBe(initialHead);
    expect(await readFile(join(repoDir, '.git', 'HEAD'), 'utf-8')).toBe(headBefore);
    expect(await readFile(join(repoDir, '.git', 'index'))).toEqual(indexBefore);
    expect(await readFile(join(repoDir, 'base.txt'), 'utf-8')).toBe('operator-dirty\n');
    expect(await readFile(join(repoDir, 'untracked-operator.txt'), 'utf-8')).toBe('keep-me\n');
    expect(await readFile(join(targetDir, 'base.txt'), 'utf-8')).toBe('baseline\n');
    expect(await fileExists(join(targetDir, 'ephemeral.txt'))).toBe(false);
  });

  it('rejects concurrent active transactions against the same target working tree', async () => {
    const root = await makeTempDir('aamf-native-concurrent-');
    const { mgr } = await openNativeManager(root);

    await mgr.begin('tx-a');
    await expect(mgr.begin('tx-b')).rejects.toBeInstanceOf(ActiveTransactionError);
    await mgr.rollback('tx-a');
  });

  it('detects unexpected verified-branch mutation on accept', async () => {
    const root = await makeTempDir('aamf-native-mutate-');
    const { targetDir, nativeGit, mgr } = await openNativeManager(root, { initWithCommit: true });
    await mgr.begin('tx-rogue');

    // Simulate an intervening verified commit advancing verifiedRef
    await writeFile(join(targetDir, 'rogue.txt'), 'rogue\n');
    const rogueTree = await mgr.captureSnapshotTree();
    const verifiedBefore = await nativeGit.verified();
    const syntheticReceipt = {
      version: 2 as const,
      scopeId: 'intervening',
      createdAt: new Date().toISOString(),
      status: 'accepted' as const,
      baselineTree: verifiedBefore.tree,
      candidateTree: rogueTree,
      changedPaths: ['rogue.txt'],
      taskIds: [],
      gitFingerprint: { isGitRepo: true, headFile: nativeGit.verifiedRef, headSha: verifiedBefore.commit },
      publication: { required: true, commitMessage: 'intervening', allowEmpty: false },
    };
    await nativeGit.publishVerified(syntheticReceipt);

    await expect(mgr.accept('tx-rogue')).rejects.toBeInstanceOf(UnexpectedGitMutationError);
  });

  it('explicitly rejects nested .git repositories inside managed target tree', async () => {
    const root = await makeTempDir('aamf-native-nested-git-');
    const { targetDir, mgr } = await openNativeManager(root);
    await mkdir(join(targetDir, 'subrepo', '.git'), { recursive: true });
    await writeFile(join(targetDir, 'subrepo', '.git', 'HEAD'), 'ref: refs/heads/main\n');

    await expect(mgr.begin('tx-nested')).rejects.toBeInstanceOf(UnsupportedTargetEntryError);
  });

  it('distinguishes unaccepted vs accepted vs published crashes during recovery without losing accepted work or duplicating commits', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }));

    try {
      const targetDir = env.ctx.config.target.outputPath;
      const initialCommit = (await env.nativeGit.verified()).commit;

      // 1. Unaccepted crash ('active') -> rollback to baseline in control worktree
      await env.ctx.targetChanges.begin('tx-active', { taskIds: ['task-1'] });
      await writeFile(join(targetDir, 'unaccepted.txt'), 'draft\n');
      const activeRecovery = await env.ctx.targetChanges.recoverPending();
      expect(activeRecovery).toMatchObject({ outcome: 'rolled-back', scopeId: 'tx-active', taskIds: ['task-1'] });
      await env.ctx.targetChanges.release('tx-active');
      expect(await fileExists(join(targetDir, 'unaccepted.txt'))).toBe(false);
      expect((await env.nativeGit.verified()).commit).toBe(initialCommit);

      // 2. Crash after durable accept, BEFORE publication -> preserves accepted work, publishes idempotently
      await env.ctx.targetChanges.begin('tx-accepted', { taskIds: ['task-2'] });
      await writeFile(join(targetDir, 'accepted.txt'), 'validated\n');
      await env.ctx.targetChanges.accept('tx-accepted', {
        publish: { commitMessage: 'aamf: complete task-2', allowEmpty: false },
      });

      // Cannot roll back an accepted transaction
      await expect(env.ctx.targetChanges.rollback('tx-accepted')).rejects.toThrow(/Refusing to roll back/);

      // Recover after crash -> retains accepted candidate
      const acceptedRecovery = await env.ctx.targetChanges.recoverPending();
      expect(acceptedRecovery?.outcome).toBe('accepted-pending-publish');
      expect(await readFile(join(targetDir, 'accepted.txt'), 'utf-8')).toBe('validated\n');

      // Finish publication + verify commit created once on verifiedRef
      const commitSha = await publishAcceptedTransaction(env.ctx, 'tx-accepted');
      expect(commitSha).toBeTruthy();
      expect(git(env.operatorTargetDir, 'log', '-1', '--pretty=%s', env.nativeGit.verifiedRef)).toBe('aamf: complete task-2');
      const countAfterFirstPublish = Number(git(env.operatorTargetDir, 'rev-list', '--count', env.nativeGit.verifiedRef));

      // 3. Crash after publication BEFORE release -> idempotent recovery does NOT duplicate commit
      const publishedRecovery = await env.ctx.targetChanges.recoverPending();
      expect(publishedRecovery?.outcome).toBe('published-pending-release');
      const secondSha = await publishAcceptedTransaction(env.ctx, 'tx-accepted');
      expect(secondSha).toBe(commitSha);
      expect(Number(git(env.operatorTargetDir, 'rev-list', '--count', env.nativeGit.verifiedRef))).toBe(countAfterFirstPublish);
      await env.ctx.targetChanges.release('tx-accepted');
      expect(await env.ctx.targetChanges.has('tx-accepted')).toBe(false);
    } finally {
      await env.cleanup();
    }
  });

  it('preserves accepted work on disk and blocks advancement when Git publication fails', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }));
    try {
      const targetDir = env.ctx.config.target.outputPath;
      await env.ctx.targetChanges.begin('tx-pub-fail');
      await writeFile(join(targetDir, 'good.ts'), 'export const preserved = true;\n');

      // Inject publication failure by overriding publishVerified
      env.nativeGit.publishVerified = async () => {
        throw new Error('simulated ref lock failure');
      };

      await expect(
        finalizeAcceptedTransaction(env.ctx, 'tx-pub-fail', {
          commitMessage: 'aamf: publish fails',
        }),
      ).rejects.toBeInstanceOf(GitPublicationError);

      // Accepted work is preserved on disk and journal remains 'accepted'
      expect(await readFile(join(targetDir, 'good.ts'), 'utf-8')).toBe('export const preserved = true;\n');
      const entry = await env.ctx.targetChanges.getJournalEntry('tx-pub-fail');
      expect(entry?.status).toBe('accepted');
    } finally {
      await env.cleanup();
    }
  });

  it('survives a crash between targetChanges.release() and Cadre post-node checkpoint save without re-entering commit on missing journal', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }));

    try {
      const targetDir = env.ctx.config.target.outputPath;
      let epoch0CommitCalls = 0;
      let epoch1CommitCalls = 0;
      const buildTestFlow = (simulateCrashAfterRelease: boolean) => defineFlow<MigrationFlowContext>('phase-6-e2e-suites', [
        step<MigrationFlowContext>({
          id: 'step-0-work',
          run: async (c) => {
            await c.context.targetChanges.begin('phase-6-e2e-suite-0', {
              taskIds: [],
              executionScopePrefix: 'phase-6-e2e-suites/step-0-',
              completionRef: {
                executionId: 'phase-6-e2e-suites/step-0-commit',
                flowId: 'phase-6-e2e-suites',
                ownerPhase: 6,
                subflowKey: 'phase-6-e2e',
              },
            });
            await mkdir(join(targetDir, 'src'), { recursive: true });
            await writeFile(join(targetDir, 'src', 'one.ts'), 'export const one = 1;\n');
          },
        }),
        step<MigrationFlowContext>({
          id: 'step-0-commit',
          dependsOn: ['step-0-work'],
          run: async (c) => {
            epoch0CommitCalls++;
            await finalizeAcceptedTransaction(
              c.context,
              'phase-6-e2e-suite-0',
              {
                commitMessage: 'aamf: step 0',
                onBeforeRelease: async () => {
                  await c.context.checkpoint.completeTask('task-1');
                },
                completionRef: {
                  executionId: c.executionId,
                  flowId: c.flowId,
                  ownerPhase: 6,
                  subflowKey: 'phase-6-e2e',
                },
              },
            );
            if (simulateCrashAfterRelease) {
              throw new Error('SIMULATED_CRASH_AFTER_RELEASE');
            }
          },
        }),
        step<MigrationFlowContext>({
          id: 'step-1-work',
          dependsOn: ['step-0-commit'],
          run: async (c) => {
            await c.context.targetChanges.begin('phase-6-e2e-suite-1', {
              taskIds: [],
              executionScopePrefix: 'phase-6-e2e-suites/step-1-',
              completionRef: {
                executionId: 'phase-6-e2e-suites/step-1-commit',
                flowId: 'phase-6-e2e-suites',
                ownerPhase: 6,
                subflowKey: 'phase-6-e2e',
              },
            });
            await writeFile(join(targetDir, 'src', 'two.ts'), 'export const two = 2;\n');
          },
        }),
        step<MigrationFlowContext>({
          id: 'step-1-commit',
          dependsOn: ['step-1-work'],
          run: async (c) => {
            epoch1CommitCalls++;
            await finalizeAcceptedTransaction(
              c.context,
              'phase-6-e2e-suite-1',
              {
                commitMessage: 'aamf: step 1',
                onBeforeRelease: async () => {
                  await c.context.checkpoint.completeTask('task-2');
                },
                completionRef: {
                  executionId: c.executionId,
                  flowId: c.flowId,
                  ownerPhase: 6,
                  subflowKey: 'phase-6-e2e',
                },
              },
            );
          },
        }),
      ]);

      const adapter1 = new SubflowCheckpointAdapter(env.checkpoint, 'phase-6-e2e', 6);
      const originalSave = adapter1.save.bind(adapter1);
      let freezeDiskAfterCrash = false;
      adapter1.save = async (snapshot) => {
        if (freezeDiskAfterCrash) return;
        await originalSave(snapshot);
      };

      const runner1 = new FlowRunner<MigrationFlowContext>();
      const origRelease = env.ctx.targetChanges.release.bind(env.ctx.targetChanges);
      env.ctx.targetChanges.release = async (scopeId) => {
        await origRelease(scopeId);
        if (scopeId === 'phase-6-e2e-suite-0') {
          freezeDiskAfterCrash = true;
        }
      };

      await expect(
        runner1.run(buildTestFlow(true), env.ctx, { checkpoint: adapter1, concurrency: 1 }),
      ).rejects.toThrow(/SIMULATED_CRASH_AFTER_RELEASE/);

      expect(await env.ctx.targetChanges.has('phase-6-e2e-suite-0')).toBe(false);
      const reloadedCheckpoint = new CheckpointManager(env.ctx.paths.root, env.logger);
      await reloadedCheckpoint.load(env.ctx.config.projectName);
      expect(reloadedCheckpoint.getState().completedTasks).toContain('task-1');
      expect(
        reloadedCheckpoint.hasCompletedExecution({
          executionId: 'phase-6-e2e-suites/step-0-commit',
          flowId: 'phase-6-e2e-suites',
          ownerPhase: 6,
          subflowKey: 'phase-6-e2e',
        }),
      ).toBe(true);

      env.ctx.targetChanges.release = origRelease;
      const resumedCtx: MigrationFlowContext = {
        ...env.ctx,
        checkpoint: reloadedCheckpoint,
      };
      const runner2 = new FlowRunner<MigrationFlowContext>();
      const resumed = await runner2.run(buildTestFlow(false), resumedCtx, {
        checkpoint: new SubflowCheckpointAdapter(reloadedCheckpoint, 'phase-6-e2e', 6),
        concurrency: 1,
      });

      expect(resumed.status).toBe('completed');
      expect(epoch0CommitCalls).toBe(1);
      expect(epoch1CommitCalls).toBe(1);
      expect(reloadedCheckpoint.getState().completedTasks).toEqual(['task-1', 'task-2']);
    } finally {
      await env.cleanup();
    }
  });

  it('makes finalizeEpochTransaction and finalizePhaseTransaction idempotent when already completed, but fails closed when unaccepted', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: '', exitCode: 0, success: true,
      timedOut: false, duration: 1, stdout: '', stderr: '', tokenUsage: null,
      outputPath: '', outputExists: false, extensions: {},
    }));

    try {
      const epochRef = {
        executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`,
        flowId: SYNC_EPOCH_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      };

      // Missing journal for UNCOMPLETED epoch/phase MUST fail closed
      await expect(finalizeEpochTransaction(env.ctx, 'phase-4-epoch-0', 0, ['task-1', 'task-2'], undefined, epochRef))
        .rejects.toThrow(/Cannot accept unknown target transaction/);
      await expect(finalizePhaseTransaction(env.ctx, 'phase-6-docs', PHASE.FINALIZATION, 'docs'))
        .rejects.toThrow(/Cannot accept unknown target transaction/);

      // Epoch still fails closed when only 1 of 2 tasks is complete
      await env.checkpoint.completeTask('task-1');
      await expect(finalizeEpochTransaction(env.ctx, 'phase-4-epoch-0', 0, ['task-1', 'task-2'], undefined, epochRef))
        .rejects.toThrow(/Cannot accept unknown target transaction/);

      // Once all epoch tasks are completed, finalizeEpochTransaction is idempotent
      await env.checkpoint.completeTask('task-2');
      await expect(
        finalizeEpochTransaction(env.ctx, 'phase-4-epoch-0', 0, ['task-1', 'task-2'], undefined, epochRef),
      ).resolves.toBeUndefined();
      expect(env.checkpoint.hasCompletedExecution(epochRef)).toBe(true);

      // Once phase is completed, finalizePhaseTransaction is idempotent
      await env.checkpoint.completePhase(PHASE.FINALIZATION, '/out/docs');
      await expect(
        finalizePhaseTransaction(env.ctx, 'phase-6-docs', PHASE.FINALIZATION, 'docs'),
      ).resolves.toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });

  it('updates metricsCount in memory without rewriting checkpoint files on every agent invocation', async () => {
    const env = await setupFlowTest(async () => ({
      agent: 'code-migrator', workItemId: 'task-1', exitCode: 0, success: true,
      timedOut: false, duration: 5, stdout: '', stderr: '', tokenUsage: { input: 10, output: 5 },
      outputPath: '', outputExists: false, extensions: {},
    }));

    try {
      let saveCalls = 0;
      const origSave = env.checkpoint.save.bind(env.checkpoint);
      env.checkpoint.save = async (st) => {
        saveCalls++;
        await origSave(st);
      };

      const inv = buildInvocation(
        env.ctx,
        'code-migrator',
        { contextPath: join(env.tempDir, 'ctx.json'), outputPath: join(env.tempDir, 'out.json') },
        PHASE.MIGRATION,
        'task-1',
      );
      await launchAgentWithEvents(env.ctx, inv);
      await launchAgentWithEvents(env.ctx, inv);
      await launchAgentWithEvents(env.ctx, inv);

      expect(saveCalls).toBe(0);
      expect(env.checkpoint.getState().metricsCount).toBe(3);

      const jsonl = await readFile(join(env.ctx.paths.metricsDir, 'invocations.jsonl'), 'utf-8');
      expect(jsonl.trim().split('\n')).toHaveLength(3);
    } finally {
      await env.cleanup();
    }
  });

  it('diffTreesUnified computes deterministic unified diffs with path filtering, empty/binary handling, and byte truncation', async () => {
    const root = await makeTempDir('aamf-native-unified-diff-');
    const { targetDir, mgr } = await openNativeManager(root);
    await mkdir(join(targetDir, 'src'), { recursive: true });
    await writeFile(join(targetDir, 'src', 'a.rs'), 'fn a() -> u32 {\n    1\n}\n', 'utf-8');
    await writeFile(join(targetDir, 'src', 'b.rs'), 'fn b() -> u32 {\n    2\n}\n', 'utf-8');
    await writeFile(join(targetDir, 'src', 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));

    const tree1 = await mgr.captureSnapshotTree();

    // Identical trees -> empty diff
    expect(await mgr.diffTreesUnified(tree1, tree1)).toEqual({ diff: '', truncated: false });

    await writeFile(join(targetDir, 'src', 'a.rs'), 'fn a() -> u32 {\n    42\n}\n', 'utf-8');
    await writeFile(join(targetDir, 'src', 'b.rs'), 'fn b() -> u32 {\n    99\n}\n', 'utf-8');
    await writeFile(join(targetDir, 'src', 'blob.bin'), Buffer.from([0x00, 0x05, 0x06, 0xfe]));
    const tree2 = await mgr.captureSnapshotTree();

    // Unfiltered diff includes all changed files (and binary marker cleanly)
    const full = await mgr.diffTreesUnified(tree1, tree2);
    expect(full.truncated).toBe(false);
    expect(full.diff).toContain('a/src/a.rs');
    expect(full.diff).toContain('-    1');
    expect(full.diff).toContain('+    42');
    expect(full.diff).toContain('a/src/b.rs');
    expect(full.diff).toContain('Binary files a/src/blob.bin and b/src/blob.bin differ');

    // Scoped path filter accepts relative & absolute inside targetRoot and ignores paths outside targetRoot
    const scoped = await mgr.diffTreesUnified(tree1, tree2, {
      paths: ['src/a.rs', join(targetDir, 'src', 'a.rs'), '../outside.rs', '/etc/passwd'],
    });
    expect(scoped.truncated).toBe(false);
    expect(scoped.diff).toContain('a/src/a.rs');
    expect(scoped.diff).not.toContain('a/src/b.rs');

    // All scoped paths outside targetRoot -> empty diff (never leaks full-tree diff)
    expect(await mgr.diffTreesUnified(tree1, tree2, { paths: ['../outside.rs', '/etc/passwd'] })).toEqual({
      diff: '',
      truncated: false,
    });

    // Huge diff truncated strictly within maxBytes with explicit notice
    await writeFile(
      join(targetDir, 'src', 'a.rs'),
      Array.from({ length: 200 }, (_, i) => `fn line_${i}() -> &'static str { "${'α'.repeat(30)}" }`).join('\n') + '\n',
      'utf-8',
    );
    const tree3 = await mgr.captureSnapshotTree();
    const capped = await mgr.diffTreesUnified(tree1, tree3, { paths: ['src/a.rs'], maxBytes: 400 });
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(capped.diff, 'utf-8')).toBeLessThanOrEqual(400);
    expect(capped.diff).toContain('diff truncated at 400 bytes');
    expect(capped.diff).not.toContain('\uFFFD');
  });

  it('batches blobs for multi-file binary/empty/symlink trees and verifies private directories via matchesSnapshotTreeFrom', async () => {
    const root = await makeTempDir('aamf-native-batch-');
    const { targetDir, stateDir, mgr } = await openNativeManager(root);
    await mkdir(join(targetDir, 'src'), { recursive: true });
    const binary = Buffer.from([0x00, 0x0a, 0x0d, 0xff, 0x42, 0x00, 0x7f]);
    await writeFile(join(targetDir, 'src', 'empty.bin'), Buffer.alloc(0));
    await writeFile(join(targetDir, 'src', 'raw.bin'), binary);
    await writeFile(join(targetDir, 'src', 'raw-copy.bin'), binary);
    await writeFile(join(targetDir, 'src', 'code.rs'), 'pub fn ok() -> u8 { 1 }\n', 'utf-8');
    await symlink('code.rs', join(targetDir, 'src', 'alias.rs'));

    const tree = await mgr.captureSnapshotTree();

    const privateDir = join(stateDir, 'workspaces', 'batch-check', 'target');
    await mgr.materializeTreeToDirectory(tree, privateDir);
    expect(await readFile(join(privateDir, 'src', 'empty.bin'))).toEqual(Buffer.alloc(0));
    expect(await readFile(join(privateDir, 'src', 'raw.bin'))).toEqual(binary);
    expect(await readFile(join(privateDir, 'src', 'raw-copy.bin'))).toEqual(binary);
    expect(await readlink(join(privateDir, 'src', 'alias.rs'))).toBe('code.rs');
    expect(await mgr.matchesSnapshotTreeFrom(privateDir, tree)).toBe(true);

    await writeFile(join(privateDir, 'src', 'raw.bin'), Buffer.from([1, 2, 3]));
    expect(await mgr.matchesSnapshotTreeFrom(privateDir, tree)).toBe(false);
    await expect(mgr.matchesSnapshotTreeFrom(root, tree)).rejects.toThrow(/Not a private materialization directory/);

    await writeFile(join(targetDir, 'src', 'raw.bin'), Buffer.from([9, 9]));
    await rm(join(targetDir, 'src', 'empty.bin'));
    await mgr.restoreSnapshotTree(tree);
    expect(await readFile(join(targetDir, 'src', 'empty.bin'))).toEqual(Buffer.alloc(0));
    expect(await readFile(join(targetDir, 'src', 'raw.bin'))).toEqual(binary);
    expect(await mgr.matchesSnapshotTree(tree)).toBe(true);
  });

  it('detects an ignored tracked file reappearing after the worker candidate deleted it', async () => {
    const root = await fs.realpath(await makeTempDir('aamf-native-compare-'));
    const targetRoot = join(root, 'target'), stateDir = join(root, 'state');
    await initRepo(targetRoot);
    await writeFile(join(targetRoot, '.gitignore'), 'base.txt\n');
    git(targetRoot, 'add', '.gitignore');
    git(targetRoot, 'commit', '-qm', 'ignore the already tracked file');
    const run = await NativeGitRun.open({ targetRoot, stateDir, projectName: 'compare', autoInit: false,
      authorName: 'AAMF Test', authorEmail: 'aamf-test@local.invalid' }, false);
    const mgr = new TargetChangeSetManager(run.controlDir, stateDir, createSilentLogger(root), undefined, run);
    const worker = join(stateDir, 'workspaces', 'compare', 'target');
    const base = await run.verified();
    await mgr.materializeTreeToDirectory(base.tree, worker, base.commit);
    await rm(join(worker, 'base.txt'));
    const deleted = await mgr.captureSnapshotTreeFrom(worker);
    expect(await mgr.matchesSnapshotTreeFrom(worker, deleted)).toBe(true);
    await writeFile(join(worker, 'base.txt'), 'unexpected verifier output\n');
    expect(await mgr.matchesSnapshotTreeFrom(worker, deleted)).toBe(false);
  });
});
