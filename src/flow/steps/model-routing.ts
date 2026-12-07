/**
 * Model selection, tier routing, escalation caps, failure recovery model
 * helpers, and agent invocation/metrics helpers.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type {
  AgentInvocation,
  AgentResult,
  AgentName,
  EffortLevel,
  MigrationTask,
  RoutingDecision,
  ModelTier,
  InvocationMetric,
  InvocationReason,
} from '../../agents/types.js';
import type { MigrationFlowContext } from '../context.js';
import { assertAgentPhase, type PhaseId } from '../phases.js';
import { hasScenarioCapability } from '../../agents/registry.js';
import { RetryExecutor } from '../../execution/retry.js';
import { classifyTransientFailure } from '../../core/output-artifact-tracker.js';
import { isPathInsideRoot } from '../../util/fs.js';

/** Hardcoded average token estimate per migration task for cost projections. */
export const AVG_TOKENS_PER_TASK = 100_000;
/** Hardcoded retry-overhead multiplier for aggregate Phase 4 cost projections. */
export const RETRY_OVERHEAD_MULTIPLIER = 1.25;

// ─── Routing Budget Tracker ────────────────────────────────────────────

/**
 * Enforces per-run model-routing escalation budgets (unique escalated tasks
 * and cumulative incremental USD cost) across initial routing and retry
 * escalations.
 */
export class RoutingBudgetTracker {
  private readonly routedTaskIds = new Set<string>();
  private escalationCostUsd = 0;

  get escalatedTaskCount(): number {
    return this.routedTaskIds.size;
  }

  get totalEscalationCostUsd(): number {
    return this.escalationCostUsd;
  }

  hasRoutedTask(taskId: string): boolean {
    return this.routedTaskIds.has(taskId);
  }

  /**
   * Check whether applying `decision` would exceed configured routing caps.
   * Returns a normal-tier capped decision when a cap would be breached.
   */
  applyCaps(
    decision: RoutingDecision,
    options: {
      defaultModel: string;
      maxEscalatedTasks: number;
      maxEscalationCostUsd: number;
      incrementalCostUsd: number;
      taskId?: string;
    },
  ): RoutingDecision {
    if (decision.tier === 'normal') return decision;

    const isNewRoutedTask = Boolean(options.taskId && !this.routedTaskIds.has(options.taskId));
    const projectedTaskCount = this.routedTaskIds.size + (isNewRoutedTask ? 1 : 0);
    if (options.maxEscalatedTasks > 0 && projectedTaskCount > options.maxEscalatedTasks) {
      return {
        ...decision,
        tier: 'normal',
        selectedModel: options.defaultModel,
        reason: `${decision.reason}:capped-max-tasks`,
      };
    }

    if (
      options.maxEscalationCostUsd > 0 &&
      this.escalationCostUsd + options.incrementalCostUsd > options.maxEscalationCostUsd
    ) {
      return {
        ...decision,
        tier: 'normal',
        selectedModel: options.defaultModel,
        reason: `${decision.reason}:capped-cost`,
      };
    }

    return decision;
  }

  /** Commit an accepted escalation decision against the run's routing budget. */
  recordEscalation(incrementalCostUsd: number, taskId?: string): void {
    if (taskId) this.routedTaskIds.add(taskId);
    if (incrementalCostUsd > 0) {
      this.escalationCostUsd += incrementalCostUsd;
    }
  }
}

// ─── Runtime Model & Timeout Helpers ───────────────────────────────────

export function getConfiguredRuntimeModel(ctx: MigrationFlowContext): string {
  return ctx.config.agent.model ?? 'cli-default';
}

export function getRuntimeTimeout(ctx: MigrationFlowContext): number {
  return ctx.config.agent.timeout;
}

export function getPhaseTimeout(ctx: MigrationFlowContext, phase: PhaseId): number {
  return ctx.config.agent.phaseTimeouts?.[phase] ?? getRuntimeTimeout(ctx);
}

export function getFailureRecoveryModel(ctx: MigrationFlowContext): string | undefined {
  return ctx.config.agent.failureRecovery?.model;
}

export function getDefaultRoutingModel(ctx: MigrationFlowContext): string {
  return ctx.config.agent.model ?? 'unknown';
}

function getRoutingConfig(ctx: MigrationFlowContext) {
  return ctx.config.agent.routing;
}

export function computeEscalationIncrementalCost(
  ctx: MigrationFlowContext,
  selectedModel: string,
): number {
  const defaultModel = getDefaultRoutingModel(ctx);
  const projectedCost = ctx.costEstimator.projectCost(selectedModel, AVG_TOKENS_PER_TASK).total;
  const baseCost = ctx.costEstimator.projectCost(defaultModel, AVG_TOKENS_PER_TASK).total;
  return Math.max(0, projectedCost - baseCost);
}

export function isTransientModelFailure(errorText: string, result?: AgentResult): boolean {
  const kind = result?.extensions?.failureKind;
  if (kind === 'rate-limit' || kind === 'transport') {
    return true;
  }
  return classifyTransientFailure({ text: errorText }) !== undefined;
}

// ─── Model Routing ─────────────────────────────────────────────────────

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${regexStr}$`);
}

function getComplexityModel(
  ctx: MigrationFlowContext,
  task: MigrationTask | undefined,
): string | undefined {
  if (!task) return undefined;
  return ctx.config.agent.byComplexity?.[task.complexity]?.model;
}

export function selectModelForInvocation(
  ctx: MigrationFlowContext,
  task: MigrationTask | undefined,
  agent: AgentName,
): RoutingDecision {
  const routing = getRoutingConfig(ctx);
  const defaultModel = getDefaultRoutingModel(ctx);
  const byAgentModel = ctx.config.agent.byAgent?.[agent]?.model;
  const byComplexityModel = getComplexityModel(ctx, task);
  const baselineModel = byAgentModel ?? byComplexityModel ?? defaultModel;
  const baselineReason = byAgentModel
    ? 'model-by-agent'
    : byComplexityModel
      ? 'model-by-complexity'
      : 'routing-disabled';

  if (!routing?.enabled) {
    return { tier: 'normal', selectedModel: baselineModel, reason: baselineReason, score: 0, escalated: false };
  }

  let score = 0;
  if (task) {
    score += Math.min(task.sourceFiles.length, 10) * 1.5;
    score += Math.min(task.targetFiles.length, 10);
    const taskLines = task.totalLines
      ?? (task.lineRange ? Math.max(0, task.lineRange.end - task.lineRange.start) : 0);
    if (taskLines > 0) {
      const lineNorm = Math.max(1000, ctx.config.pipeline?.maxLinesPerTask ?? 1000);
      score += Math.min(taskLines / lineNorm, 1) * 20;
    }
    score += Math.min(task.dependencies.length, 10) * 1.5;
    const complexityScores: Record<string, number> = { simple: 0, moderate: 20, complex: 40 };
    score += complexityScores[task.complexity] ?? 0;
  }
  score = Math.round(Math.min(score, 100));

  // Explicit per-agent model pin takes precedence over task-score escalation.
  if (byAgentModel) {
    return { tier: 'normal', selectedModel: byAgentModel, reason: 'model-by-agent', score, escalated: false };
  }

  if (task && routing.criticalTaskPatterns?.length) {
    for (const pattern of routing.criticalTaskPatterns) {
      if (globToRegex(pattern).test(task.id)) {
        return { tier: 'critical', selectedModel: routing.critical?.model ?? baselineModel, reason: 'critical-task-pattern', score, escalated: false };
      }
    }
  }
  if (routing.criticalAgents?.length && routing.criticalAgents.includes(agent)) {
    return { tier: 'critical', selectedModel: routing.critical?.model ?? baselineModel, reason: 'critical-agent', score, escalated: false };
  }
  if (score >= routing.criticalThreshold) {
    return { tier: 'critical', selectedModel: routing.critical?.model ?? baselineModel, reason: 'score-critical', score, escalated: false };
  }
  if (score >= routing.heavyThreshold) {
    return { tier: 'heavy', selectedModel: routing.heavy?.model ?? baselineModel, reason: 'score-heavy', score, escalated: false };
  }
  const normalModel = routing.normal?.model ?? baselineModel;
  return {
    tier: 'normal',
    selectedModel: normalModel,
    reason: routing.normal?.model ? 'score-normal' : (byComplexityModel ? 'model-by-complexity' : 'score-normal'),
    score,
    escalated: false,
  };
}

export function applyRoutingCaps(
  ctx: MigrationFlowContext,
  decision: RoutingDecision,
  taskId?: string,
): RoutingDecision {
  if (decision.tier === 'normal') return decision;
  const routing = getRoutingConfig(ctx);
  if (!routing?.enabled) return decision;
  return ctx.routingBudget.applyCaps(decision, {
    defaultModel: getDefaultRoutingModel(ctx),
    maxEscalatedTasks: routing.maxEscalatedTasks ?? 0,
    maxEscalationCostUsd: routing.maxEscalationCostUsd ?? 0,
    incrementalCostUsd: computeEscalationIncrementalCost(ctx, decision.selectedModel),
    taskId,
  });
}

/**
 * Resolve the effective reasoning effort level for a single agent invocation.
 *
 * Precedence (most specific first):
 *   1. `agent.failureRecovery.effort` (recovery agent or failure-recovery escalation)
 *   2. `agent.byAgent[agent].effort` (explicit per-agent pin takes precedence over routing tiers)
 *   3. Routing tier effort (`agent.routing.{critical|heavy|normal}.effort` when routing is enabled and a tier is provided)
 *   4. `agent.byComplexity[task.complexity].effort`
 *   5. `agent.effort` (global default)
 */
export function selectEffortForInvocation(
  ctx: MigrationFlowContext,
  task: MigrationTask | undefined,
  agent: AgentName,
  tierOrOptions?: ModelTier | {
    taskId?: string;
    routingTier?: ModelTier;
    isFailureRecovery?: boolean;
  },
): EffortLevel | undefined {
  const agentCfg = ctx.config.agent;
  const routing = getRoutingConfig(ctx);
  const routingTier = typeof tierOrOptions === 'string' ? tierOrOptions : tierOrOptions?.routingTier;
  const isFailureRecovery = typeof tierOrOptions === 'object' ? tierOrOptions.isFailureRecovery : false;

  // 1. Failure-recovery override
  if ((isFailureRecovery || agent === 'parity-failure-resolver') && agentCfg.failureRecovery?.effort) {
    return agentCfg.failureRecovery.effort;
  }

  // 2. Explicit per-agent override takes precedence over tier routing
  const agentEffort = agentCfg.byAgent?.[agent]?.effort;
  if (agentEffort) return agentEffort;

  // 3. Routing tier effort (when routing is enabled and tier was computed)
  if (routing?.enabled && routingTier) {
    if (routingTier === 'critical' && routing.critical?.effort) return routing.critical.effort;
    if (routingTier === 'heavy' && routing.heavy?.effort) return routing.heavy.effort;
    if (routingTier === 'normal' && routing.normal?.effort) return routing.normal.effort;
  }

  // 4. Task complexity override
  if (task && agentCfg.byComplexity?.[task.complexity]?.effort) {
    return agentCfg.byComplexity[task.complexity]!.effort;
  }

  // 5. Global agent default
  return agentCfg.effort;
}

function countTextLines(content: string): number {
  if (content.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) lines++;
  }
  if (content.charCodeAt(content.length - 1) !== 10) lines++;
  return lines;
}

function countExistingFileLines(
  filePaths: readonly string[],
  targetOutputPath: string | undefined,
  projectRoot: string | undefined,
  seen: Set<string>,
  options: { allowProjectRootFallbackOutsideTarget?: boolean } = {},
): number {
  let total = 0;
  const resolvedOutputRoot = targetOutputPath
    ? (isAbsolute(targetOutputPath) || !projectRoot
        ? resolve(targetOutputPath)
        : resolve(projectRoot, targetOutputPath))
    : undefined;

  for (const rawPath of filePaths) {
    if (!rawPath) continue;
    const candidates: string[] = [];
    if (isAbsolute(rawPath)) {
      candidates.push(resolve(rawPath));
    } else {
      if (resolvedOutputRoot) candidates.push(resolve(resolvedOutputRoot, rawPath));
      if (projectRoot) {
        const projectCandidate = resolve(projectRoot, rawPath);
        const allowProjectCandidate =
          options.allowProjectRootFallbackOutsideTarget ||
          !resolvedOutputRoot ||
          isPathInsideRoot(resolvedOutputRoot, projectCandidate);
        if (allowProjectCandidate && !candidates.includes(projectCandidate)) {
          candidates.push(projectCandidate);
        }
      }
    }

    for (const candidate of candidates) {
      if (seen.has(candidate)) break;
      try {
        const content = readFileSync(candidate, 'utf-8');
        seen.add(candidate);
        total += countTextLines(content);
        break;
      } catch {
        // File does not exist yet or cannot be read; fall through gracefully.
      }
    }
  }
  return total;
}

/**
 * Compute the effective line count used to gate `agent.longContextLineThreshold`:
 * `sourceLines + existingTargetFileLines + readOnlyContextFileLines`.
 *
 * Counts existing `task.targetFiles` and `task.facadeFiles` (plus any explicit
 * `readOnlyContextFiles`) on disk when present, deduplicating resolved paths and
 * gracefully ignoring missing or unreadable files. Relative paths in
 * `task.targetFiles` and `task.facadeFiles` only fall back to `projectRoot`
 * when the resolved path stays inside `target.outputPath`, preventing missing
 * target files from matching same-named source files in `projectRoot`.
 */
export function computeEffectiveContextLines(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  extraReadOnlyContextFiles?: readonly string[],
): number {
  const sourceLines = task.totalLines
    ?? (task.lineRange ? Math.max(0, task.lineRange.end - task.lineRange.start + 1) : 0);
  const seen = new Set<string>();
  const targetOutputPath = ctx.config.target?.outputPath;
  const projectRoot = ctx.projectRoot;
  const existingTargetFileLines = countExistingFileLines(
    task.targetFiles ?? [],
    targetOutputPath,
    projectRoot,
    seen,
  );
  const facadeFileLines = countExistingFileLines(
    task.facadeFiles ?? [],
    targetOutputPath,
    projectRoot,
    seen,
  );
  const extraReadOnlyFileLines = countExistingFileLines(
    extraReadOnlyContextFiles ?? [],
    targetOutputPath,
    projectRoot,
    seen,
    { allowProjectRootFallbackOutsideTarget: true },
  );
  return sourceLines + existingTargetFileLines + facadeFileLines + extraReadOnlyFileLines;
}

/**
 * Resolve the effective Copilot CLI context mode for a single agent invocation.
 *
 * Precedence (most specific first):
 *   1. `agent.failureRecovery.context` (recovery agent or failure-recovery escalation)
 *   2. `agent.byAgent[agent].context` (`null` explicitly disables inherited context)
 *   3. Routing tier context (`agent.routing.{critical|heavy|normal}.context`)
 *   4. `agent.byComplexity[task.complexity].context`
 *   5. `agent.longContextLineThreshold` dynamic gating (against `sourceLines + existingTargetFileLines + readOnlyContextFileLines`)
 *   6. `agent.context` (global default)
 */
export function selectContextForInvocation(
  ctx: MigrationFlowContext,
  task: MigrationTask | undefined,
  agent: AgentName,
  tierOrOptions?: ModelTier | {
    routingTier?: ModelTier;
    isFailureRecovery?: boolean;
    readOnlyContextFiles?: readonly string[];
  },
): string | null | undefined {
  const agentCfg = ctx.config.agent;
  const routing = getRoutingConfig(ctx);
  const routingTier = typeof tierOrOptions === 'string' ? tierOrOptions : tierOrOptions?.routingTier;
  const isFailureRecovery = typeof tierOrOptions === 'object' ? tierOrOptions.isFailureRecovery : false;
  const extraReadOnlyContextFiles = typeof tierOrOptions === 'object' ? tierOrOptions.readOnlyContextFiles : undefined;

  if ((isFailureRecovery || agent === 'parity-failure-resolver') && agentCfg.failureRecovery?.context !== undefined) {
    return agentCfg.failureRecovery.context;
  }
  const agentProfile = agentCfg.byAgent?.[agent];
  if (agentProfile && agentProfile.context !== undefined) {
    return agentProfile.context;
  }
  if (routing?.enabled && routingTier) {
    const tierContext = routing[routingTier]?.context;
    if (tierContext !== undefined) return tierContext;
  }
  if (task && agentCfg.byComplexity?.[task.complexity]?.context !== undefined) {
    return agentCfg.byComplexity[task.complexity]!.context;
  }
  if (agentCfg.longContextLineThreshold !== undefined) {
    const effectiveLines = task
      ? computeEffectiveContextLines(ctx, task, extraReadOnlyContextFiles)
      : 0;
    if (task && effectiveLines >= agentCfg.longContextLineThreshold) {
      return agentCfg.context ?? 'long_context';
    }
    return undefined;
  }
  return agentCfg.context;
}

// ─── Agent Invocation Building & Metrics ───────────────────────────────

export function buildInvocation(
  ctx: MigrationFlowContext,
  agent: AgentName,
  contextInfo: { contextPath: string; outputPath: string },
  phase: PhaseId,
  taskId?: string,
  task?: MigrationTask,
): AgentInvocation {
  assertAgentPhase(agent, phase);
  const timeout = getPhaseTimeout(ctx, phase);
  const mcpConfig = (hasScenarioCapability(agent, 'source-kb') && ctx.kbServer)
    ? ctx.kbServer.mcpConfig : undefined;
  const kbDbPath = (hasScenarioCapability(agent, 'source-kb') && ctx.kbServer)
    ? ctx.paths.kbDbFile : undefined;
  const targetKbReady = Boolean(
    ctx.targetKbServer &&
    (!ctx.targetIndexer || ctx.targetIndexer.hasIndexedFiles),
  );
  const targetMcpConfig = (hasScenarioCapability(agent, 'target-kb') && targetKbReady)
    ? ctx.targetKbServer!.mcpConfig : undefined;
  const targetKbDbPath = (hasScenarioCapability(agent, 'target-kb') && targetKbReady)
    ? ctx.paths.kbTargetDbFile : undefined;

  const failureRecoveryOverride = agent === 'parity-failure-resolver'
    ? getFailureRecoveryModel(ctx) : undefined;

  let modelOverride = failureRecoveryOverride;
  let routingTier: ModelTier | undefined;
  let routingReason: string | undefined;

  const routing = getRoutingConfig(ctx);
  if (!failureRecoveryOverride && routing?.enabled) {
    const decision = applyRoutingCaps(
      ctx, selectModelForInvocation(ctx, task, agent), taskId,
    );
    routingTier = decision.tier;
    routingReason = decision.reason;

    if (decision.tier !== 'normal') {
      modelOverride = decision.selectedModel;
      ctx.routingBudget.recordEscalation(
        computeEscalationIncrementalCost(ctx, decision.selectedModel),
        taskId,
      );

      ctx.logger.info(
        `Model routing: ${taskId ?? agent} → ${decision.tier} (${decision.selectedModel}), ` +
        `score=${decision.score}, reason=${decision.reason}`,
      );
      ctx.logger.event({
        type: 'model-routing-decision',
        taskId: taskId ?? '', tier: decision.tier,
        selectedModel: decision.selectedModel,
        reason: decision.reason, score: decision.score,
      });
    } else if (
      decision.selectedModel !== getDefaultRoutingModel(ctx) &&
      decision.selectedModel !== 'unknown'
    ) {
      modelOverride = decision.selectedModel;
    }
  } else if (!failureRecoveryOverride) {
    const decision = selectModelForInvocation(ctx, task, agent);
    if (
      decision.selectedModel !== getDefaultRoutingModel(ctx) &&
      decision.selectedModel !== 'unknown'
    ) {
      modelOverride = decision.selectedModel;
    }
  }

  const effortOverride = selectEffortForInvocation(ctx, task, agent, {
    taskId,
    routingTier,
    isFailureRecovery: agent === 'parity-failure-resolver',
  });
  const contextOverride = selectContextForInvocation(ctx, task, agent, {
    routingTier,
    isFailureRecovery: agent === 'parity-failure-resolver',
  });

  return {
    agent,
    contextPath: contextInfo.contextPath,
    outputPath: contextInfo.outputPath,
    phase,
    workItemId: taskId ?? '',
    timeout,
    ...(modelOverride ? { modelOverride } : {}),
    ...(effortOverride ? { effortOverride } : {}),
    ...(contextOverride !== undefined ? { contextOverride } : {}),
    extensions: {
      progressDir: ctx.paths.root,
      ...(routingTier ? { routingTier, routingReason } : {}),
      ...(mcpConfig ? { mcpConfig } : {}),
      ...(kbDbPath ? { kbDbPath } : {}),
      ...(targetMcpConfig ? { targetMcpConfig } : {}),
      ...(targetKbDbPath ? { targetKbDbPath } : {}),
    },
  };
}

const RETRY_INVOCATION_REASONS: ReadonlySet<InvocationReason> = new Set([
  'infra-retry',
  'task-retry',
  'parity-recovery',
  'parity-recheck',
  'epoch-convergence',
  'contract-retry',
  'reproject-remediation',
]);

export async function launchAgentWithEvents(
  ctx: MigrationFlowContext,
  invocation: AgentInvocation,
  signal: AbortSignal = ctx.signal,
): Promise<AgentResult> {
  const invocationId = randomUUID();
  const taggedInvocation = { ...invocation, invocationId };
  const startTime = new Date().toISOString();
  const taskId = invocation.workItemId || undefined;
  const agentStatusKey = taskId ? `${invocation.agent}:${taskId}` : invocation.agent;

  ctx.logger.event({
    type: 'agent-launched', agent: invocation.agent,
    taskId, phase: invocation.phase, invocationId,
  });

  if (signal.aborted) {
    throw new Error(`Agent ${invocation.agent} cancelled before launch`);
  }

  const statusStartPromise = typeof ctx.progress?.setAgentStatus === 'function'
    ? ctx.progress.setAgentStatus(agentStatusKey, 'running').catch(() => {})
    : undefined;

  // Only forward this invocation's AbortSignal to the launcher so aborting one
  // invocation cancels only its own subprocess group rather than killing all
  // active processes across the entire run.
  let result: AgentResult;
  try {
    result = await ctx.launcher.launchAgent(taggedInvocation, signal);
  } finally {
    if (statusStartPromise) {
      await statusStartPromise;
    }
    if (typeof ctx.progress?.setAgentStatus === 'function') {
      await ctx.progress.setAgentStatus(agentStatusKey, null).catch(() => {});
    }
  }

  let contextBytes: number | undefined;
  try {
    contextBytes = (await stat(invocation.contextPath)).size;
  } catch {
    // Best-effort stat; context file may be synthetic in tests
  }

  if (result.success) {
    ctx.logger.event({
      type: 'agent-completed', agent: result.agent,
      taskId: result.workItemId || undefined, success: true,
      duration: result.duration, invocationId: result.invocationId,
    });
  } else {
    ctx.logger.event({
      type: 'agent-failed', agent: result.agent,
      taskId: result.workItemId || undefined, error: result.error ?? 'unknown',
      invocationId: result.invocationId,
    });
  }

  const endTime = new Date().toISOString();
  const configModel = getConfiguredRuntimeModel(ctx);
  const model = invocation.modelOverride ?? configModel;
  const tokensInput = result.tokenUsage?.input ?? 0;
  const tokensOutput = result.tokenUsage?.output ?? 0;
  const tokensTotal = tokensInput + tokensOutput;
  const costEstimate = ctx.costEstimator.estimate(
    model,
    tokensInput,
    tokensOutput,
    result.tokenUsage?.cachedInput,
    result.tokenUsage?.cacheWriteInput,
  );

  const routingTier = invocation.extensions?.routingTier;
  const routingReason = invocation.extensions?.routingReason;
  const routing = getRoutingConfig(ctx);
  const escalationCostUsd = routing?.enabled && routingTier
    ? computeEscalationIncrementalCost(ctx, model)
    : undefined;
  const attemptNumber = invocation.extensions?.attemptNumber ?? 1;
  const maxAttempts = invocation.extensions?.maxAttempts ?? 1;
  const invocationReason: InvocationReason = invocation.extensions?.invocationReason
    ?? (attemptNumber > 1 ? 'task-retry' : 'initial');
  const wasRetry = attemptNumber > 1 || RETRY_INVOCATION_REASONS.has(invocationReason);

  const tokenUsageSource = result.extensions.tokenUsageSource
    ?? (result.tokenUsage ? undefined : 'unavailable' as const);

  const effectiveEffort = invocation.effortOverride ?? ctx.config.agent.effort;
  const metric: InvocationMetric = {
    runId: ctx.runId, phase: invocation.phase,
    taskId: taskId ?? '', agentType: invocation.agent,
    invocationId, startTime, endTime,
    durationMs: result.duration,
    attemptNumber,
    maxAttempts,
    wasRetry,
    invocationReason,
    status: result.success ? 'success' : 'failed',
    model,
    ...(effectiveEffort ? { effort: effectiveEffort } : {}),
    tokensPrompt: tokensInput, tokensCompletion: tokensOutput, tokensTotal,
    costUsd: costEstimate.total,
    ...(result.tokenUsage?.cachedInput != null ? { cachedTokens: result.tokenUsage.cachedInput } : {}),
    ...(result.tokenUsage?.cacheWriteInput != null ? { cacheWriteTokens: result.tokenUsage.cacheWriteInput } : {}),
    ...(result.extensions?.premiumRequests != null ? { premiumRequests: result.extensions.premiumRequests } : {}),
    ...(routingTier ? { routingTier, routingReason } : {}),
    ...(escalationCostUsd !== undefined ? { escalationCostUsd } : {}),
    ...(tokenUsageSource ? { tokenUsageSource } : {}),
    ...(result.extensions.scenarioPromptSha256 ? { scenarioPromptSha256: result.extensions.scenarioPromptSha256 } : {}),
    ...(result.extensions.scenarioPromptByteLength != null ? { scenarioPromptByteLength: result.extensions.scenarioPromptByteLength } : {}),
    ...(result.extensions.promptDeliveryMode ? { promptDeliveryMode: result.extensions.promptDeliveryMode } : {}),
    ...(result.extensions.turnCount != null ? { turnCount: result.extensions.turnCount } : {}),
    ...(result.extensions.toolCallCount != null ? { toolCallCount: result.extensions.toolCallCount } : {}),
    ...(result.extensions.toolCallsByName ? { toolCallsByName: result.extensions.toolCallsByName } : {}),
    ...(result.extensions.toolOutputBytes != null ? { toolOutputBytes: result.extensions.toolOutputBytes } : {}),
    ...(result.extensions.filesModifiedCount != null ? { filesModifiedCount: result.extensions.filesModifiedCount } : {}),
    ...(contextBytes !== undefined ? { contextBytes } : {}),
    ...(result.extensions.effectiveEffort ? { effectiveEffort: result.extensions.effectiveEffort } : {}),
    ...(result.extensions.contextTier ? { contextTier: result.extensions.contextTier } : {}),
  };

  recordTokens(ctx, result, invocation.phase as PhaseId);

  ctx.metricsCollector.record(metric);
  try {
    await ctx.metricsCollector.writeJsonl(ctx.paths.root, metric);
    const st = ctx.checkpoint.getState();
    st.metricsCount = (st.metricsCount ?? 0) + 1;
  } catch {
    // Non-fatal
  }

  if (typeof ctx.progress?.setTokenUsage === 'function') {
    const { totalCost, cacheHitRate } = typeof ctx.metricsCollector?.getCostAndCacheSummary === 'function'
      ? ctx.metricsCollector.getCostAndCacheSummary()
      : { totalCost: undefined, cacheHitRate: undefined };
    await ctx.progress.setTokenUsage({
      ...ctx.tokenTracker.toCheckpointData(),
      ...(totalCost !== undefined ? { costUsd: totalCost } : {}),
      ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    }).catch(() => {});
  }

  return result;
}

export function recordTokens(ctx: MigrationFlowContext, result: AgentResult, phase: PhaseId): void {
  if (result.tokenUsage) {
    const total = result.tokenUsage.input + result.tokenUsage.output;
    ctx.tokenTracker.record(result.agent, phase, total, result.tokenUsage.cachedInput, result.workItemId || undefined);
    const state = ctx.checkpoint.getState();
    state.tokenUsage = ctx.tokenTracker.toCheckpointData();
  }
}

/**
 * Launch an agent invocation with transparent retries for transient
 * infrastructure failures (`rate-limit` / `transport`) using the independent
 * `agent.rateLimitBackoff.maxRetries` budget, without retrying logical failures.
 */
export async function launchAgentWithInfraRetry(
  ctx: MigrationFlowContext,
  invocation: AgentInvocation,
  signal: AbortSignal = ctx.signal,
): Promise<AgentResult> {
  const backoff = ctx.config.agent.rateLimitBackoff;
  const retryExec = new RetryExecutor(
    inv => launchAgentWithEvents(ctx, inv, signal),
    ctx.logger,
    { rateLimitGate: ctx.launcher.getRateLimitGate?.() },
  );
  return retryExec.executeWithRetry(invocation, {
    maxAttempts: 1,
    maxInfraRetries: backoff.maxRetries,
    initialDelayMs: backoff.initialDelayMs === 0 ? 0 : undefined,
    maxDelayMs: backoff.maxDelayMs,
    signal,
  });
}
