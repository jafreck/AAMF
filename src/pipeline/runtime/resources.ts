/**
 * Runtime resource construction, lock acquisition, and teardown helpers.
 *
 * @module pipeline/runtime/resources
 */

import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  SourceIndexService,
  TargetIndexService,
  type TargetIndexServiceOptions,
} from '../../analysis/index.js';
import {
  AgentLauncher,
  PromptAssembler,
  type AgentBackendAdapter,
  type McpServerConfig,
} from '../../agents/index.js';
import { resolveTargetLanguagePack } from '../../languages/registry.js';
import type { Logger } from '../../logging/logger.js';
import { ProgressReporter } from '../../observability/index.js';
import { migrationPolicy, type MigrationPolicy } from '../../policy/index.js';
import type { MigrationSpec, SandboxExecutor } from '../../spec/index.js';
import {
  bestEffortCleanup,
  bestEffortObservability,
  formatErrorMessage,
} from '../../util/error-policy.js';
import { fileExists } from '../../util/fs.js';
import {
  BASELINE_MANIFEST_FILENAME,
  ObligationLedger,
  OracleRunner,
} from '../../verification/index.js';
import { VerificationService } from '../../verification/workspace/gates.js';
import {
  GitWorkspaceRepo,
  MergeQueue,
  RunLedger,
  RunLockSet,
  SandboxService,
  WorktreePool,
  type FaultInjector,
  type GitWorkspaceRepoOptions,
  type WorkspaceGitRepo,
  type WorkspaceWorktreePool,
  type WorktreePoolOptions,
} from '../../workspace/index.js';
import { createLanguageExcludeMatcher } from '../../workspace/paths.js';
import type { PipelineContext } from './context.js';
import type { StopBoundary } from './contracts.js';

export interface RuntimeResourceOptions {
  readonly migrationPolicy?: MigrationPolicy;
  readonly sandbox?: SandboxExecutor;
  readonly sourceIndexService?: Pick<SourceIndexService, 'index'>;
  readonly backend?: AgentBackendAdapter;
  readonly templateRoot?: string;
  readonly targetLockDir?: string;
  readonly enableTargetIndex?: boolean;
  readonly targetIndexOptions?: Partial<TargetIndexServiceOptions>;
  readonly maxTransportRetries?: number;
  readonly faultInjector?: FaultInjector;
  readonly createGitRepo?: (options: GitWorkspaceRepoOptions) => WorkspaceGitRepo;
  readonly createWorktreePool?: (options: WorktreePoolOptions) => WorkspaceWorktreePool;
}

export interface OpenedRuntimeResources {
  readonly gitRepo: WorkspaceGitRepo;
  readonly ledger: RunLedger;
  readonly worktreePool: WorkspaceWorktreePool;
  readonly targetIndex?: TargetIndexService;
  readonly ctx: PipelineContext;
}

export interface OpenResourcesInput {
  readonly runId: string;
  readonly spec: MigrationSpec;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly logger: Logger;
  readonly runtimeOptions: RuntimeResourceOptions;
  readonly until?: StopBoundary;
  readonly signal?: AbortSignal;
  readonly taskGuidanceOverrides?: Readonly<Record<string, string>>;
  readonly freezeExistingBaseline?: boolean;
  readonly sessionId?: string;
  readonly fromSafePoint?: string;
}

export function computeSpecPlanHash(spec: MigrationSpec, runId: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ runId, projectName: spec.projectName, source: spec.source, target: spec.target }))
    .digest('hex');
}

export async function acquireRunLocks(params: {
  readonly stateDir: string;
  readonly spec: MigrationSpec;
  readonly runId: string;
  readonly targetLockDir?: string;
  readonly logger: Logger;
}): Promise<RunLockSet> {
  return RunLockSet.acquire({
    stateDir: params.stateDir,
    targetPath: params.spec.target.outputPath,
    projectName: params.spec.projectName,
    runId: params.runId,
    targetLockDir: params.targetLockDir,
    logger: params.logger,
  });
}

export async function openRuntimeResources(
  input: OpenResourcesInput,
): Promise<OpenedRuntimeResources> {
  const { runId, spec, stateDir, dbPath, logger, runtimeOptions } = input;
  const languagePack = resolveTargetLanguagePack(spec.target.language, spec.languages);
  const excludeMatcher = createLanguageExcludeMatcher(languagePack);

  const gitRepoOpts: GitWorkspaceRepoOptions = {
    targetRoot: spec.target.outputPath,
    stateDir,
    runId,
    authorName: spec.target.git.authorName,
    authorEmail: spec.target.git.authorEmail,
    autoInit: spec.target.git.autoInit,
    ...(runtimeOptions.faultInjector ? { faultInjector: runtimeOptions.faultInjector } : {}),
  };
  const gitRepo = runtimeOptions.createGitRepo
    ? runtimeOptions.createGitRepo(gitRepoOpts)
    : new GitWorkspaceRepo(gitRepoOpts);
  const gitDir = await gitRepo.ensureRepository();

  const ledger = new RunLedger(dbPath, {
    onWarn: (msg) => logger.warn(msg),
  });
  let targetIndex: TargetIndexService | undefined;
  try {
    const worktreePoolOpts: WorktreePoolOptions = {
      gitDir,
      stateDir,
      runId,
    };
    const worktreePool = runtimeOptions.createWorktreePool
      ? runtimeOptions.createWorktreePool(worktreePoolOpts)
      : new WorktreePool(worktreePoolOpts);

    const existingBaselineDir = join(stateDir, 'oracle-baseline');
    const baselineAlreadyFrozen =
      (input.freezeExistingBaseline ?? true)
      && (await fileExists(join(existingBaselineDir, BASELINE_MANIFEST_FILENAME)));
    const sandbox: SandboxExecutor =
      runtimeOptions.sandbox
      ?? new SandboxService({
        confinementEnabled: spec.pipeline.confinement.enabled,
        protectedRoots: {
          operatorRoot: resolve(spec.target.outputPath),
          gitDir,
          stateDir,
          sourceRoot: resolve(spec.source.path),
          ...(baselineAlreadyFrozen ? { oracleBaselineDir: existingBaselineDir } : {}),
        },
        scratchBaseDir: join(stateDir, 'sandbox-scratch'),
      });

    const progress = new ProgressReporter({
      projectName: spec.projectName,
      runId,
      maxWorkers: spec.agents.concurrency,
      maxConvergenceRounds: spec.verification.maxConvergenceRounds,
      wideUnit: spec.pipeline.wideUnit,
    });

    const promptAssembler = new PromptAssembler(spec, {
      templateRoot: runtimeOptions.templateRoot,
    });

    const launcher = new AgentLauncher({
      spec,
      sandbox,
      logger,
      backend: runtimeOptions.backend,
      agentLogDir: join(stateDir, 'logs', 'agents'),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      maxTransportRetries: runtimeOptions.maxTransportRetries,
      initialTokenUsage:
        spec.agents.tokenBudget === undefined ? undefined : ledger.getTokenBudgetUsage(),
      onInvocationStart: (record) => ledger.beginInvocation(record),
      onActiveCountChange: async (count) => {
        progress.setActiveWorkers(count);
        await bestEffortObservability(
          'write active-worker JSON progress snapshot',
          () => progress.writeJsonSnapshot(stateDir),
          logger,
        );
      },
      onInvocation: (record) => {
        ledger.recordInvocation({
          ...record,
          durationMs: Math.round(record.durationMs),
        });
        progress.recordInvocation(record);
      },
    });

    const mergeQueue = new MergeQueue({
      gitRepo,
      ledger,
      worktreePool,
      languagePack,
      excludeMatcher,
      logger,
    });

    const oracleRunner = new OracleRunner(
      sandbox,
      spec.oracle,
      spec.verification.commandTimeoutMs,
    );

    const obligationLedger = new ObligationLedger({
      waivers: spec.policy.waivers,
      initialRecords: ledger.listObligations(),
    });

    const registerLoopbackPort = (url: string | null | undefined): void => {
      if (!url || !(sandbox instanceof SandboxService)) return;
      try {
        const parsed = new URL(url);
        if (parsed.port) {
          sandbox.addAllowedLoopbackPort(Number(parsed.port));
        }
      } catch {
        // Ignore non-URL MCP strings
      }
    };

    const enableTargetIndex =
      runtimeOptions.enableTargetIndex ?? (spec.agents.runtime !== 'replay');
    if (enableTargetIndex) {
      const userOnServerStarted = runtimeOptions.targetIndexOptions?.onServerStarted;
      targetIndex = new TargetIndexService({
        dbPath: join(stateDir, 'kb-target.db'),
        targetRoot: spec.target.outputPath,
        gitRepo,
        getCurrentGeneration: () => ledger.getRunMeta()?.generation ?? 0,
        targetLanguage: spec.target.language,
        customPacks: spec.languages,
        logger,
        ...runtimeOptions.targetIndexOptions,
        onServerStarted: (url) => {
          registerLoopbackPort(url);
          userOnServerStarted?.(url);
        },
      });
    }

    const startSpan: NonNullable<PipelineContext['startSpan']> = (spanInput) => {
      try {
        return ledger.startSpan({
          ...spanInput,
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          generation: spanInput.generation ?? (ledger.getRunMeta()?.generation ?? 0),
        });
      } catch (error) {
        logger.debug(`Failed to start telemetry span: ${formatErrorMessage(error)}`);
        return '';
      }
    };
    const endSpan: NonNullable<PipelineContext['endSpan']> = (spanId, status, meta) => {
      if (!spanId) return;
      try {
        ledger.endSpan(spanId, { status, ...(meta !== undefined ? { meta } : {}) });
      } catch (error) {
        logger.debug(`Failed to close telemetry span ${spanId}: ${formatErrorMessage(error)}`);
      }
    };
    const withSpan: NonNullable<PipelineContext['withSpan']> = async (spanInput, fn) => {
      const spanId = startSpan(spanInput);
      try {
        const value = await fn(spanId);
        endSpan(spanId, 'ok');
        return value;
      } catch (err) {
        const isCancelled =
          Boolean(input.signal?.aborted)
          || (err instanceof Error && /\b(?:cancelled|canceled|aborted)\b/i.test(err.message));
        endSpan(spanId, isCancelled ? 'cancelled' : 'failed', {
          error: formatErrorMessage(err),
        });
        throw err;
      }
    };

    const ctx: PipelineContext = {
      spec,
      runId,
      stateDir,
      gitRepo,
      ledger,
      sandbox,
      worktreePool,
      mergeQueue,
      promptAssembler,
      launcher,
      languagePack,
      verification: new VerificationService({ spec, sandbox, languagePack, signal: input.signal }),
      migrationPolicy: runtimeOptions.migrationPolicy ?? migrationPolicy,
      oracleRunner,
      obligationLedger,
      progress,
      logger,
      targetIndex,
      sourceIndexService: runtimeOptions.sourceIndexService,
      excludeMatcher,
      until: input.until,
      signal: input.signal,
      taskGuidanceOverrides: input.taskGuidanceOverrides,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.fromSafePoint !== undefined ? { fromSafePoint: input.fromSafePoint } : {}),
      startSpan,
      endSpan,
      withSpan,
      getGeneration: () => ledger.getRunMeta()?.generation ?? 0,
      getRunPlanHash: () => ledger.getRunMeta()?.planHash ?? computeSpecPlanHash(spec, runId),
      getMcpServers: () => {
        const servers: Record<string, McpServerConfig> = {};
        if (ctx.sourceIndex?.mcpUrl) {
          servers['aamf-kb'] = { type: 'http', url: ctx.sourceIndex.mcpUrl };
        }
        if (targetIndex?.mcpUrl) {
          servers['aamf-kb-target'] = { type: 'http', url: targetIndex.mcpUrl };
        }
        return Object.keys(servers).length > 0 ? servers : undefined;
      },
    };

    return { gitRepo, ledger, worktreePool, targetIndex, ctx };
  } catch (error) {
    if (targetIndex) {
      await bestEffortCleanup('close target index after open failure', () => targetIndex!.close(), logger);
    }
    ledger.close();
    throw error;
  }
}

export async function closeRuntimeResources(
  resources: Pick<OpenedRuntimeResources, 'ledger' | 'targetIndex' | 'ctx'>,
  logger: Logger,
): Promise<void> {
  if (resources.ctx.sourceIndex) {
    await bestEffortCleanup('close source index', () => resources.ctx.sourceIndex!.close(), logger);
  }
  if (resources.targetIndex) {
    await bestEffortCleanup('close target index', () => resources.targetIndex!.close(), logger);
  }
  resources.ledger.close();
}
