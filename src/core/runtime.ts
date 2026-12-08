import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import pLimit from 'p-limit';
import { loadConfig } from '../config/loader.js';
import { NativeGitRun, type NativeGitRunOptions } from './native-git-run.js';
import { replayGitEpoch, rewindGitEpoch } from './native-epoch-recovery.js';
import type { NativeConfinement } from './native-confinement.js';
import { buildPromptCatalogVars, MigrationConfig } from '../config/schema.js';
import {
  CheckpointManager,
  computeEpochPlanFingerprint,
  deriveCompletedPhases,
  deriveCurrentPhase,
  type ResumeMode,
} from './checkpoint.js';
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
import { assertFrozenExecutionSettings, confirmLegacyEpochSettings, validateEpochMetadata } from './epoch-plan-settings.js';
import { TransitionSetupError } from './checked-tree-transition.js';
import { checkpointProvisionalAcceptance } from './single-writer-integrator.js';
import { checkLegacyStubSeal, validateRecoveredEpoch } from './epoch-seal.js';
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
  RecoveryAnchorIntegrityError,
  TargetChangeSetManager,
  type TransactionCompletionRef,
  type TransactionJournalEntry,
} from './target-change-set.js';
import { runPreflight, validateSourceAvailability, type PreflightReport } from './preflight.js';
import {
  applyEpochCutover,
  previewEpochCutover,
  type EpochCutoverAppliedResult,
  type EpochCutoverPreview,
} from './epoch-cutover.js';
import { resolveLoreExecutionOptions } from '../flow/steps/kb-fingerprint.js';

export { validateSourceAvailability };

export function parseResumeOption(
  raw: boolean | string | undefined,
  explicitMode?: ResumeMode,
): { resume: boolean; resumeMode: ResumeMode } {
  if (explicitMode !== undefined && explicitMode !== 'integrated' && explicitMode !== 'epoch') {
    throw new Error(
      `Invalid --resume mode "${String(explicitMode)}". Expected "integrated" or "epoch".`,
    );
  }
  if (raw === undefined || raw === false) {
    return { resume: false, resumeMode: explicitMode ?? 'integrated' };
  }
  if (raw === true) {
    return { resume: true, resumeMode: explicitMode ?? 'integrated' };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'integrated' || normalized === 'epoch') {
    if (explicitMode !== undefined && explicitMode !== normalized) {
      throw new Error(
        `Conflicting resume modes specified: "${normalized}" vs "${explicitMode}".`,
      );
    }
    return { resume: true, resumeMode: normalized };
  }
  throw new Error(
    `Invalid --resume mode "${raw}". Expected "integrated" or "epoch".`,
  );
}

export interface RuntimeOptions {
  configPath: string;
  resume?: boolean | ResumeMode;
  resumeMode?: ResumeMode;
  stopAtEpochBoundary?: boolean;
  confirmLegacySettings?: boolean;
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
    customPacks?: MigrationConfig['languages'],
    nativeGit?: NativeGitRun,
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
  private operatorRoot?: string;
  private nativeGit?: NativeGitRun;
  private logger!: Logger;
  private checkpoint!: CheckpointManager;
  private progress!: ProgressWriter;
  private launcher!: RuntimeAgentLauncher;
  private progressDir!: string;
  private paths!: ReturnType<typeof buildRuntimePaths>;
  private projectRoot!: string;
  private dryRun = false;
  private stopAtEpochBoundary = false;
  private confirmLegacySettings = false;
  private resume = false;
  private resumeMode: ResumeMode = 'integrated';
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
    this.config = await loadConfig(options.configPath);
    this.operatorRoot = this.config.target.outputPath;
    this.nativeGit = undefined;
    this.projectRoot = dirname(resolve(options.configPath));

    this.dryRun = Boolean(options.dryRun);
    const parsedResume = parseResumeOption(options.resume, options.resumeMode);
    this.resume = parsedResume.resume;
    this.resumeMode = parsedResume.resumeMode;
    this.phase = options.phase;
    this.fromPhase = options.fromPhase;
    this.stopAtEpochBoundary = Boolean(options.stopAtEpochBoundary);
    this.confirmLegacySettings = Boolean(options.confirmLegacySettings);
    if (this.stopAtEpochBoundary && (!this.resume || this.resumeMode !== 'epoch' || this.dryRun ||
        this.phase !== undefined || this.fromPhase !== undefined || this.config.pipeline.migration.mode !== 'sync-epoch')) {
      throw new Error('--stop-at-boundary requires --resume=epoch in sync-epoch mode without --phase, --from-phase or --dry-run.');
    }
    if (this.confirmLegacySettings && (!this.resume || this.dryRun || this.fromPhase !== undefined)) {
      throw new Error('--confirm-legacy-settings requires --resume with the original run configuration.');
    }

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
    const bound = await fileExists(join(this.paths.stateDir, 'native-git-run.json'));
    if (!options.stateOnly && (bound || (this.requestsNativeGit() &&
        ((!this.resume && this.fromPhase === undefined) ||
          (!await fileExists(this.paths.checkpointFile) && !await fileExists(this.paths.checkpointBackupFile)))))) {
      await NativeGitRun.checkRuntimeLayout(this.nativeOptions(), this.paths.root, this.config.source.path);
    }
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
      return;
    }

    // 5. Create progress writer
    this.progress = new ProgressWriter(this.paths.progressReportFile, this.config.projectName);

    // 6. Compile and validate bundled scenario instructions in memory.
    // This also runs during dry-run initialization and performs no prompt writes.
    this.promptCatalog = await ScenarioPromptCatalog.load({
      vars: buildPromptCatalogVars(this.config),
    });
    this.promptCatalog.validateRequired(ACTIVE_AGENT_NAMES);
    this.logger.info(`Loaded ${this.promptCatalog.size} bundled scenario prompts`);

    // Native launchers need the bound Git directory and private control worktree first.
    if ((!bound && !this.requestsNativeGit()) || this.dryRun) await this.initializeLauncher();

    this.logger.info(`AAMF Runtime initialized for project: ${this.config.projectName} (runId=${this.runId})`);
    this.logger.info(`Source: ${this.config.source.language} → Target: ${this.config.target.language}`);
  }

  private requestsNativeGit(): boolean {
    return this.config.pipeline?.migration?.mode === 'sync-epoch' && this.config.pipeline.migration.epochs?.scheduler === 'ready-dag'
      && this.config.target.git.enabled;
  }

  private nativeOptions(): NativeGitRunOptions {
    return { targetRoot: this.operatorRoot ?? this.config.target.outputPath, stateDir: this.paths.stateDir,
      projectName: this.config.projectName, ...this.config.target.git };
  }

  private async configuredIdentity(gitRunId?: string) {
    if (!this.config.source?.path || !this.config.target?.outputPath || !this.config.target.language) return undefined;
    return {
      sourcePath: await canonicalizeTargetPath(this.config.source.path),
      targetOutputPath: await canonicalizeTargetPath(this.operatorRoot ?? this.config.target.outputPath),
      targetLanguage: this.config.target.language, executionMode: this.config.pipeline.migration.mode,
      ...(gitRunId ? { gitRunId } : {}),
    };
  }

  private confinement(): NativeConfinement | undefined {
    return this.nativeGit && {
      operatorRoot: this.nativeGit.targetRoot, gitDir: this.nativeGit.gitDir, controlDir: this.nativeGit.controlDir,
      stateDir: this.paths.stateDir, sourceRoot: this.config.source.path, extraPath: this.config.environment.extraPath,
    };
  }

  private async initializeLauncher(): Promise<void> {
    this.launcher = this.dependencies.createAgentLauncher?.(
      this.config,
      this.projectRoot,
      this.logger,
      this.promptCatalog,
    ) ?? new AgentLauncher(this.config, this.projectRoot, this.logger, this.promptCatalog, { nativeConfinement: this.confinement() });
    if (!this.stopAtEpochBoundary) await this.launcher.init();

  }

  private changes(native = this.nativeGit): TargetChangeSetManager {
    const make = this.dependencies.createTargetChanges ??
      ((...args: ConstructorParameters<typeof TargetChangeSetManager>) => new TargetChangeSetManager(...args));
    return make(native?.controlDir ?? this.config.target.outputPath, this.paths.stateDir ?? join(this.paths.root, 'state'),
      this.logger, this.config.languages, native);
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
    if (this.stopAtEpochBoundary) {
      const before = await this.checkpoint.inspectPrimary();
      if (!before?.verifiedEpochAnchor || !before.migrationIdentity || !before.frozenEpochPlan?.length) {
        throw new RecoveryAnchorIntegrityError('Stopping at a boundary requires an existing verified epoch anchor, migration identity and frozen plan.');
      }
    }
    let startupTargetChanges: TargetChangeSetManager | undefined;
    let recoveredBeforeLoad: import('./target-change-set.js').TargetChangeRecovery | undefined;
    if (!this.dryRun) {
      const bound = this.paths.stateDir && await fileExists(join(this.paths.stateDir, 'native-git-run.json'));
      const prior = await this.checkpoint.peek();
      if (!bound && (prior?.migrationIdentity?.gitRunId || (this.paths.stateDir && await fileExists(join(this.paths.stateDir, 'native-git-initialized'))))) {
        throw new RecoveryAnchorIntegrityError('Missing Git run locator. Restore the matching state and target repository; refusing shadow-Git fallback.');
      }
      if (bound || this.requestsNativeGit()) {
        if (bound || !prior || (!this.resume && !impliedResume)) {
          if (!this.requestsNativeGit() || !this.config.target.git.enabled) {
            throw new RecoveryAnchorIntegrityError('Git-native runs require ready-dag scheduling and target.git.enabled=true.');
          }
          if (this.fromPhase !== undefined || (prior && !bound)) {
            throw new RecoveryAnchorIntegrityError('Refusing to replace existing migration history. Use its matching runtime/config, or start a separate fresh project.');
          }
          if (bound && prior) {
            const inspected = await NativeGitRun.inspect(this.nativeOptions());
            if (!inspected || prior.projectName !== this.config.projectName || prior.migrationIdentity?.gitRunId !== inspected.runId) {
              throw new RecoveryAnchorIntegrityError('Checkpoint belongs to a different Git run; no references were moved.');
            }
            // open(resume) can finish an authorized ref update and reclaim private checkouts.
            // Prove the configured migration identity before either operation.
            await this.checkpoint.load(this.config.projectName, { readOnly: true, expectedIdentity: await this.configuredIdentity(inspected.runId) });
            if (this.resume && !this.stopAtEpochBoundary && prior.frozenEpochPlan?.length) assertFrozenExecutionSettings(this.config, prior);
          }
          this.nativeGit = await NativeGitRun.open(this.nativeOptions(), this.resume);
          if (!prior && this.resume && ((await this.nativeGit.verifiedHistory()).length || await this.nativeGit.currentEpoch())) {
            throw new RecoveryAnchorIntegrityError('Missing Cadre checkpoint for an existing Git history. Restore a matching checkpoint before resuming.');
          }
          if (this.resume) await this.nativeGit.cleanupStaleWorktrees();
          this.config = Object.freeze({ ...this.config, target: Object.freeze({ ...this.config.target, outputPath: this.nativeGit.controlDir }) });
          this.logger.info(`Verified output: ${this.nativeGit.verifiedRef}. The operator checkout is not used for migration writes.`);
        } else this.logger.info('Resuming existing shadow-Git checkpoint without converting the run.');
        await this.initializeLauncher();
      }
      startupTargetChanges = this.changes();
      const pending = await startupTargetChanges.inspectPending();
      if (this.nativeGit && !pending) {
        const verified = await this.nativeGit.verified();
        await startupTargetChanges.materializeTreeToDirectory(verified.tree, this.nativeGit.controlDir, verified.commit);
      }
      if (!this.nativeGit && !pending && this.resume && this.resumeMode === 'epoch') {
        const previous = await this.checkpoint.peek();
        const from = previous?.openEpochRecovery?.integratedTreeOid ?? previous?.acceptedWorkingTreeOid;
        const to = previous?.verifiedEpochAnchor?.treeOid ?? previous?.openEpochRecovery?.epochBaselineTreeOid ?? previous?.epochBaselineTreeOid;
        if (from && to) await startupTargetChanges.preflightTransition(from, to);
      }
      if ((!this.resume || impliedResume) && (await this.checkpoint.peek())?.openEpochRecovery?.rewindPending) {
        throw new RecoveryAnchorIntegrityError('Pending epoch rewind; finish with --resume before starting fresh or resetting.');
      }
      if (pending && (!this.resume || impliedResume)) {
        throw new RecoveryAnchorIntegrityError(`Pending transaction ${pending.scopeId}; use --resume without --from-phase before starting fresh or resetting.`);
      }
      if (pending) {
        const prior = await this.checkpoint.peek();
        if (!prior || prior.projectName !== this.config.projectName ||
            (!pending.targetPath && !prior.migrationIdentity)) {
          throw new RecoveryAnchorIntegrityError('Cannot prove the identity of the pending journal. Restore the matching checkpoint and configuration.');
        }
        if (prior.frozenEpochPlan?.length) {
          const fp = computeEpochPlanFingerprint(prior.frozenEpochPlan);
          if ([prior.openEpochRecovery, prior.verifiedEpochAnchor].some(anchor => anchor && anchor.planFingerprint !== fp)) {
            throw new RecoveryAnchorIntegrityError('Pending transaction does not match checkpoint plan identity; retaining the journal.');
          }
        }
        if (pending.publication?.required && pending.status !== 'published' && !this.config.target.git.enabled) {
          throw new RecoveryAnchorIntegrityError(`Pending transaction ${pending.scopeId} requires Git publication. Re-enable target.git.enabled and resume.`);
        }
      }
    }
    if (!this.dryRun && !this.resume && !impliedResume) {
      await clearFreshRunArtifacts(this.paths, {
        preserveKb: true,
      });
    }
    const identityRun = this.dryRun ? await this.inspectGitRun() : this.nativeGit;
    const expectedIdentity = await this.configuredIdentity(identityRun?.runId);
    await this.checkpoint.load(this.config.projectName, {
      ...(this.dryRun ? { readOnly: true } : { fresh: !this.resume && !impliedResume, reuseKb: this.config.kb.reuse }),
      ...(expectedIdentity ? { expectedIdentity } : {}),
    });
    if (this.confirmLegacySettings) {
      const stored = this.checkpoint.getState();
      confirmLegacyEpochSettings(this.config, stored);
      await this.checkpoint.save(stored);
    }
    if (this.resume && !this.stopAtEpochBoundary) {
      const stored = this.checkpoint.getState();
      if (stored.frozenEpochPlanMetadata || (stored.frozenEpochPlan?.length && this.config.pipeline.migration.epochs.scheduler === 'ready-dag')) {
        assertFrozenExecutionSettings(this.config, stored);
      }
    }
    if (startupTargetChanges) {
      const wal = await startupTargetChanges.inspectPending();
      if (wal?.provisional) {
        const state = this.checkpoint.getState();
        const open = state.openEpochRecovery;
        if (!open || open.epochIndex !== wal.provisional.epochIndex || open.planFingerprint !== wal.provisional.planFingerprint ||
            (state.frozenEpochPlan && computeEpochPlanFingerprint(state.frozenEpochPlan) !== open.planFingerprint) ||
            (wal.status === 'active' && wal.baselineTree !== open.integratedTreeOid)) {
          throw new RecoveryAnchorIntegrityError(`Pending ${wal.scopeId} no longer matches its durable epoch. Restore the matching checkpoint before resuming.`);
        }
      }
      recoveredBeforeLoad = await startupTargetChanges.recoverPending();
    }
    if (
      recoveredBeforeLoad?.outcome === 'rolled-back' &&
      (this.resume || impliedResume)
    ) {
      await this.invalidateRecoveredChangeSet(recoveredBeforeLoad, startupTargetChanges);
      await new TargetIndexer(this.paths.kbTargetDbFile, this.config.target.outputPath, this.logger).invalidate();
      await startupTargetChanges!.release(recoveredBeforeLoad.scopeId);
    }

    // Apply --from-phase reset before anything else
    if (!this.dryRun && this.fromPhase !== undefined) {
      await this.checkpoint.resetFromPhase(this.fromPhase, nodeIdToPhase);
    }

    // Initialize progress
    if (!this.dryRun && !this.resume && !impliedResume) {
      await this.progress.initialize(this.config);
    } else if (!this.dryRun) {
      // Reconstruct progress state from checkpoint on resume
      const state = this.checkpoint.getState();
      this.progress.reconstructFromCheckpoint(state);
    }

    // Dry run: validate config (+ lightweight toolchain check when fully initialized)
    if (this.dryRun) {
      this.logger.info('Dry run mode — config validated, no migration will be performed');
      if (this.projectRoot && this.config.source && this.config.target && this.config.agent) {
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
    const bc = this.config.execution.buildConcurrency ?? 1;
    const buildLimiter = pLimit(bc === 0 ? this.config.execution.maxParallelAgents : bc);
    const gitLimiter = pLimit(1);
    this.abortController = new AbortController();
    const terminateActiveProcesses = () => this.terminateActiveProcesses();

    // Target codebase indexer
    // Lore starts target indexers in-process, outside the agent/command sandbox. Do not execute
    // target-provided build logic there; its non-executing target index remains available.
    const targetExecution = this.nativeGit ? resolveLoreExecutionOptions(undefined, this.projectRoot) : this.config.kb.execution;
    if (this.nativeGit && this.config.kb.execution?.allowSubprocessExecution) {
      this.logger.info('Native Git: using the non-executing target index. Source SCIP indexing and sandboxed target verification are unchanged.');
    }
    const targetIndexer = new TargetIndexer(
      this.paths.kbTargetDbFile,
      this.config.target.outputPath,
      this.logger,
      undefined,
      {
        ...(targetExecution ? { execution: resolveLoreExecutionOptions(targetExecution, this.projectRoot) } : {}),
        targetLanguage: this.config.target.language,
        ...(this.config.languages ? { customPacks: this.config.languages } : {}),
      },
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
      nativeConfinement: this.confinement(),
      ...(this.nativeGit ? { migratorPromptSha: this.promptCatalog.get('code-migrator').sha256 } : {}),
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
      loadCompilationUnits,
      publishAcceptedTransaction,
    } = await import('../flow/steps/shared.js');
    if (
      recoveredBeforeLoad &&
      (recoveredBeforeLoad.outcome === 'accepted-pending-publish' ||
        recoveredBeforeLoad.outcome === 'published-pending-release')
    ) {
      const midEpochBatchMatch = /^phase-4-epoch-(\d+)-batch-(\d+)$/.exec(recoveredBeforeLoad.scopeId);
      const midEpochTaskMatch = /^phase-4-epoch-(\d+)-task-(.+)$/.exec(recoveredBeforeLoad.scopeId);
      const fullPhase4EpochMatch = /^phase-4-epoch-(\d+)$/.exec(recoveredBeforeLoad.scopeId);
      const isMidEpochBatch = Boolean(midEpochBatchMatch);
      const isMidEpochTask = Boolean(midEpochTaskMatch);
      const isFullPhase4Epoch = Boolean(fullPhase4EpochMatch);
      if (fullPhase4EpochMatch) {
        if (this.nativeGit) {
          const { assertNativeRecoveryGraph } = await import('../flow/steps/migration.js');
          await assertNativeRecoveryGraph(flowContext);
        }
        const stored = this.checkpoint.getState();
        const epoch = Number(fullPhase4EpochMatch[1]), metadata = stored.frozenEpochPlanMetadata;
        const settings = metadata?.prefixSettings?.[epoch] ?? metadata?.semanticSettings;
        const readyDag = (settings?.scheduler ?? this.config.pipeline.migration.epochs.scheduler) === 'ready-dag';
        if (this.stopAtEpochBoundary && readyDag && metadata) validateEpochMetadata(stored);
        const tasksFile = join(this.paths.artifactsPlanningDir, 'tasks-merged.json');
        await checkLegacyStubSeal(stored, recoveredBeforeLoad.entry, tasksFile);
        await validateRecoveredEpoch(stored, recoveredBeforeLoad.entry, epoch, readyDag, {
          tasksFile, targetRoot: this.config.target.outputPath, targetChanges, customPacks: this.config.languages,
          targetLanguage: this.config.target.language, hasBuildCommand: Boolean(this.config.target.buildCommand),
          loadUnits: () => loadCompilationUnits(flowContext),
        });
      }
      if (
        recoveredBeforeLoad.outcome === 'accepted-pending-publish' &&
        recoveredBeforeLoad.entry.publication?.required
      ) {
        await publishAcceptedTransaction(flowContext, recoveredBeforeLoad.scopeId);
      }
      const latestJournal = await targetChanges.getJournalEntry(recoveredBeforeLoad.scopeId);
      if (recoveredBeforeLoad.entry.publication?.required && latestJournal?.status !== 'published') {
        throw new RecoveryAnchorIntegrityError(`Publication of ${recoveredBeforeLoad.scopeId} was not acknowledged; retaining the journal.`);
      }
      const resuming = Boolean(this.resume || impliedResume);
      if (resuming) {
        if (recoveredBeforeLoad.entry.provisional) {
          await checkpointProvisionalAcceptance(this.checkpoint, recoveredBeforeLoad.entry);
        } else if (/^phase-4-epoch-\d+-repair-/.test(recoveredBeforeLoad.scopeId)) {
          throw new RecoveryAnchorIntegrityError(`Cannot certify legacy repair ${recoveredBeforeLoad.scopeId} without durable repair intent. Restore the matching pre-repair backup.`);
        } else if (isMidEpochTask) {
          if (this.fromPhase === undefined || this.fromPhase > 4) {
            const completionRef = resolveRecoveryCompletionRef(recoveredBeforeLoad.entry);
            if (recoveredBeforeLoad.entry.candidateTree) {
              const cpState = this.checkpoint.getState();
              const planFingerprint = cpState.frozenEpochPlan && cpState.frozenEpochPlan.length > 0
                ? computeEpochPlanFingerprint(cpState.frozenEpochPlan)
                : cpState.openEpochRecovery?.planFingerprint ?? cpState.verifiedEpochAnchor?.planFingerprint;
              if (planFingerprint) {
                await this.checkpoint.recordIntegratedReceipt({
                  receiptId: recoveredBeforeLoad.scopeId,
                  kind: 'task',
                  epochIndex: Number(midEpochTaskMatch![1]),
                  planFingerprint,
                  baseTreeOid: recoveredBeforeLoad.entry.baselineTree,
                  integratedTreeOid: recoveredBeforeLoad.entry.candidateTree,
                  changedPaths: recoveredBeforeLoad.entry.changedPaths ?? [],
                  taskIds: recoveredBeforeLoad.taskIds,
                  executionRefs: completionRef ? [completionRef] : [],
                  recordedAt: new Date().toISOString(),
                });
              } else {
                cpState.acceptedWorkingTreeOid = recoveredBeforeLoad.entry.candidateTree;
                await this.checkpoint.save(cpState);
              }
            }
            if (completionRef) {
              await this.checkpoint.recordCompletedExecution(completionRef);
            }
          }
        } else if (isMidEpochBatch) {
          if (this.fromPhase === undefined || this.fromPhase > 4) {
            const completionRef = resolveRecoveryCompletionRef(recoveredBeforeLoad.entry);
            if (recoveredBeforeLoad.entry.candidateTree) {
              const cpState = this.checkpoint.getState();
              const planFingerprint = cpState.frozenEpochPlan && cpState.frozenEpochPlan.length > 0
                ? computeEpochPlanFingerprint(cpState.frozenEpochPlan)
                : cpState.openEpochRecovery?.planFingerprint ?? cpState.verifiedEpochAnchor?.planFingerprint;
              if (planFingerprint) {
                await this.checkpoint.recordIntegratedReceipt({
                  receiptId: recoveredBeforeLoad.scopeId,
                  kind: 'batch',
                  epochIndex: Number(midEpochBatchMatch![1]),
                  batchIndex: Number(midEpochBatchMatch![2]),
                  planFingerprint,
                  baseTreeOid: recoveredBeforeLoad.entry.baselineTree,
                  integratedTreeOid: recoveredBeforeLoad.entry.candidateTree,
                  changedPaths: recoveredBeforeLoad.entry.changedPaths ?? [],
                  taskIds: recoveredBeforeLoad.taskIds,
                  executionRefs: completionRef ? [completionRef] : [],
                  recordedAt: new Date().toISOString(),
                });
              } else {
                cpState.acceptedWorkingTreeOid = recoveredBeforeLoad.entry.candidateTree;
                await this.checkpoint.save(cpState);
              }
            }
            if (completionRef) {
              await this.checkpoint.recordCompletedExecution(completionRef);
            }
          }
        } else {
          if (
            recoveredBeforeLoad.taskIds.length > 0 && (!this.nativeGit || isFullPhase4Epoch) &&
            (this.fromPhase === undefined || this.fromPhase > 4)
          ) {
            await this.checkpoint.completeTasks(
              recoveredBeforeLoad.taskIds.map(taskId => ({ taskId })),
            );
          }
          if (isFullPhase4Epoch && (this.fromPhase === undefined || this.fromPhase > 4)) {
            const cpState = this.checkpoint.getState();
            const planFingerprint = cpState.frozenEpochPlan && cpState.frozenEpochPlan.length > 0
              ? computeEpochPlanFingerprint(cpState.frozenEpochPlan)
              : cpState.verifiedEpochAnchor?.planFingerprint ?? cpState.openEpochRecovery?.planFingerprint;
            const candidateTree = recoveredBeforeLoad.entry.candidateTree;
            if (planFingerprint && candidateTree) {
              const verifiedGitFp = await targetChanges.captureGitMetadataFingerprint({ logicalIndex: true });
              await this.checkpoint.recordVerifiedEpochAnchor({
                epochIndex: Number(fullPhase4EpochMatch![1]),
                treeOid: candidateTree,
                gitFingerprint: verifiedGitFp,
                planFingerprint,
                ...(latestJournal?.publication?.publishedCommitSha
                  ? { publishedCommitSha: latestJournal.publication.publishedCommitSha }
                  : {}),
                recordedAt: new Date().toISOString(),
              });
            } else if (
              cpState.acceptedWorkingTreeOid !== undefined ||
              cpState.epochBaselineTreeOid !== undefined ||
              cpState.openEpochRecovery !== undefined
            ) {
              await this.checkpoint.clearOpenEpochRecovery();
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
      if (this.nativeGit && recoveredBeforeLoad.entry.changedPaths?.length) {
        await targetIndexer.invalidate();
        await targetIndexer.updateForFiles(recoveredBeforeLoad.entry.changedPaths);
      }
      await targetChanges.release(recoveredBeforeLoad.scopeId);
    }

    // Reconcile Phase 4 dual recovery anchors (--resume=integrated vs --resume=epoch)
    // AFTER finishing any accepted/published transaction idempotently and BEFORE
    // Git clean-tree checks and flow execution.
    if ((this.resume || impliedResume) && (this.fromPhase === undefined || this.fromPhase > 4)) {
      if (this.nativeGit) await this.reconcileGitRun(flowContext);
      else await this.reconcilePhase4ResumeAnchors(flowContext, this.resumeMode);
    }

    if (this.stopAtEpochBoundary) {
      const stopped = this.checkpoint.getState();
      const anchor = stopped.verifiedEpochAnchor;
      if (!anchor?.gitFingerprint || (anchor.publishedCommitSha && anchor.publishedCommitSha !== anchor.gitFingerprint.headSha) ||
          stopped.openEpochRecovery || await targetChanges.inspectPending() || !await targetChanges.matchesSnapshotTree(anchor.treeOid) ||
          await targetChanges.hasStagedGitChanges()) {
        throw new RecoveryAnchorIntegrityError('Could not prove a released epoch boundary; no suffix was dispatched.');
      }
      await targetChanges.assertReleasedGitMetadata('stopped epoch boundary', anchor.gitFingerprint);
      this.logger.info(`Stopped at verified epoch boundary ${anchor.epochIndex}; no suffix tasks were dispatched.`);
      return {
        status: 'paused-at-boundary', success: false, projectName: this.config.projectName, phases: [],
        totalDuration: 0, tokenUsage: stopped.tokenUsage, failedTasks: stopped.failedTasks.map(f => f.taskId), blockedTasks: stopped.blockedTasks,
      };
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
      finalParityMaxIterations: this.config.pipeline.finalParity.maxIterations,
      idiomaticMaxIterations: this.config.pipeline.idiomaticRefactor?.maxIterations,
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
    const native = await this.inspectGitRun();
    if (native) {
      const verified = await native.verified(), integrated = await native.currentEpoch();
      status += `Verified Git branch: ${native.verifiedRef} (${verified.commit})\n`;
      if (integrated) status += `Integrated Git commit: ${integrated.commit} (epoch ${integrated.epoch}; generation ${integrated.generation})\n`;
    }
    status += `Phase: ${currentPhase}/${MAX_PHASE}\n`;
    if (this.config.pipeline?.migration?.mode === 'sync-epoch') {
      status += `Phase 4 Scheduler: ${this.config.pipeline.migration.epochs.scheduler}\n`;
    }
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
    if (state.verifiedEpochAnchor) {
      const anchorLabel = state.verifiedEpochAnchor.epochIndex < 0
        ? 'Phase 4 entry (before epoch 0)'
        : `Epoch ${state.verifiedEpochAnchor.epochIndex}`;
      status += `Verified Epoch Anchor: ${anchorLabel} (tree=${state.verifiedEpochAnchor.treeOid.slice(0, 12)})\n`;
    }
    if (state.openEpochRecovery) {
      status += `Open Epoch Recovery: Epoch ${state.openEpochRecovery.epochIndex} ` +
        `(${state.openEpochRecovery.receipts.length} receipt(s), ` +
        `${state.openEpochRecovery.integratedTaskIds.length} integrated task(s), ` +
        `tree=${state.openEpochRecovery.integratedTreeOid.slice(0, 12)})\n`;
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

  /** Read-only preview of a safe Phase 4 suffix cutover/replan. Never mutates state. */
  async previewEpochCutover(): Promise<EpochCutoverPreview> {
    const targetChanges = this.changes(await this.inspectGitRun());
    return previewEpochCutover({
      config: this.config,
      paths: this.paths,
      checkpoint: this.checkpoint,
      targetChanges,
    });
  }

  /**
   * Explicitly apply a validated Phase 4 suffix cutover/replan under run + target locks.
   * Refuses unsafe mid-epoch or pending-journal states.
   */
  async applyEpochCutover(): Promise<EpochCutoverAppliedResult> {
    if (this.dryRun) throw new Error('Cannot apply an epoch cutover in dry-run mode. Preview instead, or apply with both run and target locks.');
    await this.acquireRunLock();
    try {
      const targetChanges = this.changes(await this.inspectGitRun());
      return await applyEpochCutover({
        config: this.config,
        paths: this.paths,
        checkpoint: this.checkpoint,
        targetChanges,
      });
    } finally {
      await this.releaseRunLock();
    }
  }

  async reset(fromPhase?: number): Promise<void> {
    if (await this.inspectGitRun()) throw new RecoveryAnchorIntegrityError('Reset would discard Cadre history without its Git receipts. Use --resume=epoch for open work or a new project for a fresh migration.');
    if (this.paths && await new TargetChangeSetManager(this.config.target.outputPath, this.paths.stateDir, this.logger).inspectPending()) {
      throw new RecoveryAnchorIntegrityError('Cannot reset with a pending target journal; recover it with --resume first.');
    }
    const prior = await this.checkpoint.peek();
    if (prior?.openEpochRecovery?.rewindPending) throw new RecoveryAnchorIntegrityError('Pending epoch rewind; finish with --resume before resetting.');
    if (!prior) {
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

  private async inspectGitRun(): Promise<NativeGitRun | undefined> {
    if (this.nativeGit) return this.nativeGit;
    if (!this.paths?.stateDir) return undefined;
    const id = (await this.checkpoint.peek())?.migrationIdentity?.gitRunId;
    const run = await fileExists(join(this.paths.stateDir, 'native-git-run.json')) ? await NativeGitRun.inspect(this.nativeOptions()) : undefined;
    if ((id && id !== run?.runId) || (!run && await fileExists(join(this.paths.stateDir, 'native-git-initialized')))) {
      throw new RecoveryAnchorIntegrityError('Missing or foreign Git run locator. Restore the matching runtime state.');
    }
    return run;
  }

  private async reconcileGitRun(ctx: MigrationFlowContext): Promise<void> {
    const native = this.nativeGit!, state = this.checkpoint.getState();
    const published = await native.verifiedHistory();
    const verifiedTasks = new Set(published.filter(r => r.epochSeal).flatMap(r => r.taskIds));
    if (state.completedTasks.some(id => !verifiedTasks.has(id)) || [...verifiedTasks].some(id => !state.completedTasks.includes(id))) {
      throw new RecoveryAnchorIntegrityError('Verified Git receipts and completed task accounting disagree. Restore the matching run checkpoint; no tasks were dispatched.');
    }
    const lastEpoch = published.findLastIndex(r => r.epochSeal !== undefined);
    const anchor = state.verifiedEpochAnchor;
    if (lastEpoch >= 0) {
      const receipt = published[lastEpoch]!;
      const commit = published[lastEpoch + 1]?.gitFingerprint?.headSha ?? (await native.verified()).commit;
      if (!state.frozenEpochPlan?.length || anchor?.epochIndex !== receipt.epochSeal!.epochIndex ||
          anchor.treeOid !== receipt.candidateTree || anchor.gitFingerprint?.headSha !== commit) {
        throw new RecoveryAnchorIntegrityError('Verified epoch checkpoint does not identify the last sealed Git epoch.');
      }
    } else if (anchor && anchor.epochIndex !== -1) throw new RecoveryAnchorIntegrityError('Verified epoch checkpoint has no Git seal.');
    const tip = await native.currentEpoch();
    if (tip && !state.openEpochRecovery?.rewindPending) await replayGitEpoch(this.checkpoint, ctx.targetChanges, tip);
    if (state.openEpochRecovery && (this.resumeMode === 'epoch' || state.openEpochRecovery.rewindPending)) {
      await rewindGitEpoch(this.checkpoint, native, tip);
      const verified = await native.verified();
      await ctx.targetChanges.materializeTreeToDirectory(verified.tree, native.controlDir, verified.commit);
      await ctx.targetIndexer?.invalidate();
      this.progress.reconstructFromCheckpoint(state);
    } else if (state.openEpochRecovery && !tip) {
      throw new RecoveryAnchorIntegrityError('Open task checkpoint has no authoritative Git epoch; refusing to reuse it.');
    }
    const done = this.checkpoint.getCompletedPhases().includes(4);
    if (done) {
      const { assertNativeRecoveryGraph } = await import('../flow/steps/migration.js');
      await assertNativeRecoveryGraph(ctx);
    }
    const snapshot = state.subflowCheckpoints?.['phase-4']?.snapshot;
    for (const epoch of state.frozenEpochPlan ?? []) for (const id of epoch.taskIds) {
      if (verifiedTasks.has(id) || this.checkpoint.isTaskQuarantined(id)) continue;
      if (done || (snapshot?.completedExecutionIds.includes(`${snapshot.flowId}/epoch-${epoch.index}-task-${id}-integrate`) &&
          !state.openEpochRecovery?.integratedTaskIds.includes(id))) {
        throw new RecoveryAnchorIntegrityError(`Cadre claims completion for ${id} without the matching Git receipt.`);
      }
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

    if (!this.dryRun) {
      const { canonicalTargetPath, lockPath } = await resolveCanonicalTargetLockPath(
        this.operatorRoot ?? this.config.target.outputPath,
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
      const model = this.config.agent.model ?? 'claude-sonnet-5.5';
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
      await settle(async () => {
        await this.invalidateRecoveredChangeSet(recoveredChangeSet, context.targetChanges);
        await context.targetIndexer?.invalidate();
        await context.targetChanges.release(recoveredChangeSet.scopeId);
      });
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
    if (recovery.outcome === 'rolled-back' && recovery.entry.provisional?.kind === 'repair') return;
    const isFullPhase4Epoch = /^phase-4-epoch-\d+$/.test(scopeId);
    const hasScopedPostBatchPrefixes =
      recovery.outcome === 'rolled-back' &&
      Array.isArray(recovery.executionScopePrefixes) &&
      recovery.executionScopePrefixes.length > 0;

    if (isFullPhase4Epoch && hasScopedPostBatchPrefixes) {
      const integrated = this.checkpoint.getState().acceptedWorkingTreeOid;
      if (integrated && recovery.entry.baselineTree !== integrated) {
        throw new RecoveryAnchorIntegrityError(`Pending post-task baseline for ${scopeId} does not match the durable integrated tree; retaining the journal.`);
      }
      // Post-batch validation/repair/test-writer transaction rolled back to the
      // last integrated batch tree. Retain proven integrated receipts under
      // --resume=integrated and invalidate only the post-batch execution nodes.
      await this.checkpoint.clearSealWorkspaceTestAttestation();
      await this.checkpoint.invalidatePhase4Tasks(
        [],
        nodeIdToPhase,
        undefined,
        recovery.executionScopePrefixes,
      );
      return;
    }

    if (isFullPhase4Epoch && targetChanges && recovery.outcome === 'rolled-back') {
      const cpState = this.checkpoint.getState();
      if (cpState.acceptedWorkingTreeOid) {
        const epoch = Number(scopeId.slice('phase-4-epoch-'.length));
        const snapshot = cpState.subflowCheckpoints?.['phase-4']?.snapshot;
        const prefix = `${snapshot?.flowId}/epoch-${epoch}-`;
        if (recovery.entry.baselineTree !== cpState.acceptedWorkingTreeOid ||
            !cpState.epochBaselineTreeOid || !await targetChanges.hasTreeObject(cpState.epochBaselineTreeOid) ||
            !cpState.frozenEpochPlan?.some(e => e.index === epoch) ||
            !snapshot?.completedExecutionIds.some(id => id.startsWith(prefix) && /^tasks-batch-\d+-accept$/.test(id.slice(prefix.length)))) {
          throw new RecoveryAnchorIntegrityError(`Cannot prove accepted legacy batches for ${scopeId}; restore a matching checkpoint and journal.`);
        }
        await this.checkpoint.clearSealWorkspaceTestAttestation();
        await this.checkpoint.invalidatePhase4Tasks([], nodeIdToPhase, undefined,
          ['tasks', 'quarantine-reconcile', 'minor-repass', 'minor-repass-', 'sync-enter', 'convergence', 'check', 'test-', 'commit'].map(id => prefix + id));
        return;
      }
    }
    if (scopeId.startsWith('phase-4-') || recovery.taskIds.length > 0) {
      if (recovery.outcome === 'rolled-back') {
        await this.checkpoint.clearSealWorkspaceTestAttestation();
      }
      await this.checkpoint.invalidatePhase4Tasks(
        recovery.taskIds,
        nodeIdToPhase,
        hasScopedPostBatchPrefixes ? undefined : recovery.executionScopePrefix,
        hasScopedPostBatchPrefixes ? recovery.executionScopePrefixes : undefined,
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

  /**
   * Validate Phase 4 shadow-Git recovery anchors and apply the requested
   * resume mode (`integrated` retains proven integrated receipts; `epoch`
   * abandons ONLY the open epoch and restores the pinned verified baseline).
   */
  private async reconcilePhase4ResumeAnchors(
    ctx: MigrationFlowContext,
    resumeMode: ResumeMode,
  ): Promise<void> {
    if (ctx.config.pipeline.migration.mode !== 'sync-epoch') return;
    const state = this.checkpoint.getState();
    const frozenPlan = state.frozenEpochPlan;
    const currentPlanFingerprint =
      frozenPlan && frozenPlan.length > 0 ? computeEpochPlanFingerprint(frozenPlan) : undefined;

    // 1. Validate verifiedEpochAnchor if present
    const verifiedAnchor = state.verifiedEpochAnchor;
    if (verifiedAnchor) {
      if (currentPlanFingerprint && verifiedAnchor.planFingerprint !== currentPlanFingerprint) {
        throw new RecoveryAnchorIntegrityError(
          `Verified epoch anchor plan fingerprint mismatch (anchor=${verifiedAnchor.planFingerprint.slice(0, 12)}, ` +
          `frozenPlan=${currentPlanFingerprint.slice(0, 12)}). Refusing to resume with stale recovery anchors.`,
        );
      }
      if (!(await ctx.targetChanges.hasTreeObject(verifiedAnchor.treeOid))) {
        throw new RecoveryAnchorIntegrityError(
          `Verified epoch anchor shadow-Git tree ${verifiedAnchor.treeOid} is missing or corrupt in the shadow store.`,
        );
      }
    }

    // 2. Validate openEpochRecovery if present
    const openEpoch = state.openEpochRecovery;
    if (openEpoch) {
      if (currentPlanFingerprint && openEpoch.planFingerprint !== currentPlanFingerprint) {
        throw new RecoveryAnchorIntegrityError(
          `Open epoch recovery plan fingerprint mismatch (openEpoch=${openEpoch.planFingerprint.slice(0, 12)}, ` +
          `frozenPlan=${currentPlanFingerprint.slice(0, 12)}). Refusing to resume with stale recovery anchors.`,
        );
      }
      if (!(await ctx.targetChanges.hasTreeObject(openEpoch.epochBaselineTreeOid))) {
        throw new RecoveryAnchorIntegrityError(
          `Open epoch baseline shadow-Git tree ${openEpoch.epochBaselineTreeOid} is missing or corrupt.`,
        );
      }
      if (!(await ctx.targetChanges.hasTreeObject(openEpoch.integratedTreeOid))) {
        throw new RecoveryAnchorIntegrityError(
          `Open epoch integrated shadow-Git tree ${openEpoch.integratedTreeOid} is missing or corrupt.`,
        );
      }
      for (const receipt of openEpoch.receipts) {
        if (receipt.planFingerprint !== openEpoch.planFingerprint) {
          throw new RecoveryAnchorIntegrityError(
            `Integrated receipt "${receipt.receiptId}" plan fingerprint mismatch; checkpoint state is inconsistent.`,
          );
        }
        if (
          !(await ctx.targetChanges.hasTreeObject(receipt.baseTreeOid)) ||
          !(await ctx.targetChanges.hasTreeObject(receipt.integratedTreeOid))
        ) {
          throw new RecoveryAnchorIntegrityError(
            `Integrated receipt "${receipt.receiptId}" references missing shadow-Git tree object(s).`,
          );
        }
      }
      if (verifiedAnchor && openEpoch.epochBaselineTreeOid !== verifiedAnchor.treeOid) {
        throw new RecoveryAnchorIntegrityError(
          `Open epoch baseline (${openEpoch.epochBaselineTreeOid.slice(0, 12)}) does not match ` +
          `pinned verified epoch anchor (${verifiedAnchor.treeOid.slice(0, 12)}).`,
        );
      }
      if (await ctx.targetChanges.hasStagedGitChanges()) {
        throw new RecoveryAnchorIntegrityError(
          'Target Git repository has staged changes; refusing to resume or roll back open epoch to protect user edits.',
        );
      }
      if (openEpoch.gitFingerprint) {
        await ctx.targetChanges.assertGitMetadataUnchanged(
          `phase-4-epoch-${openEpoch.epochIndex}`,
          openEpoch.gitFingerprint,
        );
      }
      if (!openEpoch.rewindPending && !await ctx.targetChanges.matchesSnapshotTree(openEpoch.integratedTreeOid)) {
        throw new RecoveryAnchorIntegrityError(
          `Target working tree does not match recorded integrated tree ` +
          `(${openEpoch.integratedTreeOid.slice(0, 12)}) for open epoch ${openEpoch.epochIndex}. ` +
          'Refusing to overwrite unexpected user edits or drifted target state.',
        );
      }

      if (resumeMode === 'epoch' || openEpoch.rewindPending) {
        const baselineOid = verifiedAnchor?.treeOid ?? openEpoch.epochBaselineTreeOid;
        const planEpochTasks = frozenPlan?.find(e => e.index === openEpoch.epochIndex)?.taskIds ?? [];
        const openEpochTaskIds = [...new Set([...planEpochTasks, ...openEpoch.integratedTaskIds])];
        const extraPrefixes = openEpoch.receipts.flatMap(r => r.executionRefs.map(ref => ref.executionId));
        try {
          await ctx.targetChanges.preflightTransition(openEpoch.integratedTreeOid, baselineOid);
          openEpoch.rewindPending = true;
          openEpoch.rewindOperationId ??= randomUUID();
          await this.checkpoint.save(state);
          await ctx.targetChanges.transitionSnapshotTree(openEpoch.integratedTreeOid, baselineOid, openEpoch.rewindOperationId);
        } catch (error) {
          if (openEpoch.rewindPending &&
              await ctx.targetChanges.isUnstartedTransition(openEpoch.integratedTreeOid, openEpoch.rewindOperationId)) {
            delete openEpoch.rewindPending;
            delete openEpoch.rewindOperationId;
            await this.checkpoint.save(state);
            if (resumeMode === 'integrated' && error instanceof TransitionSetupError) return;
          }
          throw error;
        }
        await ctx.targetIndexer?.invalidate();
        await this.checkpoint.invalidateOpenEpochScope(
          {
            epochIndex: openEpoch.epochIndex,
            flowId: SYNC_EPOCH_FLOW_ID,
            taskIds: openEpochTaskIds,
            extraExecutionPrefixes: extraPrefixes,
          },
          nodeIdToPhase,
        );
        this.progress.reconstructFromCheckpoint(this.checkpoint.getState());
        this.logger.warn(
          `--resume=epoch: abandoned open epoch ${openEpoch.epochIndex} ` +
          `(discarded ${openEpoch.receipts.length} integrated receipt(s)) and restored verified baseline ` +
          `${baselineOid.slice(0, 12)}`,
        );
      } else {
        this.logger.info(
          `--resume=integrated: retaining open epoch ${openEpoch.epochIndex} with ` +
          `${openEpoch.receipts.length} durable receipt(s) (${openEpoch.integratedTaskIds.length} integrated task(s))`,
        );
      }
      return;
    }

    // 3. Legacy frozen run (no openEpochRecovery) or clean boundary after verified epoch
    const hasLegacyAccepted = Boolean(state.acceptedWorkingTreeOid);
    const hasLegacyBaseline = Boolean(state.epochBaselineTreeOid);
    if (hasLegacyAccepted) {
      if (!(await ctx.targetChanges.hasTreeObject(state.acceptedWorkingTreeOid!))) {
        throw new RecoveryAnchorIntegrityError(
          `Legacy acceptedWorkingTreeOid (${state.acceptedWorkingTreeOid}) is missing or corrupt in shadow-Git store.`,
        );
      }
      if (await ctx.targetChanges.hasStagedGitChanges()) {
        throw new RecoveryAnchorIntegrityError(
          'Target Git repository has staged changes; refusing to resume over staged user edits.',
        );
      }
      const currentTreeOid = await ctx.targetChanges.captureSnapshotTree();
      if (currentTreeOid !== state.acceptedWorkingTreeOid) {
        throw new RecoveryAnchorIntegrityError(
          `Target working tree (${currentTreeOid.slice(0, 12)}) does not match legacy acceptedWorkingTreeOid ` +
          `(${state.acceptedWorkingTreeOid!.slice(0, 12)}). Refusing to resume with drifted state.`,
        );
      }
    }
    if (hasLegacyBaseline && !(await ctx.targetChanges.hasTreeObject(state.epochBaselineTreeOid!))) {
      throw new RecoveryAnchorIntegrityError(
        `Legacy epochBaselineTreeOid (${state.epochBaselineTreeOid}) is missing or corrupt in shadow-Git store.`,
      );
    }

    // Detect if there is an incomplete open epoch recorded in the Phase 4 subflow snapshot
    // (e.g. legacy frozen run interrupted mid-epoch before openEpochRecovery existed).
    const phase4Subflow = state.subflowCheckpoints?.['phase-4']?.snapshot;
    let legacyOpenEpochIndex: number | undefined;
    if (phase4Subflow && frozenPlan && frozenPlan.length > 0) {
      const completedSet = new Set(phase4Subflow.completedExecutionIds);
      for (const entry of frozenPlan) {
        const commitExec = `${phase4Subflow.flowId}/epoch-${entry.index}-commit`;
        if (completedSet.has(commitExec)) continue;
        const prefix = `${phase4Subflow.flowId}/epoch-${entry.index}-`;
        if (phase4Subflow.completedExecutionIds.some(id => id.startsWith(prefix))) {
          legacyOpenEpochIndex = entry.index;
          break;
        }
      }
    }

    if (resumeMode === 'epoch') {
      if (legacyOpenEpochIndex !== undefined || hasLegacyAccepted || hasLegacyBaseline) {
        const baselineOid = verifiedAnchor?.treeOid ?? state.epochBaselineTreeOid;
        if (!baselineOid) {
          throw new RecoveryAnchorIntegrityError(
            'Cannot execute --resume=epoch: this legacy checkpoint has open Phase 4 progress without a ' +
            'verifiable epoch baseline anchor. Use --resume=integrated to continue from provably accepted batches, ' +
            'or --from-phase 4 to restart Phase 4.',
          );
        }
        if (await ctx.targetChanges.hasStagedGitChanges()) {
          throw new RecoveryAnchorIntegrityError(
            'Target Git repository has staged changes; refusing to roll back open epoch to protect user edits.',
          );
        }
        const currentTreeOid = await ctx.targetChanges.captureSnapshotTree();
        const expectedTree = state.acceptedWorkingTreeOid ?? baselineOid;
        if (currentTreeOid !== expectedTree) {
          throw new RecoveryAnchorIntegrityError(
            `Target working tree (${currentTreeOid.slice(0, 12)}) does not match expected tree ` +
            `(${expectedTree.slice(0, 12)}); refusing to overwrite unexpected edits on --resume=epoch.`,
          );
        }
        const targetEpochIndex = legacyOpenEpochIndex ?? ((verifiedAnchor?.epochIndex ?? -1) + 1);
        await ctx.targetChanges.preflightTransition(expectedTree, baselineOid);
        state.openEpochRecovery = {
          epochIndex: targetEpochIndex, planFingerprint: currentPlanFingerprint ?? verifiedAnchor?.planFingerprint ?? '',
          epochBaselineTreeOid: baselineOid, integratedTreeOid: expectedTree,
          gitFingerprint: verifiedAnchor?.gitFingerprint ?? await ctx.targetChanges.captureGitMetadataFingerprint(),
          receipts: [], integratedTaskIds: [], updatedAt: new Date().toISOString(), rewindPending: true,
        };
        await this.checkpoint.save(state);
        await this.reconcilePhase4ResumeAnchors(ctx, 'epoch');
      } else {
        this.logger.info('--resume=epoch: no open epoch in progress; resuming from last verified epoch boundary');
      }
    } else if (hasLegacyAccepted || legacyOpenEpochIndex !== undefined) {
      this.logger.info(
        '--resume=integrated: continuing legacy frozen run from provably accepted Phase 4 batch checkpoints ' +
        '(no per-task receipts synthesized)',
      );
    }
  }
}
