/**
 * Unified agent profile resolution (global → byAgent → retryEscalation)
 * and agent invocation/metrics helpers.
 */

import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import type {
  AgentInvocation,
  AgentResult,
  AgentName,
  EffortLevel,
  InvocationMetric,
  InvocationReason,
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

// ─── Runtime Model & Timeout Helpers ───────────────────────────────────

export function getConfiguredRuntimeModel(ctx: MigrationFlowContext): string {
  return ctx.config.agent.model ?? 'cli-default';
}

export function getRuntimeTimeout(ctx: MigrationFlowContext): number {
  return ctx.config.agent.timeout;
}

export function isTransientModelFailure(errorText: string, result?: AgentResult): boolean {
  const kind = result?.extensions?.failureKind;
  if (kind === 'rate-limit' || kind === 'transport') {
    return true;
  }
  return classifyTransientFailure({ text: errorText }) !== undefined;
}

// ─── Unified Agent Profile Resolution ──────────────────────────────────

export interface ResolvedAgentProfile {
  model?: string;
  effort?: EffortLevel;
  context?: string | null;
  escalated: boolean;
}

/**
 * Resolve effective `{ model, effort, context }` for a single invocation in one pass.
 *
 * Precedence (most specific first):
 *   1. `agent.retryEscalation` when `retryAttempt >= agent.retryEscalation.onAttempt`
 *   2. `agent.byAgent[agent]`
 *   3. Global `agent.{model, effort, context}`
 *
 * Explicitly preserves `context: null` on overrides so a per-agent or retry
 * profile can clear an inherited global `agent.context`.
 */
export function resolveAgentProfile(
  ctx: MigrationFlowContext,
  agent: AgentName,
  options?: { retryAttempt?: number },
): ResolvedAgentProfile {
  const agentCfg = ctx.config.agent;
  const retryAttempt = options?.retryAttempt ?? 1;
  const escalation = (
    agentCfg.retryEscalation &&
    retryAttempt >= agentCfg.retryEscalation.onAttempt
  )
    ? agentCfg.retryEscalation
    : undefined;
  const byAgent = agentCfg.byAgent?.[agent];

  const model = escalation?.model ?? byAgent?.model ?? agentCfg.model;
  const effort = escalation?.effort ?? byAgent?.effort ?? agentCfg.effort;
  const context = escalation?.context !== undefined
    ? escalation.context
    : (byAgent?.context !== undefined ? byAgent.context : agentCfg.context);

  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(context !== undefined ? { context } : {}),
    escalated: Boolean(escalation),
  };
}

/**
 * Apply `agent.retryEscalation` overrides onto an existing invocation before
 * launching `retryAttempt` (1-based). Returns `true` when escalation applied.
 */
export function applyRetryEscalation(
  ctx: MigrationFlowContext,
  invocation: AgentInvocation,
  retryAttempt: number,
): boolean {
  const profile = resolveAgentProfile(ctx, invocation.agent, { retryAttempt });
  if (!profile.escalated) return false;

  const nextModel = profile.model && profile.model !== ctx.config.agent.model
    ? profile.model
    : undefined;
  if (nextModel !== undefined) {
    invocation.modelOverride = nextModel;
  } else if (profile.model !== undefined) {
    delete invocation.modelOverride;
  }
  if (profile.effort !== undefined) {
    invocation.effortOverride = profile.effort;
  }
  if (profile.context !== undefined) {
    invocation.contextOverride = profile.context;
  }

  const label = invocation.workItemId || invocation.agent;
  const parts = [
    profile.model ? `model=${profile.model}` : undefined,
    profile.effort ? `effort=${profile.effort}` : undefined,
    profile.context !== undefined ? `context=${String(profile.context)}` : undefined,
  ].filter(Boolean);
  ctx.logger.warn(
    `Escalating ${label} (${invocation.agent}) on attempt ${retryAttempt}` +
    (parts.length > 0 ? `: ${parts.join(', ')}` : ''),
  );
  return true;
}

// ─── Agent Invocation Building & Metrics ───────────────────────────────

export function buildInvocation(
  ctx: MigrationFlowContext,
  agent: AgentName,
  contextInfo: { contextPath: string; outputPath: string },
  phase: PhaseId,
  taskId?: string,
  options?: { retryAttempt?: number },
): AgentInvocation {
  assertAgentPhase(agent, phase);
  const timeout = getRuntimeTimeout(ctx);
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

  const profile = resolveAgentProfile(ctx, agent, options);
  const modelOverride = profile.model && profile.model !== ctx.config.agent.model
    ? profile.model
    : undefined;

  return {
    agent,
    contextPath: contextInfo.contextPath,
    outputPath: contextInfo.outputPath,
    phase,
    workItemId: taskId ?? '',
    timeout,
    ...(modelOverride ? { modelOverride } : {}),
    ...(profile.effort ? { effortOverride: profile.effort } : {}),
    ...(profile.context !== undefined ? { contextOverride: profile.context } : {}),
    extensions: {
      progressDir: ctx.paths.root,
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
