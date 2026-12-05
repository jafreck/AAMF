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
import type {
  AgentInvocation,
  AgentResult,
  CompilationUnit,
  MigrationTask,
  PhaseResult,
  PriorRecoveryAttempt,
} from '../../agents/types.js';
import { toAgentRemediationContext } from '../../agents/types.js';
import { FinalParityCheckerSchema } from '../../agents/registry.js';
import { topologicalSort } from '../../execution/task-graph.js';
import { RetryExecutor } from '../../execution/retry.js';
import { SubflowCheckpointAdapter } from '../checkpoint-adapter.js';
import { resolveCheckpointFlowId } from '../../core/checkpoint.js';
import { syncTransactionAddedTargetModules } from '../../core/rust-module-sync.js';
import { ensureDir, fileExists, isPathInsideRoot, readJson, writeJson } from '../../util/fs.js';
import {
  assertBudgetAvailable,
  buildInvocation, launchAgentWithEvents, launchAgentWithInfraRetry, loadCompilationUnits,
  finalizePhaseTransaction, buildRemediationContext, rollbackPhaseCandidate,
  runCommand, runCommandWithRecovery, runPhaseVerificationGates, assertPhaseSuccess, updateTargetIndex,
  resolveIndexedTargetFiles, rebuildTargetIndexWithScip, getFailureRecoveryModel,
  isTransientModelFailure, recordRetryTarget, resolverReducedScope,
} from './shared.js';
import { resolveLoopMaxIterations } from '../iteration-policy.js';
import { PHASE } from '../phases.js';

export const FINAL_PARITY_CHECK_FLOW_ID = 'phase-5-check';
export const FINAL_PARITY_FIXES_FLOW_ID = 'phase-5-fix-batches';
export const DEFAULT_FINAL_PARITY_MAX_ITERATIONS = 3;

const MAX_FIXES_PER_UNIT_BATCH = 4;
const ITERATION_SEGMENT_RE = /^(?:iteration|iter)-(\d+)$/;

/**
 * Interpret `finalParityMaxIterations` (default 3, 0 = unlimited) as up to `N`
 * fix rounds, giving `final-parity-loop` `N + 1` iterations so the Nth fix
 * round is always followed by a verification-only convergence check pass.
 */
export function resolveFinalParityLoopMaxIterations(configured?: number): number {
  const maxFixRounds = resolveLoopMaxIterations(configured, DEFAULT_FINAL_PARITY_MAX_ITERATIONS);
  return Number.isFinite(maxFixRounds) ? maxFixRounds + 1 : Number.POSITIVE_INFINITY;
}

export interface FinalParityFix {
  severity?: 'critical' | 'major' | 'minor';
  description: string;
  details?: string;
  sourceFile: string;
  targetFile: string;
  targetFiles?: string[];
  sourceLocation?: string;
  targetLocation?: string;
}

export interface FinalParityResolutionRecord {
  description: string;
  sourceFile: string;
  targetFile: string;
  sourceLocation?: string;
  targetLocation?: string;
  scopeReduced: boolean;
  strategyApplied?: string;
  notes?: string;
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

export function finalParityAdvisoriesArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'final-parity-advisories.json');
}

export function finalParityHistoryArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'final-parity-history.json');
}

async function loadFinalParityHistory(ctx: MigrationFlowContext): Promise<FinalParityResolutionRecord[]> {
  const historyPath = finalParityHistoryArtifactPath(ctx);
  if (!(await fileExists(historyPath))) return [];
  try {
    const parsed = await readJson<unknown>(historyPath);
    return Array.isArray(parsed) ? (parsed as FinalParityResolutionRecord[]) : [];
  } catch {
    return [];
  }
}

async function appendFinalParityHistory(
  ctx: MigrationFlowContext,
  records: readonly FinalParityResolutionRecord[],
): Promise<void> {
  if (records.length === 0) return;
  const existing = await loadFinalParityHistory(ctx);
  const byKey = new Map<string, FinalParityResolutionRecord>();
  const recordKey = (r: FinalParityResolutionRecord) =>
    `${r.targetFile}:${r.targetLocation ?? ''}:${r.description.trim().toLowerCase()}`;
  for (const item of existing) {
    byKey.set(recordKey(item), item);
  }
  for (const item of records) {
    byKey.set(recordKey(item), item);
  }
  await ensureDir(ctx.paths.artifactsPlanningDir);
  await writeJson(finalParityHistoryArtifactPath(ctx), [...byKey.values()]);
}

function severityRank(severity: FinalParityFix['severity']): number {
  if (severity === 'critical') return 3;
  if (severity === 'minor') return 1;
  return 2;
}

function isBlockingFinalParityFix(fix: FinalParityFix): boolean {
  return (fix.severity ?? 'major') !== 'minor';
}

function extractIterationTag(executionPath: readonly string[]): string | undefined {
  for (let i = executionPath.length - 1; i >= 0; i--) {
    const seg = executionPath[i]!;
    if (ITERATION_SEGMENT_RE.test(seg)) return seg;
  }
  return undefined;
}

function extractIterationPrefix(executionPath: readonly string[]): string | undefined {
  for (let i = executionPath.length - 1; i >= 0; i--) {
    if (ITERATION_SEGMENT_RE.test(executionPath[i]!)) {
      return executionPath.slice(0, i + 1).join('/');
    }
  }
  return undefined;
}

/** Extract the 1-based loop iteration number from a FlowRunner executionPath, if present. */
export function extractIterationNumber(executionPath: readonly string[]): number | undefined {
  for (let i = executionPath.length - 1; i >= 0; i--) {
    const match = ITERATION_SEGMENT_RE.exec(executionPath[i]!);
    if (match) {
      const num = Number(match[1]);
      if (Number.isInteger(num) && num >= 1) return num;
    }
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

function parseTargetLineRange(rawLoc?: string): { start: number; end: number } | undefined {
  if (!rawLoc) return undefined;
  const trimmed = rawLoc.trim();
  const colonIdx = trimmed.lastIndexOf(':');
  const rangePart = colonIdx >= 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
  const match = /^L?(\d+)(?:\s*[-–]\s*L?(\d+))?$/i.exec(rangePart);
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = match[2] !== undefined ? Number(match[2]) : start;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end < start) {
    return undefined;
  }
  return { start, end };
}

function rangesOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start <= b.end && b.start <= a.end;
}

function mergeFixInto(existing: FinalParityFix, incoming: FinalParityFix): void {
  if (severityRank(incoming.severity) > severityRank(existing.severity)) {
    existing.severity = incoming.severity;
  }
  const extraDetail = incoming.details?.trim();
  if (extraDetail && !(existing.details ?? '').includes(extraDetail)) {
    const prefix = incoming.sourceFile ? `[Also reported from ${incoming.sourceFile}] ` : '';
    existing.details = existing.details
      ? `${existing.details} ${prefix}${extraDetail}`
      : `${prefix}${extraDetail}`;
  }
  const mergedTargets = new Set<string>();
  if (existing.targetFile) mergedTargets.add(existing.targetFile);
  for (const f of existing.targetFiles ?? []) if (f) mergedTargets.add(f);
  if (incoming.targetFile) mergedTargets.add(incoming.targetFile);
  for (const f of incoming.targetFiles ?? []) if (f) mergedTargets.add(f);
  const extras = [...mergedTargets].filter(f => f !== existing.targetFile);
  if (extras.length > 0) {
    existing.targetFiles = extras;
  }
}

function normalizeTargetLocationKey(ctx: MigrationFlowContext, fix: FinalParityFix): string | undefined {
  const rawLoc = fix.targetLocation?.trim();
  if (!rawLoc) return undefined;
  const resolvedTarget = fix.targetFile ? resolveFixTargetFile(ctx, fix.targetFile) : '';
  const colonIdx = rawLoc.lastIndexOf(':');
  const rangePart = colonIdx >= 0 ? rawLoc.slice(colonIdx + 1).trim() : '';
  if (resolvedTarget && rangePart) {
    return `${resolvedTarget}:${rangePart}`;
  }
  return resolvedTarget ? `${resolvedTarget}:${rawLoc}` : rawLoc;
}

function deduplicateFixes(fixes: FinalParityFix[], ctx?: MigrationFlowContext): FinalParityFix[] {
  const seenExact = new Set<string>();
  const byTargetLocation = new Map<string, FinalParityFix>();
  const byTargetFileRanges = new Map<string, Array<{
    fix: FinalParityFix;
    normSource: string;
    range: { start: number; end: number };
  }>>();
  const unique: FinalParityFix[] = [];

  for (const fix of fixes) {
    const normSource = ctx && fix.sourceFile ? resolveFixSourceFile(ctx, fix.sourceFile) : fix.sourceFile;
    const normTarget = ctx && fix.targetFile ? resolveFixTargetFile(ctx, fix.targetFile) : fix.targetFile;
    const normDesc = fix.description.trim().replace(/\s+/g, ' ').toLowerCase();
    const exactKey = `${normSource}:${normTarget}:${(fix.sourceLocation ?? '').trim()}:${normDesc}`;
    if (seenExact.has(exactKey)) continue;
    seenExact.add(exactKey);

    const targetLocKey = ctx ? normalizeTargetLocationKey(ctx, fix) : undefined;
    if (targetLocKey) {
      const existing = byTargetLocation.get(targetLocKey);
      if (existing) {
        mergeFixInto(existing, fix);
        continue;
      }
    }

    const lineRange = normTarget ? parseTargetLineRange(fix.targetLocation) : undefined;
    if (ctx && normTarget && lineRange) {
      const fileEntries = byTargetFileRanges.get(normTarget) ?? [];
      const crossUnitOverlap = fileEntries.find(
        entry => entry.normSource !== normSource && rangesOverlap(entry.range, lineRange),
      );
      if (crossUnitOverlap) {
        mergeFixInto(crossUnitOverlap.fix, fix);
        crossUnitOverlap.range = {
          start: Math.min(crossUnitOverlap.range.start, lineRange.start),
          end: Math.max(crossUnitOverlap.range.end, lineRange.end),
        };
        continue;
      }
      const copy: FinalParityFix = { ...fix, ...(fix.targetFiles ? { targetFiles: [...fix.targetFiles] } : {}) };
      if (targetLocKey) byTargetLocation.set(targetLocKey, copy);
      fileEntries.push({ fix: copy, normSource, range: lineRange });
      byTargetFileRanges.set(normTarget, fileEntries);
      unique.push(copy);
      continue;
    }

    const copy: FinalParityFix = { ...fix, ...(fix.targetFiles ? { targetFiles: [...fix.targetFiles] } : {}) };
    if (targetLocKey) byTargetLocation.set(targetLocKey, copy);
    unique.push(copy);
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

function resolveFixTargetFiles(ctx: MigrationFlowContext, fix: FinalParityFix): string[] {
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const raw of [fix.targetFile, ...(fix.targetFiles ?? [])]) {
    if (!raw || raw.trim().length === 0) continue;
    const abs = resolveFixTargetFile(ctx, raw.trim());
    if (abs && !seen.has(abs)) {
      seen.add(abs);
      resolved.push(abs);
    }
  }
  return resolved;
}

function resolveFixSourceFile(ctx: MigrationFlowContext, sourceFile: string): string {
  if (!sourceFile) return sourceFile;
  if (isAbsolute(sourceFile)) return resolve(sourceFile);
  const sourceRoot = resolve(ctx.config.source.path);
  const fromProject = resolve(ctx.projectRoot, sourceFile);
  if (isPathInsideRoot(sourceRoot, fromProject)) {
    return fromProject;
  }
  return resolve(sourceRoot, sourceFile);
}

function formatFixTaskDescription(fix: FinalParityFix): string {
  const parts = [`Fix parity issue: ${fix.description}`];
  if (fix.details && fix.details.trim().length > 0) {
    parts.push(`Details: ${fix.details.trim()}`);
  }
  if (fix.sourceLocation && fix.sourceLocation.trim().length > 0) {
    parts.push(`Source location: ${fix.sourceLocation.trim()}`);
  }
  if (fix.targetLocation && fix.targetLocation.trim().length > 0) {
    parts.push(`Target location: ${fix.targetLocation.trim()}`);
  }
  return parts.join('\n');
}

async function ensureTargetIndexReadyForPhase5(
  ctx: MigrationFlowContext,
  logContext: string,
): Promise<void> {
  if (!ctx.targetIndexer || ctx.targetIndexer.isScipFresh) return;
  if (ctx.config.options.kbIndex?.execution?.allowSubprocessExecution === true) {
    await rebuildTargetIndexWithScip(ctx, logContext);
    return;
  }
  if (!ctx.targetIndexer.isBuilt) {
    await ctx.gitLimiter(async () => {
      try {
        await ctx.targetIndexer!.build();
      } catch (err) {
        ctx.logger.warn(
          `${logContext} fallback build failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }
}

async function invokeFinalParityChecker(
  ctx: MigrationFlowContext,
  invocation: AgentInvocation,
  scopeLabel: string,
  signal: AbortSignal,
): Promise<AgentResult> {
  let result = await launchAgentWithInfraRetry(ctx, invocation, signal);
  if (
    !isUsableFinalParityResult(result) &&
    result.extensions.outputParsed === false &&
    result.extensions.failureKind === 'structured-output' &&
    !signal.aborted
  ) {
    assertBudgetAvailable(
      ctx,
      PHASE.FINAL_PARITY,
      'Final Parity Verification',
      `final-parity-checker structured-output retry (${scopeLabel})`,
    );
    ctx.logger.warn(
      `Final-parity-checker structured output parse failed for ${scopeLabel} ` +
      `(${result.error ?? result.extensions.parseError ?? 'unknown'}); retrying once`,
    );
    result = await launchAgentWithInfraRetry(ctx, invocation, signal);
  }
  return result;
}

async function launchFinalParityFixWithRetry(
  ctx: MigrationFlowContext,
  fix: FinalParityFix,
  fixTaskId: string,
  resolvedSourceFile: string,
  resolvedTargetFiles: string[],
  signal: AbortSignal,
): Promise<AgentResult> {
  const backoff = ctx.config.options.rateLimitBackoff;
  const fallbackModel = getFailureRecoveryModel(ctx);
  const priorAttempts: PriorRecoveryAttempt[] = [];

  const buildFixContext = async (attemptNumber: number) => {
    const fixRemediation = buildRemediationContext({
      failureKind: 'parity',
      failureSummary: fix.description,
      taskId: fixTaskId,
      check: 'final-parity-checker',
      artifactPaths: [
        ...(resolvedSourceFile ? [resolvedSourceFile] : []),
        ...resolvedTargetFiles,
      ],
      expectedSuccessCondition: `Parity issue resolved: ${fix.description}`,
    });
    fixRemediation.parityIssues = [{
      severity: fix.severity ?? 'major',
      description: fix.description,
      details: fix.details ?? fix.description,
      sourceLocation: fix.sourceLocation ?? resolvedSourceFile,
      ...(fix.targetLocation ? { targetLocation: fix.targetLocation } : {}),
    }];
    if (priorAttempts.length > 0) {
      fixRemediation.priorAttempts = [...priorAttempts];
    }

    return ctx.contextBuilder.buildContext('parity-failure-resolver', PHASE.FINAL_PARITY, fixTaskId, {
      failureReport: formatFixTaskDescription(fix),
      failureType: 'parity',
      sourceFiles: resolvedSourceFile ? [resolvedSourceFile] : [],
      targetFiles: resolvedTargetFiles,
      attemptNumber,
      taskScope: {
        description: formatFixTaskDescription(fix),
        acceptanceCriteria: [fix.description],
        parityChecks: [fix.description],
      },
      remediationContext: toAgentRemediationContext(fixRemediation),
    });
  };

  const initialCtx = await buildFixContext(1);
  const invocation = buildInvocation(ctx, 'parity-failure-resolver', initialCtx, PHASE.FINAL_PARITY, fixTaskId);
  invocation.extensions = {
    ...invocation.extensions,
    attemptNumber: 1,
    maxAttempts: ctx.config.options.maxRetriesPerTask,
    invocationReason: 'parity-recovery',
  };

  const retryExec = new RetryExecutor(
    async (inv) => {
      const preAttemptTree = await ctx.targetChanges.captureSnapshotTree();
      const result = await launchAgentWithEvents(ctx, inv, signal);
      if (!result.success) {
        await ctx.targetChanges.restoreSnapshotTree(preAttemptTree);
      }
      return result;
    },
    ctx.logger,
    { rateLimitGate: ctx.launcher.getRateLimitGate?.() },
  );
  return retryExec.executeWithRetry(invocation, {
    maxAttempts: ctx.config.options.maxRetriesPerTask,
    maxInfraRetries: backoff.maxInfraRetries,
    initialDelayMs: backoff.initialDelayMs === 0 ? 0 : undefined,
    maxDelayMs: backoff.maxDelayMs,
    signal,
    onInfraRetry: async (_infraAttempt, error, failedResult) => {
      if (fallbackModel && isTransientModelFailure(error, failedResult) && invocation.modelOverride !== fallbackModel) {
        invocation.modelOverride = fallbackModel;
        ctx.logger.warn(`Switching Phase 5 ${fixTaskId} parity-failure-resolver to fallback model: ${fallbackModel}`);
      }
    },
    onRetry: async (attempt, error) => {
      assertBudgetAvailable(
        ctx,
        PHASE.FINAL_PARITY,
        'Final Parity Verification',
        `${fixTaskId} retry ${attempt}`,
      );
      priorAttempts.push({
        attempt,
        issueCount: 1,
        unresolvedIssues: [error.slice(0, 240)],
      });
      await recordRetryTarget(ctx, {
        scope: 'parity',
        attempt,
        maxAttempts: ctx.config.options.maxRetriesPerTask,
        taskId: fixTaskId,
        check: 'final-parity-fix',
        summary: error,
      });
      const nextCtx = await buildFixContext(attempt + 1);
      invocation.contextPath = nextCtx.contextPath;
      invocation.outputPath = nextCtx.outputPath;
      invocation.extensions = {
        ...invocation.extensions,
        attemptNumber: attempt + 1,
      };
      if (fallbackModel && isTransientModelFailure(error) && invocation.modelOverride !== fallbackModel) {
        invocation.modelOverride = fallbackModel;
        ctx.logger.warn(`Switching Phase 5 ${fixTaskId} parity-failure-resolver to fallback model: ${fallbackModel}`);
      }
    },
  });
}

function buildFinalParityBatchRecoveryTask(
  ctx: MigrationFlowContext,
  batchScope: string,
  batch: ReadonlyArray<IndexedFix>,
  modifiedFiles: ReadonlySet<string>,
): MigrationTask {
  const sourceFiles = Array.from(new Set(
    batch.map(item => resolveFixSourceFile(ctx, item.fix.sourceFile)).filter(Boolean),
  ));
  const targetFiles = Array.from(new Set([
    ...batch.flatMap(item => item.resolvedTargetFiles).filter(Boolean),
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
  batch: ReadonlyArray<IndexedFix>,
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
  const recoveryTask = buildFinalParityBatchRecoveryTask(ctx, batchScope, batch, modifiedFiles);
  const artifactPaths = Array.from(new Set([...recoveryTask.sourceFiles, ...recoveryTask.targetFiles]));

  let needsRegressionRecheck = false;

  for (let idx = 0; idx < configuredChecks.length; idx++) {
    const check = configuredChecks[idx]!;
    const result = await runCommand(ctx, check.label, check.command, batchScope, signal);
    if (result.success) {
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
    if (idx > 0) {
      needsRegressionRecheck = true;
    }
  }

  // If recovery edited code after an earlier gate had already been validated (including
  // when an earlier gate also recovered), re-run the deterministic gates once to ensure
  // no regression was introduced.
  if (needsRegressionRecheck) {
    await runPhaseVerificationGates(
      ctx,
      PHASE.FINAL_PARITY,
      'Final Parity Verification',
      batchScope,
      signal,
      { includeFormat: true },
    );
  }
}

function parseFinalParityCheckOutput(raw: unknown): FinalParityCheckResult | undefined {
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

export function readFinalParityCheckOutput(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): FinalParityCheckResult | undefined {
  const iterationPrefix = extractIterationPrefix(flowCtx.executionPath);
  if (iterationPrefix) {
    const scopedRaw = flowCtx.getExecutionOutput?.<unknown>(`${iterationPrefix}/final-parity-check`);
    return parseFinalParityCheckOutput(scopedRaw);
  }
  return parseFinalParityCheckOutput(flowCtx.getStepOutput<unknown>('final-parity-check'));
}

/** Compute runner options for the dynamic Phase 5 per-unit parity check subflow. */
export function computePhase5CheckRunnerOptions(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): FlowRunnerOptions<MigrationFlowContext> {
  const scopeKey = `phase-5-check:${flowCtx.executionPath.join('/')}`;
  return {
    checkpoint: new SubflowCheckpointAdapter(flowCtx.context.checkpoint, scopeKey, PHASE.FINAL_PARITY),
    concurrency: flowCtx.context.config.options.maxParallelAgents ?? 3,
    concurrentNodes: true,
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
          assertBudgetAvailable(
            innerCtx,
            PHASE.FINAL_PARITY,
            'Final Parity Verification',
            'final-parity-check',
          );
          await ensureTargetIndexReadyForPhase5(innerCtx, 'Phase 5 target index SCIP rebuild');
          const priorResolutions = await loadFinalParityHistory(innerCtx);
          const ctxFile = await innerCtx.contextBuilder.buildContext(
            'final-parity-checker',
            PHASE.FINAL_PARITY,
            undefined,
            priorResolutions.length > 0 ? { priorResolutions } : undefined,
          );
          const inv = buildInvocation(innerCtx, 'final-parity-checker', ctxFile, PHASE.FINAL_PARITY);
          const result = await invokeFinalParityChecker(innerCtx, inv, 'whole-repo', c.signal);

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

          let rawFixes: FinalParityFix[] = [];
          if (result.extensions.outputParsed && Array.isArray(result.extensions.structuredOutput?.['fixes'])) {
            rawFixes = deduplicateFixes(result.extensions.structuredOutput['fixes'] as FinalParityFix[], innerCtx);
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

          const blockingFixes = rawFixes.filter(isBlockingFinalParityFix);
          const advisoryFixes = rawFixes.filter(f => !isBlockingFinalParityFix(f));
          const fixesPath = finalParityFixesArtifactPath(innerCtx);
          await ensureDir(innerCtx.paths.artifactsPlanningDir);
          await writeJson(fixesPath, blockingFixes);
          if (advisoryFixes.length > 0) {
            await writeJson(finalParityAdvisoriesArtifactPath(innerCtx), advisoryFixes);
            innerCtx.logger.info(
              `Final parity recorded ${advisoryFixes.length} non-blocking minor advisory finding(s)`,
            );
          }
          if (blockingFixes.length === 0) {
            innerCtx.logger.info('Final parity check passed — no blocking fixes needed');
          } else {
            innerCtx.logger.info(`Final parity found ${blockingFixes.length} blocking issue(s) requiring fix batches`);
          }
          return { fixCount: blockingFixes.length, fixesPath } satisfies FinalParityCheckResult;
        },
      }),
    ]);
  }

  const concurrency = ctx.config.options.maxParallelAgents ?? 3;
  const iterationTag = extractIterationTag(parentCtx.executionPath);
  ctx.logger.info(
    `Phase 5 chunked parity check: ${units.length} compilation unit(s) with concurrency ${concurrency}`,
  );

  const nodes: FlowNode<MigrationFlowContext>[] = [
    step<MigrationFlowContext>({
      id: 'final-parity-scip-prep',
      run: async (c) => {
        await ensureTargetIndexReadyForPhase5(c.context, 'Phase 5 target index SCIP rebuild');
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
        assertBudgetAvailable(
          innerCtx,
          PHASE.FINAL_PARITY,
          'Final Parity Verification',
          `final-parity-check unit ${unit.id}`,
        );
        activeUnits++;
        innerCtx.peakConcurrency = Math.max(innerCtx.peakConcurrency, activeUnits);
        try {
          const priorResolutions = await loadFinalParityHistory(innerCtx);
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
              ...(priorResolutions.length > 0 ? { priorResolutions } : {}),
            },
          );
          const inv = buildInvocation(innerCtx, 'final-parity-checker', unitCtx, PHASE.FINAL_PARITY, unit.id);
          const result = await invokeFinalParityChecker(innerCtx, inv, `unit ${unit.id}`, c.signal);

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
      const deduplicated = deduplicateFixes(allFixes, innerCtx);
      const blockingFixes = deduplicated.filter(isBlockingFinalParityFix);
      const advisoryFixes = deduplicated.filter(f => !isBlockingFinalParityFix(f));
      const fixesPath = finalParityFixesArtifactPath(innerCtx);
      await ensureDir(innerCtx.paths.artifactsPlanningDir);
      await writeJson(fixesPath, blockingFixes);
      if (advisoryFixes.length > 0) {
        await writeJson(finalParityAdvisoriesArtifactPath(innerCtx), advisoryFixes);
        innerCtx.logger.info(
          `Final parity recorded ${advisoryFixes.length} non-blocking minor advisory finding(s)`,
        );
      }
      if (blockingFixes.length === 0) {
        innerCtx.logger.info('Final parity check passed — no blocking fixes needed');
      } else {
        innerCtx.logger.info(`Final parity found ${blockingFixes.length} blocking issue(s) requiring fix batches`);
      }
      return { fixCount: blockingFixes.length, fixesPath } satisfies FinalParityCheckResult;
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
  if ((out?.fixCount ?? 0) <= 0) return false;
  const maxFixRounds = resolveLoopMaxIterations(
    flowCtx.context.config.options.finalParityMaxIterations,
    DEFAULT_FINAL_PARITY_MAX_ITERATIONS,
  );
  if (!Number.isFinite(maxFixRounds)) return true;
  const iteration = extractIterationNumber(flowCtx.executionPath);
  if (iteration !== undefined && iteration > maxFixRounds) {
    flowCtx.context.logger.warn(
      `Phase 5 iteration ${iteration} is the final verification-only pass (maxFixRounds=${maxFixRounds}); skipping fix batches with ${out!.fixCount} remaining blocking issue(s)`,
    );
    return false;
  }
  return true;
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

type IndexedFix = {
  index: number;
  fix: FinalParityFix;
  resolvedTargetFile: string;
  resolvedTargetFiles: string[];
};

function resolveOwningUnitId(
  targetRoot: string,
  resolvedTargetFile: string,
  units: readonly CompilationUnit[],
): string | undefined {
  if (!resolvedTargetFile || units.length === 0) return undefined;
  let bestUnitId: string | undefined;
  let bestLen = -1;
  for (const unit of units) {
    const unitRoot = resolve(targetRoot, unit.targetPath);
    if (isPathInsideRoot(unitRoot, resolvedTargetFile) && unitRoot.length > bestLen) {
      bestLen = unitRoot.length;
      bestUnitId = unit.id;
    }
  }
  return bestUnitId;
}

/**
 * Group serial Phase 5 fix transactions by target file (and compilation unit when
 * available, in topological unit order) so coupled edits to the same file/unit
 * validate together while unrelated units stay isolated from rollback blast radius.
 */
function partitionFixesIntoSafeBatches(
  ctx: MigrationFlowContext,
  fixes: FinalParityFix[],
  units: readonly CompilationUnit[] = [],
): IndexedFix[][] {
  const indexed: IndexedFix[] = fixes.map((fix, index) => {
    const resolvedTargetFiles = resolveFixTargetFiles(ctx, fix);
    return {
      index,
      fix,
      resolvedTargetFile: resolvedTargetFiles[0] ?? '',
      resolvedTargetFiles,
    };
  });

  // Group fixes sharing the exact same resolvedTargetFile together so coupled
  // same-file edits always run inside a single transaction.
  const fileGroupOrder: string[] = [];
  const fileGroups = new Map<string, IndexedFix[]>();
  const ungrouped: IndexedFix[] = [];
  for (const item of indexed) {
    if (!item.resolvedTargetFile) {
      ungrouped.push(item);
      continue;
    }
    const group = fileGroups.get(item.resolvedTargetFile);
    if (group) {
      group.push(item);
    } else {
      fileGroupOrder.push(item.resolvedTargetFile);
      fileGroups.set(item.resolvedTargetFile, [item]);
    }
  }

  const batches: IndexedFix[][] = [];

  if (units.length > 1) {
    const targetRoot = resolve(ctx.config.target.outputPath);
    let orderedUnitIds: string[];
    try {
      orderedUnitIds = topologicalSort(
        units.map(u => ({ id: u.id, dependencies: u.dependsOn })),
        { missingDependencyPolicy: 'ignore' },
      ).map(u => u.id);
    } catch {
      orderedUnitIds = units.map(u => u.id);
    }

    const groupsByUnit = new Map<string, IndexedFix[][]>();
    const unownedGroups: IndexedFix[][] = [];
    for (const filePath of fileGroupOrder) {
      const group = fileGroups.get(filePath)!;
      const unitId = resolveOwningUnitId(targetRoot, filePath, units);
      if (unitId) {
        const list = groupsByUnit.get(unitId) ?? [];
        list.push(group);
        groupsByUnit.set(unitId, list);
      } else {
        unownedGroups.push(group);
      }
    }

    const packGroups = (groups: IndexedFix[][]) => {
      let current: IndexedFix[] = [];
      for (const group of groups) {
        if (current.length > 0 && current.length + group.length > MAX_FIXES_PER_UNIT_BATCH) {
          batches.push(current);
          current = [];
        }
        current.push(...group);
        if (current.length >= MAX_FIXES_PER_UNIT_BATCH) {
          batches.push(current);
          current = [];
        }
      }
      if (current.length > 0) batches.push(current);
    };

    for (const unitId of orderedUnitIds) {
      const unitGroups = groupsByUnit.get(unitId);
      if (unitGroups && unitGroups.length > 0) {
        packGroups(unitGroups);
      }
    }
    for (const group of unownedGroups) {
      batches.push(group);
    }
  } else {
    for (const filePath of fileGroupOrder) {
      batches.push(fileGroups.get(filePath)!);
    }
  }

  for (const exclusive of ungrouped) {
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
  const rawFixes = await readJson<FinalParityFix[]>(fixesPath);
  const fixes = deduplicateFixes(rawFixes, ctx).filter(isBlockingFinalParityFix);
  if (fixes.length === 0) {
    return defineFlow(FINAL_PARITY_FIXES_FLOW_ID, []);
  }

  const units = await loadCompilationUnits(ctx);
  const subflowKey = `phase-5-fixes:${parentCtx.executionPath.join('/')}`;
  const batches = partitionFixesIntoSafeBatches(ctx, fixes, units);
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
        assertBudgetAvailable(
          innerCtx,
          PHASE.FINAL_PARITY,
          'Final Parity Verification',
          batchScope,
        );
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
        const batchResolutions: FinalParityResolutionRecord[] = [];
        try {
          for (const { index, fix, resolvedTargetFiles } of batch) {
            const fixTaskId = `fix-${index}`;
            assertBudgetAvailable(
              innerCtx,
              PHASE.FINAL_PARITY,
              'Final Parity Verification',
              fixTaskId,
            );
            const resolvedSourceFile = resolveFixSourceFile(innerCtx, fix.sourceFile);
            const fixResult = await launchFinalParityFixWithRetry(
              innerCtx,
              fix,
              fixTaskId,
              resolvedSourceFile,
              resolvedTargetFiles,
              c.signal,
            );

            if (!fixResult.success) {
              assertPhaseSuccess({
                phase: 5, name: 'Final Parity Verification', success: false,
                duration: 0, error: fixResult.error ?? `Required final-parity fix ${fixTaskId} failed`,
                exitCode: fixResult.exitCode ?? undefined,
                stderr: fixResult.stderr,
              });
            }

            const scopeReduced = resolverReducedScope(fixResult);
            const structured = fixResult.extensions.structuredOutput as Record<string, unknown> | undefined;
            const strategyApplied = typeof structured?.['strategyApplied'] === 'string' && structured['strategyApplied'].trim().length > 0
              ? structured['strategyApplied'].trim()
              : undefined;
            const notes = typeof structured?.['notes'] === 'string' && structured['notes'].trim().length > 0
              ? structured['notes'].trim()
              : undefined;
            if (scopeReduced) {
              innerCtx.logger.info(
                `Phase 5 ${fixTaskId} adjudicated as out-of-scope / constraint-impossible (scopeReduced=true): ${fix.description}`,
              );
            }
            batchResolutions.push({
              description: fix.description,
              sourceFile: fix.sourceFile,
              targetFile: fix.targetFile,
              ...(fix.sourceLocation ? { sourceLocation: fix.sourceLocation } : {}),
              ...(fix.targetLocation ? { targetLocation: fix.targetLocation } : {}),
              scopeReduced,
              ...(strategyApplied ? { strategyApplied } : {}),
              ...(notes ? { notes } : {}),
            });

            for (const file of fixResult.extensions.outputFiles ?? []) {
              if (file) modifiedFiles.add(file);
            }
            if (!scopeReduced) {
              for (const targetPath of resolvedTargetFiles) {
                if (targetPath) modifiedFiles.add(targetPath);
              }
            }
          }

          await syncTransactionAddedTargetModules(
            innerCtx.config.target.language,
            innerCtx.config.target.outputPath,
            innerCtx.targetChanges,
            innerCtx.logger,
          );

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
              await appendFinalParityHistory(innerCtx, batchResolutions);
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
