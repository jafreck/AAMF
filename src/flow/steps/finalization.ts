/**
 * Phase 6 — E2E Testing & Documentation
 *
 * Split into three exported functions for the flow DSL:
 * - launchE2eTestCrafter: step() — returns validated E2E suites and persists e2e-test-plan.json
 * - launchE2eSuiteWriters: step() inside parallel() e2e branch
 * - launchDocWriter: step() inside parallel() docs branch
 */

import { join } from 'node:path';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { AgentResult, E2eSuiteBrief } from '../../agents/types.js';
import { E2eSuiteBriefSchema, E2eTestCrafterSchema } from '../../agents/registry.js';
import { RetryExecutor } from '../../execution/retry.js';
import { ensureDir, fileExists, readJson, writeJson } from '../../util/fs.js';
import {
  buildInvocation, launchAgentWithEvents, recordTokens,
  commitForPhase, rollbackPhaseCandidate, runParallelInvocations, runPhaseVerificationGates,
  getPhase6Cursor, savePhase6Cursor,
  assertPhaseSuccess,
} from './shared.js';
import { PHASE } from '../phases.js';

const PHASE6_CHANGE_SCOPE = 'phase-6-finalization';

export function e2ePlanArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'e2e-test-plan.json');
}

async function rollbackPhase6Candidate(ctx: MigrationFlowContext): Promise<void> {
  await rollbackPhaseCandidate(ctx, PHASE6_CHANGE_SCOPE, PHASE.FINALIZATION, { onlyIfPending: true });
}

// ─── Stage 1: E2E Test Plan ──────────────────────────────────────────

export async function launchE2eTestCrafter(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<AgentResult> {
  const ctx = flowCtx.context;
  const phase6Cursor = getPhase6Cursor(ctx);
  const completedAgents = new Set(phase6Cursor.completedAgents);

  await ctx.targetChanges.begin(PHASE6_CHANGE_SCOPE, { mode: 'full' });

  if (completedAgents.has('e2e-test-crafter')) {
    return { agent: 'e2e-test-crafter', workItemId: '', exitCode: 0, success: true, timedOut: false, duration: 0, stdout: '', stderr: '', tokenUsage: null, outputPath: '', outputExists: false, extensions: {} };
  }

  await ensureDir(join(ctx.config.target.outputPath, 'e2e'));

  const e2eCtx = await ctx.contextBuilder.buildContext('e2e-test-crafter', PHASE.FINALIZATION, undefined, { planOnly: true });
  const crafterResult = await launchAgentWithEvents(
    ctx,
    buildInvocation(ctx, 'e2e-test-crafter', e2eCtx, PHASE.FINALIZATION),
    flowCtx.signal,
  );
  recordTokens(ctx, crafterResult, PHASE.FINALIZATION);

  if (!crafterResult.success) {
    await rollbackPhase6Candidate(ctx);
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: crafterResult.error ?? 'e2e-test-crafter failed',
    });
  }

  const parsedPlan = E2eTestCrafterSchema.safeParse(crafterResult.extensions.structuredOutput);
  if (!parsedPlan.success) {
    await rollbackPhase6Candidate(ctx);
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: `Invalid e2e-test-crafter structured output: ${parsedPlan.error.message}`,
    });
  }

  const suites: E2eSuiteBrief[] = parsedPlan.success ? parsedPlan.data.suites : [];
  if (suites.length === 0) {
    await rollbackPhase6Candidate(ctx);
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: 'E2E plan contains zero suites',
    });
  }

  const seenSuiteIds = new Set<string>();
  const duplicateSuiteIds = new Set<string>();
  for (const suite of suites) {
    if (seenSuiteIds.has(suite.id)) duplicateSuiteIds.add(suite.id);
    seenSuiteIds.add(suite.id);
  }
  if (duplicateSuiteIds.size > 0) {
    await rollbackPhase6Candidate(ctx);
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: `E2E plan contains duplicate suite ID(s): ${[...duplicateSuiteIds].join(', ')}`,
    });
  }

  await ensureDir(ctx.paths.artifactsPlanningDir);
  await writeJson(e2ePlanArtifactPath(ctx), suites);

  completedAgents.add('e2e-test-crafter');
  await savePhase6Cursor(ctx, {
    completedAgents: Array.from(completedAgents),
    completedSuites: Array.from(getPhase6Cursor(ctx).completedSuites),
    lastSuccessfulStep: 'completed-e2e-test-crafter',
  });

  return crafterResult;
}

// ─── Stage 2+3: Suite Writers (parallel branch) ──────────────────────

export async function launchE2eSuiteWriters(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<unknown> {
  const ctx = flowCtx.context;
  const phase6Cursor = getPhase6Cursor(ctx);
  const completedAgents = new Set(phase6Cursor.completedAgents);
  const completedSuites = new Set(phase6Cursor.completedSuites);
  const results: AgentResult[] = [];

  const planPath = e2ePlanArtifactPath(ctx);
  let suites: E2eSuiteBrief[] = [];
  if (await fileExists(planPath)) {
    const raw = await readJson<unknown>(planPath);
    const parsed = E2eSuiteBriefSchema.array().safeParse(raw);
    if (!parsed.success) {
      assertPhaseSuccess({
        phase: 6, name: 'E2E Testing & Documentation', success: false,
        duration: 0, error: `Invalid persisted e2e-test-plan.json: ${parsed.error.message}`,
      });
    } else {
      suites = parsed.data;
    }
  } else {
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: 'Required e2e-test-plan.json was not produced',
    });
  }

  if (suites.length === 0) {
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: 'E2E plan contains zero suites',
    });
  }

  const pendingSuites = suites.filter(s => !completedSuites.has(s.id));
  if (pendingSuites.length === 0) {
    ctx.logger.info('All E2E suites already completed');
    return { suites: suites.length };
  }

  // Git commits are deferred until promotePhase6Changes, so suites can always fan out.
  if (pendingSuites.length === 1) {
    for (const suite of pendingSuites) {
      assertSuiteBudgetAvailable(ctx, suite.id);
      const result = await executeSuiteWithRetry(
        ctx, suite, completedAgents, completedSuites, flowCtx.signal,
      );
      results.push(result);
    }
  } else {
    await executeParallelSuiteFanOut(
      ctx, pendingSuites, suites, results, completedAgents, completedSuites, flowCtx.signal,
    );
  }

  const allSuccess = results.every(r => r.success);
  if (!allSuccess) {
    const errors = results.filter(r => !r.success).map(r => r.error);
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: errors.join('; '),
    });
  }

  return { suites: suites.length, completed: completedSuites.size };
}

// ─── Stage 4: Documentation Writer (parallel branch) ─────────────────

export async function launchDocWriter(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<AgentResult> {
  const ctx = flowCtx.context;
  const phase6Cursor = getPhase6Cursor(ctx);
  const completedAgents = new Set(phase6Cursor.completedAgents);

  if (completedAgents.has('documentation-writer')) {
    return { agent: 'documentation-writer', workItemId: '', exitCode: 0, success: true, timedOut: false, duration: 0, stdout: '', stderr: '', tokenUsage: null, outputPath: '', outputExists: false, extensions: {} };
  }

  await ensureDir(join(ctx.config.target.outputPath, 'docs'));

  const docCtx = await ctx.contextBuilder.buildContext('documentation-writer', PHASE.FINALIZATION);
  const docResult = await launchAgentWithEvents(
    ctx,
    buildInvocation(ctx, 'documentation-writer', docCtx, PHASE.FINALIZATION),
    flowCtx.signal,
  );
  recordTokens(ctx, docResult, PHASE.FINALIZATION);

  if (docResult.success) {
    completedAgents.add('documentation-writer');
    await savePhase6Cursor(ctx, {
      completedAgents: Array.from(completedAgents),
      completedSuites: Array.from(getPhase6Cursor(ctx).completedSuites),
      lastSuccessfulStep: 'completed-documentation-writer',
    });
  } else {
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: docResult.error ?? 'documentation-writer failed',
    });
  }

  return docResult;
}

/** Promote Phase 6 artifacts only after suite, docs, and verification gates pass. */
export async function promotePhase6Changes(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<void> {
  const ctx = flowCtx.context;
  try {
    await runPhaseVerificationGates(
      ctx,
      PHASE.FINALIZATION,
      'E2E Testing & Documentation',
      'phase-6-promote',
      flowCtx.signal,
    );
    await commitForPhase(ctx, PHASE.FINALIZATION, 'validated E2E suites and documentation');
    await ctx.targetChanges.accept(PHASE6_CHANGE_SCOPE);
  } catch (error) {
    await rollbackPhase6Candidate(ctx);
    throw error;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────

function createSuiteRetryRunner(ctx: MigrationFlowContext, signal: AbortSignal) {
  const backoff = ctx.config.options.rateLimitBackoff;
  const retryExec = new RetryExecutor(inv => launchAgentWithEvents(ctx, inv, signal), ctx.logger);
  return (inv: ReturnType<typeof buildInvocation>) => retryExec.executeWithRetry(inv, {
    maxAttempts: ctx.config.options.maxRetriesPerTask,
    maxInfraRetries: backoff.maxInfraRetries,
    initialDelayMs: backoff.initialDelayMs === 0 ? 0 : undefined,
    maxDelayMs: backoff.maxDelayMs,
    signal,
  });
}

async function buildSuiteInvocation(ctx: MigrationFlowContext, suite: E2eSuiteBrief) {
  const suiteCtx = await ctx.contextBuilder.buildContext('test-writer', PHASE.FINALIZATION, suite.id, { e2eSuiteBrief: suite });
  return buildInvocation(ctx, 'test-writer', suiteCtx, PHASE.FINALIZATION, suite.id);
}

async function executeSuiteWithRetry(
  ctx: MigrationFlowContext, suite: E2eSuiteBrief,
  completedAgents: Set<string>, completedSuites: Set<string>,
  signal: AbortSignal,
): Promise<AgentResult> {
  assertSuiteBudgetAvailable(ctx, suite.id);
  const runWithRetry = createSuiteRetryRunner(ctx, signal);
  const suiteResult = await runWithRetry(await buildSuiteInvocation(ctx, suite));
  recordTokens(ctx, suiteResult, PHASE.FINALIZATION);
  if (suiteResult.success) {
    completedSuites.add(suite.id);
    await savePhase6Cursor(ctx, {
      completedAgents: Array.from(completedAgents),
      completedSuites: Array.from(completedSuites),
      lastSuccessfulStep: `completed-suite-${suite.id}`,
    });
  }
  return suiteResult;
}

function assertSuiteBudgetAvailable(ctx: MigrationFlowContext, suiteId: string): void {
  if (!ctx.config.options.tokenBudget) return;
  const threshold = ctx.tokenTracker.checkThreshold(ctx.config.options.tokenBudget);
  if (threshold === 'exceeded') {
    assertPhaseSuccess({
      phase: 6,
      name: 'E2E Testing & Documentation',
      success: false,
      duration: 0,
      error: `Budget exceeded before required suite ${suiteId}`,
    });
  }
}

async function executeParallelSuiteFanOut(
  ctx: MigrationFlowContext, pendingSuites: E2eSuiteBrief[],
  allSuites: E2eSuiteBrief[], results: AgentResult[],
  completedAgents: Set<string>, completedSuites: Set<string>,
  signal: AbortSignal,
): Promise<void> {
  pendingSuites.forEach(suite => assertSuiteBudgetAvailable(ctx, suite.id));
  const invocations = [];
  for (const suite of pendingSuites) {
    invocations.push(await buildSuiteInvocation(ctx, suite));
  }
  const parallelResults = await runParallelInvocations(ctx, PHASE.FINALIZATION, invocations, {
    concurrency: Math.min(ctx.config.options.maxE2eSuiteConcurrency ?? ctx.config.options.maxParallelAgents, pendingSuites.length),
    launcher: createSuiteRetryRunner(ctx, signal),
    signal,
  });
  for (let i = 0; i < parallelResults.length; i++) {
    const suite = pendingSuites[i]!;
    const result = parallelResults[i]!;
    results.push(result);
    if (result.success) completedSuites.add(suite.id);
  }
  await savePhase6Cursor(ctx, {
    completedAgents: Array.from(completedAgents),
    completedSuites: Array.from(completedSuites),
    lastSuccessfulStep: completedSuites.size === allSuites.length
      ? 'all-suites-complete'
      : `completed-${completedSuites.size}-of-${allSuites.length}-suites`,
  });
}
