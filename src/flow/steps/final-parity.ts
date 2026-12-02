/**
 * Phase 5 — Final Parity Verification (native resumable flow nodes)
 *
 *   final-parity-check       → read-only parity audit (chunked by unit or whole-repo)
 *   final-parity-fix-batches → dynamic subflow with bounded transactions per fix batch
 *   loop until fixCount === 0 (next iteration runs a fresh final-parity-check)
 */

import { isAbsolute, join, resolve } from 'node:path';
import {
  defineFlow,
  step,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowNode,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import type { MigrationFlowContext } from '../context.js';
import type { AgentResult, PhaseResult } from '../../agents/types.js';
import { toAgentRemediationContext } from '../../agents/types.js';
import { FinalParityCheckerSchema } from '../../agents/registry.js';
import { splitIntoNonOverlappingBatches } from '../../execution/task-graph.js';
import { SubflowCheckpointAdapter } from '../checkpoint-adapter.js';
import { ensureDir, fileExists, isPathInsideRoot, readJson, writeJson } from '../../util/fs.js';
import {
  buildInvocation, launchAgentWithEvents, loadCompilationUnits, recordTokens,
  finalizePhaseTransaction, buildRemediationContext, rollbackPhaseCandidate, runParallelInvocations,
  runPhaseVerificationGates, assertPhaseSuccess, updateTargetIndex,
  resolveIndexedTargetFiles, rebuildTargetIndexWithScip,
} from './shared.js';
import { PHASE } from '../phases.js';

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

async function collectFinalParityFixes(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FinalParityFix[]> {
  const ctx = flowCtx.context;
  const units = await loadCompilationUnits(ctx);

  if (units.length <= 1) {
    const ctxFile = await ctx.contextBuilder.buildContext('final-parity-checker', PHASE.FINAL_PARITY);
    const inv = buildInvocation(ctx, 'final-parity-checker', ctxFile, PHASE.FINAL_PARITY);
    const result = await launchAgentWithEvents(ctx, inv, flowCtx.signal);
    recordTokens(ctx, result, PHASE.FINAL_PARITY);

    if (!result.success && !isUsableFinalParityResult(result)) {
      const failResult: PhaseResult = {
        phase: 5, name: 'Final Parity Verification', success: false,
        duration: 0, error: result.error, exitCode: result.exitCode ?? undefined, stderr: result.stderr,
      };
      assertPhaseSuccess(failResult);
    }

    if (result.extensions.outputParsed && Array.isArray(result.extensions.structuredOutput?.['fixes'])) {
      return deduplicateFixes(result.extensions.structuredOutput['fixes'] as FinalParityFix[]);
    }
    ctx.logger.warn('Final-parity-checker structured output unavailable');
    assertPhaseSuccess({
      phase: 5, name: 'Final Parity Verification', success: false,
      duration: 0, error: 'No structured output with fixes array',
    });
    return [];
  }

  const concurrency = ctx.config.options.maxParallelAgents ?? 3;
  ctx.logger.info(
    `Phase 5 chunked parity check: ${units.length} compilation unit(s) with concurrency ${concurrency}`,
  );

  const invocations = await Promise.all(
    units.map(async (unit) => {
      const unitCtx = await ctx.contextBuilder.buildContext(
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
      return buildInvocation(ctx, 'final-parity-checker', unitCtx, PHASE.FINAL_PARITY, unit.id);
    }),
  );

  const results = await runParallelInvocations(ctx, PHASE.FINAL_PARITY, invocations, {
    concurrency,
    signal: flowCtx.signal,
  });

  const allFixes: FinalParityFix[] = [];
  for (let i = 0; i < results.length; i++) {
    const unit = units[i]!;
    const result = results[i]!;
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
    if (result.extensions.outputParsed && Array.isArray(result.extensions.structuredOutput?.['fixes'])) {
      allFixes.push(...(result.extensions.structuredOutput['fixes'] as FinalParityFix[]));
    } else {
      ctx.logger.warn(`Final-parity-checker structured output unavailable for unit ${unit.id}`);
      assertPhaseSuccess({
        phase: 5,
        name: 'Final Parity Verification',
        success: false,
        duration: 0,
        error: `No structured output with fixes array for unit ${unit.id}`,
      });
    }
  }

  return deduplicateFixes(allFixes);
}

/** Step 5.1: Run read-only final parity check and persist fixes artifact. */
export async function runFinalParityCheck(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FinalParityCheckResult> {
  const ctx = flowCtx.context;
  if (ctx.targetIndexer && !ctx.targetIndexer.isScipFresh) {
    await rebuildTargetIndexWithScip(ctx, 'Phase 5 target index SCIP rebuild');
  }
  const fixes = await collectFinalParityFixes(flowCtx);
  const fixesPath = finalParityFixesArtifactPath(ctx);
  await ensureDir(ctx.paths.artifactsPlanningDir);
  await writeJson(fixesPath, fixes);
  if (fixes.length === 0) {
    ctx.logger.info('Final parity check passed — no fixes needed');
  } else {
    ctx.logger.info(`Final parity found ${fixes.length} issue(s) requiring fix batches`);
  }
  return { fixCount: fixes.length, fixesPath };
}

/** Conditional predicate for `final-parity-fix-gate`. */
export function hasFinalParityFixes(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  const out = flowCtx.getStepOutput<FinalParityCheckResult>('final-parity-check');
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
  const fixesPath = parentCtx.getStepOutput<FinalParityCheckResult>('final-parity-check')?.fixesPath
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
          flowId: c.flowId,
          ownerPhase: PHASE.FINAL_PARITY,
          subflowKey,
        };
        await innerCtx.targetChanges.begin(batchScope, { completionRef: batchCompletionRef });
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
            const fixResult = await launchAgentWithEvents(innerCtx, fixInv, c.signal);
            recordTokens(innerCtx, fixResult, PHASE.FINAL_PARITY);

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

          await runPhaseVerificationGates(
            innerCtx,
            PHASE.FINAL_PARITY,
            'Final Parity Verification',
            batchScope,
            c.signal,
            { includeFormat: true },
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
  const lastCheck = ctx.getStepOutput<FinalParityCheckResult>('final-parity-check');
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
