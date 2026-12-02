/**
 * Phase 6 — E2E Testing & Documentation
 *
 * - launchE2eTestCrafter: read-only planner emitting validated `suites` persisted to e2e-test-plan.json
 * - launchE2eSuiteWriters: bounded transactions per non-overlapping E2E suite batch
 * - launchDocWriter: bounded transaction for documentation generation
 */

import { join, resolve } from 'node:path';
import type { FlowExecutionContext } from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { AgentResult, E2eSuiteBrief } from '../../agents/types.js';
import { E2eSuiteBriefSchema, E2eTestCrafterSchema } from '../../agents/registry.js';
import { splitIntoNonOverlappingBatches } from '../../execution/task-graph.js';
import { RetryExecutor } from '../../execution/retry.js';
import { ensureDir, fileExists, readJson, writeJson } from '../../util/fs.js';
import {
  buildInvocation, launchAgentWithEvents, recordTokens,
  finalizePhaseTransaction, rollbackPhaseCandidate, runParallelInvocations, runPhaseVerificationGates,
  getPhase6Cursor, savePhase6Cursor,
  assertPhaseSuccess,
} from './shared.js';
import { PHASE } from '../phases.js';

export function e2ePlanArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'e2e-test-plan.json');
}

function partitionSuitesIntoSafeBatches(
  suites: E2eSuiteBrief[],
  targetRoot: string,
  maxConcurrency: number,
): E2eSuiteBrief[][] {
  const knownLocation = suites.filter(s => s.outputLocation.trim().length > 0);
  const unknownLocation = suites.filter(s => s.outputLocation.trim().length === 0);
  const disjointBatches = splitIntoNonOverlappingBatches(
    knownLocation,
    suite => [resolve(targetRoot, suite.outputLocation)],
  );
  // Chunk each disjoint batch by maxConcurrency so every bounded transaction stays small.
  const bounded: E2eSuiteBrief[][] = [];
  for (const batch of disjointBatches) {
    for (let i = 0; i < batch.length; i += maxConcurrency) {
      bounded.push(batch.slice(i, i + maxConcurrency));
    }
  }
  for (const exclusive of unknownLocation) {
    bounded.push([exclusive]);
  }
  return bounded;
}

// ─── Stage 1: E2E Test Plan (read-only) ──────────────────────────────

export async function launchE2eTestCrafter(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<AgentResult> {
  const ctx = flowCtx.context;
  const phase6Cursor = getPhase6Cursor(ctx);
  const completedAgents = new Set(phase6Cursor.completedAgents);

  if (completedAgents.has('e2e-test-crafter')) {
    return { agent: 'e2e-test-crafter', workItemId: '', exitCode: 0, success: true, timedOut: false, duration: 0, stdout: '', stderr: '', tokenUsage: null, outputPath: '', outputExists: false, extensions: {} };
  }

  const e2eCtx = await ctx.contextBuilder.buildContext('e2e-test-crafter', PHASE.FINALIZATION, undefined, { planOnly: true });
  const crafterResult = await launchAgentWithEvents(
    ctx,
    buildInvocation(ctx, 'e2e-test-crafter', e2eCtx, PHASE.FINALIZATION),
    flowCtx.signal,
  );
  recordTokens(ctx, crafterResult, PHASE.FINALIZATION);

  if (!crafterResult.success) {
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: crafterResult.error ?? 'e2e-test-crafter failed',
    });
  }

  const parsedPlan = E2eTestCrafterSchema.safeParse(crafterResult.extensions.structuredOutput);
  if (!parsedPlan.success) {
    assertPhaseSuccess({
      phase: 6, name: 'E2E Testing & Documentation', success: false,
      duration: 0, error: `Invalid e2e-test-crafter structured output: ${parsedPlan.error.message}`,
    });
  }

  const suites: E2eSuiteBrief[] = parsedPlan.success ? parsedPlan.data.suites : [];
  if (suites.length === 0) {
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

// ─── Stage 2: Bounded E2E Suite Batch Transactions ───────────────────

export async function launchE2eSuiteWriters(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<unknown> {
  const ctx = flowCtx.context;
  const phase6Cursor = getPhase6Cursor(ctx);
  const completedAgents = new Set(phase6Cursor.completedAgents);
  const completedSuites = new Set(phase6Cursor.completedSuites);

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

  const maxConcurrency = ctx.config.options.maxE2eSuiteConcurrency ?? ctx.config.options.maxParallelAgents;
  const batches = partitionSuitesIntoSafeBatches(pendingSuites, ctx.config.target.outputPath, maxConcurrency);

  for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
    const batch = batches[batchIdx]!;
    for (const suite of batch) {
      assertSuiteBudgetAvailable(ctx, suite.id);
    }
    const batchScope = `phase-6-e2e-${batch.map(s => s.id).join('-')}`;
    await ctx.targetChanges.begin(batchScope);
    try {
      await ensureDir(join(ctx.config.target.outputPath, 'e2e'));
      const batchResults = batch.length === 1
        ? [await executeSingleSuite(ctx, batch[0]!, flowCtx.signal)]
        : await executeParallelSuiteBatch(ctx, batch, flowCtx.signal);

      const failed = batchResults.filter(r => !r.success);
      if (failed.length > 0) {
        assertPhaseSuccess({
          phase: 6, name: 'E2E Testing & Documentation', success: false,
          duration: 0, error: failed.map(r => r.error ?? 'test-writer failed').join('; '),
        });
      }

      await runPhaseVerificationGates(
        ctx,
        PHASE.FINALIZATION,
        'E2E Testing & Documentation',
        batchScope,
        flowCtx.signal,
      );

      for (const suite of batch) completedSuites.add(suite.id);
      await finalizePhaseTransaction(
        ctx,
        batchScope,
        PHASE.FINALIZATION,
        `validated E2E suite(s) [${batch.map(s => s.id).join(', ')}]`,
        async () => {
          await savePhase6Cursor(ctx, {
            completedAgents: Array.from(completedAgents),
            completedSuites: Array.from(completedSuites),
            lastSuccessfulStep: completedSuites.size === suites.length
              ? 'all-suites-complete'
              : `completed-${completedSuites.size}-of-${suites.length}-suites`,
          });
        },
      );
    } catch (error) {
      await rollbackPhaseCandidate(ctx, batchScope, PHASE.FINALIZATION, { onlyIfPending: true });
      throw error;
    }
  }

  return { suites: suites.length, completed: completedSuites.size };
}

// ─── Stage 3: Bounded Documentation Transaction ──────────────────────

export async function launchDocWriter(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<AgentResult> {
  const ctx = flowCtx.context;
  const phase6Cursor = getPhase6Cursor(ctx);
  const completedAgents = new Set(phase6Cursor.completedAgents);

  if (completedAgents.has('documentation-writer')) {
    return { agent: 'documentation-writer', workItemId: '', exitCode: 0, success: true, timedOut: false, duration: 0, stdout: '', stderr: '', tokenUsage: null, outputPath: '', outputExists: false, extensions: {} };
  }

  const docsScope = 'phase-6-docs';
  await ctx.targetChanges.begin(docsScope);
  try {
    await ensureDir(join(ctx.config.target.outputPath, 'docs'));

    const docCtx = await ctx.contextBuilder.buildContext('documentation-writer', PHASE.FINALIZATION);
    const docResult = await launchAgentWithEvents(
      ctx,
      buildInvocation(ctx, 'documentation-writer', docCtx, PHASE.FINALIZATION),
      flowCtx.signal,
    );
    recordTokens(ctx, docResult, PHASE.FINALIZATION);

    if (!docResult.success) {
      assertPhaseSuccess({
        phase: 6, name: 'E2E Testing & Documentation', success: false,
        duration: 0, error: docResult.error ?? 'documentation-writer failed',
      });
    }

    await runPhaseVerificationGates(
      ctx,
      PHASE.FINALIZATION,
      'E2E Testing & Documentation',
      docsScope,
      flowCtx.signal,
    );

    completedAgents.add('documentation-writer');
    await finalizePhaseTransaction(
      ctx,
      docsScope,
      PHASE.FINALIZATION,
      'validated migration documentation',
      async () => {
        await savePhase6Cursor(ctx, {
          completedAgents: Array.from(completedAgents),
          completedSuites: Array.from(getPhase6Cursor(ctx).completedSuites),
          lastSuccessfulStep: 'completed-documentation-writer',
        });
      },
    );

    return docResult;
  } catch (error) {
    await rollbackPhaseCandidate(ctx, docsScope, PHASE.FINALIZATION, { onlyIfPending: true });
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

async function executeSingleSuite(
  ctx: MigrationFlowContext,
  suite: E2eSuiteBrief,
  signal: AbortSignal,
): Promise<AgentResult> {
  const runWithRetry = createSuiteRetryRunner(ctx, signal);
  const suiteResult = await runWithRetry(await buildSuiteInvocation(ctx, suite));
  recordTokens(ctx, suiteResult, PHASE.FINALIZATION);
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

async function executeParallelSuiteBatch(
  ctx: MigrationFlowContext,
  batch: E2eSuiteBrief[],
  signal: AbortSignal,
): Promise<AgentResult[]> {
  const invocations = await Promise.all(batch.map(suite => buildSuiteInvocation(ctx, suite)));
  return runParallelInvocations(ctx, PHASE.FINALIZATION, invocations, {
    concurrency: batch.length,
    launcher: createSuiteRetryRunner(ctx, signal),
    signal,
  });
}
