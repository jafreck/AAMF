/**
 * AAMF Pipeline Runtime (`AamfRuntime`).
 *
 * Orchestrates full runs, crash-safe resume, generation-fenced safe-point
 * rewind, surgical task/unit retry with transitive invalidation, explicit
 * operator commit/patch adoption, and read-only SQLite + Git inspection.
 *
 * @module pipeline/runtime/runtime
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import { Logger } from '../../logging/logger.js';
import type { MigrationSpec, SafePointRecord } from '../../spec/index.js';
import { atomicWrite, ensureDir, fileExists } from '../../util/fs.js';
import {
  GitWorkspaceRepo,
  RunLedger,
  type CostSummary,
  type FailureSummary,
  type GitWorkspaceRepoOptions,
  type RunMetaRow,
  type TaskRow,
  type UnitRow,
} from '../../workspace/index.js';
import { DEFAULT_PIPELINE_RECIPE, STAGE_NODE_IDS, type PipelineRecipe } from '../flow.js';
import { executeAdoptOperation, type AdoptOptions, type AdoptResult } from './adopt.js';
import type { PipelineContext } from './context.js';
import type { RuntimeRunResult, RuntimeRunStatus, StopBoundary } from './contracts.js';
import { runPreflight } from './preflight.js';
import {
  completedStageIndexForSafePoint,
  hydrateCumulativeMergeMetrics,
  hydratePersistedState,
  prepareOrdinaryResumeCheckpoint,
  stageIndexForSafePoint,
} from './recovery.js';
import {
  cleanupRetryObligations,
  executeRetryOperation,
  type RequiresRewindResult,
  type RetryCompletedResult,
  type RetryOptions,
  type RetryResult,
} from './retry.js';
import {
  computeSpecPlanHash,
  executeFlowSession,
  type RuntimeResourceOptions,
} from './session.js';

export type {
  AdoptOptions,
  AdoptResult,
  RequiresRewindResult,
  RetryCompletedResult,
  RetryOptions,
  RetryResult,
  RuntimeRunResult,
  RuntimeRunStatus,
};

export type InspectView =
  | 'overview'
  | 'safe-points'
  | 'units'
  | 'tasks'
  | 'obligations'
  | 'cost'
  | 'failures';

export interface AamfRuntimeOptions extends RuntimeResourceOptions {
  readonly runId?: string;
  readonly logger?: Logger;
  readonly recipe?: PipelineRecipe;
}

export interface RunOptions {
  readonly until?: StopBoundary;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

export interface ResumeOptions {
  readonly fromSafePoint?: string;
  readonly until?: StopBoundary;
  readonly signal?: AbortSignal;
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

    return executeFlowSession({
      command: 'run',
      runId,
      spec: this.spec,
      stateDir: this.stateDir,
      dbPath: this.dbPath,
      logger: this.logger,
      recipe: this.recipe,
      runtimeOptions: this.options,
      until: opts.until,
      signal: opts.signal,
      freezeExistingBaseline: false,
      prepare: async ({ resources, beginSession }) => {
        const planHash = computeSpecPlanHash(this.spec, runId);
        const init = await resources.gitRepo.initIntegration({
          planHash,
          generation: 0,
        });
        resources.ledger.initRun({
          runId,
          planHash,
          activeCommit: init.commitOid,
          status: 'running',
          generation: 0,
        });
        const session = beginSession({ command: 'run' });
        resources.ctx.progress.hydrateFromLedger(resources.ledger);
        hydrateCumulativeMergeMetrics(resources.ctx);
        return session;
      },
    });
  }

  /**
   * Resume an interrupted run or rewind cleanly to a named safe point.
   */
  async resume(opts: ResumeOptions = {}): Promise<RuntimeRunResult> {
    const runId = await this.requireExistingRunId();

    return executeFlowSession({
      command: 'resume',
      runId,
      spec: this.spec,
      stateDir: this.stateDir,
      dbPath: this.dbPath,
      logger: this.logger,
      recipe: this.recipe,
      runtimeOptions: this.options,
      until: opts.until,
      signal: opts.signal,
      fromSafePoint: opts.fromSafePoint,
      prepare: async ({ resources, beginSession }) => {
        if (opts.fromSafePoint) {
          await resources.gitRepo.rewindToSafePoint(
            resources.ledger,
            opts.fromSafePoint,
            `resume from safe point ${opts.fromSafePoint}`,
          );
          await resources.worktreePool.cleanupOrphans();
          this.seedRewindFlowSnapshot(resources.ledger, resources.ctx, opts.fromSafePoint);
        } else {
          await resources.gitRepo.reconcile(resources.ledger);
          await resources.worktreePool.cleanupOrphans();
        }

        const session = beginSession({
          command: 'resume',
          ...(opts.fromSafePoint !== undefined ? { fromSafePoint: opts.fromSafePoint } : {}),
        });

        const recovery = resources.ledger.getRecovery();
        const recoveryLimit =
          recovery
          && recovery.kind === 'rewind'
          && recovery.generation === resources.ctx.getGeneration()
          && (recovery.state !== 'done' || !resources.ledger.getFlowSnapshot(this.recipe.id))
            ? completedStageIndexForSafePoint(recovery.target)
            : undefined;
        await hydratePersistedState(resources.ctx, {
          ...(opts.fromSafePoint ? { stageOverride: stageIndexForSafePoint(opts.fromSafePoint) } : {}),
          ...(opts.fromSafePoint
            ? { completedStageLimit: completedStageIndexForSafePoint(opts.fromSafePoint) }
            : recoveryLimit !== undefined
              ? { completedStageLimit: recoveryLimit }
              : {}),
          flowId: this.recipe.id,
        });
        if (
          recovery?.kind === 'retry'
          && recovery.generation === resources.ctx.getGeneration()
          && recovery.invalidatedUnits
          && resources.ctx.frozenPlan
        ) {
          cleanupRetryObligations(resources.ctx, new Set(recovery.invalidatedUnits));
        }
        resources.ledger.updateRunStatus(resources.ctx.getGeneration(), 'running');
        resources.ctx.progress.setRunStatus('running');
        prepareOrdinaryResumeCheckpoint(resources.ctx, this.recipe.id, opts.fromSafePoint);
        return session;
      },
    });
  }

  /**
   * Surgically retry a specific `taskId` or `unitId`, invalidating transitive
   * semantic dependents, later same-file writers, and facade consumers.
   */
  async retry(targetId: string, opts: RetryOptions = {}): Promise<RetryResult> {
    const runId = await this.requireExistingRunId();
    return executeRetryOperation({
      runId,
      targetId,
      spec: this.spec,
      stateDir: this.stateDir,
      dbPath: this.dbPath,
      flowId: this.recipe.id,
      logger: this.logger,
      runtimeOptions: this.options,
      options: opts,
    });
  }

  /**
   * Apply an explicit reviewed operator commit ref or unified patch inside an
   * isolated verification worktree, validate through Tier 0–2 gates, and
   * promote via 4-step CAS as an `'adopted'` safe point.
   */
  async adopt(refOrPatch: string, opts: AdoptOptions = {}): Promise<AdoptResult> {
    const runId = await this.requireExistingRunId();
    return executeAdoptOperation({
      runId,
      refOrPatch,
      spec: this.spec,
      stateDir: this.stateDir,
      dbPath: this.dbPath,
      logger: this.logger,
      runtimeOptions: this.options,
      options: opts,
    });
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

  private seedRewindFlowSnapshot(
    ledger: RunLedger,
    ctx: PipelineContext,
    fromSafePoint: string,
  ): void {
    const completedUpTo = completedStageIndexForSafePoint(fromSafePoint);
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
    const saved = ledger.getStageOutputs(this.recipe.id, ctx.getGeneration());
    const outputs = Object.fromEntries(
      completedIds.flatMap((id) => {
        const key = id.slice(this.recipe.id.length + 1);
        return saved[key] === undefined ? [] : [[key, saved[key]]];
      }),
    );
    const seededSnapshot: FlowCheckpointSnapshot<PipelineContext> = {
      flowId: this.recipe.id,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      completedExecutionIds: completedIds,
      outputs,
      executionOutputs: Object.fromEntries(
        completedIds.flatMap((id) => {
          const key = id.slice(this.recipe.id.length + 1);
          return saved[key] === undefined ? [] : [[id, saved[key]]];
        }),
      ),
    };
    ledger.saveFlowSnapshot(ctx.getGeneration(), this.recipe.id, seededSnapshot);
  }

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
}
