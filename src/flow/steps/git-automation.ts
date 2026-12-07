/**
 * User-visible Git publication helpers, strictly separated from durable
 * transaction acceptance.
 *
 * Only the runtime publishes commits, and only after a validation unit's
 * transaction has been durably accepted in the shadow-Git journal. Commits
 * stage ONLY the exact accepted change set (`baselineTree -> candidateTree`).
 * Publication failures preserve accepted work and block advancement rather
 * than rolling back accepted code.
 */

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { MigrationTask } from '../../agents/types.js';
import type { MigrationConfig } from '../../config/schema.js';
import { spawnWithTimeout, resolveCommandPath } from '../../util/process.js';
import { ensureDir, atomicWrite, fileExists } from '../../util/fs.js';
import { computeEpochPlanFingerprint } from '../../core/checkpoint.js';
import {
  resolveCanonicalPath,
  type TransactionAcceptResult,
  type EpochSeal,
  type TransactionCompletionRef,
} from '../../core/target-change-set.js';
import { gitignoreForLanguage } from '../../util/gitignore-templates.js';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseId } from '../phases.js';
import { getRuntimeTimeout } from './model-routing.js';

export class GitPublicationError extends Error {
  constructor(
    public readonly scopeId: string,
    message: string,
  ) {
    super(
      `Git publication failed for already-accepted transaction "${scopeId}": ${message}. ` +
      'Accepted changes are preserved on disk; resolve the Git repository issue and resume to complete publication.',
    );
    this.name = 'GitPublicationError';
  }
}

export function isGitAutomationEnabled(ctx: MigrationFlowContext): boolean {
  return ctx.config.target.git.enabled === true;
}

/**
 * Validate that Git automation settings are compatible with the configured
 * Phase 4 execution mode.
 *
 * When `target.git.enabled === true`, automatic Git publication requires a
 * clean working tree across resumes and commits per accepted transaction.
 * Leaving `target.git.commitPerTask === false` in `per-task` mode skips
 * publishing accepted tasks, leaving uncommitted files in the working tree
 * that break subsequent resume preconditions.
 */
export function assertValidGitConfiguration(config: MigrationConfig): void {
  const gitCfg = config.target.git;
  if (gitCfg.enabled !== true) return;
  const executionMode = config.pipeline.migration.mode;
  if (executionMode === 'per-task' && gitCfg.commitPerTask === false) {
    throw new Error(
      'Invalid Git automation configuration: target.git.enabled=true with target.git.commitPerTask=false ' +
      'is incompatible with pipeline.migration.mode="per-task" because uncommitted per-task changes leave the target working tree dirty across resume. ' +
      'Set target.git.commitPerTask=true, switch to pipeline.migration.mode="sync-epoch", or set target.git.enabled=false.',
    );
  }
}

async function runGit(
  ctx: MigrationFlowContext,
  args: string[],
): Promise<{ success: boolean; stdout: string; stderr: string; exitCode: number }> {
  try {
    const resolvedPath = ctx.launcher.getResolvedPath()
      ?? await resolveCommandPath(ctx.config.environment);
    const result = await spawnWithTimeout('git', args, {
      cwd: ctx.config.target.outputPath,
      timeout: getRuntimeTimeout(ctx),
      env: {
        ...process.env,
        ...(resolvedPath ? { PATH: resolvedPath } : {}),
      },
    });
    return {
      success: result.exitCode === 0 && !result.killed,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
    };
  } catch (err) {
    return {
      success: false,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: -1,
    };
  }
}

async function filterIgnoredPaths(
  ctx: MigrationFlowContext,
  relPaths: readonly string[],
): Promise<string[]> {
  if (relPaths.length === 0) return [];
  const resolvedPath = ctx.launcher.getResolvedPath()
    ?? await resolveCommandPath(ctx.config.environment);

  const ignored = await new Promise<Set<string>>((resolvePromise) => {
    const child = spawn('git', ['check-ignore', '-z', '--stdin'], {
      cwd: ctx.config.target.outputPath,
      env: {
        ...process.env,
        ...(resolvedPath ? { PATH: resolvedPath } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => resolvePromise(new Set()));
    child.on('close', (code) => {
      // git check-ignore exits 0 when matches found, 1 when none ignored.
      if (code !== 0) {
        resolvePromise(new Set());
        return;
      }
      const names = Buffer.concat(chunks).toString('utf-8').split('\0').filter(Boolean);
      resolvePromise(new Set(names));
    });
    child.stdin.end(relPaths.join('\0') + '\0');
  });

  return relPaths.filter(path => !ignored.has(path));
}

export async function ensureGitRepositoryReady(
  ctx: MigrationFlowContext,
  options: { requireCleanExisting?: boolean } = {},
): Promise<void> {
  if (!isGitAutomationEnabled(ctx)) return;
  assertValidGitConfiguration(ctx.config);
  const gitCfg = ctx.config.target.git;
  await ensureDir(ctx.config.target.outputPath);
  const outputPath = await resolveCanonicalPath(ctx.config.target.outputPath);
  const probe = await runGit(ctx, ['rev-parse', '--show-toplevel']);
  const alreadyInitialized = probe.success && (await resolveCanonicalPath(probe.stdout.trim())) === outputPath;

  if (!alreadyInitialized) {
    if (!gitCfg?.autoInit) {
      throw new Error(
        `Automatic Git publication is enabled for ${ctx.config.target.outputPath}, ` +
        'but it is not a Git repository and target.git.autoInit is false.',
      );
    }
    const init = await runGit(ctx, ['init']);
    if (!init.success) {
      throw new Error(`Failed to initialize target Git repository: ${init.stderr || init.stdout}`);
    }
    const userName = await runGit(ctx, ['config', 'user.name', gitCfg.authorName]);
    if (!userName.success) {
      throw new Error(`Failed to configure target Git user.name: ${userName.stderr || userName.stdout}`);
    }
    const userEmail = await runGit(ctx, ['config', 'user.email', gitCfg.authorEmail]);
    if (!userEmail.success) {
      throw new Error(`Failed to configure target Git user.email: ${userEmail.stderr || userEmail.stdout}`);
    }
    ctx.logger.info(`Initialized git repository at ${ctx.config.target.outputPath}`);

    const gitignorePath = join(outputPath, '.gitignore');
    if (!(await fileExists(gitignorePath))) {
      const content = gitignoreForLanguage(ctx.config.target.language);
      await atomicWrite(gitignorePath, content);
      ctx.logger.info(`Wrote .gitignore for "${ctx.config.target.language}"`);
      const addIgnore = await runGit(ctx, ['add', '--', '.gitignore']);
      if (addIgnore.success) {
        await runGit(ctx, ['commit', '--no-verify', '-m', 'aamf: initialize target repository']);
      }
    }
    return;
  }

  if (options.requireCleanExisting) {
    const status = await runGit(ctx, ['status', '--porcelain']);
    if (!status.success) {
      throw new Error(`Unable to inspect target Git status: ${status.stderr || status.stdout}`);
    }
    if (status.stdout.trim().length > 0) {
      const cpState = ctx.checkpoint.getState();
      const openEpoch = cpState.openEpochRecovery;
      const acceptedOid = openEpoch?.integratedTreeOid ?? cpState.acceptedWorkingTreeOid;
      if (acceptedOid && ctx.targetChanges) {
        const staged = await runGit(ctx, ['diff', '--cached', '--name-only']);
        const hasStagedChanges = !staged.success || staged.stdout.trim().length > 0;
        if (!hasStagedChanges) {
          const planOk = !openEpoch || !cpState.frozenEpochPlan || cpState.frozenEpochPlan.length === 0
            || computeEpochPlanFingerprint(cpState.frozenEpochPlan) === openEpoch.planFingerprint;
          const treeExists = planOk ? await ctx.targetChanges.hasTreeObject(acceptedOid) : false;
          if (treeExists) {
            if (openEpoch?.gitFingerprint) {
              await ctx.targetChanges.assertGitMetadataUnchanged(
                `phase-4-epoch-${openEpoch.epochIndex}`,
                openEpoch.gitFingerprint,
              );
            }
            const currentTreeOid = await ctx.targetChanges.captureSnapshotTree();
            if (currentTreeOid === acceptedOid) {
              ctx.logger.info(
                `Target working tree matches accepted mid-epoch shadow-Git checkpoint (${acceptedOid.slice(0, 12)}); continuing resume`,
              );
              return;
            }
          }
        }
      }
      throw new Error(
        `Automatic Git publication requires a clean initial working tree and index in ${ctx.config.target.outputPath}. ` +
        'Commit or stash existing target changes, or set target.git.enabled=false (shadow-Git snapshots will still protect dirty files).',
      );
    }
  }
}

/**
 * Publish a durably accepted transaction as a user-visible Git commit
 * containing ONLY the accepted transaction's exact change set.
 *
 * Idempotent across crash recovery: if the journal already records
 * `status === 'published'` or `HEAD` already holds the exact commit with no
 * remaining accepted diff, no duplicate commit is created.
 */
export async function publishAcceptedTransaction(
  ctx: MigrationFlowContext,
  scopeId: string,
  options?: { commitMessage?: string; allowEmpty?: boolean },
): Promise<string | undefined> {
  if (!isGitAutomationEnabled(ctx)) return undefined;

  return ctx.gitLimiter(async () => {
    const entry = await ctx.targetChanges.getJournalEntry(scopeId);
    if (!entry) {
      throw new GitPublicationError(scopeId, 'transaction journal entry not found');
    }
    if (entry.status === 'active') {
      throw new GitPublicationError(scopeId, 'refusing to publish an unaccepted transaction');
    }
    if (entry.status === 'published') {
      return entry.publication?.publishedCommitSha;
    }

    const commitMessage = options?.commitMessage ?? entry.publication?.commitMessage;
    if (!commitMessage) {
      throw new GitPublicationError(scopeId, 'missing commit message for accepted publication');
    }
    const allowEmpty = options?.allowEmpty ?? entry.publication?.allowEmpty ?? false;
    const changedPaths = entry.changedPaths ?? [];
    try {
      await ensureGitRepositoryReady(ctx);
    } catch (err) {
      throw new GitPublicationError(scopeId, err instanceof Error ? err.message : String(err));
    }

    // Stage ONLY the exact paths in the accepted transaction diff (excluding .gitignore'd paths).
    const publicationPaths = await filterIgnoredPaths(ctx, changedPaths);
    const alreadyCommitted = await ctx.targetChanges.provenPublicationCommit(entry, publicationPaths);
    if (alreadyCommitted) {
      await ctx.targetChanges.markPublished(scopeId, alreadyCommitted);
      return alreadyCommitted;
    }
    const verifyIndex = (paths?: readonly string[]) => ctx.targetChanges.verifyPublicationIndex(entry, paths).catch((err: unknown) => {
      throw new GitPublicationError(scopeId, err instanceof Error ? err.message : String(err));
    });
    const provenStaged = await verifyIndex();
    const stageablePaths = publicationPaths.filter(path => !provenStaged.has(path));
    const chunkSize = 200;
    for (let i = 0; i < stageablePaths.length; i += chunkSize) {
      const chunk = stageablePaths.slice(i, i + chunkSize);
      const add = await runGit(ctx, ['add', '-A', '--', ...chunk]);
      if (!add.success) {
        throw new GitPublicationError(scopeId, `unable to stage accepted change set: ${add.stderr || add.stdout}`);
      }
    }

    await verifyIndex(publicationPaths);
    const staged = await runGit(ctx, ['diff', '--cached', '--name-only']);
    if (!staged.success) {
      throw new GitPublicationError(scopeId, `unable to inspect staged accepted changes: ${staged.stderr || staged.stdout}`);
    }
    const stagedCount = staged.stdout.split('\n').filter(Boolean).length;

    if (stagedCount === 0 && !allowEmpty) {
      await ctx.targetChanges.markPublished(scopeId, undefined);
      return undefined;
    }

    const commitArgs = allowEmpty && stagedCount === 0
      ? ['commit', '--no-verify', '--allow-empty', '-m', commitMessage]
      : ['commit', '--no-verify', '-m', commitMessage];
    const commit = await runGit(ctx, commitArgs);
    if (!commit.success) {
      throw new GitPublicationError(scopeId, `git commit failed: ${commit.stderr || commit.stdout}`);
    }

    const headSha = await runGit(ctx, ['rev-parse', 'HEAD']);
    const sha = headSha.success ? headSha.stdout.trim() : undefined;
    await ctx.targetChanges.markPublished(scopeId, sha);
    ctx.logger.info(`Published accepted git commit (${stagedCount} file(s)): ${commitMessage}`);
    return sha;
  });
}

/**
 * Complete the acceptance -> optional publication -> completion checkpoint ->
 * durable Cadre execution reconciliation -> release protocol for a validated
 * transaction.
 *
 * Safely idempotent when the journal has already been released AND the
 * transaction's tasks/phase/execution node are already durably recorded as
 * completed in the checkpoint; still fails closed when an unaccepted or
 * incomplete transaction is unexpectedly missing.
 */
export async function finalizeAcceptedTransaction(
  ctx: MigrationFlowContext,
  scopeId: string,
  options: {
    commitMessage: string;
    allowEmpty?: boolean;
    publish?: boolean;
    onBeforeRelease?: (accepted: TransactionAcceptResult) => Promise<void>;
    completionRef?: TransactionCompletionRef;
    isAlreadyCompleted?: () => boolean;
    diffBaselineTree?: string;
    validatedTaskIds?: string[];
    epochSeal?: EpochSeal;
  },
): Promise<TransactionAcceptResult | undefined> {
  const existingEntry = await ctx.targetChanges.getJournalEntry(scopeId);
  if (!existingEntry) {
    const alreadyCompleted = Boolean(options.isAlreadyCompleted?.())
      || Boolean(options.completionRef && ctx.checkpoint.hasCompletedExecution(options.completionRef));
    if (alreadyCompleted) {
      if (options.completionRef && !ctx.checkpoint.hasCompletedExecution(options.completionRef)) {
        await ctx.checkpoint.recordCompletedExecution(options.completionRef);
      }
      ctx.logger.debug(
        `Target transaction ${scopeId} is already durably finalized and released; skipping duplicate finalization`,
      );
      return undefined;
    }
  }

  const resolvedCompletionRef = options.completionRef ?? existingEntry?.completionRef;
  const shouldPublish = options.publish ?? isGitAutomationEnabled(ctx);
  const accepted = await ctx.targetChanges.accept(
    scopeId,
    {
      ...(shouldPublish
        ? { publish: { commitMessage: options.commitMessage, allowEmpty: options.allowEmpty ?? false } }
        : {}),
      ...(resolvedCompletionRef ? { completionRef: resolvedCompletionRef } : {}),
      ...(options.diffBaselineTree ? { diffBaselineTree: options.diffBaselineTree } : {}),
      validatedTaskIds: options.validatedTaskIds,
      epochSeal: options.epochSeal,
    },
  );
  if (shouldPublish) {
    await publishAcceptedTransaction(ctx, scopeId, {
      commitMessage: options.commitMessage,
      allowEmpty: options.allowEmpty ?? false,
    });
  }
  if (options.onBeforeRelease) {
    await options.onBeforeRelease(accepted);
  }
  if (resolvedCompletionRef) {
    await ctx.checkpoint.recordCompletedExecution(resolvedCompletionRef);
  }
  await ctx.targetChanges.release(scopeId);
  return accepted;
}

export async function finalizePhaseTransaction(
  ctx: MigrationFlowContext,
  scopeId: string,
  phase: PhaseId,
  description: string,
  onBeforeRelease?: (accepted: TransactionAcceptResult) => Promise<void>,
  completionRef?: TransactionCompletionRef,
): Promise<TransactionAcceptResult | undefined> {
  return finalizeAcceptedTransaction(ctx, scopeId, {
    commitMessage: `aamf: phase ${phase} - ${description}`,
    allowEmpty: false,
    onBeforeRelease,
    completionRef,
    isAlreadyCompleted: () => ctx.checkpoint.getCompletedPhases().includes(phase),
  });
}

export async function finalizeTaskTransaction(
  ctx: MigrationFlowContext,
  scopeId: string,
  task: MigrationTask,
  onBeforeRelease?: (accepted: TransactionAcceptResult) => Promise<void>,
  completionRef?: TransactionCompletionRef,
): Promise<TransactionAcceptResult | undefined> {
  const publish = isGitAutomationEnabled(ctx) && ctx.config.target.git.commitPerTask !== false;
  const allowEmpty = ctx.config.target.git.allowEmptyTaskCommits ?? true;
  return finalizeAcceptedTransaction(ctx, scopeId, {
    commitMessage: `aamf: complete ${task.id} - ${task.name}`,
    allowEmpty,
    publish,
    onBeforeRelease,
    completionRef,
    isAlreadyCompleted: () => ctx.checkpoint.getState().completedTasks.includes(task.id),
  });
}

export async function finalizeEpochTransaction(
  ctx: MigrationFlowContext,
  scopeId: string,
  epochIndex: number,
  taskIds: string[],
  onBeforeRelease?: (accepted: TransactionAcceptResult) => Promise<void>,
  completionRef?: TransactionCompletionRef,
  options?: { diffBaselineTree?: string; epochSeal?: EpochSeal },
): Promise<TransactionAcceptResult | undefined> {
  const taskList = taskIds.join(', ');
  return finalizeAcceptedTransaction(ctx, scopeId, {
    commitMessage: `aamf: epoch ${epochIndex} — ${taskIds.length} task(s) [${taskList}]`,
    allowEmpty: false,
    onBeforeRelease,
    completionRef,
    diffBaselineTree: options?.diffBaselineTree,
    validatedTaskIds: taskIds,
    epochSeal: options?.epochSeal,
    isAlreadyCompleted: () => {
      if (taskIds.length === 0) return false;
      const completed = new Set(ctx.checkpoint.getState().completedTasks);
      return taskIds.every(id => completed.has(id));
    },
  });
}
