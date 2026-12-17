/**
 * AAMF Pipeline Runtime (`AamfRuntime`).
 *
 * Orchestrates full runs, crash-safe resume, generation-fenced safe-point
 * rewind, surgical task/unit retry with transitive invalidation, explicit
 * operator commit/patch adoption, and read-only SQLite + Git inspection.
 *
 * @module pipeline/runtime
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { FlowRunner, type FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import {
  SourceIndexService,
  TargetIndexService,
  type ArchitectureProposal,
  type SourceIndexResult,
  type TargetIndexServiceOptions,
} from '../analysis/index.js';
import {
  AgentLauncher,
  PromptAssembler,
  reconcileOrphanedAgentMetaFiles,
  type AgentBackendAdapter,
  type McpServerConfig,
} from '../agents/index.js';
import { applyOfflineVerifyFlag, resolveTargetLanguagePack } from '../languages/registry.js';
import { Logger } from '../logging/logger.js';
import {
  MigrationVisualizerServer,
  ProgressReporter,
} from '../observability/index.js';
import type {
  AuthoredDelta,
  FrozenPlan,
  GateResult,
  MigrationSpec,
  SafePointRecord,
  SandboxExecutor,
  UnitCertificate,
} from '../spec/index.js';
import { resolvePolicySpec } from '../spec/schema.js';
import {
  BASELINE_MANIFEST_FILENAME,
  GateRunner,
  ObligationLedger,
  OracleRunner,
  bindGate,
  createCommandGate,
  prohibitedDepsGate,
  stubAndFfiPolicyGate,
  verifyBaselineIntegrity,
  type AuthoredFileContent,
  type ManifestFileContent,
} from '../verification/index.js';
import {
  GitWorkspaceRepo,
  MergeQueue,
  RunLedger,
  RunLockSet,
  SandboxService,
  WorktreePool,
  type CostSummary,
  type FailureSummary,
  type FaultInjector,
  type GitWorkspaceRepoOptions,
  type RunMetaRow,
  type SessionCommand,
  type SessionExitStatus,
  type TaskRow,
  type TreeEntry,
  type UnitRow,
  type WorkspaceGitRepo,
  type WorkspaceWorktreePool,
  type WorktreePoolOptions,
} from '../workspace/index.js';
import { atomicWrite, ensureDir, fileExists, readJson } from '../util/fs.js';
import {
  LedgerCheckpointAdapter,
  collectActiveLineReceipts,
} from './checkpoint-adapter.js';
import {
  DEFAULT_PIPELINE_RECIPE,
  STAGE_NODE_IDS,
  type PipelineRecipe,
} from './flow.js';
import { runPreflight, type PreflightReport } from './preflight.js';
import { runStage3 } from './stage3.js';
import { hasColdCertificationOnTree } from './convergence-helpers.js';
import {
  authoredDeltaFromDiffs,
  createLanguageExcludeMatcher,
  registerUnitPrefixesForPlan,
  type PipelineContext,
  type Stage0Output,
  type Stage1Output,
  type Stage2Output,
  type Stage3Output,
  type Stage4Output,
  type Stage5Output,
  type StopBoundary,
} from './types.js';

const execFileAsync = promisify(execFile);
const SESSION_HEARTBEAT_INTERVAL_MS = 10_000;

interface ActiveSessionHandle {
  readonly sessionId: string;
  end(status: Exclude<SessionExitStatus, 'running'>, reason?: string): void;
}

export type InspectView =
  | 'overview'
  | 'safe-points'
  | 'units'
  | 'tasks'
  | 'obligations'
  | 'cost'
  | 'failures';

export interface AamfRuntimeOptions {
  readonly runId?: string;
  readonly logger?: Logger;
  readonly recipe?: PipelineRecipe;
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

export interface VisualizerRunOptions {
  readonly visualize?: boolean;
  readonly visualizePort?: number;
  readonly visualizeHost?: string;
  readonly onVisualizerStarted?: (url: string) => void;
}

export interface RunOptions extends VisualizerRunOptions {
  readonly until?: StopBoundary;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

export interface ResumeOptions extends VisualizerRunOptions {
  readonly fromSafePoint?: string;
  readonly until?: StopBoundary;
  readonly signal?: AbortSignal;
}

export interface RetryOptions {
  readonly guidance?: string;
  readonly model?: string;
  readonly signal?: AbortSignal;
}

export interface AdoptOptions {
  readonly message?: string;
  readonly safePointName?: string;
  readonly signal?: AbortSignal;
}

export interface RuntimeRunResult {
  readonly runId: string;
  readonly generation: number;
  readonly status: 'completed' | 'dry-run';
  readonly preflight?: PreflightReport;
  readonly stage0?: Stage0Output;
  readonly stage1?: Stage1Output;
  readonly stage2?: Stage2Output;
  readonly stage3?: Stage3Output;
  readonly stage4?: Stage4Output;
  readonly stage5?: Stage5Output;
}

export interface RequiresRewindResult {
  readonly status: 'requires-rewind';
  readonly targetId: string;
  readonly invalidatedTaskIds: readonly string[];
  readonly invalidatedUnitIds: readonly string[];
  readonly nearestSafePoint: string;
  readonly reason: string;
}

export interface RetryCompletedResult {
  readonly status: 'completed';
  readonly targetId: string;
  readonly generation: number;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly invalidatedTaskIds: readonly string[];
  readonly preservedTaskIds: readonly string[];
}

export type RetryResult = RetryCompletedResult | RequiresRewindResult;

export interface AdoptResult {
  readonly safePoint: SafePointRecord;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly authoredDelta: AuthoredDelta;
  readonly gateResults: readonly GateResult[];
}

export interface OverviewInspectResult {
  readonly meta: RunMetaRow | undefined;
  readonly integrationTip: string | undefined;
  readonly safePointsCount: number;
  readonly unitsCount: number;
  readonly certifiedUnitsCount: number;
  readonly provisionalUnitsCount: number;
  readonly blockedUnitsCount: number;
  readonly unitEvidenceClasses: Readonly<Record<string, string>>;
  readonly tasksCount: number;
  readonly integratedTasksCount: number;
  readonly obligationsOpen: number;
  readonly obligationsUnverified: number;
  readonly costUsd: number;
}

export type InspectResult =
  | OverviewInspectResult
  | SafePointRecord[]
  | UnitRow[]
  | TaskRow[]
  | ReturnType<RunLedger['listObligations']>
  | CostSummary
  | FailureSummary;

function computeSpecPlanHash(spec: MigrationSpec, runId: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ runId, projectName: spec.projectName, source: spec.source, target: spec.target }))
    .digest('hex');
}

function stageIndexForSafePoint(name: string): number {
  if (name === 'init') return 0;
  if (name === 'plan') return 1;
  if (name === 'skeleton') return 2;
  if (name.startsWith('cut-')) return 3;
  if (name === 'oracle') return 4;
  if (name === 'verified') return 4;
  if (name === 'final') return 5;
  return 2;
}

function completedStageIndexForSafePoint(name: string): number {
  if (name.startsWith('cut-')) return 2;
  return stageIndexForSafePoint(name);
}

function applyModelOverrideToSpec(spec: MigrationSpec, model?: string): MigrationSpec {
  if (!model) return spec;
  return {
    ...spec,
    agents: {
      ...spec.agents,
      byRole: {
        ...spec.agents.byRole,
        implementer: {
          ...spec.agents.byRole?.implementer,
          model,
        },
      },
    },
  };
}

export class AamfRuntime {
  private readonly spec: MigrationSpec;
  private readonly options: AamfRuntimeOptions;
  private readonly stateDir: string;
  private readonly dbPath: string;
  private readonly logger: Logger;
  private readonly recipe: PipelineRecipe;

  constructor(spec: MigrationSpec, options: AamfRuntimeOptions = {}) {
    this.spec = spec;
    this.options = options;
    this.stateDir = resolve(spec.pipeline.stateDir);
    this.dbPath = join(this.stateDir, 'run.db');
    this.logger =
      options.logger
      ?? new Logger({
        logDir: join(this.stateDir, 'logs'),
        level: 'info',
        console: false,
      });
    this.recipe = options.recipe ?? DEFAULT_PIPELINE_RECIPE;
  }

  /**
   * Execute a migration run from Stage 0 through the requested `--until`
   * boundary (or run `$0` preflight preview when `dryRun` is true).
   */
  async run(opts: RunOptions = {}): Promise<RuntimeRunResult> {
    await ensureDir(this.stateDir);
    const runId = await this.resolveOrCreateRunId();

    if (opts.dryRun) {
      const preflight = await runPreflight(this.spec, { skipIndex: true });
      return {
        runId,
        generation: 0,
        status: 'dry-run',
        preflight,
      };
    }

    const locks = await this.acquireLocks(runId);
    const sessionId = randomUUID();
    const lockAcquiredAt = new Date().toISOString();
    const resources = await this.openResources(runId, this.spec, {
      until: opts.until,
      signal: opts.signal,
      freezeExistingBaseline: false,
      sessionId,
    });

    let visualizer: MigrationVisualizerServer | undefined;
    let session: ActiveSessionHandle | undefined;
    try {
      await this.reconcilePriorTelemetry(resources.ledger, sessionId, lockAcquiredAt);
      visualizer = await this.maybeStartVisualizer(resources.ctx.progress, opts);
      const init = await resources.gitRepo.initIntegration({
        planHash: computeSpecPlanHash(this.spec, runId),
        generation: 0,
      });
      resources.ledger.initRun({
        runId,
        planHash: computeSpecPlanHash(this.spec, runId),
        activeCommit: init.commitOid,
        status: 'running',
        generation: 0,
      });
      session = this.beginSession(resources, { sessionId, command: 'run' });
      resources.ctx.progress.hydrateFromLedger(resources.ledger);
      this.hydrateCumulativeMergeMetrics(resources.ctx);

      const flow = this.recipe.buildFlow(resources.ctx);
      const checkpoint = new LedgerCheckpointAdapter<PipelineContext>({
        ledger: resources.ledger,
        gitRepo: resources.gitRepo,
        getExpectedGeneration: () => resources.ctx.getGeneration(),
      });

      const result = await new FlowRunner<PipelineContext>().run(flow, resources.ctx, {
        checkpoint,
        signal: opts.signal,
      });
      if (result.status !== 'completed') {
        const message =
          result.error?.message
          ?? `Migration flow "${flow.id}" ended with status "${result.status}"`;
        const isCancelled = opts.signal?.aborted || result.status === 'cancelled';
        try {
          resources.ledger.updateRunStatus(
            resources.ctx.getGeneration(),
            isCancelled ? 'cancelled' : 'failed',
          );
        } catch {
          // Best-effort status update; never mask the flow failure
        }
        session.end(isCancelled ? 'stopped' : 'failed', message);
        resources.ctx.progress.setRunStatus(isCancelled ? 'stopped' : 'failed', message);
        await resources.ctx.progress.writeSnapshot(this.stateDir).catch(() => undefined);
        throw new Error(
          `Migration flow "${flow.id}" ended with status "${result.status}": ${result.error?.message ?? 'unknown error'}`,
        );
      }

      const finalSp = resources.ledger.getSafePoint('final');
      const hasActiveFinal =
        finalSp !== undefined && finalSp.generation === resources.ctx.getGeneration();
      const isFullyCompleted =
        !opts.until
        || hasActiveFinal
        || resources.ledger.getRunMeta()?.status === 'completed';
      if (isFullyCompleted) {
        session.end('completed');
        resources.ctx.progress.setRunStatus('completed');
      } else {
        const stopReason = `Stopped cleanly at --until ${opts.until}`;
        session.end('stopped', stopReason);
        resources.ctx.progress.setRunStatus('stopped', stopReason);
      }
      await resources.ctx.progress.writeSnapshot(this.stateDir).catch(() => undefined);

      return {
        runId,
        generation: resources.ctx.getGeneration(),
        status: 'completed',
        stage0: resources.ctx.stage0,
        stage1: resources.ctx.stage1,
        stage2: resources.ctx.stage2,
        stage3: resources.ctx.stage3,
        stage4: resources.ctx.stage4,
        stage5: resources.ctx.stage5,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isCancelled = Boolean(opts.signal?.aborted);
      session?.end(isCancelled ? 'stopped' : 'failed', message);
      const currentStatus = resources.ctx.progress.getSnapshot().runStatus;
      if (currentStatus !== 'failed' && currentStatus !== 'stopped') {
        try {
          resources.ledger.updateRunStatus(
            resources.ctx.getGeneration(),
            isCancelled ? 'cancelled' : 'failed',
          );
        } catch {
          // Best-effort status update
        }
        resources.ctx.progress.setRunStatus(isCancelled ? 'stopped' : 'failed', message);
        await resources.ctx.progress.writeSnapshot(this.stateDir).catch(() => undefined);
      }
      throw err;
    } finally {
      session?.end(opts.signal?.aborted ? 'stopped' : 'failed', 'Session terminated');
      await visualizer?.close().catch(() => undefined);
      await this.closeResources(resources);
      await locks.release();
    }
  }

  /**
   * Resume an interrupted run or rewind cleanly to a named safe point.
   *
   * - Default `resume()`: runs `gitRepo.reconcile(ledger)`, cleans orphaned
   *   worktrees, preserves non-prefix durably integrated tasks on `integration`,
   *   and continues Ready-DAG.
   * - `resume({ fromSafePoint })`: bumps `generation`, fences stale workers,
   *   preserves `invocations` spend history, rewinds `integration`, clears
   *   downstream snapshots, and continues cleanly from that safe point.
   */
  async resume(opts: ResumeOptions = {}): Promise<RuntimeRunResult> {
    const runId = await this.requireExistingRunId();
    const locks = await this.acquireLocks(runId);
    const sessionId = randomUUID();
    const lockAcquiredAt = new Date().toISOString();
    const resources = await this.openResources(runId, this.spec, {
      until: opts.until,
      signal: opts.signal,
      sessionId,
      ...(opts.fromSafePoint !== undefined ? { fromSafePoint: opts.fromSafePoint } : {}),
    });

    let visualizer: MigrationVisualizerServer | undefined;
    let session: ActiveSessionHandle | undefined;
    try {
      await this.reconcilePriorTelemetry(resources.ledger, sessionId, lockAcquiredAt);
      visualizer = await this.maybeStartVisualizer(resources.ctx.progress, opts);
      if (opts.fromSafePoint) {
        await resources.gitRepo.rewindToSafePoint(
          resources.ledger,
          opts.fromSafePoint,
          `resume from safe point ${opts.fromSafePoint}`,
        );
        await resources.worktreePool.cleanupOrphans();

        // Seed top-level flow snapshot so stages strictly BEFORE the safe point are skipped
        const completedUpTo = completedStageIndexForSafePoint(opts.fromSafePoint);
        const stageOrder = [
          STAGE_NODE_IDS.stage0,
          STAGE_NODE_IDS.stage1,
          STAGE_NODE_IDS.stage2,
          STAGE_NODE_IDS.stage3,
          STAGE_NODE_IDS.stage4,
          STAGE_NODE_IDS.stage5,
        ];
        const completedIds = stageOrder
          .slice(0, completedUpTo + 1)
          .map((id) => `${this.recipe.id}/${id}`);

        const now = new Date().toISOString();
        const seededSnapshot: FlowCheckpointSnapshot<PipelineContext> = {
          flowId: this.recipe.id,
          status: 'running',
          startedAt: now,
          updatedAt: now,
          completedExecutionIds: completedIds,
          outputs: {},
          executionOutputs: {},
        };
        resources.ledger.saveFlowSnapshot(
          resources.ctx.getGeneration(),
          this.recipe.id,
          seededSnapshot,
        );
      } else {
        await resources.gitRepo.reconcile(resources.ledger);
        await resources.worktreePool.cleanupOrphans();
      }

      session = this.beginSession(resources, {
        sessionId,
        command: 'resume',
        ...(opts.fromSafePoint !== undefined ? { fromSafePoint: opts.fromSafePoint } : {}),
      });

      // Reload persisted Stage 0/1/2 artifacts so resumed stages have full context
      await this.hydratePersistedState(resources.ctx, {
        ...(opts.fromSafePoint ? { stageOverride: stageIndexForSafePoint(opts.fromSafePoint) } : {}),
      });
      resources.ledger.updateRunStatus(resources.ctx.getGeneration(), 'running');
      resources.ctx.progress.setRunStatus('running');

      // If previous run stopped early at --until unit:<id>, --until oracle, or --until verified,
      // allow Stage 3 / Stage 4 / Stage 5 to continue completing remaining stages.
      if (!opts.fromSafePoint) {
        const existingSnap = resources.ledger.getFlowSnapshot(this.recipe.id);
        if (existingSnap && existingSnap.snapshot && typeof existingSnap.snapshot === 'object') {
          const snap = existingSnap.snapshot as FlowCheckpointSnapshot<PipelineContext>;
          let updatedIds = [...snap.completedExecutionIds];
          const allUnitsCertified =
            resources.ctx.frozenPlan !== undefined
            && resources.ctx.frozenPlan.units.every((u) => resources.ledger.getUnit(u.id)?.cert !== undefined);
          if (!allUnitsCertified) {
            updatedIds = updatedIds.filter(
              (id) =>
                !id.endsWith(`/${STAGE_NODE_IDS.stage3}`)
                && !id.endsWith(`/${STAGE_NODE_IDS.stage4}`)
                && !id.endsWith(`/${STAGE_NODE_IDS.stage5}`),
            );
          }
          const currentGen = resources.ctx.getGeneration();
          const oracleSp = resources.ledger.getSafePoint('oracle');
          if (!oracleSp || !hasColdCertificationOnTree(resources.ctx, oracleSp.generation, oracleSp.treeOid)) {
            updatedIds = updatedIds.filter(
              (id) =>
                !id.endsWith(`/${STAGE_NODE_IDS.stage4}`)
                && !id.endsWith(`/${STAGE_NODE_IDS.stage5}`),
            );
          }
          const finalSp = resources.ledger.getSafePoint('final');
          const hasActiveFinal = finalSp !== undefined && finalSp.generation === currentGen
            && hasColdCertificationOnTree(resources.ctx, currentGen, finalSp.treeOid);
          if (!hasActiveFinal) {
            updatedIds = updatedIds.filter((id) => !id.endsWith(`/${STAGE_NODE_IDS.stage5}`));
          }
          const needsStatusReset = snap.status !== 'running';
          if (updatedIds.length !== snap.completedExecutionIds.length || needsStatusReset) {
            const { error: _staleError, ...restSnap } = snap as FlowCheckpointSnapshot<PipelineContext> & {
              error?: unknown;
            };
            resources.ledger.saveFlowSnapshot(resources.ctx.getGeneration(), this.recipe.id, {
              ...restSnap,
              status: 'running',
              updatedAt: new Date().toISOString(),
              completedExecutionIds: updatedIds,
            });
          }
        }
      }

      const flow = this.recipe.buildFlow(resources.ctx);
      const checkpoint = new LedgerCheckpointAdapter<PipelineContext>({
        ledger: resources.ledger,
        gitRepo: resources.gitRepo,
        getExpectedGeneration: () => resources.ctx.getGeneration(),
      });

      const result = await new FlowRunner<PipelineContext>().run(flow, resources.ctx, {
        checkpoint,
        signal: opts.signal,
      });
      if (result.status !== 'completed') {
        const message =
          result.error?.message
          ?? `Resumed migration flow "${flow.id}" ended with status "${result.status}"`;
        const isCancelled = opts.signal?.aborted || result.status === 'cancelled';
        try {
          resources.ledger.updateRunStatus(
            resources.ctx.getGeneration(),
            isCancelled ? 'cancelled' : 'failed',
          );
        } catch {
          // Best-effort status update; never mask the flow failure
        }
        session.end(isCancelled ? 'stopped' : 'failed', message);
        resources.ctx.progress.setRunStatus(isCancelled ? 'stopped' : 'failed', message);
        await resources.ctx.progress.writeSnapshot(this.stateDir).catch(() => undefined);
        throw new Error(
          `Resumed migration flow "${flow.id}" ended with status "${result.status}": ${result.error?.message ?? 'unknown error'}`,
        );
      }

      const finalSpAfter = resources.ledger.getSafePoint('final');
      const hasActiveFinalAfter =
        finalSpAfter !== undefined && finalSpAfter.generation === resources.ctx.getGeneration();
      const isFullyCompleted =
        !opts.until
        || hasActiveFinalAfter
        || resources.ledger.getRunMeta()?.status === 'completed';
      if (isFullyCompleted) {
        session.end('completed');
        resources.ctx.progress.setRunStatus('completed');
      } else {
        const stopReason = `Stopped cleanly at --until ${opts.until}`;
        session.end('stopped', stopReason);
        resources.ctx.progress.setRunStatus('stopped', stopReason);
      }
      await resources.ctx.progress.writeSnapshot(this.stateDir).catch(() => undefined);

      return {
        runId,
        generation: resources.ctx.getGeneration(),
        status: 'completed',
        stage0: resources.ctx.stage0,
        stage1: resources.ctx.stage1,
        stage2: resources.ctx.stage2,
        stage3: resources.ctx.stage3,
        stage4: resources.ctx.stage4,
        stage5: resources.ctx.stage5,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isCancelled = Boolean(opts.signal?.aborted);
      session?.end(isCancelled ? 'stopped' : 'failed', message);
      const currentStatus = resources.ctx.progress.getSnapshot().runStatus;
      if (currentStatus !== 'failed' && currentStatus !== 'stopped') {
        try {
          resources.ledger.updateRunStatus(
            resources.ctx.getGeneration(),
            isCancelled ? 'cancelled' : 'failed',
          );
        } catch {
          // Best-effort status update
        }
        resources.ctx.progress.setRunStatus(isCancelled ? 'stopped' : 'failed', message);
        await resources.ctx.progress.writeSnapshot(this.stateDir).catch(() => undefined);
      }
      throw err;
    } finally {
      session?.end(opts.signal?.aborted ? 'stopped' : 'failed', 'Session terminated');
      await visualizer?.close().catch(() => undefined);
      await this.closeResources(resources);
      await locks.release();
    }
  }

  /**
   * Surgically retry a specific `taskId` or `unitId`, invalidating transitive
   * semantic dependents, later same-file writers, and facade consumers.
   *
   * Reconstructs from the clean ancestor commit replaying only provably
   * reusable deltas — or stops cleanly returning `RequiresRewindResult`
   * pointing to the nearest safe point when surgical replay conflicts.
   */
  async retry(targetId: string, opts: RetryOptions = {}): Promise<RetryResult> {
    const runId = await this.requireExistingRunId();
    const effectiveSpec = applyModelOverrideToSpec(this.spec, opts.model);
    const locks = await this.acquireLocks(runId);
    const sessionId = randomUUID();
    const lockAcquiredAt = new Date().toISOString();
    const resources = await this.openResources(runId, effectiveSpec, {
      signal: opts.signal,
      taskGuidanceOverrides: opts.guidance ? { [targetId]: opts.guidance } : undefined,
      sessionId,
    });

    let session: ActiveSessionHandle | undefined;
    try {
      await this.reconcilePriorTelemetry(resources.ledger, sessionId, lockAcquiredAt);
      await resources.gitRepo.reconcile(resources.ledger);
      await resources.worktreePool.cleanupOrphans();
      session = this.beginSession(resources, { sessionId, command: 'retry' });
      await this.hydratePersistedState(resources.ctx);

      const plan = resources.ctx.frozenPlan;
      if (!plan) {
        throw new Error('Cannot retry: no frozen plan exists in stateDir');
      }

      const taskById = new Map(plan.tasks.map((t) => [t.id, t]));
      const unitById = new Map(plan.units.map((u) => [u.id, u]));

      // 1. Seed invalidated tasks from targetId (task or unit)
      const invalidatedTasks = new Set<string>();
      if (taskById.has(targetId)) {
        invalidatedTasks.add(targetId);
      } else if (unitById.has(targetId)) {
        for (const t of plan.tasks) {
          if (t.unitId === targetId) invalidatedTasks.add(t.id);
        }
      } else {
        throw new Error(`Retry target "${targetId}" matches neither a task nor a unit in frozen plan`);
      }

      // 2. Compute active-line committed receipts and expand transitive invalidation:
      //    (a) semantic dependents (task + unit DAG), (b) later same-file writers (task/unit-publish/api-evolution),
      //    (c) repair/api-evolution consumers touching invalidated units or paths
      const { receipts } = await collectActiveLineReceipts(resources.gitRepo);
      const touchedPathsByInvalidated = new Set<string>();
      const invalidatedUnits = new Set<string>(
        [...invalidatedTasks]
          .map((id) => taskById.get(id)?.unitId)
          .filter((u): u is string => Boolean(u)),
      );
      if (unitById.has(targetId)) {
        invalidatedUnits.add(targetId);
      }

      const normTargetPath = (p: string): string =>
        p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
      const pathInsideUnit = (filePath: string, unitTargetPath: string): boolean => {
        const nf = normTargetPath(filePath);
        const nu = normTargetPath(unitTargetPath);
        if (!nu || nu === '.') return true;
        return nf === nu || nf.startsWith(`${nu}/`);
      };
      const isStage3Receipt = (kind: string): boolean =>
        kind === 'task' || kind === 'repair' || kind === 'unit-publish' || kind === 'api-evolution';

      const receiptTouchesInvalidated = (r: (typeof receipts)[number]['receipt']): boolean => {
        if (!isStage3Receipt(r.kind)) return false;
        if (r.taskId && invalidatedTasks.has(r.taskId)) return true;
        if (r.unitId && invalidatedUnits.has(r.unitId)) return true;
        const rPaths = [
          ...r.authoredDelta.added,
          ...r.authoredDelta.modified,
          ...r.authoredDelta.deleted,
          ...r.wiringPaths,
        ];
        if (rPaths.some((p) => touchedPathsByInvalidated.has(p))) return true;
        for (const uid of invalidatedUnits) {
          const uSpec = unitById.get(uid);
          if (uSpec && rPaths.some((p) => pathInsideUnit(p, uSpec.targetPath))) {
            return true;
          }
        }
        return false;
      };

      let expanded = true;
      while (expanded) {
        expanded = false;

        // (a) Transitive semantic dependents (task dependsOn + unit dependsOn)
        for (const t of plan.tasks) {
          if (invalidatedTasks.has(t.id)) continue;
          if (t.dependsOn.some((d) => invalidatedTasks.has(d)) || invalidatedUnits.has(t.unitId)) {
            invalidatedTasks.add(t.id);
            invalidatedUnits.add(t.unitId);
            expanded = true;
          }
        }
        for (const u of plan.units) {
          if (invalidatedUnits.has(u.id)) continue;
          if (u.dependsOn.some((dep) => invalidatedUnits.has(dep))) {
            invalidatedUnits.add(u.id);
            for (const t of plan.tasks) {
              if (t.unitId === u.id) invalidatedTasks.add(t.id);
            }
            expanded = true;
          }
        }

        // Collect all files touched by invalidated tasks/units
        for (const entry of receipts) {
          const r = entry.receipt;
          const belongs =
            (r.taskId !== undefined && invalidatedTasks.has(r.taskId))
            || (r.unitId !== undefined && invalidatedUnits.has(r.unitId));
          if (!belongs) continue;
          for (const p of [
            ...r.authoredDelta.added,
            ...r.authoredDelta.modified,
            ...r.authoredDelta.deleted,
            ...r.wiringPaths,
          ]) {
            if (!touchedPathsByInvalidated.has(p)) {
              touchedPathsByInvalidated.add(p);
              expanded = true;
            }
          }
        }

        // (b) Later same-file writers & (c) api-evolution / repair consumers
        let sawInvalidated = false;
        for (const entry of receipts) {
          const r = entry.receipt;
          if (receiptTouchesInvalidated(r)) {
            sawInvalidated = true;
            if (r.taskId && taskById.has(r.taskId) && !invalidatedTasks.has(r.taskId)) {
              invalidatedTasks.add(r.taskId);
              expanded = true;
            }
            if (r.unitId && unitById.has(r.unitId) && !invalidatedUnits.has(r.unitId)) {
              invalidatedUnits.add(r.unitId);
              expanded = true;
            }
            continue;
          }
          if (!sawInvalidated) continue;
          const entryPaths = [
            ...r.authoredDelta.added,
            ...r.authoredDelta.modified,
            ...r.authoredDelta.deleted,
            ...r.wiringPaths,
          ];
          const overlapsFile = entryPaths.some((p) => touchedPathsByInvalidated.has(p));
          if (overlapsFile) {
            if (r.taskId && taskById.has(r.taskId) && !invalidatedTasks.has(r.taskId)) {
              invalidatedTasks.add(r.taskId);
              expanded = true;
            }
            if (r.unitId && unitById.has(r.unitId) && !invalidatedUnits.has(r.unitId)) {
              invalidatedUnits.add(r.unitId);
              expanded = true;
            }
          }
        }
      }

      const firstBadIdx = receipts.findIndex((e) => receiptTouchesInvalidated(e.receipt));

      const safePoints = resources.ledger.listSafePoints();
      const nearestSafePoint =
        [...safePoints]
          .reverse()
          .find((sp) => sp.kind === 'cut' || sp.name === 'skeleton' || sp.name === 'init')
          ?.name ?? 'skeleton';

      if (firstBadIdx < 0) {
        // Target was never integrated; clear any unpublished WIP refs & reopen
        // placeholder obligations for invalidated units so retry + guidance always execute.
        const currentGen = resources.ctx.getGeneration();
        for (const uid of invalidatedUnits) {
          await resources.gitRepo.clearUnitWip(uid, currentGen).catch(() => undefined);
          for (const ob of resources.ctx.obligationLedger.list({ kind: 'skeleton-placeholder', unitId: uid })) {
            if (ob.status !== 'open') {
              const reopened = resources.ctx.obligationLedger.reopen(ob.id);
              resources.ledger.upsertObligation(currentGen, reopened);
            }
          }
        }
        resources.ctx.progress.hydrateFromLedger(resources.ledger);
        await runStage3(resources.ctx);
        const tip = await resources.gitRepo.getTipCommit();
        const tree = await resources.gitRepo.getCommitTree(tip);
        session.end('completed');
        return {
          status: 'completed',
          targetId,
          generation: resources.ctx.getGeneration(),
          commitOid: tip,
          treeOid: tree,
          invalidatedTaskIds: [...invalidatedTasks].sort(),
          preservedTaskIds: plan.tasks
            .map((t) => t.id)
            .filter((id) => !invalidatedTasks.has(id))
            .sort(),
        };
      }

      const firstBadCommit = receipts[firstBadIdx]!.commitOid;
      const badParents = await resources.gitRepo.getCommitParents(firstBadCommit);
      const cleanAncestor = badParents[0];
      if (!cleanAncestor) {
        const reason = `No clean ancestor commit precedes earliest invalidated commit ${firstBadCommit}`;
        session.end('stopped', reason);
        return {
          status: 'requires-rewind',
          targetId,
          invalidatedTaskIds: [...invalidatedTasks].sort(),
          invalidatedUnitIds: [...invalidatedUnits].sort(),
          nearestSafePoint,
          reason,
        };
      }

      // Attempt deterministic preimage-checked replay of reusable post-ancestor receipts
      const ancestorTree = await resources.gitRepo.getCommitTree(cleanAncestor);
      const entries = new Map<string, TreeEntry>(
        await resources.gitRepo.readTreeEntries(ancestorTree),
      );
      const preservedTasks = new Set<string>();
      for (const entry of receipts.slice(0, firstBadIdx)) {
        if (entry.receipt.kind === 'task' && entry.receipt.taskId) {
          preservedTasks.add(entry.receipt.taskId);
        } else if (entry.receipt.kind === 'unit-publish' && entry.receipt.unitId) {
          for (const t of plan.tasks) {
            if (t.unitId === entry.receipt.unitId) preservedTasks.add(t.id);
          }
        }
      }

      const reusablePostReceipts: typeof receipts = [];
      for (const entry of receipts.slice(firstBadIdx + 1)) {
        const r = entry.receipt;
        if (receiptTouchesInvalidated(r)) continue;
        if (r.kind !== 'task' && r.kind !== 'repair' && r.kind !== 'unit-publish' && r.kind !== 'api-evolution') {
          continue;
        }

        const parents = await resources.gitRepo.getCommitParents(entry.commitOid);
        const pTree = parents[0]
          ? await resources.gitRepo.getCommitTree(parents[0])
          : await resources.gitRepo.getEmptyTreeOid();
        const cTree = await resources.gitRepo.getCommitTree(entry.commitOid);
        const diffs = await resources.gitRepo.diffTrees(pTree, cTree);

        // Strict preimage check
        for (const d of diffs) {
          const cur = entries.get(d.path);
          if (d.status === 'A' && cur) {
            const reason = `Cannot surgically replay ${r.taskId ?? entry.commitOid}: preimage conflict at ${d.path}`;
            session.end('stopped', reason);
            return {
              status: 'requires-rewind',
              targetId,
              invalidatedTaskIds: [...invalidatedTasks].sort(),
              invalidatedUnitIds: [...invalidatedUnits].sort(),
              nearestSafePoint,
              reason,
            };
          }
          if ((d.status === 'M' || d.status === 'T' || d.status === 'D') && (!cur || cur.oid !== d.oldOid)) {
            const reason = `Cannot surgically replay ${r.taskId ?? entry.commitOid}: preimage mismatch at ${d.path}`;
            session.end('stopped', reason);
            return {
              status: 'requires-rewind',
              targetId,
              invalidatedTaskIds: [...invalidatedTasks].sort(),
              invalidatedUnitIds: [...invalidatedUnits].sort(),
              nearestSafePoint,
              reason,
            };
          }
        }
        for (const d of diffs) {
          if (d.status === 'D') entries.delete(d.path);
          else entries.set(d.path, { mode: d.newMode, oid: d.newOid });
        }
        reusablePostReceipts.push(entry);
        if (r.kind === 'task' && r.taskId) {
          preservedTasks.add(r.taskId);
        } else if (r.kind === 'unit-publish' && r.unitId) {
          for (const t of plan.tasks) {
            if (t.unitId === r.unitId) preservedTasks.add(t.id);
          }
        }
      }

      const reconstructedTree = await resources.gitRepo.buildTreeFromEntries(entries);
      const preservedUnitCerts: UnitCertificate[] = resources.ledger
        .listUnits()
        .filter((u) => u.cert !== undefined && !invalidatedUnits.has(u.unitId))
        .map((u) => u.cert!);

      const tipCommit = await resources.gitRepo.getTipCommit();
      const nextGen = resources.ledger.bumpGeneration(tipCommit, `surgical retry of ${targetId}`, {
        preservedUnitCerts,
        preservedTaskIds: preservedTasks,
      });
      await resources.gitRepo.clearAllUnitWipRefs().catch(() => undefined);

      // Reopen source-file obligations and retire stale audit-debt obligations for invalidated units (Issue 12)
      const invalidatedSourceFiles = new Set<string>();
      for (const uid of invalidatedUnits) {
        const uSpec = unitById.get(uid);
        for (const sf of uSpec?.sourceFiles ?? []) {
          invalidatedSourceFiles.add(normTargetPath(sf));
        }
      }
      for (const ob of resources.ctx.obligationLedger.list()) {
        const belongsToInvalidated =
          (ob.unitId !== undefined && invalidatedUnits.has(ob.unitId))
          || (ob.kind === 'source-file' && invalidatedSourceFiles.has(normTargetPath(ob.subject)));
        if (!belongsToInvalidated) continue;
        if (ob.kind === 'audit-debt') {
          resources.ctx.obligationLedger.remove(ob.id);
          resources.ledger.deleteObligation(nextGen, ob.id);
        } else if (ob.kind === 'source-file' || ob.kind === 'skeleton-placeholder') {
          const reopened = resources.ctx.obligationLedger.reopen(ob.id);
          resources.ledger.upsertObligation(nextGen, reopened);
        }
      }

      // Promote clean rewind commit onto integration
      const rewindPromoted = await resources.gitRepo.promote(resources.ledger, {
        generation: nextGen,
        planHash: resources.ctx.getRunPlanHash(),
        kind: 'rewind',
        expectedParentCommit: tipCommit,
        resultTreeOid: reconstructedTree,
        prerequisiteReceipts: [cleanAncestor],
        subject: `aamf: surgical retry baseline for ${targetId}`,
      });

      // Re-record lightweight task receipts for preserved tasks on the new generation line
      // so Git-receipt-derived Stage 3 resume skips already-reusable tasks
      let currentParent = rewindPromoted.commitOid;
      for (const preservedId of [...preservedTasks].sort()) {
        const tSpec = taskById.get(preservedId);
        if (!tSpec) continue;
        const promotedPreserved = await resources.gitRepo.promote(resources.ledger, {
          generation: nextGen,
          planHash: resources.ctx.getRunPlanHash(),
          kind: 'task',
          taskId: preservedId,
          unitId: tSpec.unitId,
          expectedParentCommit: currentParent,
          resultTreeOid: reconstructedTree,
          prerequisiteReceipts: [rewindPromoted.commitOid],
          subject: `aamf: preserve reusable task ${preservedId}`,
          onProject: ({ commitOid }) => {
            resources.ledger.upsertTask(nextGen, {
              taskId: preservedId,
              unitId: tSpec.unitId,
              ownedPaths: tSpec.ownedPaths,
              dependsOn: tSpec.dependsOn,
              status: 'integrated',
              integratedCommit: commitOid,
            });
          },
        });
        currentParent = promotedPreserved.commitOid;
      }

      // Re-sync progress projections with post-bumpGeneration ledger state before Stage 3
      resources.ctx.progress.hydrateFromLedger(resources.ledger);

      // Re-execute invalidated tasks & affected unit gates
      await runStage3(resources.ctx);

      const finalTip = await resources.gitRepo.getTipCommit();
      const finalTree = await resources.gitRepo.getCommitTree(finalTip);
      session.end('completed');
      return {
        status: 'completed',
        targetId,
        generation: nextGen,
        commitOid: finalTip,
        treeOid: finalTree,
        invalidatedTaskIds: [...invalidatedTasks].sort(),
        preservedTaskIds: [...preservedTasks].sort(),
      };
    } catch (err) {
      session?.end(
        opts.signal?.aborted ? 'stopped' : 'failed',
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    } finally {
      session?.end(opts.signal?.aborted ? 'stopped' : 'failed', 'Session terminated');
      await this.closeResources(resources);
      await locks.release();
    }
  }

  /**
   * Apply an explicit reviewed operator commit ref or unified patch inside an
   * isolated verification worktree (never sweeping dirty working trees),
   * validate through Tier 0–2 gates, and promote via 4-step CAS as an
   * `'adopted'` safe point.
   */
  async adopt(refOrPatch: string, opts: AdoptOptions = {}): Promise<AdoptResult> {
    const runId = await this.requireExistingRunId();
    const locks = await this.acquireLocks(runId);
    const sessionId = randomUUID();
    const lockAcquiredAt = new Date().toISOString();
    const resources = await this.openResources(runId, this.spec, {
      signal: opts.signal,
      sessionId,
    });

    let session: ActiveSessionHandle | undefined;
    try {
      await this.reconcilePriorTelemetry(resources.ledger, sessionId, lockAcquiredAt);
      await resources.gitRepo.reconcile(resources.ledger);
      session = this.beginSession(resources, { sessionId, command: 'adopt' });
      const generation = resources.ctx.getGeneration();
      const tipCommit = await resources.gitRepo.getTipCommit();
      const tipTree = await resources.gitRepo.getCommitTree(tipCommit);

      const patchText = await this.resolveAdoptPatch(resources.gitRepo, refOrPatch);

      const lease = await resources.worktreePool.acquire(tipCommit, {
        leaseId: `adopt-${randomUUID().slice(0, 8)}`,
        cacheSeed: resources.ctx.languagePack.cacheSeed,
      });

      try {
        // Apply patch strictly inside the isolated verification worktree
        const applyProc = execFileAsync('git', ['apply', '--whitespace=nowarn', '-'], {
          cwd: lease.path,
          encoding: 'utf-8',
        });
        applyProc.child.stdin?.end(patchText, 'utf-8');
        await applyProc;

        const adoptedTree = await resources.gitRepo.writeTreeFromDir(
          lease.path,
          resources.ctx.excludeMatcher,
        );
        const diffs = await resources.gitRepo.diffTrees(tipTree, adoptedTree);
        const authoredDelta = authoredDeltaFromDiffs(diffs);

        // Run Tier 0–2 gates on the resulting tree before promoting
        const policy = resolvePolicySpec(this.spec.policy);
        const changedFiles: AuthoredFileContent[] = [];
        for (const p of [...authoredDelta.added, ...authoredDelta.modified]) {
          try {
            changedFiles.push({ path: p, content: await readFile(join(lease.path, p), 'utf-8') });
          } catch {
            // Skip binary/unreadable
          }
        }
        const treeEntries = await resources.gitRepo.readTreeEntries(adoptedTree);
        const manifests: ManifestFileContent[] = [];
        for (const p of treeEntries.keys()) {
          const base = basename(p);
          const ext = extname(base);
          if (
            resources.ctx.languagePack.manifestNames.includes(base)
            || (ext.length > 0 && resources.ctx.languagePack.manifestExtensions.includes(ext))
          ) {
            try {
              manifests.push({ path: p, content: await readFile(join(lease.path, p), 'utf-8') });
            } catch {
              // Skip unreadable
            }
          }
        }

        const steps = [
          bindGate(
            prohibitedDepsGate,
            {
              treeOid: adoptedTree,
              manifests,
              prohibitedDependencies: policy.prohibitedDependencies,
              languagePack: resources.ctx.languagePack,
              waivers: policy.waivers,
            },
            { gateKind: 'static' },
          ),
          bindGate(
            stubAndFfiPolicyGate,
            {
              treeOid: adoptedTree,
              files: changedFiles,
              languagePack: resources.ctx.languagePack,
              policy,
            },
            { gateKind: 'static' },
          ),
        ];

        const offline = this.spec.verification.offlineVerify;
        if (this.spec.target.commands.build) {
          steps.push(
            bindGate(
              createCommandGate({
                name: 'adopt-build',
                tier: 1,
                kind: 'build',
                command: applyOfflineVerifyFlag(
                  this.spec.target.language,
                  this.spec.target.commands.build,
                  offline,
                  this.spec.languages,
                ),
                cwd: lease.path,
                sandbox: resources.ctx.sandbox,
                env: lease.env,
                writableRoots: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
                timeoutMs: this.spec.verification.commandTimeoutMs,
                signal: opts.signal,
              }),
              { treeOid: adoptedTree },
              { gateKind: 'build' },
            ),
          );
        }
        if (this.spec.target.commands.lint) {
          steps.push(
            bindGate(
              createCommandGate({
                name: 'adopt-lint',
                tier: 2,
                kind: 'lint',
                command: applyOfflineVerifyFlag(
                  this.spec.target.language,
                  this.spec.target.commands.lint,
                  offline,
                  this.spec.languages,
                ),
                cwd: lease.path,
                sandbox: resources.ctx.sandbox,
                env: lease.env,
                writableRoots: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
                timeoutMs: this.spec.verification.commandTimeoutMs,
                signal: opts.signal,
                targetLanguage: this.spec.target.language,
                customPacks: this.spec.languages,
                relaxDeadCode: false,
              }),
              { treeOid: adoptedTree },
              { gateKind: 'lint' },
            ),
          );
        }
        if (this.spec.target.commands.test) {
          steps.push(
            bindGate(
              createCommandGate({
                name: 'adopt-test',
                tier: 2,
                kind: 'test',
                command: applyOfflineVerifyFlag(
                  this.spec.target.language,
                  this.spec.target.commands.test,
                  offline,
                  this.spec.languages,
                ),
                cwd: lease.path,
                sandbox: resources.ctx.sandbox,
                env: lease.env,
                writableRoots: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
                timeoutMs: this.spec.verification.commandTimeoutMs,
                signal: opts.signal,
              }),
              { treeOid: adoptedTree },
              { gateKind: 'test', waiverScope: 'adopt' },
            ),
          );
        }

        const runner = new GateRunner({ waivers: policy.waivers });
        const summary = await runner.runAll(adoptedTree, steps);
        for (const r of summary.results) {
          resources.ledger.recordGateResult(generation, {
            id: `adopt:${r.gateName}:${randomUUID().slice(0, 8)}`,
            scopeKind: 'adopt',
            scopeId: opts.safePointName ?? 'adopted',
            gateName: r.gateName,
            treeOid: r.treeOid,
            passed: r.passed,
            findings: r.findings,
            evidence: r.evidence,
            deferred: r.deferred,
            deferralReason: r.deferralReason,
            durationMs: r.durationMs,
            sessionId: resources.ctx.sessionId,
          });
        }

        if (!summary.passed) {
          const reasons = summary.failedResults
            .flatMap((r) => r.findings.map((f) => f.message))
            .join('; ');
          throw new Error(`Adopt rejected: verification gates failed (${reasons})`);
        }

        const promoted = await resources.gitRepo.promote(resources.ledger, {
          generation,
          planHash: resources.ctx.getRunPlanHash(),
          kind: 'adopt',
          expectedParentCommit: tipCommit,
          resultTreeOid: adoptedTree,
          authoredDelta,
          gateEvidence: summary.results,
          subject: opts.message ?? `aamf: adopt ${refOrPatch.slice(0, 60)}`,
        });

        const existingCerts = resources.ledger
          .listUnits()
          .map((u) => u.cert)
          .filter((c): c is UnitCertificate => c !== undefined);

        const safePointName = opts.safePointName ?? `adopted-${Date.now()}`;
        const safePoint = await resources.gitRepo.recordSafePoint(resources.ledger, {
          generation,
          name: safePointName,
          kind: 'adopted',
          commitOid: promoted.commitOid,
          treeOid: promoted.treeOid,
          unitCerts: existingCerts,
        });

        const frozenPlanPath = join(this.stateDir, 'plan', 'frozen-plan.json');
        if (await fileExists(frozenPlanPath)) {
          resources.ctx.progress.setPlanSummary(await readJson<FrozenPlan>(frozenPlanPath));
        }
        resources.ctx.progress.hydrateFromLedger(resources.ledger);
        await resources.ctx.progress.writeSnapshot(this.stateDir);

        session.end('completed');
        return {
          safePoint,
          commitOid: promoted.commitOid,
          treeOid: promoted.treeOid,
          authoredDelta,
          gateResults: summary.results,
        };
      } finally {
        await lease.release();
      }
    } catch (err) {
      session?.end(
        opts.signal?.aborted ? 'stopped' : 'failed',
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    } finally {
      session?.end(opts.signal?.aborted ? 'stopped' : 'failed', 'Session terminated');
      await this.closeResources(resources);
      await locks.release();
    }
  }

  /**
   * Pure read-only SQLite + Git inspection view (acquires no locks and mutates
   * zero state).
   */
  async inspect(view: InspectView): Promise<InspectResult> {
    if (!(await fileExists(this.dbPath))) {
      throw new Error(`No AAMF run ledger found at ${this.dbPath}`);
    }
    const ledger = new RunLedger(this.dbPath, { readOnly: true });
    try {
      switch (view) {
        case 'safe-points':
          return ledger.listSafePoints();
        case 'units':
          return ledger.listUnits();
        case 'tasks':
          return ledger.listTasks();
        case 'obligations':
          return ledger.listObligations();
        case 'cost':
          return ledger.getCostSummary();
        case 'failures':
          return ledger.getFailures();
        case 'overview': {
          const meta = ledger.getRunMeta();
          let integrationTip: string | undefined;
          if (meta) {
            const gitRepoOpts: GitWorkspaceRepoOptions = {
              targetRoot: this.spec.target.outputPath,
              stateDir: this.stateDir,
              runId: meta.runId,
              autoInit: false,
            };
            const gitRepo = this.options.createGitRepo
              ? this.options.createGitRepo(gitRepoOpts)
              : new GitWorkspaceRepo(gitRepoOpts);
            integrationTip = await gitRepo.getRef(gitRepo.integrationRef).catch(() => undefined);
          }
          const units = ledger.listUnits();
          const tasks = ledger.listTasks();
          const obligations = ledger.listObligations();
          const cost = ledger.getCostSummary();
          const unitEvidenceClasses: Record<string, string> = {};
          for (const u of units) {
            if (u.cert?.evidenceClass) {
              unitEvidenceClasses[u.unitId] = u.cert.evidenceClass;
            }
          }
          return {
            meta,
            integrationTip,
            safePointsCount: ledger.listSafePoints().length,
            unitsCount: units.length,
            certifiedUnitsCount: units.filter((u) => u.cert?.status === 'certified').length,
            provisionalUnitsCount: units.filter((u) => u.cert?.status === 'provisional').length,
            blockedUnitsCount: units.filter((u) => u.status === 'blocked' || u.cert?.status === 'blocked').length,
            unitEvidenceClasses,
            tasksCount: tasks.length,
            integratedTasksCount: tasks.filter((t) => t.status === 'integrated').length,
            obligationsOpen: obligations.filter((o) => o.status === 'open').length,
            obligationsUnverified: obligations.filter((o) => o.status === 'unverified').length,
            costUsd: cost.costUsd,
          };
        }
      }
    } finally {
      ledger.close();
    }
  }

  // ─── Internal Helpers ─────────────────────────────────────────────────────

  private async resolveOrCreateRunId(): Promise<string> {
    if (this.options.runId) {
      await atomicWrite(join(this.stateDir, 'run-id.txt'), `${this.options.runId}\n`);
      return this.options.runId;
    }
    if (await fileExists(this.dbPath)) {
      const ledger = new RunLedger(this.dbPath, { readOnly: true });
      try {
        const meta = ledger.getRunMeta();
        if (meta?.runId) return meta.runId;
      } finally {
        ledger.close();
      }
    }
    const runIdPath = join(this.stateDir, 'run-id.txt');
    if (await fileExists(runIdPath)) {
      const saved = (await readFile(runIdPath, 'utf-8')).trim();
      if (saved) return saved;
    }
    const generated = `${this.spec.projectName}-${randomUUID().slice(0, 8)}`;
    await atomicWrite(runIdPath, `${generated}\n`);
    return generated;
  }

  private async requireExistingRunId(): Promise<string> {
    if (!(await fileExists(this.dbPath))) {
      throw new Error(`Cannot locate existing AAMF run ledger at ${this.dbPath}`);
    }
    const ledger = new RunLedger(this.dbPath, { readOnly: true });
    try {
      const meta = ledger.getRunMeta();
      if (!meta?.runId) {
        throw new Error(`Run ledger at ${this.dbPath} is uninitialized`);
      }
      return meta.runId;
    } finally {
      ledger.close();
    }
  }

  private async acquireLocks(runId: string): Promise<RunLockSet> {
    return RunLockSet.acquire({
      stateDir: this.stateDir,
      targetPath: this.spec.target.outputPath,
      projectName: this.spec.projectName,
      runId,
      targetLockDir: this.options.targetLockDir ?? join(this.stateDir, 'locks'),
      logger: this.logger,
    });
  }

  private async reconcilePriorTelemetry(
    ledger: RunLedger,
    sessionId: string,
    lockAcquiredAt: string,
  ): Promise<void> {
    try {
      ledger.reconcileDeadSessions({ excludeSessionId: sessionId });
    } catch {
      // Best-effort dead-session reconciliation
    }
    try {
      await reconcileOrphanedAgentMetaFiles(join(this.stateDir, 'logs', 'agents'), {
        currentSessionId: sessionId,
        lockAcquiredAt,
      });
    } catch {
      // Best-effort orphaned agent metadata cleanup
    }
  }

  private beginSession(
    resources: { readonly ledger: RunLedger; readonly ctx: PipelineContext },
    input: {
      readonly sessionId: string;
      readonly command: SessionCommand;
      readonly fromSafePoint?: string;
    },
  ): ActiveSessionHandle {
    resources.ledger.startSession({
      sessionId: input.sessionId,
      generation: resources.ctx.getGeneration(),
      pid: process.pid,
      hostname: hostname(),
      command: input.command,
      ...(input.fromSafePoint !== undefined ? { fromSafePoint: input.fromSafePoint } : {}),
    });

    const timer = setInterval(() => {
      try {
        resources.ledger.heartbeatSession(input.sessionId, {
          mergeMetrics: resources.ctx.mergeQueue.getMetrics(),
        });
      } catch {
        // Never disrupt pipeline execution from background heartbeat
      }
    }, SESSION_HEARTBEAT_INTERVAL_MS);
    timer.unref();

    let ended = false;
    return {
      sessionId: input.sessionId,
      end: (status, reason) => {
        clearInterval(timer);
        if (ended) return;
        ended = true;
        try {
          resources.ledger.endSession(input.sessionId, {
            status,
            ...(reason !== undefined ? { reason } : {}),
            mergeMetrics: resources.ctx.mergeQueue.getMetrics(),
          });
        } catch {
          // Best-effort session finalization
        }
      },
    };
  }

  private hydrateCumulativeMergeMetrics(ctx: PipelineContext): void {
    const cumulative = ctx.ledger.getCumulativeMergeMetrics();
    if (
      cumulative.mergeQueueWaitMs > 0
      || cumulative.rebaseRetries > 0
      || cumulative.discardedCandidates > 0
    ) {
      ctx.progress.updateMergeMetrics(cumulative);
    }
  }

  private async openResources(
    runId: string,
    spec: MigrationSpec,
    runOpts: {
      readonly until?: StopBoundary;
      readonly signal?: AbortSignal;
      readonly taskGuidanceOverrides?: Readonly<Record<string, string>>;
      readonly freezeExistingBaseline?: boolean;
      readonly sessionId?: string;
      readonly fromSafePoint?: string;
    },
  ): Promise<{
    readonly gitRepo: WorkspaceGitRepo;
    readonly ledger: RunLedger;
    readonly worktreePool: WorkspaceWorktreePool;
    readonly targetIndex?: TargetIndexService;
    readonly ctx: PipelineContext;
  }> {
    const languagePack = resolveTargetLanguagePack(spec.target.language, spec.languages);
    const excludeMatcher = createLanguageExcludeMatcher(languagePack);

    const gitRepoOpts: GitWorkspaceRepoOptions = {
      targetRoot: spec.target.outputPath,
      stateDir: this.stateDir,
      runId,
      authorName: spec.target.git.authorName,
      authorEmail: spec.target.git.authorEmail,
      autoInit: spec.target.git.autoInit,
      ...(this.options.faultInjector ? { faultInjector: this.options.faultInjector } : {}),
    };
    const gitRepo = this.options.createGitRepo
      ? this.options.createGitRepo(gitRepoOpts)
      : new GitWorkspaceRepo(gitRepoOpts);
    const gitDir = await gitRepo.ensureRepository();

    const ledger = new RunLedger(this.dbPath, {
      onWarn: (msg) => this.logger.warn(msg),
    });
    const worktreePoolOpts: WorktreePoolOptions = {
      gitDir,
      stateDir: this.stateDir,
      runId,
    };
    const worktreePool = this.options.createWorktreePool
      ? this.options.createWorktreePool(worktreePoolOpts)
      : new WorktreePool(worktreePoolOpts);

    const existingBaselineDir = join(this.stateDir, 'oracle-baseline');
    const baselineAlreadyFrozen =
      (runOpts.freezeExistingBaseline ?? true)
      && (await fileExists(join(existingBaselineDir, BASELINE_MANIFEST_FILENAME)));
    const sandbox: SandboxExecutor =
      this.options.sandbox
      ?? new SandboxService({
        confinementEnabled: spec.pipeline.confinement.enabled,
        protectedRoots: {
          operatorRoot: resolve(spec.target.outputPath),
          gitDir,
          stateDir: this.stateDir,
          sourceRoot: resolve(spec.source.path),
          ...(baselineAlreadyFrozen ? { oracleBaselineDir: existingBaselineDir } : {}),
        },
        scratchBaseDir: join(this.stateDir, 'sandbox-scratch'),
      });

    const progress = new ProgressReporter({
      projectName: spec.projectName,
      runId,
      maxWorkers: spec.agents.concurrency,
      maxConvergenceRounds: spec.verification.maxConvergenceRounds,
    });

    const promptAssembler = new PromptAssembler(spec, {
      templateRoot: this.options.templateRoot,
    });

    const launcher = new AgentLauncher({
      spec,
      sandbox,
      logger: this.logger,
      backend: this.options.backend,
      agentLogDir: join(this.stateDir, 'logs', 'agents'),
      ...(runOpts.sessionId !== undefined ? { sessionId: runOpts.sessionId } : {}),
      maxTransportRetries: this.options.maxTransportRetries,
      initialTokenUsage: spec.agents.tokenBudget === undefined ? undefined : ledger.getTokenBudgetUsage(),
      onInvocationStart: record => ledger.beginInvocation(record),
      onActiveCountChange: async (count) => {
        progress.setActiveWorkers(count);
        await progress.writeJsonSnapshot(this.stateDir).catch(() => undefined);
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
      logger: this.logger,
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
      this.options.enableTargetIndex ?? (spec.agents.runtime !== 'replay');
    let targetIndex: TargetIndexService | undefined;
    if (enableTargetIndex) {
      const userOnServerStarted = this.options.targetIndexOptions?.onServerStarted;
      targetIndex = new TargetIndexService({
        dbPath: join(this.stateDir, 'kb-target.db'),
        targetRoot: spec.target.outputPath,
        getCurrentGeneration: () => ledger.getRunMeta()?.generation ?? 0,
        targetLanguage: spec.target.language,
        customPacks: spec.languages,
        logger: this.logger,
        ...this.options.targetIndexOptions,
        onServerStarted: (url) => {
          registerLoopbackPort(url);
          userOnServerStarted?.(url);
        },
      });
    }

    const startSpan: NonNullable<PipelineContext['startSpan']> = (input) => {
      try {
        return ledger.startSpan({
          ...input,
          ...(runOpts.sessionId !== undefined ? { sessionId: runOpts.sessionId } : {}),
          generation: input.generation ?? (ledger.getRunMeta()?.generation ?? 0),
        });
      } catch {
        return '';
      }
    };
    const endSpan: NonNullable<PipelineContext['endSpan']> = (spanId, status, meta) => {
      if (!spanId) return;
      try {
        ledger.endSpan(spanId, { status, ...(meta !== undefined ? { meta } : {}) });
      } catch {
        // Best-effort span closure
      }
    };
    const withSpan: NonNullable<PipelineContext['withSpan']> = async (input, fn) => {
      const spanId = startSpan(input);
      try {
        const value = await fn(spanId);
        endSpan(spanId, 'ok');
        return value;
      } catch (err) {
        const isCancelled =
          Boolean(runOpts.signal?.aborted)
          || (err instanceof Error && /\b(?:cancelled|canceled|aborted)\b/i.test(err.message));
        endSpan(spanId, isCancelled ? 'cancelled' : 'failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    };

    const ctx: PipelineContext = {
      spec,
      runId,
      stateDir: this.stateDir,
      gitRepo,
      ledger,
      sandbox,
      worktreePool,
      mergeQueue,
      promptAssembler,
      launcher,
      languagePack,
      oracleRunner,
      obligationLedger,
      progress,
      logger: this.logger,
      targetIndex,
      sourceIndexService: this.options.sourceIndexService,
      excludeMatcher,
      until: runOpts.until,
      signal: runOpts.signal,
      taskGuidanceOverrides: runOpts.taskGuidanceOverrides,
      ...(runOpts.sessionId !== undefined ? { sessionId: runOpts.sessionId } : {}),
      ...(runOpts.fromSafePoint !== undefined ? { fromSafePoint: runOpts.fromSafePoint } : {}),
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
  }

  private async maybeStartVisualizer(
    reporter: ProgressReporter,
    opts: VisualizerRunOptions,
  ): Promise<MigrationVisualizerServer | undefined> {
    if (!opts.visualize) return undefined;
    const server = new MigrationVisualizerServer({
      reporter,
      stateDir: this.stateDir,
      projectName: this.spec.projectName,
      maxWorkers: this.spec.agents.concurrency,
      maxConvergenceRounds: this.spec.verification.maxConvergenceRounds,
      host: opts.visualizeHost,
      port: opts.visualizePort,
    });
    const addr = await server.start();
    this.logger.info(`Migration visualizer live at ${addr.url}`);
    opts.onVisualizerStarted?.(addr.url);
    return server;
  }

  private async closeResources(resources: {
    readonly ledger: RunLedger;
    readonly targetIndex?: TargetIndexService;
    readonly ctx: PipelineContext;
  }): Promise<void> {
    await resources.ctx.sourceIndex?.close().catch(() => undefined);
    await resources.targetIndex?.close().catch(() => undefined);
    resources.ledger.close();
  }

  private async hydratePersistedState(
    ctx: PipelineContext,
    options?: { readonly stageOverride?: number },
  ): Promise<void> {
    const planDir = join(this.stateDir, 'plan');
    const proposalPath = join(planDir, 'architecture-proposal.json');
    const patternsPath = join(planDir, 'patterns.md');
    const charterPath = join(planDir, 'charter.md');
    const frozenPlanPath = join(planDir, 'frozen-plan.json');

    if (await fileExists(proposalPath)) {
      ctx.proposal = await readJson<ArchitectureProposal>(proposalPath);
    }
    if (await fileExists(patternsPath)) {
      ctx.patternsMd = await readFile(patternsPath, 'utf-8');
    }
    if (await fileExists(charterPath)) {
      ctx.charterMd = await readFile(charterPath, 'utf-8');
    }
    if (await fileExists(frozenPlanPath)) {
      ctx.frozenPlan = await readJson<FrozenPlan>(frozenPlanPath);
      ctx.progress.setPlanSummary(ctx.frozenPlan);
    }
    if (ctx.frozenPlan) {
      registerUnitPrefixesForPlan(ctx.promptAssembler, ctx.frozenPlan, {
        charterMd: ctx.charterMd,
        patternsMd: ctx.patternsMd,
        fallbackCycleBreaks: ctx.proposal?.cycleBreaks,
      });
    }

    // Hydrate cumulative spend, run start time, safe points, and active unit/task
    // status from the authoritative SQLite ledger before any resumed stage runs.
    ctx.progress.hydrateFromLedger(
      ctx.ledger,
      options?.stageOverride !== undefined ? { stage: options.stageOverride } : undefined,
    );
    this.hydrateCumulativeMergeMetrics(ctx);

    // Also reflect verified WIP-checkpointed tasks for pending units immediately on resume.
    if (ctx.frozenPlan) {
      const generation = ctx.getGeneration();
      const planHash = ctx.getRunPlanHash();
      const planTaskIds = new Set(ctx.frozenPlan.tasks.map((t) => t.id));
      for (const unit of ctx.frozenPlan.units) {
        const unitRow = ctx.ledger.getUnit(unit.id);
        if (unitRow?.cert && (unitRow.status === 'certified' || unitRow.status === 'provisional')) {
          continue;
        }
        const wip = await ctx.gitRepo
          .loadUnitWip(unit.id, { generation, planHash })
          .catch(() => undefined);
        if (!wip) continue;
        for (const completedId of wip.state.completedTaskIds) {
          if (planTaskIds.has(completedId)) {
            ctx.ledger.markTaskWipCompleted(generation, completedId, unit.id, true);
            ctx.progress.onTaskCompleted(completedId, unit.id);
          }
        }
      }
    }

    await ctx.progress.writeSnapshot(ctx.stateDir);

    const oracleDir = join(this.stateDir, 'oracle-baseline');
    if (await fileExists(join(oracleDir, BASELINE_MANIFEST_FILENAME))) {
      ctx.oracleBaselineDir = oracleDir;
      if (ctx.sandbox instanceof SandboxService) {
        ctx.sandbox.freezeOracleBaseline(oracleDir);
      }
    }

    // Reload source index if Stage 0 already completed so Stage 1/2/3 have full graph access
    if (!ctx.sourceIndex && (ctx.ledger.getSafePoint('init') || ctx.proposal || ctx.frozenPlan)) {
      const idxService =
        ctx.sourceIndexService
        ?? new SourceIndexService({ stateDir: this.stateDir, logger: this.logger });
      const sourceIndex: SourceIndexResult = await idxService.index(ctx.spec);
      ctx.sourceIndex = sourceIndex;
      if (ctx.spec.oracle.captureCommand || ctx.oracleBaselineDir) {
        const integrity = await verifyBaselineIntegrity(oracleDir, {
          sourceRoot: ctx.spec.source.path, sourceFingerprint: sourceIndex.fingerprint,
        });
        if (!integrity.valid) throw new Error(`Cannot resume with an invalid oracle baseline: ${integrity.reasons.join('; ')}`);
      }
      if (sourceIndex.mcpUrl && ctx.sandbox instanceof SandboxService) {
        try {
          const parsed = new URL(sourceIndex.mcpUrl);
          if (parsed.port) ctx.sandbox.addAllowedLoopbackPort(Number(parsed.port));
        } catch {
          // Ignore non-URL MCP strings
        }
      }
    }
  }

  private async resolveAdoptPatch(
    gitRepo: WorkspaceGitRepo,
    refOrPatch: string,
  ): Promise<string> {
    // 1. Explicit Git commit / ref inside target repo
    const gitDir = await gitRepo.getGitDir();
    try {
      const { stdout: resolvedCommit } = await execFileAsync(
        'git',
        [`--git-dir=${gitDir}`, 'rev-parse', '--verify', '--quiet', `${refOrPatch}^{commit}`],
        { encoding: 'utf-8' },
      );
      if (resolvedCommit.trim().length > 0) {
        const { stdout: diff } = await execFileAsync(
          'git',
          [`--git-dir=${gitDir}`, 'diff-tree', '-p', '--no-commit-id', '--root', resolvedCommit.trim()],
          { encoding: 'utf-8' },
        );
        if (!diff.trim()) {
          throw new Error(`Commit "${refOrPatch}" produces an empty diff`);
        }
        return diff;
      }
    } catch {
      // Not a commit ref — try patch file or inline diff
    }

    // 2. Patch file path on disk
    try {
      const st = await stat(refOrPatch);
      if (st.isFile()) {
        return await readFile(refOrPatch, 'utf-8');
      }
    } catch {
      // Not a file — treat as raw unified patch text
    }

    if (refOrPatch.includes('--- ') && refOrPatch.includes('+++ ')) {
      return refOrPatch;
    }
    throw new Error(
      `adopt() input "${refOrPatch.slice(0, 80)}" is neither a valid Git commit ref, an existing patch file, nor a unified diff`,
    );
  }
}
