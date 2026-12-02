/**
 * Model selection, tier routing, escalation caps, failure recovery model
 * helpers, and agent invocation/metrics helpers.
 */

import { randomUUID } from 'node:crypto';
import type {
  AgentInvocation,
  AgentResult,
  AgentName,
  MigrationTask,
  RoutingDecision,
  ModelTier,
  InvocationMetric,
} from '../../agents/types.js';
import type { MigrationFlowContext } from '../context.js';
import { assertAgentPhase, type PhaseId } from '../phases.js';
import { hasScenarioCapability } from '../../agents/registry.js';
import { RetryExecutor } from '../../execution/retry.js';
import { classifyTransientFailure } from '../../core/output-artifact-tracker.js';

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
  return ctx.config.models?.default ?? 'cli-default';
}

export function getRuntimeTimeout(ctx: MigrationFlowContext): number {
  return ctx.config.agentBackend.timeout;
}

export function getPhaseTimeout(ctx: MigrationFlowContext, phase: PhaseId): number {
  return ctx.config.agentBackend.phaseTimeouts?.[phase] ?? getRuntimeTimeout(ctx);
}

export function getFailureRecoveryModel(ctx: MigrationFlowContext): string | undefined {
  return ctx.config.models?.failureRecovery;
}

export function getDefaultRoutingModel(ctx: MigrationFlowContext): string {
  return ctx.config.models?.default ?? 'unknown';
}

function getRoutingConfig(ctx: MigrationFlowContext) {
  return ctx.config.models?.routing;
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

export function selectModelForInvocation(
  ctx: MigrationFlowContext,
  task: MigrationTask | undefined,
  agent: AgentName,
): RoutingDecision {
  const routing = getRoutingConfig(ctx);
  const defaultModel = getDefaultRoutingModel(ctx);

  if (!routing?.enabled) {
    return { tier: 'normal', selectedModel: defaultModel, reason: 'routing-disabled', score: 0, escalated: false };
  }

  let score = 0;
  if (task) {
    score += Math.min(task.sourceFiles.length, 10) * 1.5;
    score += Math.min(task.targetFiles.length, 10);
    if (task.lineRange) {
      const span = task.lineRange.end - task.lineRange.start;
      score += Math.min(span / 1000, 1) * 20;
    }
    score += Math.min(task.dependencies.length, 10) * 1.5;
    const complexityScores: Record<string, number> = { simple: 0, moderate: 20, complex: 40 };
    score += complexityScores[task.complexity] ?? 0;
  }
  score = Math.round(Math.min(score, 100));

  if (task && routing.criticalTaskPatterns?.length) {
    for (const pattern of routing.criticalTaskPatterns) {
      if (globToRegex(pattern).test(task.id)) {
        return { tier: 'critical', selectedModel: routing.critical ?? defaultModel, reason: 'critical-task-pattern', score, escalated: false };
      }
    }
  }
  if (routing.criticalAgents?.length && routing.criticalAgents.includes(agent)) {
    return { tier: 'critical', selectedModel: routing.critical ?? defaultModel, reason: 'critical-agent', score, escalated: false };
  }
  if (score >= routing.criticalThreshold) {
    return { tier: 'critical', selectedModel: routing.critical ?? defaultModel, reason: 'score-critical', score, escalated: false };
  }
  if (score >= routing.heavyThreshold) {
    return { tier: 'heavy', selectedModel: routing.heavy ?? defaultModel, reason: 'score-heavy', score, escalated: false };
  }
  return { tier: 'normal', selectedModel: defaultModel, reason: 'score-normal', score, escalated: false };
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
  const targetMcpConfig = (hasScenarioCapability(agent, 'target-kb') && ctx.targetKbServer)
    ? ctx.targetKbServer.mcpConfig : undefined;
  const targetKbDbPath = (hasScenarioCapability(agent, 'target-kb') && ctx.targetKbServer)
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
    }
  }

  return {
    agent,
    contextPath: contextInfo.contextPath,
    outputPath: contextInfo.outputPath,
    phase,
    workItemId: taskId ?? '',
    timeout,
    ...(modelOverride ? { modelOverride } : {}),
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

export async function launchAgentWithEvents(
  ctx: MigrationFlowContext,
  invocation: AgentInvocation,
  signal: AbortSignal = ctx.signal,
): Promise<AgentResult> {
  const invocationId = randomUUID();
  const taggedInvocation = { ...invocation, invocationId };
  const startTime = new Date().toISOString();
  const taskId = invocation.workItemId || undefined;

  ctx.logger.event({
    type: 'agent-launched', agent: invocation.agent,
    taskId, phase: invocation.phase, invocationId,
  });

  if (signal.aborted) {
    throw new Error(`Agent ${invocation.agent} cancelled before launch`);
  }

  // Only forward this invocation's AbortSignal to the launcher so aborting one
  // invocation cancels only its own subprocess group rather than killing all
  // active processes across the entire run.
  const result = await ctx.launcher.launchAgent(taggedInvocation, signal);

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

  const tokenUsageSource = result.extensions.tokenUsageSource
    ?? (result.tokenUsage ? undefined : 'unavailable' as const);

  const metric: InvocationMetric = {
    runId: ctx.runId, phase: invocation.phase,
    taskId: taskId ?? '', agentType: invocation.agent,
    invocationId, startTime, endTime,
    durationMs: result.duration,
    attemptNumber,
    maxAttempts,
    wasRetry: attemptNumber > 1,
    status: result.success ? 'success' : 'failed',
    model, tokensPrompt: tokensInput, tokensCompletion: tokensOutput, tokensTotal,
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
  };

  ctx.metricsCollector.record(metric);
  try {
    await ctx.metricsCollector.writeJsonl(ctx.paths.root);
    const st = ctx.checkpoint.getState();
    st.metricsCount = (st.metricsCount ?? 0) + 1;
    await ctx.checkpoint.save(st);
  } catch {
    // Non-fatal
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
 * `rateLimitBackoff.maxInfraRetries` budget, without retrying logical failures.
 */
export async function launchAgentWithInfraRetry(
  ctx: MigrationFlowContext,
  invocation: AgentInvocation,
  signal: AbortSignal = ctx.signal,
): Promise<AgentResult> {
  const backoff = ctx.config.options.rateLimitBackoff;
  const retryExec = new RetryExecutor(
    inv => launchAgentWithEvents(ctx, inv, signal),
    ctx.logger,
    { rateLimitGate: ctx.launcher.getRateLimitGate?.() },
  );
  return retryExec.executeWithRetry(invocation, {
    maxAttempts: 1,
    maxInfraRetries: backoff.maxInfraRetries,
    initialDelayMs: backoff.initialDelayMs === 0 ? 0 : undefined,
    maxDelayMs: backoff.maxDelayMs,
    signal,
    onInfraRetry: async (_attempt, _error, failedResult) => {
      recordTokens(ctx, failedResult, invocation.phase as PhaseId);
    },
  });
}
