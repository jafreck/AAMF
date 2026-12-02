/**
 * Git automation helpers for target repository initialization and
 * validated phase/task/wave commits.
 */

import { join, resolve } from 'node:path';
import type { AgentName, MigrationTask } from '../../agents/types.js';
import { spawnWithTimeout, resolveCommandPath } from '../../util/process.js';
import { ensureDir, atomicWrite, fileExists } from '../../util/fs.js';
import { gitignoreForLanguage } from '../../util/gitignore-templates.js';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseId } from '../phases.js';
import { getRuntimeTimeout } from './model-routing.js';

export function isGitAutomationEnabled(ctx: MigrationFlowContext): boolean {
  return ctx.config.options.git?.enabled === true;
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
      stdout: result.stdout, stderr: result.stderr,
      exitCode: result.exitCode,
    };
  } catch (err) {
    return {
      success: false, stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: -1,
    };
  }
}

async function commitIfDirty(
  ctx: MigrationFlowContext,
  message: string,
  allowEmpty = false,
): Promise<void> {
  await ctx.gitLimiter(async () => {
    await ensureGitRepositoryReady(ctx);
    const status = await runGit(ctx, ['status', '--porcelain']);
    if (!status.success) {
      throw new Error(`Unable to inspect git status: ${status.stderr || status.stdout}`);
    }
    const hasChanges = !!status.stdout.trim();
    if (!hasChanges && !allowEmpty) return;
    if (hasChanges) {
      const add = await runGit(ctx, ['add', '-A']);
      if (!add.success) throw new Error(`Unable to stage target changes: ${add.stderr || add.stdout}`);
    }
    const staged = await runGit(ctx, ['diff', '--cached', '--name-only']);
    if (!staged.success) throw new Error(`Unable to inspect staged target changes: ${staged.stderr || staged.stdout}`);
    const stagedCount = staged.stdout.split('\n').filter(Boolean).length;
    if (stagedCount === 0 && !allowEmpty) return;
    const commitArgs = allowEmpty
      ? ['commit', '--allow-empty', '-m', message]
      : ['commit', '-m', message];
    const commit = await runGit(ctx, commitArgs);
    if (!commit.success) {
      throw new Error(`Git commit failed: ${commit.stderr || commit.stdout}`);
    }
    ctx.logger.info(`Created git commit (${stagedCount} file(s)): ${message}`);
  });
}

export async function ensureGitRepositoryReady(ctx: MigrationFlowContext): Promise<void> {
  if (!isGitAutomationEnabled(ctx)) return;
  const gitCfg = ctx.config.options.git;
  if (!gitCfg?.autoInit) return;
  await ensureDir(ctx.config.target.outputPath);
  const outputPath = resolve(ctx.config.target.outputPath);
  const probe = await runGit(ctx, ['rev-parse', '--show-toplevel']);
  const alreadyInitialized = probe.success && resolve(probe.stdout.trim()) === outputPath;
  if (!alreadyInitialized) {
    const init = await runGit(ctx, ['init']);
    if (!init.success) {
      throw new Error(`Failed to initialize target Git repository: ${init.stderr || init.stdout}`);
    }
    const userName = await runGit(ctx, ['config', 'user.name', gitCfg.authorName]);
    if (!userName.success) throw new Error(`Failed to configure target Git user.name: ${userName.stderr || userName.stdout}`);
    const userEmail = await runGit(ctx, ['config', 'user.email', gitCfg.authorEmail]);
    if (!userEmail.success) throw new Error(`Failed to configure target Git user.email: ${userEmail.stderr || userEmail.stdout}`);
    ctx.logger.info(`Initialized git repository at ${ctx.config.target.outputPath}`);
  }
  const gitignorePath = join(outputPath, '.gitignore');
  if (!(await fileExists(gitignorePath))) {
    const content = gitignoreForLanguage(ctx.config.target.language);
    await atomicWrite(gitignorePath, content);
    ctx.logger.info(`Wrote .gitignore for "${ctx.config.target.language}"`);
  }
}

export async function commitForAgent(
  ctx: MigrationFlowContext,
  agent: AgentName,
  phase: PhaseId,
  taskId?: string,
  detail?: string,
): Promise<void> {
  // Intentionally retained as a compatibility no-op while phase call sites
  // move to validated task/wave boundaries. Agents and individual attempts
  // must never make target changes durable before their quality gates pass.
  ctx.logger.debug(
    `Deferred commit for ${agent} (${taskId ? `task ${taskId}` : `phase ${phase}`}${detail ? `: ${detail}` : ''})`,
  );
}

export async function commitForPhase(
  ctx: MigrationFlowContext,
  phase: PhaseId,
  description: string,
): Promise<void> {
  if (!isGitAutomationEnabled(ctx)) return;
  await commitIfDirty(ctx, `aamf: phase ${phase} - ${description}`);
}

export async function commitForTask(ctx: MigrationFlowContext, task: MigrationTask): Promise<void> {
  if (!isGitAutomationEnabled(ctx) || !ctx.config.options.git?.commitPerTask) return;
  if (ctx.deferGitCommits) return;
  const allowEmpty = ctx.config.options.git?.allowEmptyTaskCommits ?? true;
  await commitIfDirty(ctx, `aamf: complete ${task.id} - ${task.name}`, allowEmpty);
}

export async function commitForWave(ctx: MigrationFlowContext, wave: number, taskIds: string[]): Promise<void> {
  if (!isGitAutomationEnabled(ctx)) return;
  const taskList = taskIds.join(', ');
  await commitIfDirty(ctx, `aamf: wave ${wave} — ${taskIds.length} task(s) [${taskList}]`);
}
