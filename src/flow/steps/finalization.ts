/**
 * Phase 6 — E2E Testing & Documentation (native resumable nodes)
 *
 * - launchE2eTestCrafter: read-only planner emitting validated `suites` persisted to e2e-test-plan.json
 * - buildE2eSuiteBatchesSubflow: dynamic subflow with explicitly checkpointed suite batch nodes
 * - launchDocWriter: bounded transaction for documentation generation
 *
 * Native Cadre checkpoints own skip-on-resume; no Phase6Cursor or fabricated resume results exist.
 */

import { join, resolve } from 'node:path';
import {
  defineFlow,
  step,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowNode,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { AgentResult, E2eSuiteBrief } from '../../agents/types.js';
import { E2eSuiteBriefSchema, E2eTestCrafterSchema } from '../../agents/registry.js';
import { splitIntoNonOverlappingBatches } from '../../execution/task-graph.js';
import { SubflowCheckpointAdapter } from '../checkpoint-adapter.js';
import { RetryExecutor } from '../../execution/retry.js';
import { ensureDir, fileExists, readJson, writeJson } from '../../util/fs.js';
import {
  buildInvocation, launchAgentWithEvents, recordTokens,
  finalizePhaseTransaction, rollbackPhaseCandidate, runParallelInvocations, runPhaseVerificationGates,
  assertPhaseSuccess,
} from './shared.js';
import { PHASE } from '../phases.js';

export const E2E_SUITES_FLOW_ID = 'phase-6-e2e-suites';
export const E2E_SUITES_SUBFLOW_KEY = 'phase-6-e2e';

export interface E2ePlanOutput {
  planPath: string;
  suiteCount: number;
}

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
): Promise<E2ePlanOutput> {
  const ctx = flowCtx.context;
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

  const planPath = e2ePlanArtifactPath(ctx);
  await ensureDir(ctx.paths.artifactsPlanningDir);
  await writeJson(planPath, suites);

  return { planPath, suiteCount: suites.length };
}

// ─── Stage 2: Dynamic Subflow for Bounded E2E Suite Batches ──────────

export function computePhase6SuiteRunnerOptions(
  ctx: MigrationFlowContext,
): FlowRunnerOptions<MigrationFlowContext> {
  return {
    checkpoint: new SubflowCheckpointAdapter(ctx.checkpoint, E2E_SUITES_SUBFLOW_KEY, PHASE.FINALIZATION),
    concurrency: 1,
  };
}

export async function buildE2eSuiteBatchesSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const planPath = parentCtx.getStepOutput<E2ePlanOutput>('e2e-test-plan')?.planPath
    ?? e2ePlanArtifactPath(ctx);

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

  const maxConcurrency = ctx.config.options.maxE2eSuiteConcurrency ?? ctx.config.options.maxParallelAgents;
  const batches = partitionSuitesIntoSafeBatches(suites, ctx.config.target.outputPath, maxConcurrency);

  const nodes: FlowNode<MigrationFlowContext>[] = [];
  let prevId: string | undefined;

  for (const batch of batches) {
    const stableBatchId = `suite-batch-${batch.map(s => s.id).join('-')}`;
    const batchScope = `phase-6-e2e-${batch.map(s => s.id).join('-')}`;

    nodes.push(step<MigrationFlowContext>({
      id: stableBatchId,
      dependsOn: prevId ? [prevId] : undefined,
      run: async (c) => {
        const innerCtx = c.context;
        for (const suite of batch) {
          assertSuiteBudgetAvailable(innerCtx, suite.id);
        }
        const batchCompletionRef = {
          executionId: c.executionId,
          flowId: c.flowId,
          ownerPhase: PHASE.FINALIZATION,
          subflowKey: E2E_SUITES_SUBFLOW_KEY,
        };
        await innerCtx.targetChanges.begin(batchScope, { completionRef: batchCompletionRef });
        try {
          await ensureDir(join(innerCtx.config.target.outputPath, 'e2e'));
          const batchResults = batch.length === 1
            ? [await executeSingleSuite(innerCtx, batch[0]!, c.signal)]
            : await executeParallelSuiteBatch(innerCtx, batch, c.signal);

          const failed = batchResults.filter(r => !r.success);
          if (failed.length > 0) {
            assertPhaseSuccess({
              phase: 6, name: 'E2E Testing & Documentation', success: false,
              duration: 0, error: failed.map(r => r.error ?? 'test-writer failed').join('; '),
            });
          }

          await runPhaseVerificationGates(
            innerCtx,
            PHASE.FINALIZATION,
            'E2E Testing & Documentation',
            batchScope,
            c.signal,
          );

          await finalizePhaseTransaction(
            innerCtx,
            batchScope,
            PHASE.FINALIZATION,
            `validated E2E suite(s) [${batch.map(s => s.id).join(', ')}]`,
            undefined,
            batchCompletionRef,
          );
          return { suiteIds: batch.map(s => s.id) };
        } catch (error) {
          await rollbackPhaseCandidate(innerCtx, batchScope, PHASE.FINALIZATION, {
            onlyIfPending: true,
            subflowKey: E2E_SUITES_SUBFLOW_KEY,
            executionPrefix: `${E2E_SUITES_FLOW_ID}/${stableBatchId}`,
          });
          throw error;
        }
      },
    }));
    prevId = stableBatchId;
  }

  return defineFlow(E2E_SUITES_FLOW_ID, nodes);
}

/** Convenience runner for direct step unit tests executing the E2E suite batches subflow. */
export async function launchE2eSuiteWriters(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<{ suites: number; completed: number }> {
  const { FlowRunner } = await import('@cadre-dev/framework/flow');
  const subflowDef = await buildE2eSuiteBatchesSubflow(flowCtx);
  const runner = new FlowRunner<MigrationFlowContext>();
  const runResult = await runner.run(subflowDef, flowCtx.context, {
    ...computePhase6SuiteRunnerOptions(flowCtx.context),
    signal: flowCtx.signal,
  });
  if (runResult.status !== 'completed') {
    throw runResult.error ?? new Error('Phase 6 E2E suite batches subflow failed');
  }
  const suites = await readJson<E2eSuiteBrief[]>(e2ePlanArtifactPath(flowCtx.context));
  return { suites: suites.length, completed: suites.length };
}

// ─── Stage 3: Bounded Documentation Transaction ──────────────────────

export async function launchDocWriter(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<AgentResult> {
  const ctx = flowCtx.context;
  const docsScope = 'phase-6-docs';
  const docsCompletionRef = {
    executionId: flowCtx.executionId,
    flowId: flowCtx.flowId,
    ownerPhase: PHASE.FINALIZATION,
  };
  await ctx.targetChanges.begin(docsScope, { completionRef: docsCompletionRef });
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

    await finalizePhaseTransaction(
      ctx,
      docsScope,
      PHASE.FINALIZATION,
      'validated migration documentation',
      undefined,
      docsCompletionRef,
    );

    return docResult;
  } catch (error) {
    await rollbackPhaseCandidate(ctx, docsScope, PHASE.FINALIZATION, {
      onlyIfPending: true,
      topLevelNodeId: 'documentation-writer',
    });
    throw error;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────

function createSuiteRetryRunner(ctx: MigrationFlowContext, signal: AbortSignal) {
  const backoff = ctx.config.options.rateLimitBackoff;
  const retryExec = new RetryExecutor(
    inv => launchAgentWithEvents(ctx, inv, signal),
    ctx.logger,
    { rateLimitGate: ctx.launcher.getRateLimitGate?.() },
  );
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
