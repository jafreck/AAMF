/**
 * Phase 5 — Final Parity Verification (native resumable flow nodes)
 *
 *   final-parity-check       → read-only parity audit (chunked by unit or whole-repo)
 *   final-parity-fix-batches → dynamic subflow with bounded transactions per fix batch
 *   loop until fixCount === 0 (next iteration runs a fresh final-parity-check)
 */

import { isAbsolute, join, resolve } from 'node:path';
import {
  FlowRunner,
  defineFlow,
  step,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowNode,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { AgentInvocation, AgentResult, MigrationTask, PhaseResult } from '../../agents/types.js';
import { toAgentRemediationContext } from '../../agents/types.js';
import { FinalParityCheckerSchema } from '../../agents/registry.js';
import { splitIntoNonOverlappingBatches } from '../../execution/task-graph.js';
import { RetryExecutor } from '../../execution/retry.js';
import { SubflowCheckpointAdapter } from '../checkpoint-adapter.js';
import { resolveCheckpointFlowId } from '../../core/checkpoint.js';
import { ensureDir, fileExists, isPathInsideRoot, readJson, writeJson } from '../../util/fs.js';
import {
  buildInvocation, launchAgentWithEvents, launchAgentWithInfraRetry, loadCompilationUnits,
  finalizePhaseTransaction, buildRemediationContext, rollbackPhaseCandidate,
  runCommand, runCommandWithRecovery, runPhaseVerificationGates, assertPhaseSuccess, updateTargetIndex,
  resolveIndexedTargetFiles, rebuildTargetIndexWithScip, getFailureRecoveryModel,
  isTransientModelFailure, recordRetryTarget,
} from './shared.js';
import { PHASE } from '../phases.js';

export const FINAL_PARITY_CHECK_FLOW_ID = 'phase-5-check';
export const FINAL_PARITY_FIXES_FLOW_ID = 'phase-5-fix-batches';

export interface FinalParityFix {
  description: string;
  details?: string;
  sourceFile: string;
  targetFile: string;
  sourceLocation?: string;
  targetLocation?: string;
}

export interface FinalParityCheckResult {
  fixCount: number;
  fixesPath: string;
}

export interface FinalParityIterationResult {
  detected: number;
  applied: number;
  failed: number;
  remaining: number;
}

export function finalParityFixesArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'final-parity-fixes.json');
}

function extractIterationTag(executionPath: readonly string[]): string | undefined {
  for (let i = executionPath.length - 1; i >= 0; i--) {
    const seg = executionPath[i]!;
    if (/^(?:iteration-\d+|iter-\d+)$/.test(seg)) return seg;
  }
  return undefined;
}

export function finalParityUnitArtifactPath(
  ctx: MigrationFlowContext,
  unitId: string,
  iterationTag?: string,
): string {
  const suffix = iterationTag ? `${iterationTag}-${unitId}` : unitId;
  return join(ctx.paths.artifactsPlanningDir, `final-parity-unit-${suffix}.json`);
}

function deduplicateFixes(fixes: FinalParityFix[]): FinalParityFix[] {
  const seen = new Set<string>();
  const unique: FinalParityFix[] = [];
  for (const fix of fixes) {
    const key = `${fix.sourceFile}:${fix.targetFile}:${fix.sourceLocation ?? ''}:${fix.description}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(fix);
  }
  return unique;
}

function isUsableFinalParityResult(result: AgentResult): boolean {
  if (
    result.agent !== 'final-parity-checker' ||
    result.exitCode !== 0 ||
    result.timedOut ||
    !result.extensions.outputParsed
  ) {
    return false;
  }
  const parsed = FinalParityCheckerSchema.safeParse(result.extensions.structuredOutput);
  return parsed.success && (
    (parsed.data.status === 'completed' && result.success) ||
    (parsed.data.status === 'needs-review' && !result.success &&
      result.extensions.structuredStatus === 'needs-review' &&
      result.extensions.failureKind === 'review-required' &&
      parsed.data.fixes.length > 0)
  );
}

function resolveFixTargetFile(ctx: MigrationFlowContext, targetFile: string): string {
  if (!targetFile) return targetFile;
  if (isAbsolute(targetFile)) return resolve(targetFile);
  const targetRoot = resolve(ctx.config.target.outputPath);
  const fromProject = resolve(ctx.projectRoot, targetFile);
  if (isPathInsideRoot(targetRoot, fromProject)) {
    return fromProject;
  }
  return resolve(targetRoot, targetFile);
}

async function launchFinalParityFixWithRetry(
  ctx: MigrationFlowContext,
  invocation: AgentInvocation,
  fixTaskId: string,
  signal: AbortSignal,
): Promise<AgentResult> {
  const backoff = ctx.config.agent.rateLimitBackoff;
  const fallbackModel = getFailureRecoveryModel(ctx);
  const retryExec = new RetryExecutor(
    inv => launchAgentWithEvents(ctx, inv, signal),
    ctx.logger,
    { rateLimitGate: ctx.launcher.getRateLimitGate?.() },
  );
  return retryExec.executeWithRetry(invocation, {
    maxAttempts: ctx.config.execution.maxRetriesPerTask,
    maxInfraRetries: backoff.maxRetries,
    initialDelayMs: backoff.initialDelayMs === 0 ? 0 : undefined,
    maxDelayMs: backoff.maxDelayMs,
    signal,
    onInfraRetry: async (_infraAttempt, error, failedResult) => {
      if (fallbackModel && isTransientModelFailure(error, failedResult) && invocation.modelOverride !== fallbackModel) {
        invocation.modelOverride = fallbackModel;
        ctx.logger.warn(`Switching Phase 5 ${fixTaskId} code-migrator to fallback model: ${fallbackModel}`);
      }
    },
    onRetry: async (attempt, error) => {
      await recordRetryTarget(ctx, {
        scope: 'parity',
        attempt,
        maxAttempts: ctx.config.execution.maxRetriesPerTask,
        taskId: fixTaskId,
        check: 'final-parity-fix',
        summary: error,
      });
      if (fallbackModel && isTransientModelFailure(error) && invocation.modelOverride !== fallbackModel) {
        invocation.modelOverride = fallbackModel;
        ctx.logger.warn(`Switching Phase 5 ${fixTaskId} code-migrator to fallback model: ${fallbackModel}`);
      }
    },
  });
}

function buildFinalParityBatchRecoveryTask(
  batchScope: string,
  batch: ReadonlyArray<{ index: number; fix: FinalParityFix; resolvedTargetFile: string }>,
  modifiedFiles: ReadonlySet<string>,
): MigrationTask {
  const sourceFiles = Array.from(new Set(batch.map(item => item.fix.sourceFile).filter(Boolean)));
  const targetFiles = Array.from(new Set([
    ...batch.map(item => item.resolvedTargetFile).filter(Boolean),
    ...modifiedFiles,
  ]));
  const descriptions = batch.map(item => item.fix.description).filter(Boolean);
  return {
    id: batchScope,
    name: `Final parity ${batchScope} gate recovery`,
    sourceFiles,
    targetFiles,
    knowledgeBaseRef: batchScope,
    dependencies: [],
    complexity: 'moderate',
    description: `Recover verification gate failure after applying final parity fixes: ${descriptions.join('; ')}`,
    acceptanceCriteria: descriptions.length > 0 ? descriptions : [`${batchScope} verification gates pass`],
    parityChecks: ['final-parity-gate'],
  };
}

async function runFinalParityBatchVerificationGates(
  ctx: MigrationFlowContext,
  batchScope: string,
  batch: ReadonlyArray<{ index: number; fix: FinalParityFix; resolvedTargetFile: string }>,
  modifiedFiles: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<void> {
  if (ctx.config.target.formatCommand) {
    const fmt = await runCommand(ctx, 'format', ctx.config.target.formatCommand, batchScope, signal);
    if (!fmt.success) {
      ctx.logger.warn(`Phase 5 format failed: ${fmt.error ?? 'unknown'}`);
    }
  }

  const checks: Array<{ label: 'build' | 'lint' | 'test'; command?: string }> = [
    { label: 'build', command: ctx.config.target.buildCommand },
    { label: 'lint', command: ctx.config.target.lintCommand },
    { label: 'test', command: ctx.config.target.testCommand },
  ];
  const configuredChecks = checks.filter((c): c is { label: 'build' | 'lint' | 'test'; command: string } => Boolean(c.command));
  const recoveryTask = buildFinalParityBatchRecoveryTask(batchScope, batch, modifiedFiles);
  const artifactPaths = Array.from(new Set([...recoveryTask.sourceFiles, ...recoveryTask.targetFiles]));

  let anyRecovered = false;
  let passedBeforeRecovery = 0;

  for (const check of configuredChecks) {
    const result = await runCommand(ctx, check.label, check.command, batchScope, signal);
    if (result.success) {
      if (!anyRecovered) passedBeforeRecovery++;
      continue;
    }

    const recovered = await runCommandWithRecovery(ctx, check.label, check.command, recoveryTask, {
      initialFailure: result,
      phase: PHASE.FINAL_PARITY,
      retryScope: 'command',
      artifactPaths,
      failureSummary: result.error ?? `Phase 5 ${check.label} gate failed`,
      expectedSuccessCondition: `Phase 5 ${check.label} gate passes for ${batchScope}`,
      suppressTerminalOnExhaustion: true,
      signal,
    });
    if (!recovered) {
      assertPhaseSuccess({
        phase: 5,
        name: 'Final Parity Verification',
        success: false,
        duration: 0,
        error: `Phase 5 ${check.label} gate failed: ${result.error ?? 'unknown'}`,
      });
    }
    anyRecovered = true;
  }

  // If recovery edited code after an earlier gate had already passed (e.g. test recovery after build),
  // re-run the deterministic gates once to ensure no regression was introduced.
  if (anyRecovered && passedBeforeRecovery > 0) {
    await runPhaseVerificationGates(
      ctx,
      PHASE.FINAL_PARITY,
      'Final Parity Verification',
      batchScope,
      signal,
    );
  }
}

function readFinalParityCheckOutput(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): FinalParityCheckResult | undefined {
  const raw = flowCtx.getStepOutput<unknown>('final-parity-check');
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['fixCount'] === 'number' && typeof obj['fixesPath'] === 'string') {
    return obj as unknown as FinalParityCheckResult;
  }
  const container = (obj['outputs'] && typeof obj['outputs'] === 'object')
    ? (obj['outputs'] as Record<string, unknown>)
    : obj;
  const nested = container['final-parity-aggregate'] ?? container['final-parity-single'];
  if (nested && typeof nested === 'object') {
    const candidate = nested as Record<string, unknown>;
    if (typeof candidate['fixCount'] === 'number' && typeof candidate['fixesPath'] === 'string') {
      return candidate as unknown as FinalParityCheckResult;
    }
  }
  return undefined;
}

/** Compute runner options for the dynamic Phase 5 per-unit parity check subflow. */
export function computePhase5CheckRunnerOptions(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): FlowRunnerOptions<MigrationFlowContext> {
  const scopeKey = `phase-5-check:${flowCtx.executionPath.join('/')}`;
  return {
    checkpoint: new SubflowCheckpointAdapter(flowCtx.context.checkpoint, scopeKey, PHASE.FINAL_PARITY),
    concurrency: flowCtx.context.config.execution.maxParallelAgents ?? 3,
  };
}

/**
 * Step 5.1 (dynamic subflow): Run read-only final parity checks with per-unit
 * checkpointed steps and sidecar JSON outputs, aggregating into `final-parity-fixes.json`.
 */
export async function buildFinalParityCheckSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const units = await loadCompilationUnits(ctx);
  await ensureDir(ctx.paths.artifactsPlanningDir);

  if (units.length <= 1) {
    return defineFlow<MigrationFlowContext>(FINAL_PARITY_CHECK_FLOW_ID, [
      step<MigrationFlowContext>({
        id: 'final-parity-single',
        run: async (c) => {
          const innerCtx = c.context;
          if (innerCtx.targetIndexer && !innerCtx.targetIndexer.isScipFresh) {
            await rebuildTargetIndexWithScip(innerCtx, 'Phase 5 target index SCIP rebuild');
          }
          const ctxFile = await innerCtx.contextBuilder.buildContext('final-parity-checker', PHASE.FINAL_PARITY);
          const inv = buildInvocation(innerCtx, 'final-parity-checker', ctxFile, PHASE.FINAL_PARITY);
          const result = await launchAgentWithInfraRetry(innerCtx, inv, c.signal);

          if (!result.success && !isUsableFinalParityResult(result)) {
            const failResult: PhaseResult = {
              phase: 5,
              name: 'Final Parity Verification',
              success: false,
              duration: 0,
              error: result.error,
              exitCode: result.exitCode ?? undefined,
              stderr: result.stderr,
            };
            assertPhaseSuccess(failResult);
          }

          let fixes: FinalParityFix[] = [];
          if (result.extensions.outputParsed && Array.isArray(result.extensions.structuredOutput?.['fixes'])) {
            fixes = deduplicateFixes(result.extensions.structuredOutput['fixes'] as FinalParityFix[]);
          } else {
            innerCtx.logger.warn('Final-parity-checker structured output unavailable');
            assertPhaseSuccess({
              phase: 5,
              name: 'Final Parity Verification',
              success: false,
              duration: 0,
              error: 'No structured output with fixes array',
            });
          }

          const fixesPath = finalParityFixesArtifactPath(innerCtx);
          await ensureDir(innerCtx.paths.artifactsPlanningDir);
          await writeJson(fixesPath, fixes);
          if (fixes.length === 0) {
            innerCtx.logger.info('Final parity check passed — no fixes needed');
          } else {
            innerCtx.logger.info(`Final parity found ${fixes.length} issue(s) requiring fix batches`);
          }
          return { fixCount: fixes.length, fixesPath } satisfies FinalParityCheckResult;
        },
      }),
    ]);
  }

  const concurrency = ctx.config.execution.maxParallelAgents ?? 3;
  const iterationTag = extractIterationTag(parentCtx.executionPath);
  ctx.logger.info(
    `Phase 5 chunked parity check: ${units.length} compilation unit(s) with concurrency ${concurrency}`,
  );

  const nodes: FlowNode<MigrationFlowContext>[] = [
    step<MigrationFlowContext>({
      id: 'final-parity-scip-prep',
      run: async (c) => {
        if (c.context.targetIndexer && !c.context.targetIndexer.isScipFresh) {
          await rebuildTargetIndexWithScip(c.context, 'Phase 5 target index SCIP rebuild');
        }
      },
    }),
  ];

  let activeUnits = 0;
  const unitStepIds: string[] = [];
  for (const unit of units) {
    const unitStepId = `check-unit-${unit.id}`;
    unitStepIds.push(unitStepId);
    nodes.push(step<MigrationFlowContext>({
      id: unitStepId,
      dependsOn: ['final-parity-scip-prep'],
      run: async (c) => {
        const innerCtx = c.context;
        activeUnits++;
        innerCtx.peakConcurrency = Math.max(innerCtx.peakConcurrency, activeUnits);
        try {
          const unitCtx = await innerCtx.contextBuilder.buildContext(
            'final-parity-checker',
            PHASE.FINAL_PARITY,
            unit.id,
            {
              scope: {
                unitId: unit.id,
                unitName: unit.name,
                targetPath: unit.targetPath,
                sourceFiles: unit.sourceFiles,
              },
            },
          );
          const inv = buildInvocation(innerCtx, 'final-parity-checker', unitCtx, PHASE.FINAL_PARITY, unit.id);
          const result = await launchAgentWithInfraRetry(innerCtx, inv, c.signal);

          if (!result.success && !isUsableFinalParityResult(result)) {
            assertPhaseSuccess({
              phase: 5,
              name: 'Final Parity Verification',
              success: false,
              duration: 0,
              error: `Final parity check failed for unit ${unit.id}: ${result.error ?? 'unknown'}`,
              exitCode: result.exitCode ?? undefined,
              stderr: result.stderr,
            });
          }

          if (!result.extensions.outputParsed || !Array.isArray(result.extensions.structuredOutput?.['fixes'])) {
            innerCtx.logger.warn(`Final-parity-checker structured output unavailable for unit ${unit.id}`);
            assertPhaseSuccess({
              phase: 5,
              name: 'Final Parity Verification',
              success: false,
              duration: 0,
              error: `No structured output with fixes array for unit ${unit.id}`,
            });
          }

          const unitFixes = result.extensions.structuredOutput!['fixes'] as FinalParityFix[];
          const sidecarPath = finalParityUnitArtifactPath(innerCtx, unit.id, iterationTag);
          await ensureDir(innerCtx.paths.artifactsPlanningDir);
          await writeJson(sidecarPath, unitFixes);
          return { unitId: unit.id, fixCount: unitFixes.length };
        } finally {
          activeUnits--;
        }
      },
    }));
  }

  nodes.push(step<MigrationFlowContext>({
    id: 'final-parity-aggregate',
    dependsOn: unitStepIds,
    run: async (c) => {
      const innerCtx = c.context;
      const allFixes: FinalParityFix[] = [];
      for (const unit of units) {
        const sidecarPath = finalParityUnitArtifactPath(innerCtx, unit.id, iterationTag);
        if (await fileExists(sidecarPath)) {
          const unitFixes = await readJson<FinalParityFix[]>(sidecarPath);
          if (Array.isArray(unitFixes)) {
            allFixes.push(...unitFixes);
          }
        }
      }
      const fixes = deduplicateFixes(allFixes);
      const fixesPath = finalParityFixesArtifactPath(innerCtx);
      await ensureDir(innerCtx.paths.artifactsPlanningDir);
      await writeJson(fixesPath, fixes);
      if (fixes.length === 0) {
        innerCtx.logger.info('Final parity check passed — no fixes needed');
      } else {
        innerCtx.logger.info(`Final parity found ${fixes.length} issue(s) requiring fix batches`);
      }
      return { fixCount: fixes.length, fixesPath } satisfies FinalParityCheckResult;
    },
  }));

  return defineFlow<MigrationFlowContext>(FINAL_PARITY_CHECK_FLOW_ID, nodes);
}

/** Step 5.1 direct runner: executes the Phase 5 check subflow and returns fix count + artifact path. */
export async function runFinalParityCheck(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FinalParityCheckResult> {
  const ctx = flowCtx.context;
  const subflowDef = await buildFinalParityCheckSubflow(flowCtx);
  const runner = new FlowRunner<MigrationFlowContext>();
  const runResult = await runner.run(subflowDef, ctx, {
    ...computePhase5CheckRunnerOptions(flowCtx),
    signal: flowCtx.signal,
  });
  if (runResult.status !== 'completed') {
    throw runResult.error ?? new Error('Phase 5 final parity check subflow failed');
  }
  const fixesPath = finalParityFixesArtifactPath(ctx);
  const fixes = (await fileExists(fixesPath)) ? await readJson<FinalParityFix[]>(fixesPath) : [];
  return { fixCount: fixes.length, fixesPath };
}

/** Conditional predicate for `final-parity-fix-gate`. */
export function hasFinalParityFixes(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  const out = readFinalParityCheckOutput(flowCtx);
  return (out?.fixCount ?? 0) > 0;
}

/** Compute runner options for the dynamic Phase 5 fix-batches subflow (serial bounded batches). */
export function computePhase5FixRunnerOptions(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): FlowRunnerOptions<MigrationFlowContext> {
  const scopeKey = `phase-5-fixes:${flowCtx.executionPath.join('/')}`;
  return {
    checkpoint: new SubflowCheckpointAdapter(flowCtx.context.checkpoint, scopeKey, PHASE.FINAL_PARITY),
    concurrency: 1,
  };
}

function partitionFixesIntoSafeBatches(
  ctx: MigrationFlowContext,
  fixes: FinalParityFix[],
): Array<Array<{ index: number; fix: FinalParityFix; resolvedTargetFile: string }>> {
  const indexed = fixes.map((fix, index) => ({
    index,
    fix,
    resolvedTargetFile: fix.targetFile ? resolveFixTargetFile(ctx, fix.targetFile) : '',
  }));
  const known = indexed.filter(item => item.resolvedTargetFile.length > 0);
  const unknown = indexed.filter(item => item.resolvedTargetFile.length === 0);
  const batches = splitIntoNonOverlappingBatches(known, item => [item.resolvedTargetFile]);
  for (const exclusive of unknown) {
    batches.push([exclusive]);
  }
  return batches;
}

/**
 * Step 5.2 (dynamic subflow): Build explicitly checkpointed bounded-transaction
 * fix batch nodes from the latest `final-parity-fixes.json`.
 */
export async function buildFinalParityFixSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const fixesPath = readFinalParityCheckOutput(parentCtx)?.fixesPath
    ?? finalParityFixesArtifactPath(ctx);
  if (!(await fileExists(fixesPath))) {
    return defineFlow(FINAL_PARITY_FIXES_FLOW_ID, []);
  }
  const fixes = await readJson<FinalParityFix[]>(fixesPath);
  if (fixes.length === 0) {
    return defineFlow(FINAL_PARITY_FIXES_FLOW_ID, []);
  }

  const subflowKey = `phase-5-fixes:${parentCtx.executionPath.join('/')}`;
  const batches = partitionFixesIntoSafeBatches(ctx, fixes);
  const nodes: FlowNode<MigrationFlowContext>[] = [];
  let prevId: string | undefined;

  for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
    const batch = batches[batchIdx]!;
    const nodeId = `fix-batch-${batchIdx}`;
    const batchScope = `phase-5-${nodeId}`;

    nodes.push(step<MigrationFlowContext>({
      id: nodeId,
      dependsOn: prevId ? [prevId] : undefined,
      run: async (c) => {
        const innerCtx = c.context;
        const batchCompletionRef = {
          executionId: c.executionId,
          flowId: resolveCheckpointFlowId(c),
          ownerPhase: PHASE.FINAL_PARITY,
          subflowKey,
        };
        await innerCtx.targetChanges.begin(batchScope, {
          executionScopePrefix: `${FINAL_PARITY_FIXES_FLOW_ID}/${nodeId}`,
          completionRef: batchCompletionRef,
        });
        const modifiedFiles = new Set<string>();
        try {
          for (const { index, fix, resolvedTargetFile } of batch) {
            const fixTaskId = `fix-${index}`;
            const fixRemediation = buildRemediationContext({
              failureKind: 'parity', failureSummary: fix.description, taskId: fixTaskId,
              check: 'final-parity-checker',
              artifactPaths: [
                ...(fix.sourceFile ? [fix.sourceFile] : []),
                ...(resolvedTargetFile ? [resolvedTargetFile] : []),
              ],
              expectedSuccessCondition: `Parity issue resolved: ${fix.description}`,
            });

            const fixCtx = await innerCtx.contextBuilder.buildContext('code-migrator', PHASE.FINAL_PARITY, fixTaskId, {
              sourceFiles: fix.sourceFile ? [fix.sourceFile] : [],
              targetFiles: resolvedTargetFile ? [resolvedTargetFile] : [],
              taskScope: {
                description: `Fix parity issue: ${fix.description}`,
                acceptanceCriteria: [fix.description],
                parityChecks: [fix.description],
              },
              remediationContext: toAgentRemediationContext(fixRemediation),
            });
            const fixInv = buildInvocation(innerCtx, 'code-migrator', fixCtx, PHASE.FINAL_PARITY, fixTaskId);
            const fixResult = await launchFinalParityFixWithRetry(innerCtx, fixInv, fixTaskId, c.signal);

            if (!fixResult.success) {
              assertPhaseSuccess({
                phase: 5, name: 'Final Parity Verification', success: false,
                duration: 0, error: fixResult.error ?? `Required final-parity fix ${fixTaskId} failed`,
                exitCode: fixResult.exitCode ?? undefined,
                stderr: fixResult.stderr,
              });
            }

            for (const file of fixResult.extensions.outputFiles ?? []) {
              if (file) modifiedFiles.add(file);
            }
            if (resolvedTargetFile) modifiedFiles.add(resolvedTargetFile);
          }

          await runFinalParityBatchVerificationGates(
            innerCtx,
            batchScope,
            batch,
            modifiedFiles,
            c.signal,
          );
          await finalizePhaseTransaction(
            innerCtx,
            batchScope,
            PHASE.FINAL_PARITY,
            `validated final parity ${nodeId}`,
            async (accepted) => {
              const indexedFiles = resolveIndexedTargetFiles(
                innerCtx,
                accepted.changedPaths,
                [...modifiedFiles],
              );
              await updateTargetIndex(
                innerCtx,
                indexedFiles,
                `Phase 5 target index update (${batchScope})`,
              );
            },
            batchCompletionRef,
          );
          return { applied: batch.length };
        } catch (error) {
          await rollbackPhaseCandidate(innerCtx, batchScope, PHASE.FINAL_PARITY, {
            onlyIfPending: true,
            subflowKey,
            executionPrefix: `${FINAL_PARITY_FIXES_FLOW_ID}/${nodeId}`,
          });
          throw error;
        }
      },
    }));
    prevId = nodeId;
  }

  return defineFlow(FINAL_PARITY_FIXES_FLOW_ID, nodes);
}

/**
 * `until` predicate for the Phase 5 loop — returns true when the fresh
 * `final-parity-check` found zero fixes remaining.
 */
export function noFixesNeeded(
  ctx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  const lastCheck = readFinalParityCheckOutput(ctx);
  return lastCheck != null && lastCheck.fixCount === 0;
}

/** Required post-loop gate: loop exhaustion with blocking fixes is failure. */
export async function finalParityConverged(
  ctx: FlowExecutionContext<MigrationFlowContext>,
): Promise<boolean> {
  return noFixesNeeded(ctx);
}

/** Convenience helper executing one full Phase 5 check + fix-batches iteration (for direct step tests). */
export async function runFinalParityIteration(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FinalParityIterationResult> {
  const { FlowRunner } = await import('@cadre-dev/framework/flow');
  const check = await runFinalParityCheck(flowCtx);
  if (check.fixCount === 0) {
    return { detected: 0, applied: 0, failed: 0, remaining: 0 };
  }
  const subflowDef = await buildFinalParityFixSubflow(flowCtx);
  const runner = new FlowRunner<MigrationFlowContext>();
  const runResult = await runner.run(subflowDef, flowCtx.context, {
    checkpoint: new SubflowCheckpointAdapter(flowCtx.context.checkpoint, 'phase-5-fixes:direct', PHASE.FINAL_PARITY),
    concurrency: 1,
    signal: flowCtx.signal,
  });
  if (runResult.status !== 'completed') {
    throw runResult.error ?? new Error('Phase 5 fix subflow failed');
  }
  return { detected: check.fixCount, applied: check.fixCount, failed: 0, remaining: check.fixCount };
}
