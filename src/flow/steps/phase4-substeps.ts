/**
 * Phase 4 per-task substep execution: migrate, format/build/lint, parity verification,
 * parity gate & recovery, minor re-pass, unit test generation & execution,
 * target indexing, candidate rollback, and wave/epoch validation failure recovery.
 */

import { join } from 'node:path';
import { step, type FlowExecutionContext, type FlowNode } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext, WaveValidationResult } from '../context.js';
import type {
  AgentResult,
  CompilationUnit,
  MigrationTask,
  PriorRecoveryAttempt,
  RemediationContext,
} from '../../agents/types.js';
import { toAgentRemediationContext } from '../../agents/types.js';
import { ParityVerifierSchema } from '../../agents/registry.js';
import { TaskQueue } from '../../execution/task-queue.js';
import { RetryExecutor } from '../../execution/retry.js';
import { fileExists, readJson } from '../../util/fs.js';
import {
  AVG_TOKENS_PER_TASK,
  buildInvocation,
  launchAgentWithEvents,
  launchAgentWithInfraRetry,
  recordTokens,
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
  applyRoutingCaps,
  getDefaultRoutingModel,
  storeParityResult,
  checkParityResult,
  hasNonMinorParityIssues,
  getParityIssueSummary,
  resolverReducedScope,
  markPhase4Substep,
  markPhase4TaskStarted,
  getPhase4TaskDuration,
  assertPhaseSuccess,
} from './shared.js';
import type { Phase4TaskSubstep } from '../phase4-substeps.js';
import { PHASE } from '../phases.js';

type RoutingConfig = NonNullable<MigrationFlowContext['config']['models']['routing']>;

function getRoutingHeavyModel(routing: RoutingConfig): string | undefined {
  return routing.heavy;
}

function getRoutingCriticalModel(routing: RoutingConfig): string | undefined {
  return routing.critical;
}

// ─── Rollback & Task Completion Helpers ────────────────────────────────

async function invalidateRolledBackTarget(ctx: MigrationFlowContext): Promise<void> {
  if (ctx.targetKbServer) {
    await ctx.targetKbServer.stop();
    ctx.targetKbServer = undefined;
  }
  if (ctx.targetIndexer) await ctx.targetIndexer.invalidate();
}

export async function rollbackTaskCandidate(ctx: MigrationFlowContext, taskId: string): Promise<void> {
  // A shared wave/epoch scope is rolled back only after its parallel work has
  // quiesced (or by the runtime resource scope on fatal exit).
  if (ctx.targetChanges.isSharedTaskScope(taskId)) return;
  const rolledBack = await ctx.targetChanges.rollbackTask(taskId);
  if (rolledBack) await invalidateRolledBackTarget(ctx);
}

export async function rollbackScopeCandidate(ctx: MigrationFlowContext, scopeId: string): Promise<void> {
  if (!(await ctx.targetChanges.has(scopeId))) return;
  await ctx.targetChanges.rollback(scopeId);
  await invalidateRolledBackTarget(ctx);
}

export async function completePhase4Tasks(
  ctx: MigrationFlowContext,
  tasks: MigrationTask[],
  executionId?: string,
): Promise<void> {
  const alreadyCompleted = new Set(ctx.checkpoint.getState().completedTasks);
  const newlyCompleted = tasks.filter(task => !alreadyCompleted.has(task.id));
  await ctx.checkpoint.completeTasks(tasks.map(task => ({
    taskId: task.id,
    durationMs: getPhase4TaskDuration(ctx, task.id),
    ...(tasks.length === 1 && executionId ? { executionId } : {}),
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

export function splitWaveIntoNonOverlappingBatches(tasks: MigrationTask[]): MigrationTask[][] {
  const pending = [...tasks];
  const batches: MigrationTask[][] = [];

  while (pending.length > 0) {
    const batch = TaskQueue.selectNonOverlappingBatch(pending, pending.length);
    if (batch.length === 0) {
      throw new Error('Failed to build a non-overlapping task batch for wave execution');
    }
    batches.push(batch);
    const batchIds = new Set(batch.map(task => task.id));
    for (let i = pending.length - 1; i >= 0; i--) {
      if (batchIds.has(pending[i]!.id)) pending.splice(i, 1);
    }
  }

  return batches;
}

export async function runTrackedPhase4TaskSubstep<T>(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
  task: MigrationTask,
  substep: Phase4TaskSubstep,
  action: () => Promise<T>,
): Promise<T> {
  if (flowCtx.context.checkpoint.getState().completedTasks.includes(task.id)) {
    return undefined as T;
  }
  if (substep === 'migrate') await markPhase4TaskStarted(flowCtx.context, task.id);
  try {
    const result = await action();
    await markPhase4Substep(flowCtx.context, task.id, substep, flowCtx.executionPath.join('/'));
    return result;
  } catch (error) {
    await rollbackTaskCandidate(flowCtx.context, task.id);
    throw error;
  }
}

export function isStubsTask(task: MigrationTask): boolean {
  return task.name.startsWith('[stubs]');
}

async function resolveCompilationUnitPath(
  ctx: MigrationFlowContext,
  unitId: string,
): Promise<string> {
  const fromGraph = ctx.phase1TaskGraphResult?.extensions.structuredOutput?.['compilationUnits'];
  if (Array.isArray(fromGraph)) {
    const match = (fromGraph as CompilationUnit[]).find(u => u.id === unitId);
    if (match?.targetPath) return match.targetPath;
  }
  const cuPath = join(ctx.paths.artifactsPlanningDir, 'compilation-units.json');
  if (await fileExists(cuPath)) {
    try {
      const units = await readJson<CompilationUnit[]>(cuPath);
      const match = units.find(u => u.id === unitId);
      if (match?.targetPath) return match.targetPath;
    } catch { /* fall back to unitId */ }
  }
  return unitId;
}

export async function resolveTaskCommand(
  ctx: MigrationFlowContext,
  kind: 'build' | 'test',
  task: MigrationTask,
): Promise<string | undefined> {
  const unitTemplate = kind === 'build'
    ? ctx.config.target.unitBuildCommand
    : ctx.config.target.unitTestCommand;
  const fallback = kind === 'build'
    ? ctx.config.target.buildCommand
    : ctx.config.target.testCommand;
  if (!unitTemplate || !task.compilationUnit) return fallback;
  let command = unitTemplate.replaceAll('{unit}', task.compilationUnit);
  if (command.includes('{unitPath}')) {
    const unitPath = await resolveCompilationUnitPath(ctx, task.compilationUnit);
    command = command.replaceAll('{unitPath}', unitPath);
  }
  return command;
}

export function buildWaveTaskBranch(
  task: MigrationTask,
  gateMode: ReturnType<typeof getQualityGateMode>,
): FlowNode<MigrationFlowContext>[] {
  const branchSteps: FlowNode<MigrationFlowContext>[] = [
    step<MigrationFlowContext>({
      id: `${task.id}/migrate`,
      run: (c) => runTrackedPhase4TaskSubstep(c, task, 'migrate', () =>
        runMigrateSubstep(c.context, task, c.signal)),
    }),
  ];
  if (!isStubsTask(task)) {
    branchSteps.push(
      step<MigrationFlowContext>({
        id: `${task.id}/parity`,
        run: (c) => runTrackedPhase4TaskSubstep(c, task, 'parity', () =>
          runParitySubstep(c.context, task, c.signal)),
      }),
    );
    if (gateMode !== 'skip') {
      branchSteps.push(
        step<MigrationFlowContext>({
          id: `${task.id}/parity-gate`,
          run: (c) => runTrackedPhase4TaskSubstep(c, task, 'parity-gate', () =>
            runParityGateSubstep(c.context, task, c.signal)),
        }),
        step<MigrationFlowContext>({
          id: `${task.id}/minor-repass`,
          run: (c) => runTrackedPhase4TaskSubstep(c, task, 'minor-repass', () =>
            runMinorRepassSubstep(c.context, task, c.signal)),
        }),
      );
    }
  }
  branchSteps.push(
    step<MigrationFlowContext>({
      id: `${task.id}/test-writer`,
      run: (c) => runTrackedPhase4TaskSubstep(c, task, 'test-writer', () =>
        runTestWriterSubstep(c.context, task, c.signal)),
    }),
    step<MigrationFlowContext>({
      id: `${task.id}/target-index`,
      run: (c) => runTrackedPhase4TaskSubstep(c, task, 'target-index', () =>
        runTargetIndexSubstep(c.context, task)),
    }),
  );
  return branchSteps;
}

// ─── Substep Functions ───────────────────────────────────────────────

export async function runMigrateSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
  remediationContext?: RemediationContext,
): Promise<{ durationMs: number }> {
  const changeScope = ctx.targetChanges.scopeForTask(task.id);
  const executionMode = ctx.config.options.executionMode ?? 'per-task';
  const changeMode = executionMode === 'per-task' && ctx.config.options.maxParallelAgents > 1
    ? 'tracked'
    : 'full';
  await ctx.targetChanges.begin(changeScope, {
    mode: changeMode,
    files: task.targetFiles,
  });
  const migratorCtx = await ctx.contextBuilder.buildContext('code-migrator', PHASE.MIGRATION, task.id, {
    sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
    kbEntry: task.knowledgeBaseRef, ...taskScopePayload(task),
    ...(remediationContext ? { remediationContext: toAgentRemediationContext(remediationContext) } : {}),
  });
  const migratorInv = buildInvocation(ctx, 'code-migrator', migratorCtx, PHASE.MIGRATION, task.id, task);
  const fallbackModel = getFailureRecoveryModel(ctx);
  const routing = ctx.config.models?.routing;
  const initialRoutingDecision = routing?.enabled
    ? selectModelForInvocation(ctx, task, 'code-migrator') : undefined;

  const backoff = ctx.config.options.rateLimitBackoff;
  const retryExec = new RetryExecutor(
    invocation => launchAgentWithEvents(ctx, invocation, signal),
    ctx.logger,
  );

  const migratorResult = await retryExec.executeWithRetry(migratorInv, {
    maxAttempts: ctx.config.options.maxRetriesPerTask,
    maxInfraRetries: backoff.maxInfraRetries,
    initialDelayMs: backoff.initialDelayMs === 0 ? 0 : undefined,
    maxDelayMs: backoff.maxDelayMs,
    signal,
    onInfraRetry: async (_infraAttempt, error, failedResult) => {
      recordTokens(ctx, failedResult, PHASE.MIGRATION);
      if (fallbackModel && isTransientModelFailure(error, failedResult) && migratorInv.modelOverride !== fallbackModel) {
        migratorInv.modelOverride = fallbackModel;
        ctx.logger.warn(`Switching ${task.id} code-migrator to fallback model: ${fallbackModel}`);
      }
    },
    onRetry: async (attempt, error) => {
      await recordRetryTarget(ctx, {
        scope: remediationContext?.failureKind === 'wave-convergence' ? 'wave' : 'task',
        attempt, maxAttempts: ctx.config.options.maxRetriesPerTask,
        taskId: task.id, wave: remediationContext?.failureTarget.wave,
        check: remediationContext?.failureTarget.check ?? 'code-migrator', summary: error,
      });
      if (fallbackModel && isTransientModelFailure(error) && migratorInv.modelOverride !== fallbackModel) {
        migratorInv.modelOverride = fallbackModel;
        ctx.logger.warn(`Switching ${task.id} code-migrator to fallback model: ${fallbackModel}`);
      } else if (initialRoutingDecision) {
        const currentRouting = ctx.config.models?.routing;
        if (!currentRouting) return;
        const escalateAt = currentRouting.escalateOnRetryAttempt ?? 2;
        if (attempt >= escalateAt) {
          const targetTier = initialRoutingDecision.tier === 'normal'
            ? 'heavy' as const : initialRoutingDecision.tier === 'heavy' ? 'critical' as const : 'critical' as const;
          const escalatedModel = targetTier === 'critical'
            ? (getRoutingCriticalModel(currentRouting) ?? getRoutingHeavyModel(currentRouting))
            : getRoutingHeavyModel(currentRouting);
          if (escalatedModel) {
            const retryDecision = applyRoutingCaps(ctx, {
              ...initialRoutingDecision, tier: targetTier, selectedModel: escalatedModel,
              reason: `${initialRoutingDecision.reason}:retry-escalation`, escalated: true,
            }, task.id);
            if (retryDecision.tier !== 'normal') {
              migratorInv.modelOverride = retryDecision.selectedModel;
              migratorInv.extensions = {
                ...migratorInv.extensions,
                routingTier: retryDecision.tier,
                routingReason: retryDecision.reason,
              };
              if (!ctx.routedTaskIds.has(task.id)) ctx.routedTaskIds.add(task.id);
              const defaultModel = getDefaultRoutingModel(ctx);
              const projectedCost = ctx.costEstimator.projectCost(retryDecision.selectedModel, AVG_TOKENS_PER_TASK).total;
              const baseCost = ctx.costEstimator.projectCost(defaultModel, AVG_TOKENS_PER_TASK).total;
              ctx.escalationCostUsd += Math.max(0, projectedCost - baseCost);
              ctx.logger.warn(`Escalating ${task.id} to ${retryDecision.selectedModel} after ${attempt} retries`);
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
        artifactPaths: [...task.sourceFiles, ...task.targetFiles],
        expectedSuccessCondition: `code-migrator succeeds for ${taskId}`,
      });
      const retryContext = await ctx.contextBuilder.buildContext('code-migrator', PHASE.MIGRATION, task.id, {
        sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
        kbEntry: task.knowledgeBaseRef, ...taskScopePayload(task),
        remediationContext: toAgentRemediationContext(retryExhaustionRemediation),
      });
      migratorInv.contextPath = retryContext.contextPath;
      migratorInv.outputPath = retryContext.outputPath;
      const recoveryCtx = await ctx.contextBuilder.buildContext('parity-failure-resolver', PHASE.MIGRATION, taskId, {
        failureReport: lastError, sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
        kbEntry: task.knowledgeBaseRef, attemptNumber: ctx.config.options.maxRetriesPerTask,
        ...taskScopePayload(task), remediationContext: toAgentRemediationContext(retryExhaustionRemediation),
      });
      return buildInvocation(ctx, 'parity-failure-resolver', recoveryCtx, PHASE.MIGRATION, taskId);
    },
  });

  await ctx.targetChanges.trackFiles(
    changeScope,
    migratorResult.extensions.outputFiles ?? task.targetFiles,
  );

  recordTokens(ctx, migratorResult, PHASE.MIGRATION);
  if (!migratorResult.success) {
    await raiseTerminalExhaustion(ctx, {
      reasonCode: 'task-retries-exhausted', taskId: task.id,
      check: remediationContext?.failureTarget.check ?? 'code-migrator',
      wave: remediationContext?.failureTarget.wave,
      summary: migratorResult.error ?? `code-migrator failed after ${ctx.config.options.maxRetriesPerTask} retries`,
    });
  }
  return { durationMs: migratorResult.duration };
}

export async function runTargetIndexSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
): Promise<void> {
  if (!ctx.targetIndexer) return;
  // Serialize all target DB writes through gitLimiter (pLimit(1))
  // to prevent SQLITE_BUSY under concurrent task execution.
  await ctx.gitLimiter(async () => {
    try {
      await ctx.targetIndexer!.updateForFiles(task.targetFiles);
    } catch (err) {
      ctx.logger.warn(`Target index update failed for ${task.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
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

export async function runParitySubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  const parityCtx = await ctx.contextBuilder.buildContext('parity-verifier', PHASE.MIGRATION, task.id, {
    sourceFiles: task.sourceFiles, targetFiles: task.targetFiles, ...taskScopePayload(task),
  });
  const parityResult = await launchAgentWithInfraRetry(
    ctx,
    buildInvocation(ctx, 'parity-verifier', parityCtx, PHASE.MIGRATION, task.id),
    signal,
  );
  recordTokens(ctx, parityResult, PHASE.MIGRATION);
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
  const testCtx = await ctx.contextBuilder.buildContext('test-writer', PHASE.MIGRATION, task.id, {
    sourceFiles: task.sourceFiles, targetFiles: task.targetFiles, kbEntry: task.knowledgeBaseRef,
    testType: 'unit', ...taskScopePayload(task),
  });
  const testResult = await launchAgentWithInfraRetry(
    ctx,
    buildInvocation(ctx, 'test-writer', testCtx, PHASE.MIGRATION, task.id),
    signal,
  );
  recordTokens(ctx, testResult, PHASE.MIGRATION);
  await ctx.targetChanges.trackFiles(
    ctx.targetChanges.scopeForTask(task.id),
    testResult.extensions.outputFiles ?? [],
  );
  if (!testResult.success) {
    assertPhaseSuccess({
      phase: 4, name: 'Iterative Migration', success: false, duration: 0,
      error: testResult.error ?? `Required test-writer failed for ${task.id}`,
      exitCode: testResult.exitCode ?? undefined,
      stderr: testResult.stderr,
    });
  }
}

export async function runParityGateSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  const gateMode = getQualityGateMode(ctx);
  if (gateMode === 'skip') return;

  const maxParityRetries = ctx.config.options.maxRetriesPerTask;
  let parityPassed = checkParityResult(ctx, task.id);

  if (!parityPassed && gateMode === 'enforce') {
    const priorAttempts: PriorRecoveryAttempt[] = [];
    for (let attempt = 1; attempt <= maxParityRetries; attempt++) {
      const issueSummary = getParityIssueSummary(ctx, task.id);
      const enrichedSummary = issueSummary
        ? `Parity verification failed for ${task.id}: ${issueSummary}`
        : `Parity verification failed for ${task.id}`;
      const storedParityResult = ctx.parityResults.get(task.id);
      const parityIssues = storedParityResult?.issues ?? [];
      const parityRemediation = buildRemediationContext({
        failureKind: 'parity', failureSummary: enrichedSummary, taskId: task.id,
        check: 'parity-verifier', artifactPaths: [...task.sourceFiles, ...task.targetFiles],
        expectedSuccessCondition: `Parity checks pass for ${task.id}`,
      });
      parityRemediation.parityIssues = parityIssues;
      if (priorAttempts.length > 0) parityRemediation.priorAttempts = [...priorAttempts];

      await recordRetryTarget(ctx, {
        scope: 'parity', attempt, maxAttempts: maxParityRetries,
        taskId: task.id, check: 'parity-verifier', summary: enrichedSummary,
      });

      const recoveryCtx = await ctx.contextBuilder.buildContext('parity-failure-resolver', PHASE.MIGRATION, task.id, {
        failureReport: enrichedSummary, sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
        kbEntry: task.knowledgeBaseRef, attemptNumber: attempt,
        ...taskScopePayload(task), remediationContext: toAgentRemediationContext(parityRemediation),
      });
      const recoveryInv = buildInvocation(ctx, 'parity-failure-resolver', recoveryCtx, PHASE.MIGRATION, task.id);
      const recoveryResult = await launchAgentWithInfraRetry(ctx, recoveryInv, signal);
      recordTokens(ctx, recoveryResult, PHASE.MIGRATION);
      await ctx.targetChanges.trackFiles(
        ctx.targetChanges.scopeForTask(task.id),
        recoveryResult.extensions.outputFiles ?? task.targetFiles,
      );
      if (!recoveryResult.success) { ctx.logger.warn(`Parity-failure-resolver failed for ${task.id} on attempt ${attempt}`); continue; }
      if (resolverReducedScope(recoveryResult)) {
        ctx.logger.info(`Resolver adjudicated remaining issues as out-of-scope for ${task.id}`);
        parityPassed = true; break;
      }

      const reParityCtx = await ctx.contextBuilder.buildContext('parity-verifier', PHASE.MIGRATION, task.id, {
        sourceFiles: task.sourceFiles, targetFiles: task.targetFiles, ...taskScopePayload(task),
      });
      const reParityResult = await launchAgentWithInfraRetry(
        ctx,
        buildInvocation(ctx, 'parity-verifier', reParityCtx, PHASE.MIGRATION, task.id),
        signal,
      );
      recordTokens(ctx, reParityResult, PHASE.MIGRATION);
      if (!isUsableParityResult(reParityResult)) {
        assertPhaseSuccess({
          phase: 4, name: 'Iterative Migration', success: false, duration: 0,
          error: reParityResult.error ?? `Parity re-verification failed for ${task.id}`,
          exitCode: reParityResult.exitCode ?? undefined,
          stderr: reParityResult.stderr,
        });
      }
      await storeParityResult(ctx, reParityResult, task.id);
      parityPassed = checkParityResult(ctx, task.id);
      if (parityPassed) { ctx.logger.info(`Parity recovered for ${task.id} on attempt ${attempt}`); break; }
      const storedResult = ctx.parityResults.get(task.id);
      const unresolvedIssues = (storedResult?.issues ?? []).filter(i => i.severity !== 'minor').map(i => i.description);
      priorAttempts.push({ attempt, issueCount: storedResult?.issues?.length ?? 0, unresolvedIssues, fullIssues: storedResult?.issues });
    }
    if (!parityPassed) {
      if (hasNonMinorParityIssues(ctx, task.id)) {
        await raiseTerminalExhaustion(ctx, {
          reasonCode: 'parity-non-minor-exhausted', taskId: task.id, check: 'parity-verifier',
          summary: `Parity still has blocking issues after ${maxParityRetries} attempt(s)`,
        });
      }
      ctx.logger.info(`Parity for ${task.id} has only minor issues after retries, proceeding`);
    }
  } else if (!parityPassed) {
    ctx.logger.warn(`Parity check failed for ${task.id}, deferring enforcement (qualityPolicy=${ctx.config.options.qualityPolicy})`);
  }
}

export async function runMinorRepassSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  const gateMode = getQualityGateMode(ctx);
  if (gateMode === 'skip') return;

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
      kbEntry: task.knowledgeBaseRef, ...taskScopePayload(task),
      remediationContext: toAgentRemediationContext(minorRemediation),
    });
    const repassScope = `${ctx.targetChanges.scopeForTask(task.id)}/${task.id}/minor-repass`;
    await ctx.targetChanges.begin(repassScope, { mode: 'tracked', files: task.targetFiles });
    const repassResult = await launchAgentWithInfraRetry(
      ctx,
      buildInvocation(ctx, 'code-migrator', repassCtx, PHASE.MIGRATION, task.id),
      signal,
    );
    recordTokens(ctx, repassResult, PHASE.MIGRATION);
    await ctx.targetChanges.trackFiles(repassScope, repassResult.extensions.outputFiles ?? task.targetFiles);
    if (repassResult.success) {
      const reParityCtx = await ctx.contextBuilder.buildContext('parity-verifier', PHASE.MIGRATION, task.id, {
        sourceFiles: task.sourceFiles, targetFiles: task.targetFiles, ...taskScopePayload(task),
      });
      const reParityResult = await launchAgentWithInfraRetry(
        ctx,
        buildInvocation(ctx, 'parity-verifier', reParityCtx, PHASE.MIGRATION, task.id),
        signal,
      );
      recordTokens(ctx, reParityResult, PHASE.MIGRATION);
      if (!isUsableParityResult(reParityResult)) {
        await ctx.targetChanges.rollback(repassScope);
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
        await ctx.targetChanges.accept(repassScope);
      } else if (reParityResult.success && repassParity && repassParity.issues.every(i => i.severity === 'minor')) {
        ctx.logger.info(`${task.id} still has ${repassParity.issues.length} minor issue(s) — accepting`);
        await ctx.targetChanges.accept(repassScope);
      } else {
        ctx.logger.warn(`${task.id} re-pass left unresolved parity issues - reverting`);
        await ctx.targetChanges.rollback(repassScope);
        ctx.parityResults.set(task.id, currentResult);
      }
    } else {
      await ctx.targetChanges.rollback(repassScope);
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

export async function runBuildSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  const command = await resolveTaskCommand(ctx, 'build', task);
  if (!command) return;
  const gateMode = getQualityGateMode(ctx);
  if (gateMode === 'enforce') {
    await runCommandWithRecovery(
      ctx, 'build', command, task, { signal },
    );
  } else if (gateMode === 'advisory') {
    const buildResult = await runCommand(
      ctx, 'build', command, task.id, signal,
    );
    if (!buildResult.success) ctx.logger.warn(`Build check failed for ${task.id}, deferring enforcement`);
  }
}

export async function runLintSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  if (!ctx.config.target.lintCommand) return;
  const gateMode = getQualityGateMode(ctx);
  if (gateMode === 'enforce') {
    await runCommandWithRecovery(
      ctx, 'lint', ctx.config.target.lintCommand, task, { signal },
    );
  } else if (gateMode === 'advisory') {
    const lintResult = await runCommand(
      ctx, 'lint', ctx.config.target.lintCommand, task.id, signal,
    );
    if (!lintResult.success) ctx.logger.warn(`Lint check failed for ${task.id}, deferring enforcement`);
  }
}

export async function runTestSubstep(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  signal: AbortSignal,
): Promise<void> {
  const command = await resolveTaskCommand(ctx, 'test', task);
  if (!command) return;
  const gateMode = getQualityGateMode(ctx);
  if (gateMode === 'enforce') {
    await runCommandWithRecovery(
      ctx, 'test', command, task, { signal },
    );
  } else if (gateMode === 'advisory') {
    const testResult = await runCommand(
      ctx, 'test', command, task.id, signal,
    );
    if (!testResult.success) ctx.logger.warn(`Test check failed for ${task.id}, deferring enforcement`);
  }
}

// ─── Shared Wave / Epoch Validation Failure Recovery ───────────────────

function buildWaveRecoveryTask(wave: number, waveCandidates: MigrationTask[]): MigrationTask {
  const sourceFiles = Array.from(new Set(waveCandidates.flatMap(t => t.sourceFiles)));
  const targetFiles = Array.from(new Set(waveCandidates.flatMap(t => t.targetFiles)));
  const representative = waveCandidates[0];
  return {
    id: `wave-${wave}`, name: `Wave ${wave} validation recovery`,
    sourceFiles, targetFiles,
    knowledgeBaseRef: representative?.knowledgeBaseRef ?? `wave-${wave}`,
    dependencies: [], complexity: 'moderate',
    description: `Recover wave ${wave} validation failure`,
    acceptanceCriteria: [`Wave ${wave} build/test passes`],
    parityChecks: ['wave-validation'],
    lineRange: representative?.lineRange,
  };
}

export async function recoverWaveValidationFailure(
  ctx: MigrationFlowContext,
  wave: number,
  waveCandidates: MigrationTask[],
  validation: WaveValidationResult,
  signal: AbortSignal,
): Promise<boolean> {
  if (validation.success) return true;
  const { failedLabel, failedCommand, failure } = validation;
  if (!failedLabel || !failedCommand || !failure) {
    throw new Error(
      `Wave ${wave} validation failed but returned incomplete result ` +
      `(failedLabel=${failedLabel}, failedCommand=${failedCommand}, failure=${!!failure}). ` +
      `This is a runtime bug — WaveValidationResult must include failure details when success=false.`,
    );
  }
  if (failure.success) return true;
  const waveTask = buildWaveRecoveryTask(wave, waveCandidates);
  const artifactPaths = Array.from(new Set(waveCandidates.flatMap(t => [...t.sourceFiles, ...t.targetFiles])));
  return runCommandWithRecovery(ctx, failedLabel, failedCommand, waveTask, {
    initialFailure: failure, wave, retryScope: 'wave', artifactPaths,
    maxAttempts: 1,
    suppressTerminalOnExhaustion: true,
    signal,
    failureSummary: failure.error ?? `Wave ${wave} ${failedLabel} failed`,
    expectedSuccessCondition: `Wave ${wave} ${failedLabel} passes`,
  });
}
