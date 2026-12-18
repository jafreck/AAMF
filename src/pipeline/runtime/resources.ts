/**
 * Runtime resource construction, lock acquisition, and teardown helpers.
 *
 * @module pipeline/runtime/resources
 */

import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { hostname } from 'node:os';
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
  type AgentLauncherOptions,
  type McpServerConfig,
} from '../../agents/index.js';
import { resolveTargetLanguagePack } from '../../languages/registry.js';
import type { Logger } from '../../logging/logger.js';
import { migrationPolicy, type MigrationPolicy } from '../../policy/index.js';
import type { MigrationSpec, SandboxExecutor } from '../../spec/index.js';
import {
  bestEffortCleanup,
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
  type SessionCommand,
  type WorkspaceGitRepo,
  type WorkspaceWorktreePool,
  type WorktreePoolOptions,
} from '../../workspace/index.js';
import { createLanguageExcludeMatcher } from '../../workspace/paths.js';
import type { RunLockSetOptions } from '../../workspace/run-lock.js';
import type { RunLedgerOptions } from '../../workspace/ledger/connection-options.js';
import { verificationProfileId } from '../convergence/helpers.js';
import type { ActivityContext, SpanResultSetter } from './capabilities.js';
import type { PipelineContext, RunTargetIndex } from './context.js';
import type { StopBoundary } from './contracts.js';
import type { PreflightOptions } from './preflight.js';

export interface RuntimeResourceOptions {
  readonly migrationPolicy?: MigrationPolicy;
  readonly sandbox?: SandboxExecutor;
  readonly sourceIndexService?: Pick<SourceIndexService, 'index'>;
  readonly backend?: AgentBackendAdapter;
  readonly templateRoot?: string;
  readonly targetLockDir?: string;
  readonly lockHost?: Pick<RunLockSetOptions, 'pid' | 'hostname' | 'isPidAlive' | 'findRepositoryRoot'>;
  readonly preflight?: PreflightOptions;
  readonly agentTiming?: Pick<AgentLauncherOptions, 'now' | 'sleep' | 'idGenerator'>;
  readonly ledger?: Pick<RunLedgerOptions, 'openConnection' | 'onWrite'>;
  readonly enableTargetIndex?: boolean;
  readonly targetIndexOptions?: Partial<TargetIndexServiceOptions>;
  readonly createTargetIndex?: (options: TargetIndexServiceOptions) => RunTargetIndex;
  readonly maxTransportRetries?: number;
  readonly faultInjector?: FaultInjector;
  readonly createGitRepo?: (options: GitWorkspaceRepoOptions) => WorkspaceGitRepo;
  readonly createWorktreePool?: (options: WorktreePoolOptions) => WorkspaceWorktreePool;
}

export interface OpenedRuntimeResources {
  readonly gitRepo: WorkspaceGitRepo;
  readonly ledger: RunLedger;
  readonly worktreePool: WorkspaceWorktreePool;
  readonly targetIndex?: RunTargetIndex;
  readonly ctx: PipelineContext;
  readonly closeDiagnostics: () => Promise<void>;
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
  readonly sessionId: string;
  readonly command: SessionCommand;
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
  readonly lockHost?: RuntimeResourceOptions['lockHost'];
  readonly logger: Logger;
}): Promise<RunLockSet> {
  return RunLockSet.acquire({
    stateDir: params.stateDir,
    targetPath: params.spec.target.outputPath,
    projectName: params.spec.projectName,
    runId: params.runId,
    targetLockDir: params.targetLockDir,
    logger: params.logger,
    ...params.lockHost,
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
  const ledger = new RunLedger(dbPath, {
    ...runtimeOptions.ledger,
    onWarn: (msg) => logger.warn(msg),
  });
  let targetIndex: RunTargetIndex | undefined;
  let owned = false;
  let closeDiagnostics: (() => Promise<void>) | undefined;
  const active = new AsyncLocalStorage<ActivityContext>();
  try {
    const meta = ledger.getRunMeta();
    if (!meta && (input.command === 'retry' || input.command === 'adopt')) {
      throw new Error(`Run ledger at ${dbPath} is uninitialized`);
    }
    ledger.startSession({
      sessionId: input.sessionId,
      command: input.command,
      generation: meta?.generation ?? 0,
      pid: runtimeOptions.lockHost?.pid ?? process.pid,
      hostname: runtimeOptions.lockHost?.hostname ?? hostname(),
      configuration: {
        projectName: spec.projectName,
        maxWorkers: spec.agents.concurrency,
        maxConvergenceRounds: spec.verification.maxConvergenceRounds,
        wideUnit: spec.pipeline.wideUnit,
        agentRuntime: spec.agents.runtime,
        until: input.until ?? 'final',
        verificationProfileId: verificationProfileId(spec),
      },
      ...(input.fromSafePoint !== undefined ? { fromSafePoint: input.fromSafePoint } : {}),
    }, runId);
    owned = true;
    closeDiagnostics = logger.ownRunDiagnostics(join(stateDir, 'logs'), () => ({
      runId, sessionId: input.sessionId, generation: active.getStore()?.generation ?? ledger.getRunMeta()?.generation,
      ...active.getStore(),
    }));
    const gitDir = await gitRepo.ensureRepository();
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

    const promptAssembler = new PromptAssembler(spec, {
      templateRoot: runtimeOptions.templateRoot,
    });

    const launcher = new AgentLauncher({
      spec,
      sandbox,
      logger,
      backend: runtimeOptions.backend,
      agentLogDir: join(stateDir, 'logs', 'agents'),
      stateDir,
      sessionId: input.sessionId,
      maxTransportRetries: runtimeOptions.maxTransportRetries,
      ...runtimeOptions.agentTiming,
      initialTokenUsage:
        spec.agents.tokenBudget === undefined ? undefined : ledger.getTokenBudgetUsage(),
      onInvocationStart: (record) => ledger.beginInvocation(record),
      onInvocation: (record) => {
        ledger.recordInvocation({
          ...record,
          durationMs: Math.round(record.durationMs),
        });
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
      const createTargetIndex = runtimeOptions.createTargetIndex ?? (options => new TargetIndexService(options));
      targetIndex = createTargetIndex({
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

    const startSpan: NonNullable<PipelineContext['startSpan']> = spanInput => {
      const parent = active.getStore();
      const generation = spanInput.generation ?? parent?.generation ?? (ledger.getRunMeta()?.generation ?? 0);
      return ledger.startSpan({
        ...spanInput,
        parentSpanId: spanInput.parentSpanId ?? (parent?.stage === spanInput.stage && parent.generation === generation
          ? parent.spanId : undefined),
        sessionId: input.sessionId,
        generation,
      });
    };
    const endSpan: NonNullable<PipelineContext['endSpan']> = (spanId, status, meta) => {
      ledger.endSpan(spanId, { status, ...(meta !== undefined ? { meta } : {}) });
    };
    const withSpan: NonNullable<PipelineContext['withSpan']> = async (spanInput, fn) => {
      const parent = active.getStore();
      const generation = spanInput.generation ?? parent?.generation ?? (ledger.getRunMeta()?.generation ?? 0);
      const spanId = startSpan({ ...spanInput, generation });
      let outcome: Parameters<SpanResultSetter>[0] = {};
      const setResult: SpanResultSetter = update => {
        outcome = { status: update.status ?? outcome.status, meta: { ...outcome.meta, ...update.meta } };
      };
      let value;
      try {
        value = await active.run({
          spanId, generation, stage: spanInput.stage, taskId: spanInput.taskId, unitId: spanInput.unitId,
          attemptId: spanInput.kind === 'task-attempt' ? spanId : parent?.attemptId,
          attemptTaskId: spanInput.kind === 'task-attempt' ? spanInput.taskId : parent?.attemptTaskId,
          lifecycle: spanInput.kind === 'spine' || spanInput.kind === 'integrate' ? spanInput.kind : parent?.lifecycle,
        }, fn, spanId, setResult);
      } catch (err) {
        endSpan(spanId, input.signal?.aborted ? 'cancelled' : 'failed', {
          ...outcome.meta, error: formatErrorMessage(err),
        });
        throw err;
      }
      endSpan(spanId, outcome.status ?? (input.signal?.aborted ? 'cancelled' : 'ok'), outcome.meta);
      return value;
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
      logger,
      targetIndex,
      sourceIndexService: runtimeOptions.sourceIndexService,
      excludeMatcher,
      until: input.until,
      signal: input.signal,
      taskGuidanceOverrides: input.taskGuidanceOverrides,
      sessionId: input.sessionId,
      ...(input.fromSafePoint !== undefined ? { fromSafePoint: input.fromSafePoint } : {}),
      startSpan,
      endSpan,
      withSpan,
      getActivity: () => active.getStore(),
      runInSpan: (spanId, generation, stage, fn) => active.run({ spanId, generation, stage }, fn),
      getGeneration: () => active.getStore()?.generation ?? ledger.getRunMeta()?.generation ?? 0,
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

    return { gitRepo, ledger, worktreePool, targetIndex, ctx, closeDiagnostics };
  } catch (error) {
    if (targetIndex) {
      await bestEffortCleanup('close target index after open failure', () => targetIndex!.close(), logger);
    }
    try {
      if (owned) ledger.endSession(input.sessionId, {
        status: 'failed', reason: formatErrorMessage(error),
        runStatus: input.command === 'run' || input.command === 'resume' ? 'failed' : undefined,
      });
      throw error;
    } finally {
      try {
        await closeDiagnostics?.();
      } finally {
        ledger.close();
      }
    }
  }
}

export async function drainRuntimeResources(
  resources: OpenedRuntimeResources,
  logger: Logger,
): Promise<void> {
  if (resources.ctx.sourceIndex) {
    await bestEffortCleanup('close source index', () => resources.ctx.sourceIndex!.close(), logger);
  }
  if (resources.targetIndex) {
    await bestEffortCleanup('close target index', () => resources.targetIndex!.close(), logger);
  }
}
