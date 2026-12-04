import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import pLimit from 'p-limit';
import { loadConfig, applyOverrides } from '../config/loader.js';
import { isParityVerifierExecuteEnabled, MigrationConfig } from '../config/schema.js';
import { CheckpointManager, deriveCompletedPhases, deriveCurrentPhase } from './checkpoint.js';
import { AgentLauncher } from './agent-launcher.js';
import { ProgressWriter } from './progress.js';
import { Logger } from '../logging/logger.js';
import type { MigrationResult, PhaseResult } from '../agents/types.js';
import { CostEstimator } from '../budget/cost-estimator.js';
import { TokenTracker } from '../budget/token-tracker.js';
import { fileExists } from '../util/fs.js';
import { formatDuration } from '../util/format.js';
import { ProcessScope } from '../util/process.js';
import { buildRuntimePaths } from './runtime-paths.js';
import { MigrationRunLock, canonicalizeTargetPath, resolveCanonicalTargetLockPath } from './run-lock.js';
import { ScenarioPromptCatalog } from '../agents/prompt-catalog.js';
import { ContextBuilder } from '../agents/context-builder.js';
import { MetricsCollector } from '../observability/metrics-collector.js';
import { ReportGenerator } from '../observability/report-generator.js';
import { TargetIndexer } from './target-indexer.js';
import { FlowRunner, type FlowLifecycleEvent, type FlowRunnerOptions } from '@cadre-dev/framework/flow';
import {
  createMigrationFlow,
  AamfFlowCheckpointAdapter,
  buildFlowUpToPhase,
  nodeIdToPhase,
  PHASE_BOUNDARY_NODE_IDS,
  PHASE_NAMES,
  MAX_PHASE,
} from '../flow/index.js';
import { MigrationError, RoutingBudgetTracker, assertValidGitConfiguration } from '../flow/steps/shared.js';
import { PER_TASK_FLOW_ID } from '../flow/steps/phase4-per-task.js';
import { SYNC_EPOCH_FLOW_ID } from '../flow/steps/phase4-sync-epoch.js';
import type { MigrationFlowContext } from '../flow/index.js';
import { ACTIVE_AGENT_NAMES } from '../agents/registry.js';
import { clearFreshRunArtifacts } from './run-provenance.js';
import {
  TargetChangeSetManager,
  type TransactionCompletionRef,
  type TransactionJournalEntry,
} from './target-change-set.js';
import { runPreflight, validateSourceAvailability, type PreflightReport } from './preflight.js';
import { resolveLoreExecutionOptions } from '../flow/steps/kb-fingerprint.js';

export { validateSourceAvailability };

export interface RuntimeOptions {
  configPath: string;
  resume?: boolean;
  dryRun?: boolean;
  phase?: number;      // run up to and including this phase
  fromPhase?: number;  // restart from this phase, preserving earlier phases
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  /** Initialize only checkpoint inspection/reset services; never launch scenarios or compile prompts. */
  stateOnly?: boolean;
  /** Suppress console logger output (e.g. when printing machine-readable JSON). */
  silentConsole?: boolean;
}

export interface RuntimeAgentLauncher {
  init(): Promise<void>;
  launchAgent: AgentLauncher['launchAgent'];
  getResolvedPath: AgentLauncher['getResolvedPath'];
}

export interface RuntimeDependencies {
  createAgentLauncher?: (
    config: MigrationConfig,
    projectRoot: string,
    logger: Logger,
    promptCatalog: ScenarioPromptCatalog,
  ) => RuntimeAgentLauncher;
  terminateActiveProcesses?: () => Promise<void>;
  createTargetChanges?: (
    targetRoot: string,
    stateDir: string,
    logger: Logger,
  ) => TargetChangeSetManager;
}

function resolveRecoveryCompletionRef(
  entry: TransactionJournalEntry,
): TransactionCompletionRef | undefined {
  if (entry.completionRef) return entry.completionRef;
  const prefix = entry.executionScopePrefix;
  if (prefix) {
    const epochMatch = /^phase-4-sync-epoch\/(epoch-\d+)-$/.exec(prefix);
    if (epochMatch) {
      return {
        executionId: `${SYNC_EPOCH_FLOW_ID}/${epochMatch[1]}-commit`,
        flowId: SYNC_EPOCH_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      };
    }
    const taskMatch = /^phase-4-per-task\/(.+)\/$/.exec(prefix);
    if (taskMatch) {
      return {
        executionId: `${PER_TASK_FLOW_ID}/${taskMatch[1]}/complete`,
        flowId: PER_TASK_FLOW_ID,
        ownerPhase: 4,
        subflowKey: 'phase-4',
      };
    }
  }
  const epochScopeMatch = /^phase-4-epoch-(\d+)$/.exec(entry.scopeId);
  if (epochScopeMatch) {
    return {
      executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-${epochScopeMatch[1]}-commit`,
      flowId: SYNC_EPOCH_FLOW_ID,
      ownerPhase: 4,
      subflowKey: 'phase-4',
    };
  }
  const taskScopeMatch = /^phase-4-task-(.+)$/.exec(entry.scopeId);
  if (taskScopeMatch) {
    return {
      executionId: `${PER_TASK_FLOW_ID}/${taskScopeMatch[1]}/complete`,
      flowId: PER_TASK_FLOW_ID,
      ownerPhase: 4,
      subflowKey: 'phase-4',
    };
  }
  return undefined;
}

function findMigrationError(error: unknown): MigrationError | undefined {
  const visited = new Set<unknown>();
  let current = error;
  while (current && !visited.has(current)) {
    if (current instanceof MigrationError) return current;
    visited.add(current);
    current = current instanceof Error
      ? (current as Error & { cause?: unknown }).cause
      : undefined;
  }
  return undefined;
}

export class MigrationRuntime {
  private config!: MigrationConfig;
  private logger!: Logger;
  private checkpoint!: CheckpointManager;
  private progress!: ProgressWriter;
  private launcher!: RuntimeAgentLauncher;
  private progressDir!: string;
  private paths!: ReturnType<typeof buildRuntimePaths>;
  private projectRoot!: string;
  private phase?: number;
  private fromPhase?: number;
  private runId!: string;
  private promptCatalog!: ScenarioPromptCatalog;
  /** Mutable flow context — populated during run(), used by shutdown handler. */
  private flowContext?: MigrationFlowContext;
  private abortController?: AbortController;
  private runLock?: MigrationRunLock;
  private targetLock?: MigrationRunLock;
  private shutdownListeners: Array<{ event: NodeJS.Signals | 'exit'; listener: (...args: unknown[]) => void }> = [];
  private shutdownInProgress = false;
  private resourcesCleaned = false;
  private activeFlowRun?: Promise<unknown>;
  private processScope = new ProcessScope();

  constructor(private readonly dependencies: RuntimeDependencies = {}) {}

  async initialize(options: RuntimeOptions): Promise<void> {
    // 1. Load config
    const rawConfig = await loadConfig(options.configPath);
    this.projectRoot = dirname(resolve(options.configPath));

    // Apply CLI overrides immutably
    this.config = applyOverrides(rawConfig, {
      dryRun: options.dryRun,
      resume: options.resume,
    });
    this.phase = options.phase;
    this.fromPhase = options.fromPhase;

    for (const [name, phase] of [['--phase', this.phase], ['--from-phase', this.fromPhase]] as const) {
      if (phase !== undefined && (!Number.isInteger(phase) || phase < 0 || phase > MAX_PHASE)) {
        throw new Error(`${name} must be an integer from 0 through ${MAX_PHASE}; received ${phase}`);
      }
    }

    // Validate --from-phase / --phase compatibility
    if (this.fromPhase !== undefined && this.phase !== undefined && this.fromPhase > this.phase) {
      throw new Error(
        `--from-phase ${this.fromPhase} must be <= --phase ${this.phase}`,
      );
    }

    // Fail fast if source tree, entry points, or Git automation config are invalid for runs.
    if (!options.stateOnly) {
      await validateSourceAvailability(this.config);
      assertValidGitConfiguration(this.config);
    }

    // 2. Setup directories
    this.paths = buildRuntimePaths(this.projectRoot, this.config.projectName);
    this.progressDir = this.paths.root;
    const logDir = this.paths.logsRuntimeDir;

    // 3. Create logger
    this.logger = new Logger({
      logDir,
      level: options.logLevel ?? 'info',
      console: !options.silentConsole,
    });

    // 3a. Generate a stable runId for this execution
    this.runId = randomUUID();
    this.logger.setRunId(this.runId);

    // 4. Create checkpoint manager
    this.checkpoint = new CheckpointManager(this.progressDir, this.logger);

    if (options.stateOnly) {
      this.logger.info(`AAMF checkpoint services initialized for project: ${this.config.projectName}`);
      return;
    }

    // 5. Create progress writer
    this.progress = new ProgressWriter(this.paths.progressReportFile, this.config.projectName);

    // 6. Compile and validate bundled scenario instructions in memory.
    // This also runs during dry-run initialization and performs no prompt writes.
    this.promptCatalog = await ScenarioPromptCatalog.load({
      vars: {
        loreEnabled: 'true',
        parityExecuteEnabled: isParityVerifierExecuteEnabled(this.config) ? 'true' : '',
      },
    });
    this.promptCatalog.validateRequired(ACTIVE_AGENT_NAMES);
    this.logger.info(`Loaded ${this.promptCatalog.size} bundled scenario prompts`);

    // 7. Create the selected backend with the immutable prompt catalog.
    this.launcher = this.dependencies.createAgentLauncher?.(
      this.config,
      this.projectRoot,
      this.logger,
      this.promptCatalog,
    ) ?? new AgentLauncher(this.config, this.projectRoot, this.logger, this.promptCatalog);
    await this.launcher.init();

    this.logger.info(`AAMF Runtime initialized for project: ${this.config.projectName} (runId=${this.runId})`);
    this.logger.info(`Source: ${this.config.source.language} → Target: ${this.config.target.language}`);

  }

  async run(): Promise<MigrationResult> {
    await this.acquireRunLock();
    this.processScope = new ProcessScope();
    return this.processScope.run(() => this.runMigration());
  }

  private async runMigration(): Promise<MigrationResult> {
    this.resourcesCleaned = false;
    this.setupShutdownHandlers();

    try {
    // Load or create checkpoint.
    //   --from-phase implies resume for earlier phases (load existing checkpoint).
    //   resume=false (without --from-phase) forces a fresh start.
    const impliedResume = this.fromPhase !== undefined;
    let startupTargetChanges: TargetChangeSetManager | undefined;
    let recoveredBeforeLoad: import('./target-change-set.js').TargetChangeRecovery | undefined;
    if (!this.config.options.dryRun) {
      const createTargetChanges = this.dependencies.createTargetChanges
        ?? ((...args: ConstructorParameters<typeof TargetChangeSetManager>) => new TargetChangeSetManager(...args));
      startupTargetChanges = createTargetChanges(
        this.config.target.outputPath,
        this.paths.stateDir ?? join(this.paths.root, 'state'),
        this.logger,
      );
      recoveredBeforeLoad = await startupTargetChanges.recoverPending();
      if (recoveredBeforeLoad?.outcome === 'rolled-back') {
        await new TargetIndexer(
          this.paths.kbTargetDbFile,
          this.config.target.outputPath,
          this.logger,
        ).invalidate();
        this.logger.warn(
          `Rolled back unaccepted target transaction ${recoveredBeforeLoad.scopeId} before startup`,
        );
      }
    }
    if (!this.config.options.dryRun && !this.config.options.resume && !impliedResume) {
      await clearFreshRunArtifacts(this.paths, {
        preserveKb: true,
      });
    }
    const expectedIdentity =
      this.config.source?.path && this.config.target?.outputPath && this.config.target?.language
        ? {
            sourcePath: await canonicalizeTargetPath(this.config.source.path),
            targetOutputPath: await canonicalizeTargetPath(this.config.target.outputPath),
            targetLanguage: this.config.target.language,
            executionMode: this.config.options.executionMode ?? 'sync-epoch',
          }
        : undefined;
    await this.checkpoint.load(this.config.projectName, {
      fresh: !this.config.options.resume && !impliedResume,
      reuseKb: this.config.options.reuseKb,
      ...(expectedIdentity ? { expectedIdentity } : {}),
    });
    if (
      recoveredBeforeLoad?.outcome === 'rolled-back' &&
      (this.config.options.resume || impliedResume)
    ) {
      await this.invalidateRecoveredChangeSet(recoveredBeforeLoad, startupTargetChanges);
    }

    // Apply --from-phase reset before anything else
    if (this.fromPhase !== undefined) {
      await this.checkpoint.resetFromPhase(this.fromPhase, nodeIdToPhase);
    }

    // Initialize progress
    if (!this.config.options.resume && !impliedResume) {
      await this.progress.initialize(this.config);
    } else {
      // Reconstruct progress state from checkpoint on resume
      const state = this.checkpoint.getState();
      this.progress.reconstructFromCheckpoint(state);
    }

    // Dry run: validate config (+ lightweight toolchain check when fully initialized)
    if (this.config.options.dryRun) {
      this.logger.info('Dry run mode — config validated, no migration will be performed');
      if (this.projectRoot && this.config.source && this.config.target && this.config.agentBackend) {
        const preflight = await runPreflight({
          config: this.config,
          projectRoot: this.projectRoot,
          paths: this.paths,
          logger: this.logger,
          skipIndexing: true,
          writeReport: false,
        });
        for (const err of preflight.errors) {
          this.logger.warn(`Dry-run preflight issue: ${err}`);
        }
      }
      await this.progress.appendEvent('Dry run — validation only');
      return {
        success: true,
        status: 'completed',
        projectName: this.config.projectName,
        phases: [],
        totalDuration: 0,
        tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
        failedTasks: [],
        blockedTasks: [],
      };
    }

    // Build the shared flow context
    const tokenTracker = new TokenTracker();
    const state = this.checkpoint.getState();
    tokenTracker.loadFromCheckpoint(state.tokenUsage);

    const metricsCollector = new MetricsCollector();
    if (state.resumeCount > 0) {
      const { totalLines, loaded } = await metricsCollector.loadFromJsonl(this.progressDir, 0);
      state.metricsCount = totalLines;
      if (loaded > 0) {
        const resumedCostCache = metricsCollector.getCostAndCacheSummary();
        await this.progress.setTokenUsage({
          ...tokenTracker.toCheckpointData(),
          costUsd: resumedCostCache.totalCost,
          cacheHitRate: resumedCostCache.cacheHitRate,
        });
      }
    }

    const costEstimator = new CostEstimator();
    const reportGenerator = new ReportGenerator();
    const contextBuilder = new ContextBuilder(this.config, this.progressDir, this.paths);
    const bc = this.config.options.buildConcurrency ?? 1;
    const buildLimiter = pLimit(bc === 0 ? this.config.options.maxParallelAgents : bc);
    const gitLimiter = pLimit(1);
    this.abortController = new AbortController();
    const terminateActiveProcesses = () => this.terminateActiveProcesses();

    // Target codebase indexer
    const targetExecution = this.config.options.kbIndex?.execution;
    const targetIndexer = new TargetIndexer(
      this.paths.kbTargetDbFile,
      this.config.target.outputPath,
      this.logger,
      undefined,
      targetExecution
        ? { execution: resolveLoreExecutionOptions(targetExecution, this.projectRoot) }
        : undefined,
    );
    const targetChanges = startupTargetChanges!;
    if (recoveredBeforeLoad?.outcome === 'rolled-back') {
      this.progress.reconstructFromCheckpoint(this.checkpoint.getState());
      this.logger.warn(
        `Invalidated target index after recovering ${recoveredBeforeLoad.scopeId}`,
      );
    }

    // If the target DB already exists (resume), mark the indexer as built.
    if (await fileExists(this.paths.kbTargetDbFile)) {
      targetIndexer.markBuilt();
    }

    const flowContext: MigrationFlowContext = {
      config: this.config,
      projectRoot: this.projectRoot,
      runId: this.runId,
      paths: this.paths,
      maxPhase: this.phase,
      signal: this.abortController.signal,
      checkpoint: this.checkpoint,
      launcher: this.launcher,
      progress: this.progress,
      logger: this.logger,
      tokenTracker,
      costEstimator,
      metricsCollector,
      reportGenerator,
      contextBuilder,
      buildLimiter,
      gitLimiter,
      targetChanges,
      terminateActiveProcesses,
      targetIndexer,
      peakConcurrency: 0,
      parityResults: new Map(),
      routingBudget: new RoutingBudgetTracker(),
    };
    this.flowContext = flowContext;

    // Lazily start (or resurrect after rollback/startup failure) the target KB server
    // whenever a target index build or update completes and the server is not running.
    targetIndexer.setOnBuildReady(async () => {
      if (!flowContext.targetKbServer) {
        const { startTargetKbServer } = await import('../flow/steps/kb-server-lifecycle.js');
        await startTargetKbServer(flowContext);
      }
    });

    this.logger.event({ type: 'migration-started', projectName: this.config.projectName });
    await this.progress.appendEvent('Migration started');

    // Finish any durably accepted or published transaction recovered from a prior crash
    // BEFORE enforcing clean initial working-tree preconditions.
    const {
      ensureGitRepositoryReady,
      publishAcceptedTransaction,
    } = await import('../flow/steps/shared.js');
    if (
      recoveredBeforeLoad &&
      (recoveredBeforeLoad.outcome === 'accepted-pending-publish' ||
        recoveredBeforeLoad.outcome === 'published-pending-release')
    ) {
      const isMidEpochBatch = /^phase-4-epoch-\d+-batch-\d+$/.test(recoveredBeforeLoad.scopeId);
      const isFullPhase4Epoch = /^phase-4-epoch-\d+$/.test(recoveredBeforeLoad.scopeId);
      if (
        recoveredBeforeLoad.outcome === 'accepted-pending-publish' &&
        recoveredBeforeLoad.entry.publication?.required
      ) {
        await publishAcceptedTransaction(flowContext, recoveredBeforeLoad.scopeId);
      }
      const resuming = Boolean(this.config.options.resume || impliedResume);
      if (resuming) {
        if (isMidEpochBatch) {
          if (this.fromPhase === undefined || this.fromPhase > 4) {
            if (recoveredBeforeLoad.entry.candidateTree) {
              const cpState = this.checkpoint.getState();
              cpState.acceptedWorkingTreeOid = recoveredBeforeLoad.entry.candidateTree;
              await this.checkpoint.save(cpState);
            }
            const completionRef = resolveRecoveryCompletionRef(recoveredBeforeLoad.entry);
            if (completionRef) {
              await this.checkpoint.recordCompletedExecution(completionRef);
            }
          }
        } else {
          if (
            recoveredBeforeLoad.taskIds.length > 0 &&
            (this.fromPhase === undefined || this.fromPhase > 4)
          ) {
            await this.checkpoint.completeTasks(
              recoveredBeforeLoad.taskIds.map(taskId => ({ taskId })),
            );
          }
          if (isFullPhase4Epoch && (this.fromPhase === undefined || this.fromPhase > 4)) {
            const cpState = this.checkpoint.getState();
            if (cpState.acceptedWorkingTreeOid !== undefined || cpState.epochBaselineTreeOid !== undefined) {
              cpState.acceptedWorkingTreeOid = undefined;
              cpState.epochBaselineTreeOid = undefined;
              await this.checkpoint.save(cpState);
            }
          }
          const completionRef = resolveRecoveryCompletionRef(recoveredBeforeLoad.entry);
          if (
            completionRef &&
            (this.fromPhase === undefined || completionRef.ownerPhase < this.fromPhase)
          ) {
            await this.checkpoint.recordCompletedExecution(completionRef);
          }
        }
      }
      await targetChanges.release(recoveredBeforeLoad.scopeId);
    }

    // Ensure git is ready before flow execution (requires clean initial repo when publication is enabled)
    await ensureGitRepositoryReady(flowContext, { requireCleanExisting: true });

    // Start KB server for resume if Phase 0 already completed
    const resumePoint = this.checkpoint.getResumePoint();
    if (resumePoint.phase > 0) {
      const { prepareExistingKbForUse } = await import('../flow/steps/kb-indexing.js');
      await prepareExistingKbForUse(flowContext);
    }

    const startTime = Date.now();
    const phaseResultsByPhase = new Map<number, PhaseResult>();
    const phaseStartedAt = new Map<number, number>();
    let aborted = false;
    let flowTerminalStatus: 'completed' | 'failed' | 'cancelled' | 'timed-out' = 'completed';

    // Select the flow definition — truncate if --phase was specified
    const fullFlow = createMigrationFlow({
      finalParityMaxIterations: this.config.options.finalParityMaxIterations,
      idiomaticMaxIterations: this.config.options.idiomaticRefactor?.maxIterations,
    });
    const flow = this.phase != null
      ? buildFlowUpToPhase(this.phase, fullFlow)
      : fullFlow;
    if (this.phase != null) {
      this.logger.info(`Running phases 0–${this.phase} (--phase ${this.phase})`);
    }

    // Run the flow
    const checkpointAdapter = new AamfFlowCheckpointAdapter(this.checkpoint);
    const runner = new FlowRunner<MigrationFlowContext>();

    try {
      const runnerOptions: FlowRunnerOptions<MigrationFlowContext> = {
        checkpoint: checkpointAdapter,
        signal: this.abortController.signal,
        hooks: {
          onEvent: async (event: FlowLifecycleEvent<MigrationFlowContext>) => {
            const phase = nodeIdToPhase(event.nodeId);
            if (phase < 0) return;
            if (event.type === 'node-start') {
              if (!phaseStartedAt.has(phase)) phaseStartedAt.set(phase, Date.parse(event.startedAt));
              await this.progress.updatePhase(phase, 'in-progress');
              return;
            }
            if (event.type === 'node-failed' || event.type === 'node-cancelled') {
              const migrationError = findMigrationError(event.error);
              const failedResult: PhaseResult = migrationError?.result ?? {
                phase,
                name: PHASE_NAMES[phase] ?? `Phase ${phase}`,
                success: false,
                duration: event.durationMs ?? 0,
                error: event.error?.message ?? event.reason ?? 'Node failed',
              };
              phaseResultsByPhase.set(phase, failedResult);
              await this.progress.updatePhase(
                phase,
                event.type === 'node-cancelled' ? 'pending' : 'failed',
                event.error?.message,
              );
              return;
            }
            const boundaryPhase = PHASE_BOUNDARY_NODE_IDS.indexOf(event.nodeId);
            if (boundaryPhase < 0) return;
            if (event.type === 'node-skipped') {
              phaseResultsByPhase.set(boundaryPhase, {
                phase: boundaryPhase,
                name: PHASE_NAMES[boundaryPhase] ?? `Phase ${boundaryPhase}`,
                success: true,
                duration: 0,
                outputPath: this.checkpoint.getState().phaseOutputs[boundaryPhase],
              });
              return;
            }
            if (event.type !== 'node-complete') return;

            const startedAtMs = phaseStartedAt.get(boundaryPhase) ?? Date.parse(event.startedAt);
            const finishedAtMs = event.finishedAt ? Date.parse(event.finishedAt) : Date.now();
            const phaseResult: PhaseResult = {
              phase: boundaryPhase,
              name: PHASE_NAMES[boundaryPhase] ?? `Phase ${boundaryPhase}`,
              success: true,
              duration: Math.max(0, finishedAtMs - startedAtMs),
            };
            phaseResultsByPhase.set(boundaryPhase, phaseResult);
            await this.checkpoint.completePhase(boundaryPhase, '');
            await this.progress.updatePhase(boundaryPhase, 'completed');
            this.logger.event({
              type: 'phase-completed', phase: boundaryPhase,
              name: phaseResult.name, success: true, duration: phaseResult.duration,
            });
            if (boundaryPhase === 4 && flowContext.phase4Snapshot) {
              flowContext.phase4Snapshot.phase4DurationMs = phaseResult.duration;
              metricsCollector.setPhase4Snapshot(flowContext.phase4Snapshot);
            }
            const costCache = metricsCollector.getCostAndCacheSummary();
            await this.progress.setTokenUsage({
              ...tokenTracker.toCheckpointData(),
              costUsd: costCache.totalCost,
              cacheHitRate: costCache.cacheHitRate,
            });
          },
        },
      };

      const activeFlowRun = runner.run(flow, flowContext, runnerOptions);
      this.activeFlowRun = activeFlowRun;
      const flowResult = await activeFlowRun;

      // Process phase results from execution outputs
      for (const output of Object.values(flowResult.executionOutputs ?? {})) {
        const phaseResult = output as PhaseResult | undefined;
        if (phaseResult && typeof phaseResult === 'object' && 'phase' in phaseResult) {
          phaseResultsByPhase.set(phaseResult.phase, {
            ...phaseResultsByPhase.get(phaseResult.phase),
            ...phaseResult,
          });
        }
      }

      // Status may be 'failed', 'cancelled', or 'timed-out' in newer framework versions
      const status = flowResult.status as string;
      aborted = status === 'failed' || status === 'cancelled' || status === 'timed-out';
      if (aborted) flowTerminalStatus = status as typeof flowTerminalStatus;
    } catch (err) {
      // Record the failed phase result if this was a MigrationError
      if (err instanceof MigrationError) {
        const failedResult = err.result;
        phaseResultsByPhase.set(failedResult.phase, failedResult);
        const truncatedStderr = failedResult.stderr ? failedResult.stderr.slice(0, 2000) : undefined;
        await this.progress.updatePhase(failedResult.phase, 'failed', failedResult.error, failedResult.exitCode, truncatedStderr);
        this.logger.event({ type: 'phase-failed', phase: failedResult.phase, name: failedResult.name, error: failedResult.error ?? 'unknown', exitCode: failedResult.exitCode, stderr: truncatedStderr });
        await this.progress.appendEvent(`Migration aborted: Phase ${failedResult.phase} (${failedResult.name}) failed`);
      } else {
        this.logger.error(`Flow execution failed: ${err instanceof Error ? err.message : String(err)}`);
        const migrationError = findMigrationError(err);
        if (migrationError) {
          phaseResultsByPhase.set(migrationError.result.phase, migrationError.result);
        }
      }
      aborted = true;
      flowTerminalStatus = this.abortController.signal.aborted ? 'cancelled' : 'failed';
    } finally {
      this.activeFlowRun = undefined;
      // Run-scoped resources are released by the outer lifecycle guard.
    }

    const totalDuration = Date.now() - startTime;
    const finalState = this.checkpoint.getState();
    const cumulativeDurationMs = (finalState.cumulativeDurationMs ?? 0) + totalDuration;
    finalState.cumulativeDurationMs = cumulativeDurationMs;
    await this.checkpoint.save(finalState);

    // Filter stale entries
    const completedSet = new Set(finalState.completedTasks);
    const filteredFailed = finalState.failedTasks.filter(f => !completedSet.has(f.taskId));
    const filteredQuarantined = (finalState.quarantinedTasks ?? []).filter(q => !completedSet.has(q.taskId));
    const filteredBlocked = Array.from(new Set([
      ...finalState.blockedTasks.filter(id => !completedSet.has(id)),
      ...filteredQuarantined.map(q => q.taskId),
    ]));

    // Critical safety invariant: a run with any quarantined or blocked task
    // MUST NEVER report status: 'completed' or success: true.
    const hasIncompleteOrQuarantined = filteredQuarantined.length > 0 || filteredBlocked.length > 0;
    const allPhasesSucceeded = !aborted && [...phaseResultsByPhase.values()].every(r => r.success);
    const finalStatus: NonNullable<MigrationResult['status']> = !allPhasesSucceeded
      ? flowTerminalStatus
      : hasIncompleteOrQuarantined
        ? 'partial'
        : flowTerminalStatus;

    const migrationResult: MigrationResult = {
      success: allPhasesSucceeded && !hasIncompleteOrQuarantined,
      status: finalStatus,
      projectName: this.config.projectName,
      phases: [...phaseResultsByPhase.values()].sort((left, right) => left.phase - right.phase),
      totalDuration,
      cumulativeDuration: cumulativeDurationMs,
      tokenUsage: tokenTracker.toCheckpointData(),
      failedTasks: filteredFailed.map(f => f.taskId),
      blockedTasks: filteredBlocked,
      ...(filteredQuarantined.length > 0 ? { quarantinedTasks: filteredQuarantined } : {}),
    };

    this.logger.event({ type: 'migration-completed', projectName: this.config.projectName, success: migrationResult.success, duration: totalDuration });
    const finalCostCache = metricsCollector.getCostAndCacheSummary();
    await this.progress.setTokenUsage({
      ...tokenTracker.toCheckpointData(),
      costUsd: finalCostCache.totalCost,
      cacheHitRate: finalCostCache.cacheHitRate,
    });
    this.progress.setCumulativeDuration(cumulativeDurationMs);
    await this.progress.finalize(migrationResult);

    // Write observability reports
    const finalAggregates = metricsCollector.getAggregates(flowContext.peakConcurrency);
    try {
      await metricsCollector.writeSummary(this.progressDir, flowContext.peakConcurrency);
      await reportGenerator.generate(
        this.paths.metricsDir, this.paths.reportsObservabilityDir,
        metricsCollector.getMetrics(), finalAggregates,
        { quarantinedTasks: filteredQuarantined },
      );
    } catch (err) {
      this.logger.warn(`Failed to write observability report: ${err instanceof Error ? err.message : String(err)}`);
    }

    await this.logger.flush();
    this.printSummary(migrationResult, finalAggregates);
    return migrationResult;
    } finally {
      await this.cleanupRuntimeResources();
      this.flowContext = undefined;
      this.abortController = undefined;
      this.disposeShutdownHandlers();
      try { await this.logger.flush(); } catch { /* best effort */ }
      await this.releaseRunLock();
    }
  }

  /** Request cancellation of the active Cadre run without sending a process signal. */
  async cancel(): Promise<void> {
    this.abortController?.abort();
    await this.terminateActiveProcesses();
  }

  /** Release any resources owned by this runtime instance. Safe to call repeatedly. */
  async dispose(): Promise<void> {
    this.abortController?.abort();
    await this.cleanupRuntimeResources();
    this.flowContext = undefined;
    this.abortController = undefined;
    this.disposeShutdownHandlers();
    await this.releaseRunLock();
    try { await this.logger?.flush(); } catch { /* best effort */ }
  }

  async preflight(options: { skipIndexing?: boolean; writeReport?: boolean } = {}): Promise<PreflightReport> {
    return runPreflight({
      config: this.config,
      projectRoot: this.projectRoot,
      paths: this.paths,
      logger: this.logger,
      skipIndexing: options.skipIndexing,
      writeReport: options.writeReport ?? true,
    });
  }

  async getStatus(): Promise<string> {
    const state = await this.checkpoint.peek();
    if (!state) return `\nNo checkpoint found for project: ${this.config.projectName}\n`;
    // Format status from checkpoint state
    const completedPhases = deriveCompletedPhases(state.__flowCheckpoint);
    const currentPhase = deriveCurrentPhase(state.__flowCheckpoint);

    // Load summary metrics from invocations.jsonl (read-only, best-effort)
    let aggregates: ReturnType<MetricsCollector['getAggregates']> | undefined;
    try {
      const collector = new MetricsCollector();
      const { loaded } = await collector.loadFromJsonl(this.progressDir, 0);
      if (loaded > 0) {
        aggregates = collector.getAggregates();
      }
    } catch {
      // Best-effort
    }

    // Inspect pending transaction journals (read-only, best-effort)
    const pendingJournals: Array<{ scopeId: string; status: string }> = [];
    try {
      const journalDir = join(this.paths.stateDir ?? join(this.paths.root, 'state'), 'transaction-journal');
      const files = (await readdir(journalDir)).filter(f => f.endsWith('.json'));
      for (const file of files) {
        try {
          const parsed = JSON.parse(await readFile(join(journalDir, file), 'utf-8')) as Partial<TransactionJournalEntry>;
          if (parsed.scopeId && parsed.status) {
            pendingJournals.push({ scopeId: parsed.scopeId, status: parsed.status });
          }
        } catch {
          pendingJournals.push({ scopeId: file, status: 'corrupt' });
        }
      }
    } catch {
      // No journal directory or unreadable
    }

    let status = `\nProject: ${state.projectName}\n`;
    status += `Phase: ${currentPhase}/${MAX_PHASE}\n`;
    status += `Completed Phases: ${completedPhases.join(', ') || 'none'}\n`;
    status += `Completed Tasks: ${state.completedTasks.length}\n`;
    status += `Failed Tasks: ${state.failedTasks.length}\n`;
    status += `Blocked Tasks: ${state.blockedTasks.length}\n`;
    if (state.quarantinedTasks && state.quarantinedTasks.length > 0) {
      status += `Quarantined Tasks: ${state.quarantinedTasks.length}\n`;
    }
    if (aggregates) {
      const cachePct = (aggregates.cacheHitRate * 100).toFixed(1);
      status += `Token Usage: ${state.tokenUsage.total.toLocaleString()} (Cost: ${CostEstimator.formatCost(aggregates.totalCost)}, Cache Hit: ${cachePct}%)\n`;
      status += `Invocations: ${aggregates.totalInvocations} (Retries: ${aggregates.totalRetries})\n`;
      if (aggregates.wastedRetryTokens > 0) {
        status += `Wasted Retry Tokens: ${aggregates.wastedRetryTokens.toLocaleString()}\n`;
      }
      if (aggregates.duplicateResumeTokens > 0) {
        status += `Duplicate Resume Tokens: ${aggregates.duplicateResumeTokens.toLocaleString()}\n`;
      }
    } else {
      status += `Token Usage: ${state.tokenUsage.total.toLocaleString()}\n`;
    }
    if (pendingJournals.length > 0) {
      const formatted = pendingJournals.map(j => `${j.scopeId} (${j.status})`).join(', ');
      status += `Pending Transaction Journal: ${formatted}\n`;
    }
    if (state.terminalExhaustion) {
      const te = state.terminalExhaustion;
      const locParts = [
        te.taskId ? `task=${te.taskId}` : undefined,
        te.check ? `check=${te.check}` : undefined,
      ].filter(Boolean);
      const loc = locParts.length > 0 ? ` (${locParts.join(', ')})` : '';
      status += `Terminal Exhaustion: ${te.reasonCode}${loc}${te.summary ? ` — ${te.summary}` : ''}\n`;
    }
    status += `Started: ${state.startedAt}\n`;
    status += `Last Checkpoint: ${state.lastCheckpoint}\n`;
    status += `Resume Count: ${state.resumeCount}\n`;
    return status;
  }

  async reset(fromPhase?: number): Promise<void> {
    if (!await this.checkpoint.peek()) {
      this.logger.info(`No migration checkpoint exists for project ${this.config.projectName}; nothing to reset`);
      return;
    }
    await this.checkpoint.load(this.config.projectName, { readOnly: true });
    if (fromPhase !== undefined) {
      await this.checkpoint.resetFromPhase(fromPhase, nodeIdToPhase, {
        requirePrerequisites: false,
        maxPhase: MAX_PHASE,
      });
    } else {
      await this.checkpoint.resetAll(this.config.projectName);
    }
  }

  private async acquireRunLock(): Promise<void> {
    const stateLock = new MigrationRunLock(
      this.paths.runLockFile,
      this.logger,
      this.config.projectName,
      this.runId,
    );
    await stateLock.acquire();
    this.runLock = stateLock;

    if (!this.config.options.dryRun) {
      const { canonicalTargetPath, lockPath } = await resolveCanonicalTargetLockPath(
        this.config.target.outputPath,
      );
      const targetLock = new MigrationRunLock(
        lockPath,
        this.logger,
        this.config.projectName,
        this.runId,
        process.pid,
        undefined,
        canonicalTargetPath,
      );
      try {
        await targetLock.acquire();
        this.targetLock = targetLock;
      } catch (err) {
        await this.releaseRunLock();
        throw err;
      }
    }
  }

  private async releaseRunLock(): Promise<void> {
    const locks = [this.targetLock, this.runLock];
    this.targetLock = undefined;
    this.runLock = undefined;
    for (const lock of locks) {
      if (!lock) continue;
      try {
        await lock.release();
      } catch (err) {
        this.logger.warn(`Failed to release migration run lock: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private releaseRunLockSync(): void {
    const locks = [this.targetLock, this.runLock];
    this.targetLock = undefined;
    this.runLock = undefined;
    for (const lock of locks) {
      if (!lock) continue;
      try {
        lock.releaseSync();
      } catch {
        // Best-effort
      }
    }
  }

  private printSummary(
    result: MigrationResult,
    aggregates?: ReturnType<MetricsCollector['getAggregates']>,
  ): void {
    console.log('\n' + '='.repeat(60));
    console.log(
      result.success
        ? '✅ Migration Complete'
        : result.status === 'partial'
          ? '⚠️  Migration Partial (Quarantined Tasks Require Handoff)'
          : '❌ Migration Failed',
    );
    console.log('='.repeat(60));
    console.log(`Project: ${result.projectName}`);
    console.log(`Duration: ${formatDuration(result.totalDuration)}`);
    if (result.cumulativeDuration !== undefined && result.cumulativeDuration > result.totalDuration) {
      console.log(`Total (all runs): ${formatDuration(result.cumulativeDuration)}`);
    }
    console.log(`Token Usage: ${result.tokenUsage.total.toLocaleString()}`);

    if (aggregates && aggregates.totalInvocations > 0) {
      console.log(`Estimated Cost: ${CostEstimator.formatCost(aggregates.totalCost)}`);
      const currentRun = aggregates.byRun[this.runId];
      if (aggregates.runCount > 1 && currentRun !== undefined) {
        console.log(`Current Run Cost: ${CostEstimator.formatCost(currentRun.costUsd)}`);
      }
    } else {
      const model = this.config.models?.default ?? 'claude-sonnet-5.5';
      const estimator = new CostEstimator();
      const cost = estimator.estimateFromTotal(model, result.tokenUsage.total);
      console.log(`Estimated Cost: ${CostEstimator.formatCost(cost.total)}`);
    }

    console.log('\nPhases:');
    for (const phase of result.phases) {
      const icon = phase.success ? '✅' : '❌';
      console.log(`  ${icon} Phase ${phase.phase}: ${phase.name} (${formatDuration(phase.duration)})`);
    }

    if (result.failedTasks.length > 0) {
      console.log(`\nFailed Tasks: ${result.failedTasks.join(', ')}`);
    }
    if (result.blockedTasks.length > 0) {
      console.log(`Blocked Tasks: ${result.blockedTasks.join(', ')}`);
    }
    if (result.quarantinedTasks && result.quarantinedTasks.length > 0) {
      const rootCount = result.quarantinedTasks.filter(q => q.reason === 'exhausted').length;
      const upstreamCount = result.quarantinedTasks.length - rootCount;
      console.log(
        `Quarantined Tasks: ${result.quarantinedTasks.length} (${rootCount} root-cause, ${upstreamCount} upstream-skipped)`,
      );
    }
    console.log('='.repeat(60) + '\n');
  }
  private setupShutdownHandlers(): void {
    this.disposeShutdownHandlers();
    this.shutdownInProgress = false;
    const handler = async (signal: string) => {
      if (this.shutdownInProgress) return;
      this.shutdownInProgress = true;
      this.logger.warn(`Received ${signal} — shutting down gracefully`);

      // Kill child processes FIRST — the orchestrator holds references to
      // the in-process KB server and embedding provider.
      // Without this, interrupted runs leave orphaned processes that each
      // consume 2-4 GB of RAM, leading to 60+ GB memory spikes when
      // multiple interrupted runs accumulate.
      //
      // Use a timeout so we don't hang if a child process is stuck
      // (e.g. Python mid-model-download).  After 5s, force-exit.
      const shutdownTimeout = setTimeout(() => {
        process.exit(signal === 'SIGINT' ? 130 : 143);
      }, 5_000);
      shutdownTimeout.unref(); // don't prevent exit

      try {
        this.abortController?.abort();
        await this.terminateActiveProcesses();
        if (this.activeFlowRun) {
          await Promise.race([
            this.activeFlowRun.then(() => undefined, () => undefined),
            new Promise<void>(resolve => setTimeout(resolve, 3_000)),
          ]);
        }
        await this.cleanupRuntimeResources(3_000);
      } catch {
        // Best-effort child process cleanup
      }
      try {
        await this.logger.flush();
        await this.checkpoint.save(this.checkpoint.getState());
        await this.progress.appendEvent(`Migration interrupted by ${signal}`);
      } catch {
        // Best-effort save
      }
      await this.releaseRunLock();
      this.disposeShutdownHandlers();
      clearTimeout(shutdownTimeout);
      process.exit(signal === 'SIGINT' ? 130 : 143);
    };

    const register = (event: NodeJS.Signals | 'exit', listener: (...args: unknown[]) => void): void => {
      process.on(event, listener);
      this.shutdownListeners.push({ event, listener });
    };
    register('SIGINT', () => void handler('SIGINT'));
    register('SIGTERM', () => void handler('SIGTERM'));
    register('SIGHUP', () => void handler('SIGHUP'));
    register('exit', () => {
      this.releaseRunLockSync();
    });
  }

  private disposeShutdownHandlers(): void {
    for (const { event, listener } of this.shutdownListeners) {
      process.off(event, listener);
    }
    this.shutdownListeners = [];
  }

  private async cleanupRuntimeResources(timeoutMs?: number): Promise<void> {
    if (this.resourcesCleaned || !this.flowContext) return;
    this.resourcesCleaned = true;
    const settle = async (operation: () => void | Promise<void>): Promise<void> => {
      try {
        if (timeoutMs === undefined) {
          await operation();
        } else {
          await Promise.race([
            Promise.resolve(operation()),
            new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
          ]);
        }
      } catch {
        // Cleanup is best-effort and continues in reverse acquisition order.
      }
    };

    const context = this.flowContext;

    // Agent/command processes must stop mutating files before servers or
    // embedders begin teardown.
    await settle(context.terminateActiveProcesses ?? (() => this.terminateActiveProcesses()));

    const targetServer = context.targetKbServer;
    context.targetKbServer = undefined;
    if (targetServer) await settle(() => targetServer.stop());

    const sourceServer = context.kbServer;
    context.kbServer = undefined;
    if (sourceServer) await settle(() => sourceServer.stop());

    const embedder = context.embedder;
    context.embedder = undefined;
    if (embedder) await settle(() => embedder.dispose());

    const recoveredChangeSet = await context.targetChanges?.recoverPending().catch(() => undefined);
    if (recoveredChangeSet?.outcome === 'rolled-back') {
      if (context.targetIndexer) await settle(() => context.targetIndexer!.invalidate());
      await settle(() => this.invalidateRecoveredChangeSet(recoveredChangeSet, context.targetChanges));
    }
  }

  private async terminateActiveProcesses(): Promise<void> {
    this.abortController?.abort();
    await Promise.all([
      this.processScope.terminate(),
      this.dependencies.terminateActiveProcesses?.(),
    ]);
  }

  private async invalidateRecoveredChangeSet(
    recovery: import('./target-change-set.js').TargetChangeRecovery,
    targetChanges?: TargetChangeSetManager,
  ): Promise<void> {
    const { scopeId } = recovery;
    const isFullPhase4Epoch = /^phase-4-epoch-\d+$/.test(scopeId);
    if (isFullPhase4Epoch && targetChanges) {
      const cpState = this.checkpoint.getState();
      if (cpState.epochBaselineTreeOid) {
        await targetChanges.restoreSnapshotTree(cpState.epochBaselineTreeOid);
        cpState.acceptedWorkingTreeOid = undefined;
        cpState.epochBaselineTreeOid = undefined;
        await this.checkpoint.save(cpState);
      }
    }
    if (scopeId.startsWith('phase-4-') || recovery.taskIds.length > 0) {
      await this.checkpoint.invalidatePhase4Tasks(
        recovery.taskIds,
        nodeIdToPhase,
        recovery.executionScopePrefix,
      );
      return;
    }
    if (
      recovery.outcome === 'rolled-back' &&
      recovery.completionRef?.subflowKey &&
      recovery.executionScopePrefix
    ) {
      await this.checkpoint.invalidateExecutionScope(
        {
          ownerPhase: recovery.completionRef.ownerPhase,
          subflowKey: recovery.completionRef.subflowKey,
          executionPrefix: recovery.executionScopePrefix,
        },
        nodeIdToPhase,
      );
      return;
    }
    if (scopeId === 'phase-3-scaffold') {
      await this.checkpoint.invalidateExecutionScope(
        { ownerPhase: 3, topLevelNodeId: 'phase-3-scaffold' },
        nodeIdToPhase,
      );
      return;
    }
    if (scopeId === 'phase-5-oracle-recovery') {
      await this.checkpoint.invalidateExecutionScope(
        { ownerPhase: 5, topLevelNodeId: 'oracle-verify' },
        nodeIdToPhase,
      );
      return;
    }
    if (scopeId === 'phase-6-docs') {
      await this.checkpoint.invalidateExecutionScope(
        { ownerPhase: 6, topLevelNodeId: 'documentation-writer' },
        nodeIdToPhase,
      );
      return;
    }
    if (scopeId === 'phase-7-oracle-recovery') {
      await this.checkpoint.invalidateExecutionScope(
        { ownerPhase: 7, topLevelNodeId: 'post-refactor-oracle-verify' },
        nodeIdToPhase,
      );
      return;
    }
    const match = /^phase-([3-7])-/.exec(scopeId);
    const phase = match ? Number(match[1]) : 4;
    await this.checkpoint.invalidateExecutionFromPhase(phase, nodeIdToPhase);
  }
}
