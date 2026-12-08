/**
 * Phase 4 per-task substep execution: migrate, format/build/lint, parity verification,
 * parity gate & recovery, minor re-pass, unit test generation & execution,
 * target indexing, candidate rollback, and wave/epoch validation failure recovery.
 */

import { isAbsolute, relative, resolve } from 'node:path';
import { step, type FlowExecutionContext, type FlowNode } from '@cadre-dev/framework/flow';
import type {
  CommandExecutionResult,
  MigrationFlowContext,
  WaveValidationResult,
} from '../context.js';
import type {
  AgentInvocation,
  AgentResult,
  InvocationReason,
  MigrationTask,
  PriorRecoveryAttempt,
  QuarantinedTaskRecord,
  RemediationContext,
} from '../../agents/types.js';
import { toAgentRemediationContext } from '../../agents/types.js';
import { OwnershipBlockerSchema, type OwnershipBlocker, type InlineContextSection } from '../../agents/scenarios/common.js';
import { canonicalBlocker, checkOwnershipRepairDiff, ownershipRepairFiles } from './ownership-repair.js';
import { passesTaskParity } from './parity-helpers.js';
import { resolveUnitCommandTemplate } from './unit-command.js';
import { ParityVerifierSchema } from '../../agents/registry.js';
import { splitIntoNonOverlappingBatches } from '../../execution/task-graph.js';
import { RetryExecutor } from '../../execution/retry.js';
import { syncTargetModuleTree, syncTransactionAddedTargetModules } from '../../languages/index.js';
import { resolveMigrationPolicy } from '../../config/schema.js';
import type { IsolatedTaskWorkspace } from '../../core/isolated-workspace.js';
import type { TreeEntry } from '../../core/target-change-set.js';
import type { IsolationEnforcementMode } from '../../core/workspace-isolation.js';
import {
  buildRecheckInlineContextSections,
  buildResolverInlineContextSections,
} from './parity-context-bundler.js';
import {
  BudgetExceededError,
  MigrationError,
  TerminalExhaustionError,
  assertBudgetAvailable,
  checkBudget,
  computeEscalationIncrementalCost,
  buildInvocation,
  launchAgentWithEvents,
  launchAgentWithInfraRetry,
  loadCompilationUnits,
  normalizeFailureSummary,
  runCommand,
  runCommandWithRecovery,
  buildRemediationContext,
  taskScopePayload,
  recordRetryTarget,
  raiseTerminalExhaustion,
  getQualityGateMode,
  getFailureRecoveryModel,
  isTransientModelFailure,
  selectModelForInvocation,
  selectEffortForInvocation,
  applyRoutingCaps,
  storeParityResult,
  recordScopeReducedWaiver,
  resolveParityResult,
  checkParityResult,
  hasNonMinorParityIssues,
  getParityIssueSummary,
  resolverReducedScope,
  recordPhase4TaskStart,
  getPhase4TaskDuration,
  assertPhaseSuccess,
} from './shared.js';
import type { Phase4TaskSubstep } from '../phase4-substeps.js';
import { nodeIdToPhase } from '../phase-registry.js';
import { PHASE } from '../phases.js';

// ─── Quarantine Helpers ────────────────────────────────────────────────

/**
 * Compute all downstream transitive dependents of `seedTasks` in `allTasks`,
 * preserving deterministic task order and attributing each dependent to the
 * root-cause task ID that first reached it.
 */
export function computeTransitiveDependents(
  allTasks: readonly MigrationTask[],
  seedTasks: ReadonlyArray<{ taskId: string; rootCauseTaskId: string }>,
): Array<{ taskId: string; rootCauseTaskId: string }> {
  const dependentsByDep = new Map<string, string[]>();
  for (const task of allTasks) {
    for (const dep of task.dependencies) {
      const list = dependentsByDep.get(dep) ?? [];
      list.push(task.id);
      dependentsByDep.set(dep, list);
    }
  }

  const visited = new Set<string>(seedTasks.map(s => s.taskId));
  const queue: Array<{ taskId: string; rootCauseTaskId: string }> = [...seedTasks];
  const downstreamRootByTask = new Map<string, string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const dependentId of dependentsByDep.get(current.taskId) ?? []) {
      if (visited.has(dependentId)) continue;
      visited.add(dependentId);
      downstreamRootByTask.set(dependentId, current.rootCauseTaskId);
      queue.push({ taskId: dependentId, rootCauseTaskId: current.rootCauseTaskId });
    }
  }

  const ordered: Array<{ taskId: string; rootCauseTaskId: string }> = [];
  for (const task of allTasks) {
    const rootCauseTaskId = downstreamRootByTask.get(task.id);
    if (rootCauseTaskId !== undefined) {
      ordered.push({ taskId: task.id, rootCauseTaskId });
    }
  }
  return ordered;
}

/**
 * Determine whether a Phase 4 failure should be absorbed via task quarantine
 * instead of halting the pipeline. Cancellation and token-budget errors are
 * never quarantined.
 */
export function isQuarantinablePhase4Error(
  ctx: MigrationFlowContext,
  error: unknown,
  signal?: AbortSignal,
): boolean {
  if (ctx.config.pipeline.migration.onTaskExhaustion !== 'quarantine') return false;
  if (signal?.aborted || ctx.signal.aborted) return false;
  if (error instanceof BudgetExceededError) return false;
  if (!checkBudget(ctx)) return false;
  return error instanceof TerminalExhaustionError || error instanceof MigrationError;
}

export function extractPhase4FailureSummary(error: unknown): string {
  if (error instanceof TerminalExhaustionError) {
    return normalizeFailureSummary(error.details.summary);
  }
  if (error instanceof MigrationError) {
    return normalizeFailureSummary(error.result.error ?? error.message);
  }
  if (error instanceof Error) {
    return normalizeFailureSummary(error.message);
  }
  return normalizeFailureSummary(String(error));
}

/**
 * Quarantine one or more root-cause failing Phase 4 tasks plus any rolled-back
 * sibling tasks and all transitive dependents across `allTasks`.
 */
export async function quarantinePhase4Tasks(
  ctx: MigrationFlowContext,
  allTasks: readonly MigrationTask[],
  rootFailures: ReadonlyArray<{ taskId: string; summary: string }>,
  extraUpstreamRecords: ReadonlyArray<{ taskId: string; rootCauseTaskId: string; summary: string }> = [],
): Promise<QuarantinedTaskRecord[]> {
  if (rootFailures.length === 0 && extraUpstreamRecords.length === 0) return [];
  const quarantinedAt = new Date().toISOString();
  const taskById = new Map(allTasks.map(t => [t.id, t]));
  const records: QuarantinedTaskRecord[] = [];
  const seen = new Set<string>();

  for (const failure of rootFailures) {
    if (seen.has(failure.taskId)) continue;
    seen.add(failure.taskId);
    records.push({
      taskId: failure.taskId,
      reason: 'exhausted',
      rootCauseTaskId: failure.taskId,
      summary: normalizeFailureSummary(failure.summary),
      quarantinedAt,
    });
  }

  for (const extra of extraUpstreamRecords) {
    if (seen.has(extra.taskId)) continue;
    seen.add(extra.taskId);
    records.push({
      taskId: extra.taskId,
      reason: 'upstream-quarantined',
      rootCauseTaskId: extra.rootCauseTaskId,
      summary: normalizeFailureSummary(extra.summary),
      quarantinedAt,
    });
  }

  const seeds = records.map(r => ({ taskId: r.taskId, rootCauseTaskId: r.rootCauseTaskId }));
  const dependents = computeTransitiveDependents(allTasks, seeds);
  for (const dep of dependents) {
    if (seen.has(dep.taskId)) continue;
    seen.add(dep.taskId);
    records.push({
      taskId: dep.taskId,
      reason: 'upstream-quarantined',
      rootCauseTaskId: dep.rootCauseTaskId,
      summary: `Skipped because upstream dependency ${dep.rootCauseTaskId} was quarantined`,
      quarantinedAt,
    });
  }

  for (const rec of records) {
    ctx.parityResults.delete(rec.taskId);
  }
  await ctx.checkpoint.quarantineTasks(records);
  await ctx.progress.setTerminalExhaustion(undefined);

  for (const rec of records) {
    const taskName = taskById.get(rec.taskId)?.name ?? rec.taskId;
    ctx.logger.warn(
      `Quarantined Phase 4 task ${rec.taskId} (${rec.reason}, rootCause=${rec.rootCauseTaskId}): ${rec.summary}`,
    );
    ctx.logger.event({
      type: 'task-blocked',
      taskId: rec.taskId,
      name: taskName,
      reason: rec.summary,
    });
    await ctx.progress.updateTask(rec.taskId, 'blocked', { error: rec.summary });
  }

  const rootIds = records.filter(r => r.reason === 'exhausted').map(r => r.taskId);
  const skippedIds = records.filter(r => r.reason === 'upstream-quarantined').map(r => r.taskId);
  await ctx.progress.appendEvent(
    `Quarantined task(s) [${rootIds.join(', ')}]` +
    (skippedIds.length > 0 ? ` and skipped dependent(s) [${skippedIds.join(', ')}]` : ''),
  );
  return records;
}

// ─── Rollback & Task Completion Helpers ────────────────────────────────

async function invalidateRolledBackTarget(ctx: MigrationFlowContext): Promise<void> {
  if (ctx.targetKbServer) {
    await ctx.targetKbServer.stop();
    ctx.targetKbServer = undefined;
  }
  if (ctx.targetIndexer) await ctx.targetIndexer.invalidate();
}

export async function rollbackTaskCandidate(
  ctx: MigrationFlowContext,
  taskId: string,
  options?: { preserveFlowCheckpoint?: boolean },
): Promise<void> {
  // A shared epoch scope is rolled back only after its parallel work has quiesced.
  if (ctx.targetChanges.isSharedTaskScope(taskId)) return;
  const scopeId = ctx.targetChanges.scopeForTask(taskId);
  const entry = await ctx.targetChanges.getJournalEntry(scopeId);
  const rolledBack = await ctx.targetChanges.rollbackTask(taskId);
  if (rolledBack) {
    await invalidateRolledBackTarget(ctx);
    if (!options?.preserveFlowCheckpoint) {
      await ctx.checkpoint.invalidatePhase4Tasks(
        [taskId],
        nodeIdToPhase,
        entry?.executionScopePrefix,
      );
    }
  }
}

export async function rollbackScopeCandidate(
  ctx: MigrationFlowContext,
  scopeId: string,
  taskIds: readonly string[] = [],
  executionPrefix?: string,
  options?: { preserveFlowCheckpoint?: boolean; executionPrefixes?: readonly string[]; preserveTaskAccounting?: boolean },
): Promise<void> {
  const entry = await ctx.targetChanges.getJournalEntry(scopeId);
  if (!entry || entry.status !== 'active') return;
  await ctx.targetChanges.rollback(scopeId);
  await invalidateRolledBackTarget(ctx);
  await ctx.checkpoint.clearSealWorkspaceTestAttestation();
  if (!options?.preserveFlowCheckpoint) {
    await ctx.checkpoint.invalidatePhase4Tasks(
      options?.preserveTaskAccounting ? [] : taskIds.length > 0 ? taskIds : entry.taskIds,
      nodeIdToPhase,
      options?.executionPrefixes ? undefined : (executionPrefix ?? entry.executionScopePrefix),
      options?.executionPrefixes,
    );
  }
}

export async function completePhase4Tasks(
  ctx: MigrationFlowContext,
  tasks: MigrationTask[],
): Promise<void> {
  const alreadyCompleted = new Set(ctx.checkpoint.getState().completedTasks);
  const newlyCompleted = tasks.filter(task => !alreadyCompleted.has(task.id));
  await ctx.checkpoint.completeTasks(tasks.map(task => ({
    taskId: task.id,
    durationMs: getPhase4TaskDuration(ctx, task.id),
  })));

  for (const task of newlyCompleted) {
    const duration = getPhase4TaskDuration(ctx, task.id) ?? 0;
    await ctx.progress.updateTask(task.id, 'completed', {
      sourceFiles: task.sourceFiles,
      targetFiles: task.targetFiles,
    });
    ctx.logger.event({ type: 'task-completed', taskId: task.id, name: task.name, duration });
  }
  if (ctx.phase4Snapshot) ctx.phase4Snapshot.completedTaskCount += newlyCompleted.length;
}

/**
 * Partition tasks into safe parallel batches.
 * Tasks with known disjoint targetFiles may run concurrently within a single
 * epoch transaction; tasks with unknown/empty targetFiles run exclusively.
 */
export function splitTasksIntoSafeParallelBatches(tasks: MigrationTask[]): MigrationTask[][] {
  const knownWriteTasks = tasks.filter(t => t.targetFiles.length > 0);
  const unknownWriteTasks = tasks.filter(t => t.targetFiles.length === 0);
  const batches = splitIntoNonOverlappingBatches(knownWriteTasks, task => task.targetFiles);
  for (const exclusiveTask of unknownWriteTasks) {
    batches.push([exclusiveTask]);
  }
  return batches;
}

/** @deprecated Prefer splitTasksIntoSafeParallelBatches. */
export const splitWaveIntoNonOverlappingBatches = splitTasksIntoSafeParallelBatches;

export interface TrackedPhase4SubstepOptions {
  /** Full Phase 4 task graph for computing transitive dependents on quarantine. */
  allTasks?: readonly MigrationTask[];
  /** Optional predicate to skip execution (e.g. task already failed/quarantined in current epoch). */
  shouldSkip?: () => boolean;
  /** Callback invoked when a shared-scope (epoch) task hits a quarantinable error. */
  onQuarantinedFailure?: (taskId: string, summary: string) => void | Promise<void>;
  /** True when the caller (sync-epoch stage) owns transaction begin/rollback/quarantine. */
  managedByEpoch?: boolean;
}

export async function runTrackedPhase4TaskSubstep<T>(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
  task: MigrationTask,
  substep: Phase4TaskSubstep,
  action: () => Promise<T>,
  options?: TrackedPhase4SubstepOptions,
): Promise<T> {
  if (flowCtx.context.checkpoint.isTaskQuarantined(task.id) || options?.shouldSkip?.()) {
    return undefined as T;
  }
  const epochManaged = Boolean(options?.managedByEpoch || options?.onQuarantinedFailure);
  const scopeId = flowCtx.context.targetChanges.scopeForTask(task.id);
  if (!flowCtx.context.targetChanges.isSharedTaskScope(task.id) && !epochManaged) {
    await flowCtx.context.targetChanges.begin(scopeId, { taskIds: [task.id] });
  }
  if (substep === 'migrate') recordPhase4TaskStart(flowCtx.context, task.id);
  try {
    return await action();
  } catch (error) {
    if (options?.managedByEpoch) {
      throw error;
    }
    if (isQuarantinablePhase4Error(flowCtx.context, error, flowCtx.signal)) {
      const summary = extractPhase4FailureSummary(error);
      if (options?.onQuarantinedFailure) {
        await options.onQuarantinedFailure(task.id, summary);
        return undefined as T;
      }
      if (!flowCtx.context.targetChanges.isSharedTaskScope(task.id)) {
        await rollbackTaskCandidate(flowCtx.context, task.id, { preserveFlowCheckpoint: true });
        await quarantinePhase4Tasks(
          flowCtx.context,
          options?.allTasks ?? [task],
          [{ taskId: task.id, summary }],
        );
        return undefined as T;
      }
    }
    await rollbackTaskCandidate(flowCtx.context, task.id);
    throw error;
  }
}

export function isStubsTask(task: MigrationTask): boolean {
  return task.name.startsWith('[stubs]');
}

export async function resolveTaskCommand(
  ctx: MigrationFlowContext,
  kind: 'build' | 'test',
  task: MigrationTask,
  targetRoot = ctx.config.target.outputPath,
): Promise<string | undefined> {
  const unitTemplate = kind === 'build'
    ? ctx.config.target.unitBuildCommand
    : ctx.config.target.unitTestCommand;
  const fallback = kind === 'build'
    ? ctx.config.target.buildCommand
    : ctx.config.target.testCommand;
  if (!unitTemplate || !task.compilationUnit) return fallback;
  const units = await loadCompilationUnits(ctx);
  const unitTargetPath = units.find(u => u.id === task.compilationUnit)?.targetPath;
  return resolveUnitCommandTemplate(unitTemplate, {
    targetRoot,
    unitId: task.compilationUnit,
    unitTargetPath,
    targetLanguage: ctx.config.target.language,
    customPacks: ctx.config.languages,
  });
}

/**
 * Build the per-task branch inside an epoch's parallel generation stage.
 * Speculative minor repasses and test-writer invocations are deliberately
 * excluded from concurrent branches: minor repasses run at the exclusive
 * post-quiescence barrier, and test-writer runs serially only after the
 * epoch builds and lints cleanly.
 */
export interface EpochTaskBranchOptions {
  shouldSkipTask?: (taskId: string) => boolean;
  onTaskQuarantineFailure?: (taskId: string, summary: string) => void;
}

export function buildEpochMigrateBranch(
  task: MigrationTask,
  options?: EpochTaskBranchOptions,
): FlowNode<MigrationFlowContext>[] {
  const substepOpts: TrackedPhase4SubstepOptions | undefined = options
    ? {
        shouldSkip: options.shouldSkipTask ? () => options.shouldSkipTask!(task.id) : undefined,
        onQuarantinedFailure: options.onTaskQuarantineFailure,
      }
    : undefined;

  return [
    step<MigrationFlowContext>({
      id: `${task.id}/migrate`,
      run: (c) => runTrackedPhase4TaskSubstep(c, task, 'migrate', () =>
        runMigrateSubstep(c.context, task, c.signal), substepOpts),
    }),
  ];
}

export function buildEpochParityVerifyBranch(
  task: MigrationTask,
  options?: EpochTaskBranchOptions,
  migrateNodeId?: string,
): FlowNode<MigrationFlowContext>[] {
  if (isStubsTask(task)) return [];

  const substepOpts: TrackedPhase4SubstepOptions | undefined = options
    ? {
        shouldSkip: options.shouldSkipTask ? () => options.shouldSkipTask!(task.id) : undefined,
        onQuarantinedFailure: options.onTaskQuarantineFailure,
      }
    : undefined;

  return [
    step<MigrationFlowContext>({
      id: `${task.id}/parity`,
      run: (c) => {
        const branches = migrateNodeId
          ? c.getStepOutput<Record<string, Record<string, MigrateOutput>>>(migrateNodeId)
          : undefined;
        const migration = branches?.[task.id]?.[`${task.id}/migrate`];
        return runTrackedPhase4TaskSubstep(c, task, 'parity', () =>
          runParitySubstep(c.context, task, c.signal, undefined, migration?.ownershipBlocker), substepOpts);
      },
    }),
  ];
}

export function buildEpochParityBranch(
  task: MigrationTask,
  options?: EpochTaskBranchOptions,
): FlowNode<MigrationFlowContext>[] {
  if (isStubsTask(task)) return [];

  const substepOpts: TrackedPhase4SubstepOptions | undefined = options
    ? {
        shouldSkip: options.shouldSkipTask ? () => options.shouldSkipTask!(task.id) : undefined,
        onQuarantinedFailure: options.onTaskQuarantineFailure,
      }
    : undefined;

  return [
    ...buildEpochParityVerifyBranch(task, options),
    step<MigrationFlowContext>({
      id: `${task.id}/parity-gate`,
      run: (c) => runTrackedPhase4TaskSubstep(c, task, 'parity-gate', () =>
        runParityGateSubstep(c.context, task, c.signal), substepOpts),
    }),
  ];
}

export function buildEpochTaskBranch(
  task: MigrationTask,
  options?: EpochTaskBranchOptions,
): FlowNode<MigrationFlowContext>[] {
  return [
    ...buildEpochMigrateBranch(task, options),
    ...buildEpochParityBranch(task, options),
  ];
}

// ─── Substep Functions ───────────────────────────────────────────────

export interface IsolatedWorkerSubstepOptions {
  workspace: IsolatedTaskWorkspace;
  enforcementMode?: IsolationEnforcementMode;
}

export interface MigrateOutput {
  durationMs: number;
  ownershipBlocker?: OwnershipBlocker;
}

async function scopeWorkerInvocation(inv: AgentInvocation, isolated?: IsolatedWorkerSubstepOptions): Promise<AgentInvocation> {
  if (!isolated) return inv;
  const ws = isolated.workspace;
  const paths = await ws.rebaseContextFile(inv.contextPath, inv.outputPath);
  return {
    ...inv, ...paths, extensions: {
      ...inv.extensions, workingDirectory: ws.targetDir, targetMcpConfig: undefined, targetKbDbPath: undefined,
      isolation: ws.createIsolationPolicy({
        requiresShellExecution: isolated.enforcementMode !== 'tool-restricted-no-shell', enforcementMode: isolated.enforcementMode,
      }),
    },
  };
}

export async function runMigrateSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  remediationContext?: RemediationContext,
  isolated?: IsolatedWorkerSubstepOptions,
): Promise<MigrateOutput> {
  if (!isolated) {
    const changeScope = ctx.targetChanges.scopeForTask(task.id);
    if (!ctx.targetChanges.isSharedTaskScope(task.id)) {
      await ctx.targetChanges.begin(changeScope, { taskIds: [task.id] });
    }
  }
  const readOnlyFacades = task.facadeFiles && task.facadeFiles.length > 0
    ? { readOnlyContextFiles: task.facadeFiles }
    : {};
  const migratorCtx = await ctx.contextBuilder.buildContext('code-migrator', PHASE.MIGRATION, task.id, {
    sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
    ...readOnlyFacades,
    ...taskScopePayload(task, ctx.config.source.path, ctx),
    ...(remediationContext ? { remediationContext: toAgentRemediationContext(remediationContext) } : {}),
  });
  const migratorInv = buildInvocation(ctx, 'code-migrator', migratorCtx, PHASE.MIGRATION, task.id, task);
  const fallbackModel = getFailureRecoveryModel(ctx);
  const routing = ctx.config.agent.routing;
  const initialRoutingDecision = routing?.enabled
    ? selectModelForInvocation(ctx, task, 'code-migrator') : undefined;

  const backoff = ctx.config.agent.rateLimitBackoff;
  const retryExec = new RetryExecutor(
    async invocation => launchAgentWithEvents(ctx, await scopeWorkerInvocation(invocation, isolated), signal),
    ctx.logger,
    { rateLimitGate: ctx.launcher.getRateLimitGate?.() },
  );

  const retryPriorAttempts: PriorRecoveryAttempt[] = [...(remediationContext?.priorAttempts ?? [])];
  const handoff = (result: AgentResult): OwnershipBlocker | undefined => {
    if (isStubsTask(task) || getQualityGateMode(ctx) !== 'enforce' || !task.facadeFiles?.length ||
        result.agent !== 'code-migrator' || !result.extensions.outputParsed || result.exitCode !== 0 || result.timedOut ||
        !result.extensions.outputFiles?.length || result.extensions.structuredStatus !== 'needs-review' ||
        result.extensions.failureKind !== 'review-required' ||
        result.extensions.structuredOutput?.taskId !== task.id) return undefined;
    const parsed = OwnershipBlockerSchema.safeParse(result.extensions.structuredOutput.ownershipBlocker);
    if (!parsed.success) return undefined;
    const root = ctx.config.target.outputPath;
    const blocker = isolated ? canonicalBlocker(parsed.data, root, isolated.workspace.targetDir) : parsed.data;
    return task.facadeFiles.some(file => resolve(root, file) === resolve(root, blocker.facadeFile)) ? blocker : undefined;
  };
  const migratorResult = await retryExec.executeWithRetry(migratorInv, {
    maxAttempts: ctx.config.execution.maxRetriesPerTask,
    maxInfraRetries: backoff.maxRetries,
    initialDelayMs: backoff.initialDelayMs === 0 ? 0 : undefined,
    maxDelayMs: backoff.maxDelayMs,
    signal,
    deferFailure: result => !!handoff(result),
    onInfraRetry: async (_infraAttempt, error, failedResult) => {
      if (fallbackModel && isTransientModelFailure(error, failedResult) && migratorInv.modelOverride !== fallbackModel) {
        migratorInv.modelOverride = fallbackModel;
        ctx.logger.warn(`Switching ${task.id} code-migrator to fallback model: ${fallbackModel}`);
      }
    },
    onRetry: async (attempt, error) => {
      await recordRetryTarget(ctx, {
        scope: remediationContext?.failureKind === 'wave-convergence' ? 'wave' : 'task',
        attempt, maxAttempts: ctx.config.execution.maxRetriesPerTask,
        taskId: task.id, wave: remediationContext?.failureTarget.wave,
        check: remediationContext?.failureTarget.check ?? 'code-migrator', summary: error,
      });
      retryPriorAttempts.push({
        attempt,
        issueCount: 1,
        unresolvedIssues: [normalizeFailureSummary(error)],
      });
      const retryRemediation = buildRemediationContext({
        failureKind: remediationContext?.failureKind ?? 'task-retry',
        failureSummary: error,
        taskId: task.id,
        wave: remediationContext?.failureTarget.wave,
        check: remediationContext?.failureTarget.check ?? 'code-migrator',
        artifactPaths: [...new Set([
          ...(remediationContext?.artifactPaths ?? []),
          ...task.sourceFiles,
          ...task.targetFiles,
        ])],
        expectedSuccessCondition: remediationContext?.expectedSuccessCondition ?? `code-migrator succeeds for ${task.id}`,
      });
      if (remediationContext?.adjudicationReportPath) {
        retryRemediation.adjudicationReportPath = remediationContext.adjudicationReportPath;
      }
      if (remediationContext?.resolverNotes) {
        retryRemediation.resolverNotes = remediationContext.resolverNotes;
      }
      if (remediationContext?.parityIssues) {
        retryRemediation.parityIssues = remediationContext.parityIssues;
      }
      retryRemediation.priorAttempts = [...retryPriorAttempts];
      const retryContext = await ctx.contextBuilder.buildContext('code-migrator', PHASE.MIGRATION, task.id, {
        sourceFiles: task.sourceFiles,
        targetFiles: task.targetFiles,
        ...readOnlyFacades,
        ...taskScopePayload(task, ctx.config.source.path, ctx),
        remediationContext: toAgentRemediationContext(retryRemediation),
      });
      migratorInv.contextPath = retryContext.contextPath;
      migratorInv.outputPath = retryContext.outputPath;
      if (fallbackModel && isTransientModelFailure(error) && migratorInv.modelOverride !== fallbackModel) {
        migratorInv.modelOverride = fallbackModel;
        ctx.logger.warn(`Switching ${task.id} code-migrator to fallback model: ${fallbackModel}`);
      } else if (initialRoutingDecision) {
        const currentRouting = ctx.config.agent.routing;
        if (currentRouting) {
          const escalateAt = currentRouting.escalateOnRetryAttempt ?? 2;
          if (attempt >= escalateAt) {
            const targetTier = initialRoutingDecision.tier === 'normal'
              ? 'heavy' as const : initialRoutingDecision.tier === 'heavy' ? 'critical' as const : 'critical' as const;
            const targetTierProfile = targetTier === 'critical'
              ? (currentRouting.critical ?? currentRouting.heavy)
              : currentRouting.heavy;
            const escalatedModel = targetTierProfile?.model
              ?? (targetTierProfile?.effort ? initialRoutingDecision.selectedModel : undefined);
            if (escalatedModel) {
              const retryDecision = applyRoutingCaps(ctx, {
                ...initialRoutingDecision, tier: targetTier, selectedModel: escalatedModel,
                reason: `${initialRoutingDecision.reason}:retry-escalation`, escalated: true,
              }, task.id);
              if (retryDecision.tier !== 'normal') {
                migratorInv.modelOverride = retryDecision.selectedModel;
                const escalatedEffort = selectEffortForInvocation(ctx, task, 'code-migrator', {
                  taskId: task.id,
                  routingTier: retryDecision.tier,
                  isFailureRecovery: true,
                });
                if (escalatedEffort) {
                  migratorInv.effortOverride = escalatedEffort;
                }
                migratorInv.extensions = {
                  ...migratorInv.extensions,
                  routingTier: retryDecision.tier,
                  routingReason: retryDecision.reason,
                };
                ctx.routingBudget.recordEscalation(
                  computeEscalationIncrementalCost(ctx, retryDecision.selectedModel),
                  task.id,
                );
                ctx.logger.warn(
                  `Escalating ${task.id} to ${retryDecision.selectedModel}` +
                  `${escalatedEffort ? ` (effort=${escalatedEffort})` : ''} after ${attempt} retries`,
                );
              }
            }
          }
        }
      }
      await ctx.checkpoint.failTask(task.id, error, attempt, false);
    },
    onExhausted: async (taskId, lastError) => {
      const retryExhaustionRemediation = buildRemediationContext({
        failureKind: remediationContext?.failureKind ?? 'task-retry',
        failureSummary: lastError, taskId,
        wave: remediationContext?.failureTarget.wave,
        check: remediationContext?.failureTarget.check ?? 'code-migrator',
        artifactPaths: [...new Set([
          ...(remediationContext?.artifactPaths ?? []),
          ...task.sourceFiles,
          ...task.targetFiles,
        ])],
        expectedSuccessCondition: remediationContext?.expectedSuccessCondition ?? `code-migrator succeeds for ${taskId}`,
      });
      if (retryPriorAttempts.length > 0) {
        retryExhaustionRemediation.priorAttempts = [...retryPriorAttempts];
      }
      const retryContext = await ctx.contextBuilder.buildContext('code-migrator', PHASE.MIGRATION, task.id, {
        sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
        ...readOnlyFacades,
        ...taskScopePayload(task, ctx.config.source.path, ctx),
        remediationContext: toAgentRemediationContext(retryExhaustionRemediation),
      });
      migratorInv.contextPath = retryContext.contextPath;
      migratorInv.outputPath = retryContext.outputPath;
      const recoveryCtx = await ctx.contextBuilder.buildContext('parity-failure-resolver', PHASE.MIGRATION, taskId, {
        failureReport: lastError, sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
        ...readOnlyFacades,
        attemptNumber: ctx.config.execution.maxRetriesPerTask,
        ...taskScopePayload(task, ctx.config.source.path, ctx), remediationContext: toAgentRemediationContext(retryExhaustionRemediation),
      });
      const recoveryInv = buildInvocation(ctx, 'parity-failure-resolver', recoveryCtx, PHASE.MIGRATION, taskId, task);
      recoveryInv.extensions = {
        ...recoveryInv.extensions,
        attemptNumber: 1,
        maxAttempts: 1,
        invocationReason: 'parity-recovery',
      };
      return recoveryInv;
    },
  });

  if (!migratorResult.success) {
    const blocker = handoff(migratorResult);
    if (blocker) {
      ctx.logger.warn(`Deferring ${task.id} to independent parity review: ${blocker.entryPoint}: ${blocker.reason}`);
      return { durationMs: migratorResult.duration, ownershipBlocker: blocker };
    }
    await raiseTerminalExhaustion(ctx, {
      reasonCode: 'task-retries-exhausted', taskId: task.id,
      check: remediationContext?.failureTarget.check ?? 'code-migrator',
      wave: remediationContext?.failureTarget.wave,
      summary: migratorResult.error ?? `code-migrator failed after ${ctx.config.execution.maxRetriesPerTask} retries`,
    });
  }
  await ctx.checkpoint.clearFailedTask(task.id);
  return { durationMs: migratorResult.duration };
}

function isUsableParityResult(result: AgentResult | undefined): boolean {
  if (!result || result.agent !== 'parity-verifier' || result.exitCode !== 0 || result.timedOut || !result.extensions.outputParsed) {
    return false;
  }
  const parsed = ParityVerifierSchema.safeParse(result.extensions.structuredOutput);
  return parsed.success && (
    (parsed.data.status === 'completed' && result.success) ||
    (parsed.data.status === 'needs-review' && !result.success &&
      result.extensions.structuredStatus === 'needs-review' && result.extensions.failureKind === 'review-required')
  );
}

function fingerprintBlockingParityIssues(
  issues: ReadonlyArray<{ severity: string; sourceLocation: string; description: string }>,
): Set<string> {
  return new Set(
    issues
      .filter(i => i.severity !== 'minor')
      .map(i => `${i.severity}|${i.sourceLocation.trim()}|${i.description.trim().replace(/\s+/g, ' ').toLowerCase()}`),
  );
}

export interface PrivateParityRegressionScope {
  reason: string;
  previousTreeOid: string;
  currentTreeOid: string;
  changedPaths: readonly string[];
  candidateTaskId?: string;
}

function buildWaivedIssuesInlineSection(
  ctx: MigrationFlowContext,
  taskId: string,
): InlineContextSection | undefined {
  if (resolveMigrationPolicy(ctx.config).waivers === 'disallow') return undefined;
  const persisted = typeof ctx.checkpoint?.getParityWaivers === 'function'
    ? ctx.checkpoint.getParityWaivers(taskId)
    : undefined;
  const waived = persisted && persisted.length > 0
    ? persisted
    : resolveParityResult(ctx, taskId)?.waivedIssues;
  if (!waived || waived.length === 0) return undefined;
  const lines = waived.map((w, idx) => {
    const rationale = w.rationale ? ` — rationale: ${w.rationale}` : '';
    return `${idx + 1}. [${w.severity}] ${w.description} (source: ${w.sourceLocation})${rationale}`;
  });
  return {
    title: 'Previously adjudicated out-of-scope parity waivers',
    content:
      'The following findings were already adjudicated as out-of-scope or valid target-language equivalents ' +
      'for this task. Do NOT re-flag these waived findings as blocking issues unless new edits introduced ' +
      'a genuinely new regression:\n' +
      lines.join('\n'),
  };
}

async function invokeParityVerifier(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  options?: {
    priorIssues?: Array<Record<string, unknown>>;
    priorAttempts?: PriorRecoveryAttempt[];
    lastResolution?: { strategyApplied?: string; notes?: string };
    modifiedFiles?: string[];
    inlineContextSections?: InlineContextSection[];
    attemptNumber?: number;
    maxAttempts?: number;
    invocationReason?: InvocationReason;
    isolated?: IsolatedWorkerSubstepOptions;
  },
): Promise<AgentResult> {
  const inlineSections: InlineContextSection[] = [...(options?.inlineContextSections ?? [])];
  const waivedSection = buildWaivedIssuesInlineSection(ctx, task.id);
  if (waivedSection) inlineSections.push(waivedSection);

  const parityCtx = await ctx.contextBuilder.buildContext('parity-verifier', PHASE.MIGRATION, task.id, {
    sourceFiles: task.sourceFiles,
    targetFiles: task.targetFiles,
    ...(task.facadeFiles && task.facadeFiles.length > 0 ? { readOnlyContextFiles: task.facadeFiles } : {}),
    ...taskScopePayload(task, ctx.config.source.path, ctx),
    ...(options?.priorIssues && options.priorIssues.length > 0 ? { priorIssues: options.priorIssues } : {}),
    ...(options?.priorAttempts && options.priorAttempts.length > 0 ? { priorAttempts: options.priorAttempts } : {}),
    ...(options?.lastResolution && (options.lastResolution.strategyApplied || options.lastResolution.notes)
      ? { lastResolution: options.lastResolution }
      : {}),
    ...(options?.modifiedFiles && options.modifiedFiles.length > 0 ? { modifiedFiles: options.modifiedFiles } : {}),
    ...(inlineSections.length > 0 ? { inlineContextSections: inlineSections } : {}),
  });
  const effectiveParityCtx = options?.isolated
    ? await options.isolated.workspace.rebaseContextFile(parityCtx.contextPath, parityCtx.outputPath)
    : parityCtx;
  const parityInv = buildInvocation(ctx, 'parity-verifier', effectiveParityCtx, PHASE.MIGRATION, task.id, task);
  if (options?.isolated) {
    const policy = options.isolated.workspace.createIsolationPolicy({
      requiresShellExecution: false,
      enforcementMode: options.isolated.enforcementMode ?? 'tool-restricted-no-shell',
    });
    parityInv.extensions = {
      ...parityInv.extensions,
      targetMcpConfig: undefined,
      targetKbDbPath: undefined,
      workingDirectory: options.isolated.workspace.targetDir,
      isolation: policy,
    };
  }
  if (options && (
    options.attemptNumber !== undefined
    || options.maxAttempts !== undefined
    || options.invocationReason !== undefined
  )) {
    parityInv.extensions = {
      ...parityInv.extensions,
      ...(options.attemptNumber !== undefined ? { attemptNumber: options.attemptNumber } : {}),
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
      ...(options.invocationReason !== undefined ? { invocationReason: options.invocationReason } : {}),
    };
  }
  let parityResult = await launchAgentWithInfraRetry(
    ctx,
    parityInv,
    signal,
  );
  if (
    !isUsableParityResult(parityResult) &&
    parityResult.extensions.outputParsed === false &&
    parityResult.extensions.failureKind === 'structured-output' &&
    !signal.aborted
  ) {
    ctx.logger.warn(
      `Parity-verifier structured output parse failed for ${task.id} ` +
      `(${parityResult.error ?? parityResult.extensions.parseError ?? 'unknown'}); retrying once`,
    );
    parityResult = await launchAgentWithInfraRetry(
      ctx,
      parityInv,
      signal,
    );
  }
  return parityResult;
}

export interface PrivateParityIssue {
  severity: 'critical' | 'major' | 'minor';
  description: string;
  details: string;
  sourceLocation: string;
  targetLocation?: string;
  suggestedFix?: string;
}

export interface PrivateParityResult {
  passed: boolean;
  issues: PrivateParityIssue[];
  notes?: string;
  error?: string;
}

function normalizeTargetRelativePath(targetRoot: string, rawPath: string): string {
  const resolvedRoot = resolve(targetRoot);
  const rel = isAbsolute(rawPath) ? relative(resolvedRoot, rawPath) : rawPath;
  return rel.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Speculative verification must not replace the canonical task's checkpointed
 * parity result. Returns structured parity details so seal recovery can pass
 * concrete issues to `parity-failure-resolver` when needed.
 */
export async function verifyPrivateParityDetailed(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  workspace: IsolatedTaskWorkspace,
  regressionScope?: PrivateParityRegressionScope,
): Promise<PrivateParityResult> {
  const inlineContextSections: InlineContextSection[] = [];
  let orderedChangedPaths: string[] = [];
  if (regressionScope) {
    const ownedPaths = [...task.targetFiles, ...(task.facadeFiles ?? [])]
      .map(p => normalizeTargetRelativePath(ctx.config.target.outputPath, p))
      .filter(Boolean);
    const isTaskOwned = (candidatePath: string): boolean => {
      const norm = normalizeTargetRelativePath(ctx.config.target.outputPath, candidatePath);
      return ownedPaths.some(owned => norm === owned || norm.startsWith(`${owned}/`));
    };
    const priorityPaths: string[] = [];
    const otherPaths: string[] = [];
    for (const p of regressionScope.changedPaths) {
      if (isTaskOwned(p)) priorityPaths.push(p);
      else otherPaths.push(p);
    }
    orderedChangedPaths = [...priorityPaths, ...otherPaths];

    let diffSection = '';
    if (
      regressionScope.previousTreeOid !== regressionScope.currentTreeOid &&
      orderedChangedPaths.length > 0
    ) {
      try {
        const MAX_DIFF_BYTES = 24_000;
        const diffParts: string[] = [];
        let truncated = false;
        let remainingBytes = MAX_DIFF_BYTES;

        if (priorityPaths.length > 0) {
          const primary = await ctx.targetChanges.diffTreesUnified(
            regressionScope.previousTreeOid,
            regressionScope.currentTreeOid,
            { paths: priorityPaths, maxBytes: remainingBytes },
          );
          if (primary.diff.trim().length > 0) {
            diffParts.push(primary.diff);
            remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(primary.diff, 'utf8'));
          }
          if (primary.truncated) truncated = true;
        }
        if (otherPaths.length > 0) {
          if (remainingBytes > 0) {
            const secondary = await ctx.targetChanges.diffTreesUnified(
              regressionScope.previousTreeOid,
              regressionScope.currentTreeOid,
              { paths: otherPaths, maxBytes: remainingBytes },
            );
            if (secondary.diff.trim().length > 0) {
              diffParts.push(secondary.diff);
            }
            if (secondary.truncated) truncated = true;
          } else {
            truncated = true;
          }
        }
        const combinedDiff = diffParts.join('\n');
        if (combinedDiff.trim().length > 0) {
          diffSection = `\n\nUnified diff of post-verification changes:\n\`\`\`diff\n${combinedDiff}\n\`\`\`` +
            (truncated ? '\n(Diff truncated — inspect modified files directly if needed.)' : '');
        }
      } catch {
        // Best-effort diff attachment; fall back to path list below.
      }
    }
    const actor = regressionScope.candidateTaskId ? ` by ${regressionScope.candidateTaskId}` : '';
    const pathList = orderedChangedPaths.length > 0
      ? orderedChangedPaths.join(', ')
      : '(none)';
    inlineContextSections.push({
      title: 'Targeted Regression Revalidation Scope',
      content:
        `Task ${task.id} already passed parity verification earlier. Reason for targeted revalidation: ${regressionScope.reason}.\n` +
        `Changed paths${actor}: ${pathList}.\n` +
        'Check ONLY whether these changes introduced a regression in this task\'s behavior, invariants, or public contract. ' +
        'Do NOT re-audit unrelated unchanged code from scratch.' +
        diffSection,
    });
  }
  const result = await invokeParityVerifier(ctx, task, signal, {
    ...(inlineContextSections.length > 0 ? { inlineContextSections } : {}),
    ...(orderedChangedPaths.length > 0 ? { modifiedFiles: orderedChangedPaths } : {}),
    isolated: { workspace, enforcementMode: ctx.targetChanges.nativeGit ? 'os-sandbox' : 'tool-restricted-no-shell' },
  });
  if (!isUsableParityResult(result)) {
    return {
      passed: false,
      issues: [],
      error: result.error ?? result.extensions.parseError ?? `Unusable parity verifier result for ${task.id}`,
    };
  }
  const output = ParityVerifierSchema.parse(result.extensions.structuredOutput);
  return {
    passed: getQualityGateMode(ctx) !== 'enforce' || passesTaskParity(output),
    issues: output.issues,
    ...(output.notes ? { notes: output.notes } : {}),
  };
}

/** Speculative verification must not replace the canonical task's checkpointed parity result. */
export async function verifyPrivateParity(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  workspace: IsolatedTaskWorkspace,
  regressionScope?: PrivateParityRegressionScope,
): Promise<boolean> {
  const detailed = await verifyPrivateParityDetailed(ctx, task, signal, workspace, regressionScope);
  return detailed.passed;
}

/**
 * Execute one bounded `parity-failure-resolver` attempt on the active target
 * workspace when a post-integration semantic edit triggers a parity failure
 * during `epoch-N-commit`.
 */
export async function runSealParityRecoveryAttempt(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  options: {
    epoch: number;
    attempt: number;
    maxAttempts: number;
    parityResult: PrivateParityResult;
    validationFailure?: string;
  },
): Promise<{ recovered: boolean }> {
  const { epoch, attempt, maxAttempts, parityResult, validationFailure } = options;
  assertBudgetAvailable(ctx, PHASE.MIGRATION, 'Iterative Migration', `seal parity recovery for ${task.id}`);

  const issueLines = parityResult.issues.map(
    (issue, idx) => `${idx + 1}. [${issue.severity}] ${issue.description} (source: ${issue.sourceLocation}${issue.targetLocation ? `, target: ${issue.targetLocation}` : ''})`,
  );
  const issueSummary = issueLines.length > 0
    ? issueLines.join('; ')
    : (parityResult.error ?? parityResult.notes ?? `Final epoch seal parity failed for ${task.id}`);
  const failureReport =
    `Epoch ${epoch} seal parity regression recovery (attempt ${attempt}/${maxAttempts}) for ${task.id} after post-integration edits.\n` +
    `Parity failure summary: ${issueSummary}` +
    (validationFailure ? `\nPrevious recovery validation failure: ${validationFailure}` : '') +
    '\nFix the parity regression in the target codebase while keeping build, lint, and tests passing.';

  const remediation = buildRemediationContext({
    failureKind: 'parity',
    failureSummary: failureReport,
    taskId: task.id,
    wave: epoch,
    check: 'epoch-seal-parity',
    artifactPaths: [...new Set([...task.sourceFiles, ...task.targetFiles])],
    expectedSuccessCondition: `Parity checks, build, lint, and tests pass for ${task.id} at Epoch ${epoch} seal`,
  });
  if (parityResult.issues.length > 0) {
    remediation.parityIssues = parityResult.issues;
  }

  await recordRetryTarget(ctx, {
    scope: 'parity',
    attempt,
    maxAttempts,
    taskId: task.id,
    wave: epoch,
    check: 'epoch-seal-parity',
    summary: issueSummary,
  });

  const resolverInlineSections = await buildResolverInlineContextSections({
    parityIssues: parityResult.issues,
    sourceRoot: ctx.config.source.path,
    targetRoot: ctx.config.target.outputPath,
    projectRoot: ctx.projectRoot,
  });
  resolverInlineSections.push({
    title: `Epoch ${epoch} Seal Parity Regression Recovery`,
    content:
      `This recovery runs during Epoch ${epoch} seal after post-integration edits introduced a parity regression on ${task.id}. ` +
      'Repair the regression cleanly without breaking existing build, lint, or workspace test checks.',
  });

  const preRecoveryTree = await ctx.targetChanges.captureSnapshotTree();
  const recoveryCtx = await ctx.contextBuilder.buildContext('parity-failure-resolver', PHASE.MIGRATION, task.id, {
    failureReport,
    sourceFiles: task.sourceFiles,
    targetFiles: task.targetFiles,
    ...(task.facadeFiles && task.facadeFiles.length > 0 ? { readOnlyContextFiles: task.facadeFiles } : {}),
    attemptNumber: attempt,
    ...taskScopePayload(task, ctx.config.source.path, ctx),
    remediationContext: toAgentRemediationContext(remediation),
    inlineContextSections: resolverInlineSections,
  });
  const recoveryInv = buildInvocation(ctx, 'parity-failure-resolver', recoveryCtx, PHASE.MIGRATION, task.id, task);
  recoveryInv.extensions = {
    ...recoveryInv.extensions,
    attemptNumber: attempt,
    maxAttempts,
    invocationReason: 'parity-recovery',
  };

  const recoveryResult = await launchAgentWithInfraRetry(ctx, recoveryInv, signal);
  const postRecoveryTree = await ctx.targetChanges.captureSnapshotTree();
  const treeChanged = postRecoveryTree !== preRecoveryTree;
  const reviewable = recoveryResult.extensions.structuredStatus === 'needs-review' && treeChanged;
  if ((!recoveryResult.success && !reviewable) || !treeChanged) {
    if (treeChanged) {
      await ctx.targetChanges.restoreSnapshotTree(preRecoveryTree);
    }
    ctx.logger.warn(
      `Epoch ${epoch} seal parity recovery attempt ${attempt}/${maxAttempts} failed or made no target edits for ${task.id}: ${recoveryResult.error ?? 'no target tree changes'}`,
    );
    return { recovered: false };
  }

  await syncTransactionAddedTargetModules(
    ctx.config.target.language,
    ctx.config.target.outputPath,
    ctx.targetChanges,
    ctx.logger,
    ctx.config.languages,
  );
  return { recovered: true };
}

export async function runParitySubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  isolated?: IsolatedWorkerSubstepOptions,
  ownershipBlocker?: OwnershipBlocker,
): Promise<void> {
  const parityResult = await invokeParityVerifier(ctx, task, signal, {
    isolated,
    ...(ownershipBlocker && { inlineContextSections: [{
      title: 'Ownership blocker reported by migrator (verify independently)',
      content: JSON.stringify(ownershipBlocker),
    }] }),
  });
  await storeParityResult(ctx, parityResult, task.id);
  if (!isUsableParityResult(parityResult)) {
    assertPhaseSuccess({
      phase: 4, name: 'Iterative Migration', success: false, duration: 0,
      error: parityResult.error ?? `Required parity verification failed for ${task.id}`,
      exitCode: parityResult.exitCode ?? undefined,
      stderr: parityResult.stderr,
    });
  }
}

export async function runTestWriterSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  const resolvedTestCommand = await resolveTaskCommand(ctx, 'test', task);
  const testCtx = await ctx.contextBuilder.buildContext('test-writer', PHASE.MIGRATION, task.id, {
    sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
    testType: 'unit',
    ...(resolvedTestCommand ? { testCommand: resolvedTestCommand } : {}),
    ...taskScopePayload(task, ctx.config.source.path, ctx),
  });
  const testInv = buildInvocation(ctx, 'test-writer', testCtx, PHASE.MIGRATION, task.id, task);
  const backoff = ctx.config.agent.rateLimitBackoff;
  const maxTestWriterAttempts = Math.max(1, Math.min(2, ctx.config.execution.maxRetriesPerTask));
  const retryExec = new RetryExecutor(
    invocation => launchAgentWithEvents(ctx, invocation, signal),
    ctx.logger,
    { rateLimitGate: ctx.launcher.getRateLimitGate?.() },
  );
  const testResult = await retryExec.executeWithRetry(testInv, {
    maxAttempts: maxTestWriterAttempts,
    maxInfraRetries: backoff.maxRetries,
    initialDelayMs: backoff.initialDelayMs === 0 ? 0 : undefined,
    maxDelayMs: backoff.maxDelayMs,
    signal,
    onRetry: async (attempt, error) => {
      await recordRetryTarget(ctx, {
        scope: 'task',
        attempt,
        maxAttempts: maxTestWriterAttempts,
        taskId: task.id,
        check: 'test-writer',
        summary: error,
      });
    },
  });
  if (!testResult.success) {
    assertPhaseSuccess({
      phase: 4, name: 'Iterative Migration', success: false, duration: 0,
      error: testResult.error ?? `Required test-writer failed for ${task.id}`,
      exitCode: testResult.exitCode ?? undefined,
      stderr: testResult.stderr,
    });
  }
}

export interface ParityResolveRoundOutput {
  ownershipBlocker?: OwnershipBlocker;
  status: 'skipped' | 'passed' | 'scope-reduced' | 'needs-recheck' | 'retry-next' | 'halted';
  /** Blocking issue fingerprints captured before this round's resolver ran. */
  priorBlockingFingerprints?: string[];
  /** Snapshot of parity issues before this round's resolver ran (for recheck priorIssues). */
  priorIssues?: Array<Record<string, unknown>>;
  /** Accumulated prior recovery attempts from earlier rounds. */
  priorAttempts?: PriorRecoveryAttempt[];
  /** Files modified by parity-failure-resolver in this round. */
  modifiedFiles?: string[];
  /** Strategy and notes reported by parity-failure-resolver in this round. */
  lastResolution?: { strategyApplied?: string; notes?: string };
  /** Whether parity-failure-resolver edited at least one file in this round. */
  resolverModifiedFiles?: boolean;
  /** Shadow-Git tree OID captured immediately before parity-failure-resolver ran. */
  preResolveTree?: string;
  /** Shadow-Git tree OID captured immediately after parity-failure-resolver completed. */
  postResolveTree?: string;
}

export interface ParityRecheckRoundOutput {
  status: 'skipped' | 'passed' | 'failed' | 'halted';
  /** Updated prior recovery attempts including this round (when status === 'failed'). */
  priorAttempts?: PriorRecoveryAttempt[];
  /** Blocking issue fingerprints after this round's recheck. */
  blockingFingerprints?: string[];
}

/**
 * Execute a single serial `parity-failure-resolver` attempt for a task failing parity.
 * Returns structured round metadata suitable for persistence in Cadre step outputs
 * so the subsequent read-only `parity-recheck` step can run in parallel and resume cleanly.
 */
export async function runParityResolveAttempt(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  options: {
    attempt: number;
    maxAttempts: number;
    priorAttempts?: PriorRecoveryAttempt[];
    priorBlockingFingerprints?: string[];
    isolated?: IsolatedWorkerSubstepOptions;
    exclusive?: boolean;
    isolatedHandoff?: OwnershipBlocker;
  },
): Promise<ParityResolveRoundOutput> {
  const { attempt, maxAttempts } = options;
  const priorAttempts = options.priorAttempts ?? [];
  const storedParityResult = resolveParityResult(ctx, task.id);
  const parityIssues = storedParityResult?.issues ?? [];
  const reported = storedParityResult?.ownershipBlocker;
  const ws = options.isolated?.workspace;
  const blocker = reported && ws ? canonicalBlocker(reported, ctx.config.target.outputPath, ws.targetDir) : reported;
  const handoff = options.isolatedHandoff;
  const authorized = ws ? blocker && handoff && blocker.entryPoint === handoff.entryPoint && blocker.facadeFile === handoff.facadeFile &&
    (blocker.relatedFiles ?? []).every(f => handoff.relatedFiles?.includes(f)) : options.exclusive;
  if (blocker && (!authorized || priorAttempts.some(a => a.ownershipRepair))) {
    await raiseTerminalExhaustion(ctx, {
      reasonCode: 'parity-non-minor-exhausted', taskId: task.id, check: 'ownership-repair',
      summary: `Cannot grant another exclusive repair for ${blocker.entryPoint}: ${blocker.reason}`,
    });
  }
  const blockingFingerprints = options.priorBlockingFingerprints
    ?? [...fingerprintBlockingParityIssues(parityIssues)];
  const issueSummary = getParityIssueSummary(ctx, task.id);
  const enrichedSummary = issueSummary
    ? `Parity verification failed for ${task.id}: ${issueSummary}`
    : `Parity verification failed for ${task.id}`;
  const parityRemediation = buildRemediationContext({
    failureKind: 'parity',
    failureSummary: enrichedSummary,
    taskId: task.id,
    check: 'parity-verifier',
    artifactPaths: [...task.sourceFiles, ...task.targetFiles],
    expectedSuccessCondition: `Parity checks pass for ${task.id}`,
  });
  parityRemediation.parityIssues = parityIssues;
  if (priorAttempts.length > 0) parityRemediation.priorAttempts = [...priorAttempts];

  await recordRetryTarget(ctx, {
    scope: 'parity',
    attempt,
    maxAttempts,
    taskId: task.id,
    check: 'parity-verifier',
    summary: enrichedSummary,
  });

  const resolverInlineSections = await buildResolverInlineContextSections({
    parityIssues,
    sourceRoot: ctx.config.source.path,
    targetRoot: options.isolated?.workspace.targetDir ?? ctx.config.target.outputPath,
    projectRoot: ctx.projectRoot,
  });

  let preResolveTree: string | undefined;
  let repairFiles: string[] | undefined;
  let beforeRepair: ReadonlyMap<string, TreeEntry> | undefined;
  if (blocker) {
    preResolveTree = await (ws?.captureTree() ?? ctx.targetChanges.captureSnapshotTree());
    beforeRepair = await ctx.targetChanges.getTreeEntries(preResolveTree);
    if (ws) {
      const owned = new Set(task.targetFiles.map(f => resolve(ctx.config.target.outputPath, f)));
      const initialDiff = await ctx.targetChanges.diffTrees(ws.baseTreeOid, preResolveTree);
      if (initialDiff.allChanged.some(f => !owned.has(resolve(ctx.config.target.outputPath, f)))) {
        throw new Error(`Migrator changed files outside declared ownership before repair of ${task.id}`);
      }
    }
    repairFiles = ownershipRepairFiles(ctx, task, blocker, beforeRepair);
    resolverInlineSections.push({
      title: 'Exclusive ownership repair (exact write scope)',
      content: `${JSON.stringify(blocker)}\nRepair the underlying state used by the contracted public entry point. ` +
        'Use only the Writable Target Files, preserve public contracts and add or update focused tests exercising the real entry point. ' +
        'Do not waive the blocker, create a second source of state, or defer the implementation to later tasks. ' +
        'You MUST set scopeReduced to false on an exclusive ownership repair because self-waivers are rejected and independent parity verification always re-checks the full task and any out-of-scope collaborator findings (explain collaborator boundaries in notes).',
    });
  } else {
    try {
      preResolveTree = await (options.isolated?.workspace.captureTree() ?? ctx.targetChanges.captureSnapshotTree());
    } catch (err) {
      ctx.logger.warn(
        `Failed to capture pre-resolver target snapshot for ${task.id}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const recoveryCtx = await ctx.contextBuilder.buildContext('parity-failure-resolver', PHASE.MIGRATION, task.id, {
    failureReport: enrichedSummary,
    sourceFiles: task.sourceFiles,
    targetFiles: repairFiles ?? task.targetFiles,
    ...(task.facadeFiles?.length ? { readOnlyContextFiles: task.facadeFiles.filter(
      f => !repairFiles?.includes(resolve(ctx.config.target.outputPath, f)),
    ) } : {}),
    attemptNumber: attempt,
    ...taskScopePayload(task, ctx.config.source.path, ctx),
    remediationContext: toAgentRemediationContext(parityRemediation),
    ...(resolverInlineSections.length > 0 ? { inlineContextSections: resolverInlineSections } : {}),
  });
  const effectiveRecoveryCtx = options.isolated
    ? await options.isolated.workspace.rebaseContextFile(recoveryCtx.contextPath, recoveryCtx.outputPath)
    : recoveryCtx;
  const recoveryInv = buildInvocation(ctx, 'parity-failure-resolver', effectiveRecoveryCtx, PHASE.MIGRATION, task.id, task);
  recoveryInv.extensions = {
    ...recoveryInv.extensions,
    attemptNumber: attempt,
    maxAttempts,
    invocationReason: 'parity-recovery',
    ...(options.isolated
      ? {
          targetMcpConfig: undefined,
          targetKbDbPath: undefined,
          workingDirectory: options.isolated.workspace.targetDir,
          isolation: options.isolated.workspace.createIsolationPolicy({
            requiresShellExecution: options.isolated.enforcementMode !== 'tool-restricted-no-shell',
            enforcementMode: options.isolated.enforcementMode,
          }),
        }
      : {}),
  };
  const recoveryResult = await launchAgentWithInfraRetry(ctx, recoveryInv, signal);
  const isNeedsReview = recoveryResult.extensions.structuredStatus === 'needs-review';
  const structuredOutputFiles = Array.isArray(recoveryResult.extensions.structuredOutput?.['outputFiles'])
    ? (recoveryResult.extensions.structuredOutput['outputFiles'] as unknown[]).filter(
        (file): file is string => typeof file === 'string' && file.length > 0,
      )
    : [];
  let resolverOutputFiles = [...new Set([
    ...(recoveryResult.extensions.outputFiles ?? []),
    ...structuredOutputFiles,
  ])];
  let postResolveTree: string | undefined;
  if (repairFiles && beforeRepair && blocker) {
    postResolveTree = await (ws?.captureTree() ?? ctx.targetChanges.captureSnapshotTree());
    resolverOutputFiles = checkOwnershipRepairDiff(ctx.config.target.outputPath, repairFiles, beforeRepair,
      await ctx.targetChanges.getTreeEntries(postResolveTree));
    const reviewable = isNeedsReview && recoveryResult.exitCode === 0 && !recoveryResult.timedOut;
    if ((!recoveryResult.success && !reviewable) || !resolverOutputFiles.length) {
      const notes = recoveryResult.extensions.structuredOutput?.notes;
      await raiseTerminalExhaustion(ctx, {
        reasonCode: 'parity-non-minor-exhausted', taskId: task.id, check: 'ownership-repair',
        summary: `Exclusive repair failed for ${blocker.entryPoint}: ${typeof notes === 'string' ? notes : recoveryResult.error ?? blocker.reason}`,
      });
    }
    const testCommand = await resolveTaskCommand(ctx, 'test', task, ws?.targetDir);
    if (ws && !testCommand) throw new Error(`No unit or target test command configured for isolated ownership repair of ${task.id}`);
    if (!ws && testCommand) {
      const tested = await runCommand(ctx, 'test', testCommand, task.id, signal);
      if (!tested.success) {
        await raiseTerminalExhaustion(ctx, {
          reasonCode: 'parity-non-minor-exhausted', taskId: task.id, check: 'ownership-repair-test',
          summary: tested.error ?? `Ownership repair tests failed for ${blocker.entryPoint}`,
        });
      }
      if (!await ctx.targetChanges.matchesSnapshotTree(postResolveTree)) {
        throw new Error(`Ownership repair tests changed the managed target for ${task.id}`);
      }
    }
  }
  const resolverModifiedFiles = resolverOutputFiles.length > 0;

  if (resolverReducedScope(recoveryResult)) {
    const waiversPolicy = resolveMigrationPolicy(ctx.config).waivers;
    if (waiversPolicy === 'disallow' || Boolean(blocker) || priorAttempts.some(a => a.ownershipRepair)) {
      ctx.logger.warn(
        `Rejected parity-failure-resolver self-waiver (scopeReduced=true) for ${task.id}: an ownership repair or strict waiver policy requires independent verification`,
      );
      if (!resolverModifiedFiles) {
        return { status: 'halted', resolverModifiedFiles: false };
      }
    } else {
      if (waiversPolicy === 'record-and-report') {
        ctx.logger.warn(
          `[WAIVER] Resolver adjudicated remaining issues as out-of-scope for ${task.id} (policy.waivers="record-and-report")`,
        );
      } else {
        ctx.logger.info(`Resolver adjudicated remaining issues as out-of-scope for ${task.id}`);
      }
      const structured = recoveryResult.extensions.structuredOutput as Record<string, unknown> | undefined;
      const rationaleParts = [
        typeof structured?.['strategyApplied'] === 'string' ? structured['strategyApplied'].trim() : '',
        typeof structured?.['notes'] === 'string' ? structured['notes'].trim() : '',
      ].filter(Boolean);
      await recordScopeReducedWaiver(ctx, task.id, rationaleParts.join(' — ') || undefined);
      return { status: 'scope-reduced', resolverModifiedFiles };
    }
  }
  if (!recoveryResult.success) {
    if (isNeedsReview && resolverModifiedFiles) {
      ctx.logger.info(
        `Parity-failure-resolver modified target file(s) for ${task.id} before returning needs-review ` +
        `on attempt ${attempt} — re-verifying parity to refresh issue state`,
      );
    } else if (!resolverModifiedFiles) {
      ctx.logger.warn(
        `Parity-failure-resolver made no edits for ${task.id} on attempt ${attempt}; halting retries to avoid no-op loop`,
      );
      return { status: 'halted', resolverModifiedFiles: false };
    } else {
      ctx.logger.warn(`Parity-failure-resolver failed for ${task.id} on attempt ${attempt}`);
      return {
        status: 'retry-next',
        resolverModifiedFiles,
        priorBlockingFingerprints: blockingFingerprints,
        ...(priorAttempts.length > 0 ? { priorAttempts: priorAttempts.map(a => ({ ...a })) } : {}),
      };
    }
  }

  if (preResolveTree && !postResolveTree) {
    try {
      postResolveTree = await (options.isolated?.workspace.captureTree() ?? ctx.targetChanges.captureSnapshotTree());
    } catch (err) {
      ctx.logger.warn(
        `Failed to capture post-resolver target snapshot for ${task.id}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const structuredOutput = recoveryResult.extensions.structuredOutput as Record<string, unknown> | undefined;
  const strategyApplied = typeof structuredOutput?.['strategyApplied'] === 'string' && structuredOutput['strategyApplied'].trim().length > 0
    ? structuredOutput['strategyApplied'].trim()
    : undefined;
  const resolverNotes = typeof structuredOutput?.['notes'] === 'string' && structuredOutput['notes'].trim().length > 0
    ? structuredOutput['notes'].trim()
    : undefined;
  const lastResolution = (strategyApplied || resolverNotes)
    ? {
        ...(strategyApplied ? { strategyApplied } : {}),
        ...(resolverNotes ? { notes: resolverNotes } : {}),
      }
    : undefined;

  return {
    status: 'needs-recheck',
    ...(blocker && { ownershipBlocker: blocker }),
    resolverModifiedFiles,
    priorBlockingFingerprints: blockingFingerprints,
    priorIssues: parityIssues.map(issue => ({ ...issue })),
    ...(priorAttempts.length > 0 ? { priorAttempts: priorAttempts.map(a => ({ ...a })) } : {}),
    ...(lastResolution ? { lastResolution } : {}),
    ...(resolverOutputFiles.length > 0 ? { modifiedFiles: resolverOutputFiles } : {}),
    ...(preResolveTree ? { preResolveTree } : {}),
    ...(postResolveTree ? { postResolveTree } : {}),
  };
}

/**
 * Execute a single read-only `parity-recheck` invocation after a resolver round.
 * Safe to invoke concurrently across sibling tasks once the module tree is synced.
 */
export async function runParityRecheckAttempt(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  options: {
    attempt: number;
    maxAttempts: number;
    resolveOutput: ParityResolveRoundOutput;
    isolated?: IsolatedWorkerSubstepOptions;
  },
): Promise<ParityRecheckRoundOutput> {
  const { attempt, maxAttempts, resolveOutput } = options;
  if (resolveOutput.ownershipBlocker && options.isolated) {
    const ws = options.isolated.workspace;
    const tree = await ws.captureTree();
    const command = await resolveTaskCommand(ctx, 'test', task, ws.targetDir);
    if (!command) throw new Error(`No unit or target test command configured for isolated ownership repair of ${task.id}`);
    const test = await runCommand(ctx, 'test', command, task.id, signal, ws.targetDir);
    if (!test.success || !await ws.matchesTree(tree)) {
      await raiseTerminalExhaustion(ctx, { reasonCode: 'parity-non-minor-exhausted', taskId: task.id, check: 'ownership-repair-test',
        summary: test.error ?? `Ownership repair test changed managed files for ${task.id}` });
    }
  }
  const priorAttempts = resolveOutput.priorAttempts ?? [];
  const recheckInlineSections = await buildRecheckInlineContextSections({
    priorIssues: (resolveOutput.priorIssues ?? []) as Array<{
      severity?: string;
      sourceLocation?: string;
      targetLocation?: string;
    }>,
    sourceRoot: ctx.config.source.path,
    targetRoot: options.isolated?.workspace.targetDir ?? ctx.config.target.outputPath,
    projectRoot: ctx.projectRoot,
    targetChanges: ctx.targetChanges,
    preResolveTree: resolveOutput.preResolveTree,
    postResolveTree: resolveOutput.postResolveTree,
  });
  if (resolveOutput.ownershipBlocker) {
    recheckInlineSections.push({
      title: 'Verify the public entry point after exclusive ownership repair',
      content: `${JSON.stringify(resolveOutput.ownershipBlocker)}\nVerify the full task and inspect tests invoking the public entry point. ` +
        'Passing helper tests alone is not evidence that the public path works. Report ownershipBlocker again if still unresolved.',
    });
  }

  const reParityResult = await invokeParityVerifier(ctx, task, signal, {
    ...(!resolveOutput.ownershipBlocker && resolveOutput.priorIssues && resolveOutput.priorIssues.length > 0
      ? { priorIssues: resolveOutput.priorIssues }
      : {}),
    ...(priorAttempts.length > 0 ? { priorAttempts: priorAttempts.map(a => ({ ...a })) } : {}),
    ...(resolveOutput.lastResolution ? { lastResolution: resolveOutput.lastResolution } : {}),
    ...(resolveOutput.modifiedFiles && resolveOutput.modifiedFiles.length > 0
      ? { modifiedFiles: resolveOutput.modifiedFiles }
      : {}),
    ...(recheckInlineSections.length > 0 ? { inlineContextSections: recheckInlineSections } : {}),
    attemptNumber: attempt + 1,
    maxAttempts: maxAttempts + 1,
    invocationReason: 'parity-recheck',
    ...(options.isolated ? { isolated: options.isolated } : {}),
  });
  if (!isUsableParityResult(reParityResult)) {
    assertPhaseSuccess({
      phase: 4, name: 'Iterative Migration', success: false, duration: 0,
      error: reParityResult.error ?? `Parity re-verification failed for ${task.id}`,
      exitCode: reParityResult.exitCode ?? undefined,
      stderr: reParityResult.stderr,
    });
  }
  await storeParityResult(ctx, reParityResult, task.id);
  if (checkParityResult(ctx, task.id)) {
    ctx.logger.info(`Parity recovered for ${task.id} on attempt ${attempt}`);
    return { status: 'passed' };
  }

  const storedResult = resolveParityResult(ctx, task.id);
  if (resolveOutput.ownershipBlocker && storedResult?.ownershipBlocker) {
    await raiseTerminalExhaustion(ctx, {
      reasonCode: 'parity-non-minor-exhausted', taskId: task.id, check: 'ownership-repair',
      summary: `Exclusive repair did not resolve ${storedResult.ownershipBlocker.entryPoint}: ${storedResult.ownershipBlocker.reason}`,
    });
  }
  const currentBlockingFingerprints = fingerprintBlockingParityIssues(storedResult?.issues ?? []);
  const previousBlockingFingerprints = new Set(resolveOutput.priorBlockingFingerprints ?? []);
  if (
    attempt >= 2 &&
    previousBlockingFingerprints.size > 0 &&
    currentBlockingFingerprints.size >= previousBlockingFingerprints.size &&
    [...previousBlockingFingerprints].every(fp => currentBlockingFingerprints.has(fp))
  ) {
    ctx.logger.warn(
      `Parity blocking issues stagnated for ${task.id} on attempt ${attempt}; halting retries`,
    );
    return {
      status: 'halted',
      blockingFingerprints: [...currentBlockingFingerprints],
    };
  }

  const unresolvedIssues = (storedResult?.issues ?? [])
    .filter(i => i.severity !== 'minor')
    .map(i => i.description);
  const strategyApplied = resolveOutput.lastResolution?.strategyApplied;
  const resolverNotes = resolveOutput.lastResolution?.notes;
  const nextPriorAttempts: PriorRecoveryAttempt[] = [
    ...priorAttempts,
    {
      attempt,
      ...(resolveOutput.ownershipBlocker && { ownershipRepair: true }),
      issueCount: storedResult?.issues?.length ?? 0,
      unresolvedIssues,
      ...(strategyApplied ? { strategyApplied } : {}),
      ...(resolverNotes ? { resolverNotes } : {}),
      fullIssues: storedResult?.issues,
    },
  ];
  return {
    status: 'failed',
    priorAttempts: nextPriorAttempts,
    blockingFingerprints: [...currentBlockingFingerprints],
  };
}

/**
 * Enforce terminal parity gate exhaustion when a task did not recover parity.
 */
export async function enforceParityGateOutcome(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  maxAttempts: number,
  parityPassed: boolean,
): Promise<void> {
  if (parityPassed) return;
  if (hasNonMinorParityIssues(ctx, task.id)) {
    await raiseTerminalExhaustion(ctx, {
      reasonCode: 'parity-non-minor-exhausted',
      taskId: task.id,
      check: 'parity-verifier',
      summary: `Parity still has blocking issues after ${maxAttempts} attempt(s)`,
    });
  }
  ctx.logger.info(`Parity for ${task.id} has only minor issues after retries, proceeding`);
}

export async function runParityGateSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  exclusive = false,
): Promise<void> {
  const gateMode = getQualityGateMode(ctx);
  const maxParityRetries = ctx.config.execution.maxRetriesPerTask;
  let parityPassed = checkParityResult(ctx, task.id);

  if (!parityPassed && gateMode === 'enforce') {
    let priorAttempts: PriorRecoveryAttempt[] = [];
    let priorBlockingFingerprints = [
      ...fingerprintBlockingParityIssues(resolveParityResult(ctx, task.id)?.issues ?? []),
    ];
    for (let attempt = 1; attempt <= maxParityRetries; attempt++) {
      const resolveOut = await runParityResolveAttempt(ctx, task, signal, {
        attempt,
        exclusive,
        maxAttempts: maxParityRetries,
        priorAttempts,
        priorBlockingFingerprints,
      });
      if (resolveOut.status === 'scope-reduced') {
        parityPassed = true;
        break;
      }
      if (resolveOut.status === 'halted') {
        break;
      }
      if (resolveOut.status === 'retry-next') {
        priorBlockingFingerprints = resolveOut.priorBlockingFingerprints ?? priorBlockingFingerprints;
        continue;
      }

      if (resolveOut.resolverModifiedFiles) {
        await syncTargetModuleTree(
          ctx.config.target.language,
          ctx.config.target.outputPath,
          ctx.logger,
          undefined, ctx.config.languages,
        );
      }

      const recheckOut = await runParityRecheckAttempt(ctx, task, signal, {
        attempt,
        maxAttempts: maxParityRetries,
        resolveOutput: resolveOut,
      });
      if (recheckOut.status === 'passed') {
        parityPassed = true;
        break;
      }
      if (recheckOut.status === 'halted') {
        break;
      }
      priorBlockingFingerprints = recheckOut.blockingFingerprints ?? priorBlockingFingerprints;
      priorAttempts = recheckOut.priorAttempts ?? priorAttempts;
    }
    await enforceParityGateOutcome(ctx, task, maxParityRetries, parityPassed);
  } else if (!parityPassed) {
    ctx.logger.warn(`Parity check failed for ${task.id}, deferring enforcement (qualityPolicy=${ctx.config.pipeline.migration.qualityPolicy})`);
  }
}

export async function runMinorRepassSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  if (ctx.config.pipeline.migration.minorRepass !== true) return;
  const currentResult = ctx.parityResults.get(task.id);
  if (currentResult && currentResult.status !== 'needs-review' &&
    currentResult.issues.length > 0 && currentResult.issues.every(i => i.severity === 'minor')) {
    ctx.logger.info(`${task.id} has ${currentResult.issues.length} minor parity issue(s) — running code-migrator once more`);
    const minorDescriptions = currentResult.issues.map(i => i.description).join('; ');
    const minorRemediation = buildRemediationContext({
      failureKind: 'parity-minor', failureSummary: `Minor parity issues: ${minorDescriptions}`,
      taskId: task.id, check: 'parity-verifier',
      artifactPaths: [...task.sourceFiles, ...task.targetFiles],
      expectedSuccessCondition: `All minor parity issues resolved for ${task.id}`,
    });
    const repassCtx = await ctx.contextBuilder.buildContext('code-migrator', PHASE.MIGRATION, task.id, {
      sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
      ...(task.facadeFiles && task.facadeFiles.length > 0 ? { readOnlyContextFiles: task.facadeFiles } : {}),
      ...taskScopePayload(task, ctx.config.source.path, ctx),
      remediationContext: toAgentRemediationContext(minorRemediation),
    });
    const preRepassTree = await ctx.targetChanges.captureSnapshotTree();
    const repassInv = buildInvocation(ctx, 'code-migrator', repassCtx, PHASE.MIGRATION, task.id, task);
    repassInv.extensions = {
      ...repassInv.extensions,
      attemptNumber: 1,
      maxAttempts: 1,
      invocationReason: 'minor-repass',
    };
    const repassResult = await launchAgentWithInfraRetry(
      ctx,
      repassInv,
      signal,
    );
    if (repassResult.success) {
      const repassModifiedFiles = repassResult.extensions.outputFiles ?? [];
      const reParityResult = await invokeParityVerifier(ctx, task, signal, {
        priorIssues: currentResult.issues.map(issue => ({ ...issue })),
        ...(repassModifiedFiles.length > 0 ? { modifiedFiles: repassModifiedFiles } : {}),
        attemptNumber: 1,
        maxAttempts: 1,
        invocationReason: 'minor-repass',
      });
      if (!isUsableParityResult(reParityResult)) {
        await ctx.targetChanges.restoreSnapshotTree(preRepassTree);
        assertPhaseSuccess({
          phase: 4, name: 'Iterative Migration', success: false, duration: 0,
          error: reParityResult.error ?? `Minor re-pass verification failed for ${task.id}`,
          exitCode: reParityResult.exitCode ?? undefined,
          stderr: reParityResult.stderr,
        });
      }
      await storeParityResult(ctx, reParityResult, task.id);
      const repassParity = ctx.parityResults.get(task.id);
      if (reParityResult.success && (repassParity?.parity === 'pass' || (repassParity && repassParity.issues.length === 0))) {
        ctx.logger.info(`Minor parity issues fully resolved for ${task.id}`);
      } else if (reParityResult.success && repassParity && repassParity.issues.every(i => i.severity === 'minor')) {
        ctx.logger.info(`${task.id} still has ${repassParity.issues.length} minor issue(s) — accepting`);
      } else {
        ctx.logger.warn(`${task.id} re-pass left unresolved parity issues - reverting`);
        await ctx.targetChanges.restoreSnapshotTree(preRepassTree);
        ctx.parityResults.set(task.id, currentResult);
      }
    } else {
      await ctx.targetChanges.restoreSnapshotTree(preRepassTree);
      ctx.logger.warn(`Code-migrator re-pass failed for ${task.id} — proceeding with existing minor issues`);
    }
  }
}

export async function runFormatSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  if (!ctx.config.target.formatCommand) return;
  const formatResult = await runCommand(
    ctx, 'format', ctx.config.target.formatCommand, task.id, signal,
  );
  if (!formatResult.success) ctx.logger.warn(`Format failed for ${task.id}: ${formatResult.error ?? 'unknown'}`);
}

async function runGatedCommandSubstep(
  ctx: MigrationFlowContext,
  label: 'build' | 'lint' | 'test',
  command: string | undefined,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  if (!command) return;
  const gateMode = getQualityGateMode(ctx);
  if (gateMode === 'enforce') {
    await runCommandWithRecovery(ctx, label, command, task, { signal });
  } else if (gateMode === 'advisory') {
    const result = await runCommand(ctx, label, command, task.id, signal);
    if (!result.success) {
      const capitalized = `${label[0]!.toUpperCase()}${label.slice(1)}`;
      ctx.logger.warn(`${capitalized} check failed for ${task.id}, deferring enforcement`);
    }
  }
}

export async function runBuildSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  await runGatedCommandSubstep(ctx, 'build', await resolveTaskCommand(ctx, 'build', task), task, signal);
}

export async function runLintSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  await runGatedCommandSubstep(ctx, 'lint', ctx.config.target.lintCommand, task, signal);
}

export async function runTestSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  await runGatedCommandSubstep(ctx, 'test', await resolveTaskCommand(ctx, 'test', task), task, signal);
}

// ─── Shared Wave / Epoch Validation Failure Recovery ───────────────────

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function diagnosticMentionsPath(normalizedText: string, candidatePath: string): boolean {
  if (!candidatePath) return false;
  const escaped = escapeRegExp(candidatePath);
  const pattern = new RegExp(
    `(?:^|[\\s"'\`(\\[<>=,])(?:\\.\\/)?${escaped}(?=$|[\\s"'\`()\\]>:,;?#])`,
    'm',
  );
  return pattern.test(normalizedText);
}

function collectCandidateMatchPaths(targetFile: string, targetRoot?: string): {
  exact: string[];
  suffixes: string[];
} {
  const normalized = targetFile.replaceAll('\\', '/').replace(/^\.\//, '');
  const exact = new Set<string>();
  if (normalized) exact.add(normalized);

  if (targetRoot) {
    const resolvedRoot = resolve(targetRoot);
    if (isAbsolute(targetFile)) {
      const rel = relative(resolvedRoot, targetFile).replaceAll('\\', '/').replace(/^\.\//, '');
      if (rel && !rel.startsWith('..')) exact.add(rel);
      exact.add(resolve(targetFile).replaceAll('\\', '/'));
    } else {
      exact.add(resolve(resolvedRoot, targetFile).replaceAll('\\', '/'));
    }
  }

  // Fallback suffixes with at least one directory separator (e.g., `src/bar.rs`
  // when a sub-crate command emits crate-relative paths for `crates/foo/src/bar.rs`).
  const suffixes = new Set<string>();
  for (const pathStr of exact) {
    const parts = pathStr.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length - 2; i++) {
      suffixes.add(parts.slice(i).join('/'));
    }
  }

  return { exact: [...exact], suffixes: [...suffixes] };
}

/**
 * Narrow epoch recovery candidates using target file paths referenced in
 * compiler/lint/test diagnostics. Falls back to all candidates when diagnostics
 * do not identify a specific subset.
 */
export function selectFailingEpochCandidates(
  epochCandidates: MigrationTask[],
  failureText: string,
  targetRoot?: string,
): MigrationTask[] {
  if (epochCandidates.length <= 1 || !failureText.trim()) {
    return epochCandidates;
  }

  const normalizedText = failureText.replaceAll('\\', '/');
  const candidatePaths = epochCandidates.map(task => ({
    task,
    paths: task.targetFiles.map(file => collectCandidateMatchPaths(file, targetRoot)),
  }));

  const exactMatches = candidatePaths
    .filter(({ paths }) => paths.some(p => p.exact.some(candidate => diagnosticMentionsPath(normalizedText, candidate))))
    .map(({ task }) => task);
  if (exactMatches.length > 0) {
    return exactMatches;
  }

  const suffixMatches = candidatePaths
    .filter(({ paths }) => paths.some(p => p.suffixes.some(candidate => diagnosticMentionsPath(normalizedText, candidate))))
    .map(({ task }) => task);
  if (suffixMatches.length > 0) {
    return suffixMatches;
  }

  return epochCandidates;
}

export function buildWaveRecoveryTask(
  wave: number,
  waveCandidates: MigrationTask[],
  failure?: Pick<CommandExecutionResult, 'error' | 'rawError'>,
  targetRoot?: string,
): MigrationTask {
  const failureText = [failure?.rawError, failure?.error].filter(Boolean).join('\n');
  const scopedCandidates = selectFailingEpochCandidates(waveCandidates, failureText, targetRoot);
  const sourceFiles = Array.from(new Set(scopedCandidates.flatMap(t => t.sourceFiles)));
  const targetFiles = Array.from(new Set(scopedCandidates.flatMap(t => t.targetFiles)));
  const representative = scopedCandidates[0];
  return {
    id: `wave-${wave}`,
    name: `Wave ${wave} validation recovery`,
    sourceFiles,
    targetFiles,
    knowledgeBaseRef: representative?.knowledgeBaseRef ?? `wave-${wave}`,
    dependencies: [],
    complexity: 'moderate',
    description: `Recover wave ${wave} validation failure`,
    acceptanceCriteria: [`Wave ${wave} build/test passes`],
    parityChecks: ['wave-validation'],
    ...(scopedCandidates.length === 1 && representative?.lineRange
      ? { lineRange: representative.lineRange }
      : {}),
  };
}

export async function recoverEpochValidationFailure(
  ctx: MigrationFlowContext,
  epoch: number,
  epochCandidates: MigrationTask[],
  validation: WaveValidationResult,
  signal: AbortSignal,
): Promise<boolean> {
  if (validation.success) return true;
  const { failedLabel, failedCommand, failure } = validation;
  if (!failedLabel || !failedCommand || !failure) {
    throw new Error(
      `Epoch ${epoch} validation failed but returned incomplete result ` +
      `(failedLabel=${failedLabel}, failedCommand=${failedCommand}, failure=${!!failure}).`,
    );
  }
  if (failure.success) return true;
  const epochTask = buildWaveRecoveryTask(epoch, epochCandidates, failure, ctx.config.target.outputPath);
  const artifactPaths = Array.from(new Set([...epochTask.sourceFiles, ...epochTask.targetFiles]));
  return runCommandWithRecovery(ctx, failedLabel, failedCommand, epochTask, {
    initialFailure: failure, wave: epoch, retryScope: 'wave', artifactPaths,
    maxAttempts: 1,
    suppressTerminalOnExhaustion: true,
    signal,
    failureSummary: failure.error ?? `Epoch ${epoch} ${failedLabel} failed`,
    expectedSuccessCondition: `Epoch ${epoch} ${failedLabel} passes`,
  });
}
