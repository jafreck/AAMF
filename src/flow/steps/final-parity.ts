/**
 * Phase 5 — Final Parity Verification (native resumable flow nodes)
 *
 *   final-parity-entry-gate  → single runtime build/lint/test gate with bounded recovery
 *   final-parity-check       → bounded, evidence-backed read-only parity audit (sharded + workspace)
 *   final-parity-fix-batches → frozen fix-group dynamic subflow with bounded transactions
 *   loop until fixCount === 0 (next iteration runs a fresh final-parity-check)
 */

import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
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
import {
  FinalParityCheckerSchema,
  FinalParityCoverageEntrySchema,
  type FinalParityCoverageEntry,
} from '../../agents/registry.js';
import { topologicalSort } from '../../execution/task-graph.js';
import { RetryExecutor } from '../../execution/retry.js';
import { SubflowCheckpointAdapter } from '../checkpoint-adapter.js';
import { resolveCheckpointFlowId, stripSubflowSnapshotPrefixes } from '../../core/checkpoint.js';
import { syncTransactionAddedTargetModules } from '../../languages/index.js';
import { resolveMigrationPolicy } from '../../config/schema.js';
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
import {
  DEFAULT_MAX_LINES_PER_SHARD,
  DEFAULT_MAX_SOURCE_FILES_PER_SHARD,
  buildFinalParityAuditInventory,
  finalParityInventoryArtifactPath,
  isExcludedByPatterns,
  persistFinalParityAuditInventory,
  type AuditScope,
  type AuditScopeKind,
  type BuildAuditInventoryOptions,
  type FinalParityAuditInventory,
} from './final-parity-inventory.js';

export {
  DEFAULT_MAX_LINES_PER_SHARD,
  DEFAULT_MAX_SOURCE_FILES_PER_SHARD,
  buildFinalParityAuditInventory,
  finalParityInventoryArtifactPath,
  persistFinalParityAuditInventory,
  type AuditScope,
  type AuditScopeKind,
  type BuildAuditInventoryOptions,
  type FinalParityAuditInventory,
};

export const FINAL_PARITY_ENTRY_GATE_SCOPE = 'phase-5-entry-gate';
export const FINAL_PARITY_CHECK_FLOW_ID = 'phase-5-check';
export const FINAL_PARITY_FIXES_FLOW_ID = 'phase-5-fix-batches';
export const DEFAULT_FINAL_PARITY_MAX_ITERATIONS = 3;

const MAX_FIXES_PER_UNIT_BATCH = 4;
const ITERATION_SEGMENT_RE = /^(?:iteration|iter)-(\d+)$/;
const LEGACY_FIX_BATCH_EXEC_RE = /\/fix-batch-\d+$/;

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
  id?: string;
  severity?: 'critical' | 'major' | 'minor';
  confidence?: 'high' | 'medium' | 'low';
  description: string;
  details?: string;
  sourceFile: string;
  targetFile: string;
  targetFiles?: string[];
  sourceLocation?: string;
  targetLocation?: string;
}

export interface FinalParityResolutionRecord {
  findingId?: string;
  description: string;
  sourceFile: string;
  targetFile: string;
  sourceLocation?: string;
  targetLocation?: string;
  scopeReduced: boolean;
  strategyApplied?: string;
  notes?: string;
}

export interface FinalParityScopeSidecar {
  scopeId: string;
  targetTreeOid: string;
  recordedAt: string;
  fixes: FinalParityFix[];
  coverage: FinalParityCoverageEntry[];
}

export interface FinalParityScopeCoverageResult {
  scopeId: string;
  stepId: string;
  kind: AuditScopeKind;
  targetTreeOid: string;
  status: 'passed' | 'failed' | 'not-checked' | 'missing' | 'oversized' | 'stale';
  blockingFixCount: number;
  advisoryFixCount: number;
  coverage: FinalParityCoverageEntry[];
  diagnostic?: string;
}

export interface FinalParityCoverageSummary {
  version: 1;
  iterationTag?: string;
  targetTreeOid: string;
  verifiedAt: string;
  status: 'passed' | 'failed';
  inventoryPath: string;
  expectedScopeIds: string[];
  verifiedScopes: FinalParityScopeCoverageResult[];
  failures: string[];
  invalidatedAt?: string;
  invalidatedReason?: string;
  invalidatedByTreeOid?: string;
}

export interface FinalParityEntryGateCheckRecord {
  label: 'build' | 'lint' | 'test';
  passed: boolean;
  recovered: boolean;
}

export interface FinalParityEntryGateResult {
  version: 1;
  status: 'passed' | 'skipped';
  recovered: boolean;
  targetTreeOid: string;
  verifiedAt: string;
  checks: FinalParityEntryGateCheckRecord[];
  reason?: string;
}

export interface FrozenFixGroupItem {
  index: number;
  findingId: string;
  fix: FinalParityFix;
}

export interface FrozenFixGroup {
  nodeId: string;
  groupKey: string;
  unitId?: string;
  targetFiles: string[];
  items: FrozenFixGroupItem[];
}

export interface FrozenFinalParityFixPlan {
  version: 1;
  iterationTag?: string;
  createdAt: string;
  fixesPath: string;
  fixesDigest: string;
  nodeIdMode: 'fix-group' | 'legacy-fix-batch';
  groups: FrozenFixGroup[];
}

export interface FinalParityGroupDiffRecord {
  changedPathsCount: number;
  nonScopeReducedCount: number;
  scopeReducedCount: number;
}

export interface FinalParityIterationRecord {
  iterationKey: string;
  iterationNumber: number;
  recordedAt: string;
  targetTreeOid: string;
  blockingFindingIds: string[];
  advisoryCount: number;
  diffCount: number;
  nonScopeReducedCount: number;
  scopeReducedCount: number;
  groupDiffs: Record<string, FinalParityGroupDiffRecord>;
  stagnated?: boolean;
  zeroDiffFailure?: boolean;
}

export interface FinalParityCheckResult {
  fixCount: number;
  fixesPath: string;
  coveragePath?: string;
  inventoryPath?: string;
  targetTreeOid?: string;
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

export function finalParityCoverageArtifactPath(
  ctx: MigrationFlowContext,
  iterationTag?: string,
): string {
  const filename = iterationTag
    ? `final-parity-coverage-${iterationTag}.json`
    : 'final-parity-coverage.json';
  return join(ctx.paths.artifactsPlanningDir, filename);
}

export function finalParityEntryGateArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'final-parity-entry-gate.json');
}

export function finalParityFixPlanArtifactPath(
  ctx: MigrationFlowContext,
  iterationTag?: string,
): string {
  const filename = iterationTag
    ? `final-parity-fix-plan-${iterationTag}.json`
    : 'final-parity-fix-plan.json';
  return join(ctx.paths.artifactsPlanningDir, filename);
}

export function finalParityIterationsArtifactPath(ctx: MigrationFlowContext): string {
  return join(ctx.paths.artifactsPlanningDir, 'final-parity-iterations.json');
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function normalizePosixRelPath(rawPath: string, rootDir?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (rootDir) {
    const absRoot = resolve(rootDir);
    const absPath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(absRoot, trimmed);
    if (isPathInsideRoot(absRoot, absPath)) {
      return relative(absRoot, absPath).replaceAll('\\', '/').replace(/^\.\//, '');
    }
    return absPath.replaceAll('\\', '/');
  }
  return trimmed.replaceAll('\\', '/').replace(/^\.\//, '');
}

/**
 * Compute a deterministic stable finding fingerprint from normalized
 * target/source coordinates and description so identities survive
 * check -> remediation -> recheck iterations.
 */
export function computeFinalParityFindingId(
  fix: Pick<FinalParityFix, 'description' | 'sourceFile' | 'targetFile' | 'sourceLocation' | 'targetLocation'>,
  ctx?: MigrationFlowContext,
): string {
  const normTarget = fix.targetFile
    ? normalizePosixRelPath(
      ctx ? resolveFixTargetFile(ctx, fix.targetFile) : fix.targetFile,
      ctx?.config.target.outputPath,
    )
    : '';
  const normSource = fix.sourceFile
    ? normalizePosixRelPath(
      ctx ? resolveFixSourceFile(ctx, fix.sourceFile) : fix.sourceFile,
      ctx?.config.source.path,
    )
    : '';
  const rawTargetLoc = fix.targetLocation?.trim() ?? '';
  const targetRange = parseTargetLineRange(rawTargetLoc);
  const normTargetLoc = targetRange
    ? `${targetRange.start}-${targetRange.end}`
    : rawTargetLoc.replaceAll('\\', '/');
  const normSourceLoc = (fix.sourceLocation?.trim() ?? '').replaceAll('\\', '/');
  const normDesc = fix.description.trim().replace(/\s+/g, ' ').toLowerCase();

  const digest = sha256Hex(
    JSON.stringify([normTarget, normTargetLoc, normSource, normSourceLoc, normDesc]),
  );
  return `fp-${digest.slice(0, 16)}`;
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
    r.findingId ?? `${r.targetFile}:${r.targetLocation ?? ''}:${r.description.trim().toLowerCase()}`;
  for (const item of existing) {
    byKey.set(recordKey(item), item);
  }
  for (const item of records) {
    byKey.set(recordKey(item), item);
  }
  await ensureDir(ctx.paths.artifactsPlanningDir);
  await writeJson(finalParityHistoryArtifactPath(ctx), [...byKey.values()]);
}

async function loadFinalParityIterations(ctx: MigrationFlowContext): Promise<FinalParityIterationRecord[]> {
  const iterPath = finalParityIterationsArtifactPath(ctx);
  if (!(await fileExists(iterPath))) return [];
  try {
    const parsed = await readJson<unknown>(iterPath);
    return Array.isArray(parsed) ? (parsed as FinalParityIterationRecord[]) : [];
  } catch {
    return [];
  }
}

async function saveFinalParityIterations(
  ctx: MigrationFlowContext,
  records: readonly FinalParityIterationRecord[],
): Promise<void> {
  await ensureDir(ctx.paths.artifactsPlanningDir);
  await writeJson(finalParityIterationsArtifactPath(ctx), records);
}

/**
 * Mark persisted Phase 5 coverage as invalidated whenever target files are
 * edited or rolled back so resumed checkpoints can never certify stale code.
 */
async function invalidateFinalParityCoverage(
  ctx: MigrationFlowContext,
  reason: string,
  newTreeOid?: string,
): Promise<void> {
  const coveragePath = finalParityCoverageArtifactPath(ctx);
  if (!(await fileExists(coveragePath))) return;
  try {
    const existing = await readJson<FinalParityCoverageSummary>(coveragePath);
    const updated: FinalParityCoverageSummary = {
      ...existing,
      status: 'failed',
      invalidatedAt: new Date().toISOString(),
      invalidatedReason: reason,
      ...(newTreeOid ? { invalidatedByTreeOid: newTreeOid } : {}),
    };
    await writeJson(coveragePath, updated);
  } catch {
    // Ignore malformed pre-existing coverage file on invalidation
  }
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
      const copy: FinalParityFix = {
        ...fix,
        id: fix.id?.trim() || computeFinalParityFindingId(fix, ctx),
        ...(fix.targetFiles ? { targetFiles: [...fix.targetFiles] } : {}),
      };
      if (targetLocKey) byTargetLocation.set(targetLocKey, copy);
      fileEntries.push({ fix: copy, normSource, range: lineRange });
      byTargetFileRanges.set(normTarget, fileEntries);
      unique.push(copy);
      continue;
    }

    const copy: FinalParityFix = {
      ...fix,
      id: fix.id?.trim() || computeFinalParityFindingId(fix, ctx),
      ...(fix.targetFiles ? { targetFiles: [...fix.targetFiles] } : {}),
    };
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
  if (ctx.config.kb?.execution?.allowSubprocessExecution === true) {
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
  const backoff = ctx.config.agent.rateLimitBackoff;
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
    maxAttempts: ctx.config.execution.maxRetriesPerTask,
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
    maxAttempts: ctx.config.execution.maxRetriesPerTask,
    maxInfraRetries: backoff.maxRetries,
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
        maxAttempts: ctx.config.execution.maxRetriesPerTask,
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

// ─── Phase 5 Entry Build/Lint/Test Gate ─────────────────────────────────────

async function buildPhase5EntryGateRecoveryTask(
  ctx: MigrationFlowContext,
): Promise<MigrationTask> {
  const units = await loadCompilationUnits(ctx);
  const sourceFiles = [...new Set(
    units.flatMap(u => u.sourceFiles.map(f => resolveFixSourceFile(ctx, f))),
  )].filter(Boolean);
  const targetFiles = [...new Set(
    units.map(u => resolveFixTargetFile(ctx, u.targetPath)),
  )].filter(Boolean);
  return {
    id: FINAL_PARITY_ENTRY_GATE_SCOPE,
    name: 'Phase 5 entry build/lint/test gate recovery',
    sourceFiles: sourceFiles.length > 0 ? sourceFiles : [resolve(ctx.config.source.path)],
    targetFiles: targetFiles.length > 0 ? targetFiles : [resolve(ctx.config.target.outputPath)],
    knowledgeBaseRef: FINAL_PARITY_ENTRY_GATE_SCOPE,
    dependencies: [],
    complexity: 'moderate',
    description: 'Recover failing target build, lint, or test gate at Phase 5 entry before running read-only final parity audit.',
    acceptanceCriteria: ['Target build, lint, and test commands pass cleanly before Phase 5 final parity audit'],
    parityChecks: ['phase-5-entry-gate'],
  };
}

/**
 * Step 5.0: Run a single runtime build/lint/test verification gate once at
 * Phase 5 entry before iteration 1 of `final-parity-loop`.
 *
 * Because `final-parity-checker` is strictly read-only without `execute`, this
 * establishes a verified baseline without duplicating full-suite runs per shard.
 * Failures recover inside a dedicated bounded `targetChanges` transaction
 * (`phase-5-entry-gate`) with rollback on exhaustion.
 */
export async function runFinalParityEntryGate(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): Promise<FinalParityEntryGateResult> {
  const ctx = flowCtx.context;
  const configuredChecks = ([
    { label: 'build' as const, command: ctx.config.target.buildCommand },
    { label: 'lint' as const, command: ctx.config.target.lintCommand },
    { label: 'test' as const, command: ctx.config.target.testCommand },
  ]).filter((c): c is { label: 'build' | 'lint' | 'test'; command: string } => Boolean(c.command));

  const initialTreeOid = await ctx.targetChanges.captureSnapshotTree();
  await ensureDir(ctx.paths.artifactsPlanningDir);
  // Reset Phase 5 iteration tracking at Phase 5 entry so --from-phase 5 starts clean
  await saveFinalParityIterations(ctx, []);

  if (configuredChecks.length === 0) {
    const skipped: FinalParityEntryGateResult = {
      version: 1,
      status: 'skipped',
      recovered: false,
      targetTreeOid: initialTreeOid,
      verifiedAt: new Date().toISOString(),
      checks: [],
      reason: 'No target build, lint, or test commands configured',
    };
    await writeJson(finalParityEntryGateArtifactPath(ctx), skipped);
    return skipped;
  }

  const checkRecords: FinalParityEntryGateCheckRecord[] = [];
  let txOpened = false;
  let recoveryTask: MigrationTask | undefined;
  const completionRef = {
    executionId: flowCtx.executionId,
    flowId: resolveCheckpointFlowId(flowCtx),
    ownerPhase: PHASE.FINAL_PARITY,
  };

  try {
    for (const check of configuredChecks) {
      const result = await runCommand(ctx, check.label, check.command, FINAL_PARITY_ENTRY_GATE_SCOPE, flowCtx.signal);
      if (result.success) {
        checkRecords.push({ label: check.label, passed: true, recovered: false });
        continue;
      }

      assertBudgetAvailable(
        ctx,
        PHASE.FINAL_PARITY,
        'Final Parity Verification',
        `${FINAL_PARITY_ENTRY_GATE_SCOPE} (${check.label} recovery)`,
      );

      if (!txOpened) {
        await ctx.targetChanges.begin(FINAL_PARITY_ENTRY_GATE_SCOPE, {
          executionScopePrefix: flowCtx.executionId,
          completionRef,
        });
        txOpened = true;
      }
      recoveryTask ??= await buildPhase5EntryGateRecoveryTask(ctx);
      const artifactPaths = Array.from(new Set([...recoveryTask.sourceFiles, ...recoveryTask.targetFiles]));

      const recovered = await runCommandWithRecovery(ctx, check.label, check.command, recoveryTask, {
        initialFailure: result,
        phase: PHASE.FINAL_PARITY,
        retryScope: 'command',
        artifactPaths,
        failureSummary: result.error ?? `Phase 5 entry ${check.label} gate failed`,
        expectedSuccessCondition: `Phase 5 entry ${check.label} gate passes`,
        suppressTerminalOnExhaustion: true,
        signal: flowCtx.signal,
      });

      if (!recovered) {
        assertPhaseSuccess({
          phase: 5,
          name: 'Final Parity Verification',
          success: false,
          duration: 0,
          outputPath: result.logPath,
          error: `Phase 5 entry ${check.label} gate failed after recovery: ${result.error ?? 'unknown'}`,
          stderr: result.rawError,
        });
      }
      checkRecords.push({ label: check.label, passed: true, recovered: true });
    }

    if (txOpened) {
      await syncTransactionAddedTargetModules(
        ctx.config.target.language,
        ctx.config.target.outputPath,
        ctx.targetChanges,
        ctx.logger,
        ctx.config.languages,
      );
      await runPhaseVerificationGates(
        ctx,
        PHASE.FINAL_PARITY,
        'Final Parity Verification',
        FINAL_PARITY_ENTRY_GATE_SCOPE,
        flowCtx.signal,
        { includeFormat: true },
      );

      let finalTreeOid = initialTreeOid;
      await finalizePhaseTransaction(
        ctx,
        FINAL_PARITY_ENTRY_GATE_SCOPE,
        PHASE.FINAL_PARITY,
        'validated phase 5 entry build/lint/test gate recovery',
        async (accepted) => {
          finalTreeOid = accepted.candidateTree;
          const indexedFiles = resolveIndexedTargetFiles(ctx, accepted.changedPaths);
          await updateTargetIndex(
            ctx,
            indexedFiles,
            'Phase 5 entry gate target index update',
          );
          if (accepted.changedPaths.length > 0) {
            await invalidateFinalParityCoverage(
              ctx,
              'Phase 5 entry gate recovery modified target files',
              accepted.candidateTree,
            );
          }
          const passedRecovered: FinalParityEntryGateResult = {
            version: 1,
            status: 'passed',
            recovered: true,
            targetTreeOid: accepted.candidateTree,
            verifiedAt: new Date().toISOString(),
            checks: checkRecords,
          };
          await writeJson(finalParityEntryGateArtifactPath(ctx), passedRecovered);
        },
        completionRef,
      );
      return {
        version: 1,
        status: 'passed',
        recovered: true,
        targetTreeOid: finalTreeOid,
        verifiedAt: new Date().toISOString(),
        checks: checkRecords,
      };
    }

    const passedClean: FinalParityEntryGateResult = {
      version: 1,
      status: 'passed',
      recovered: false,
      targetTreeOid: initialTreeOid,
      verifiedAt: new Date().toISOString(),
      checks: checkRecords,
    };
    await writeJson(finalParityEntryGateArtifactPath(ctx), passedClean);
    return passedClean;
  } catch (error) {
    if (txOpened) {
      await rollbackPhaseCandidate(ctx, FINAL_PARITY_ENTRY_GATE_SCOPE, PHASE.FINAL_PARITY, {
        onlyIfPending: true,
        topLevelNodeId: 'final-parity-entry-gate',
      });
      await invalidateFinalParityCoverage(ctx, 'Phase 5 entry gate recovery rolled back');
    }
    throw error;
  }
}

// ─── Coverage Validation & Evidence Accounting ──────────────────────────────

function extractValidatedCoverageEntries(
  structuredOutput: Record<string, unknown> | undefined,
): { valid: true; entries: FinalParityCoverageEntry[] } | { valid: false; error: string } {
  if (!structuredOutput) {
    return { valid: false, error: 'structuredOutput is missing' };
  }
  const rawCoverage = structuredOutput['coverage'];
  if (!Array.isArray(rawCoverage)) {
    return { valid: false, error: 'coverage array is missing (empty fixes alone cannot pass the audit)' };
  }
  const entries: FinalParityCoverageEntry[] = [];
  for (let i = 0; i < rawCoverage.length; i++) {
    const parsed = FinalParityCoverageEntrySchema.safeParse(rawCoverage[i]);
    if (!parsed.success) {
      return {
        valid: false,
        error: `invalid coverage entry at index ${i}: ${parsed.error.issues.map(iss => iss.message).join('; ')}`,
      };
    }
    entries.push(parsed.data);
  }
  return { valid: true, entries };
}

function buildCheckerScopePayload(
  scope: AuditScope,
  inventory: FinalParityAuditInventory,
): Record<string, unknown> {
  return {
    scopeId: scope.scopeId,
    kind: scope.kind,
    ...(scope.unitId ? { unitId: scope.unitId } : {}),
    ...(scope.unitName ? { unitName: scope.unitName } : {}),
    ...(scope.targetPath ? { targetPath: scope.targetPath } : {}),
    ...(scope.sourceFiles.length > 0 ? { sourceFiles: scope.sourceFiles } : {}),
    ...(scope.targetFiles.length > 0 ? { targetFiles: scope.targetFiles } : {}),
    ...(scope.lineRanges.length > 0 ? { lineRanges: scope.lineRanges } : {}),
    ...(scope.rootManifests.length > 0 ? { rootManifests: scope.rootManifests } : {}),
    ...(scope.crossUnitBoundaries.length > 0 ? { crossUnitBoundaries: scope.crossUnitBoundaries } : {}),
    ...(inventory.exclusions.length > 0 ? { exclusions: inventory.exclusions } : {}),
  };
}

function isValidExplicitExclusion(
  entry: FinalParityCoverageEntry,
  scope: AuditScope,
  inventory: FinalParityAuditInventory,
  sourceRoot?: string,
): boolean {
  // A required audit scope as a whole can never opt itself out via not-checked
  if (entry.scopeId === scope.scopeId) return false;
  if (scope.unitId && entry.scopeId === scope.unitId) return false;

  const normEntryScope = normalizePosixRelPath(entry.scopeId, sourceRoot);
  // Reject not-checked upfront for any required in-scope source file regardless of target path
  if (scope.sourceFiles.includes(normEntryScope) || scope.sourceFiles.includes(entry.scopeId)) {
    return false;
  }

  const normEntryTarget = entry.target ? normalizePosixRelPath(entry.target) : undefined;

  if (isExcludedByPatterns(normEntryScope, inventory.exclusions)) return true;
  if (normEntryTarget && isExcludedByPatterns(normEntryTarget, inventory.exclusions)) return true;

  // Allow explicit exclusion citing a configured buildProfile for non-in-scope items
  const reasonLower = (entry.reason ?? '').toLowerCase();
  const citesProfile = inventory.buildProfiles.some(
    p => reasonLower.includes(p.name.toLowerCase()),
  );
  if (citesProfile) return true;

  return false;
}

function validateScopeCoverage(
  scope: AuditScope,
  sidecar: FinalParityScopeSidecar | undefined,
  currentTreeOid: string,
  inventory: FinalParityAuditInventory,
  sourceRoot?: string,
): { result: FinalParityScopeCoverageResult; failure?: string } {
  if (scope.oversized) {
    const reason = scope.oversizedReason
      ?? `Scope "${scope.scopeId}" is oversized (${scope.totalLines} lines > ${inventory.limits.maxLinesPerShard}) and cannot be silently accepted`;
    return {
      result: {
        scopeId: scope.scopeId,
        stepId: scope.stepId,
        kind: scope.kind,
        targetTreeOid: currentTreeOid,
        status: 'oversized',
        blockingFixCount: 0,
        advisoryFixCount: 0,
        coverage: [],
        diagnostic: reason,
      },
      failure: reason,
    };
  }

  if (!sidecar) {
    const msg = `Missing checker output for required scope "${scope.scopeId}"`;
    return {
      result: {
        scopeId: scope.scopeId,
        stepId: scope.stepId,
        kind: scope.kind,
        targetTreeOid: currentTreeOid,
        status: 'missing',
        blockingFixCount: 0,
        advisoryFixCount: 0,
        coverage: [],
        diagnostic: msg,
      },
      failure: msg,
    };
  }

  const blockingCount = sidecar.fixes.filter(isBlockingFinalParityFix).length;
  const advisoryCount = sidecar.fixes.length - blockingCount;

  if (sidecar.targetTreeOid !== currentTreeOid) {
    const msg =
      `Stale coverage for scope "${scope.scopeId}": certified for target tree ` +
      `${sidecar.targetTreeOid.slice(0, 12)}, current target tree is ${currentTreeOid.slice(0, 12)}`;
    return {
      result: {
        scopeId: scope.scopeId,
        stepId: scope.stepId,
        kind: scope.kind,
        targetTreeOid: sidecar.targetTreeOid,
        status: 'stale',
        blockingFixCount: blockingCount,
        advisoryFixCount: advisoryCount,
        coverage: sidecar.coverage,
        diagnostic: msg,
      },
      failure: msg,
    };
  }

  if (!Array.isArray(sidecar.coverage) || sidecar.coverage.length === 0) {
    const msg = `Scope "${scope.scopeId}" reported empty coverage evidence (empty fixes alone cannot pass the audit)`;
    return {
      result: {
        scopeId: scope.scopeId,
        stepId: scope.stepId,
        kind: scope.kind,
        targetTreeOid: sidecar.targetTreeOid,
        status: 'missing',
        blockingFixCount: blockingCount,
        advisoryFixCount: advisoryCount,
        coverage: [],
        diagnostic: msg,
      },
      failure: msg,
    };
  }

  const diagnostics: string[] = [];
  let hasFailedEntry = false;
  let hasInvalidNotChecked = false;
  let coversScopeDirectly = false;
  const coveredSourceFiles = new Set<string>();

  for (const entry of sidecar.coverage) {
    if (entry.status === 'passed' || entry.status === 'failed') {
      if (!entry.evidence || entry.evidence.trim().length === 0) {
        diagnostics.push(
          `Scope "${scope.scopeId}" coverage entry "${entry.scopeId}" (${entry.status}) is missing required evidence`,
        );
        continue;
      }
      if (entry.status === 'failed') hasFailedEntry = true;

      const normId = normalizePosixRelPath(entry.scopeId);
      if (
        entry.scopeId === scope.scopeId ||
        (scope.unitId && entry.scopeId === scope.unitId) ||
        (scope.kind === 'whole-repo' && (entry.scopeId === 'whole-repo' || entry.scopeId === 'workspace'))
      ) {
        coversScopeDirectly = true;
      }
      for (const sf of scope.sourceFiles) {
        if (normId === sf || entry.scopeId === sf) {
          coveredSourceFiles.add(sf);
        }
      }
    } else if (entry.status === 'not-checked') {
      if (!entry.reason || entry.reason.trim().length === 0) {
        hasInvalidNotChecked = true;
        diagnostics.push(
          `Scope "${scope.scopeId}" coverage entry "${entry.scopeId}" is marked "not-checked" without a reason`,
        );
      } else if (!isValidExplicitExclusion(entry, scope, inventory, sourceRoot)) {
        hasInvalidNotChecked = true;
        diagnostics.push(
          `Scope "${scope.scopeId}" marked required item "${entry.scopeId}" as "not-checked" without a valid explicit exclusion (reason: ${entry.reason})`,
        );
      }
    }
  }

  const coversAllSourceFiles =
    scope.sourceFiles.length > 0 &&
    scope.sourceFiles.every(sf => coveredSourceFiles.has(sf));

  if (!coversScopeDirectly && !coversAllSourceFiles) {
    diagnostics.push(
      `Scope "${scope.scopeId}" lacks required coverage certification (expected entry for "${scope.scopeId}"` +
      (scope.sourceFiles.length > 0 ? ` or all ${scope.sourceFiles.length} source file(s)` : '') +
      ')',
    );
  }

  if (hasFailedEntry && blockingCount === 0) {
    diagnostics.push(
      `Scope "${scope.scopeId}" reported coverage status "failed" without any blocking critical/major fix entry`,
    );
  }

  if (diagnostics.length > 0) {
    const joined = diagnostics.join('; ');
    return {
      result: {
        scopeId: scope.scopeId,
        stepId: scope.stepId,
        kind: scope.kind,
        targetTreeOid: sidecar.targetTreeOid,
        status: hasInvalidNotChecked ? 'not-checked' : 'failed',
        blockingFixCount: blockingCount,
        advisoryFixCount: advisoryCount,
        coverage: sidecar.coverage,
        diagnostic: joined,
      },
      failure: joined,
    };
  }

  return {
    result: {
      scopeId: scope.scopeId,
      stepId: scope.stepId,
      kind: scope.kind,
      targetTreeOid: sidecar.targetTreeOid,
      status: blockingCount > 0 ? 'failed' : 'passed',
      blockingFixCount: blockingCount,
      advisoryFixCount: advisoryCount,
      coverage: sidecar.coverage,
    },
  };
}

async function readScopeSidecar(
  sidecarPath: string,
  scopeId: string,
): Promise<FinalParityScopeSidecar | undefined> {
  if (!(await fileExists(sidecarPath))) return undefined;
  try {
    const parsed = await readJson<unknown>(sidecarPath);
    if (Array.isArray(parsed)) {
      // Legacy array-only sidecar without coverage/tree OID fails closed during validation
      return {
        scopeId,
        targetTreeOid: '',
        recordedAt: '',
        fixes: parsed as FinalParityFix[],
        coverage: [],
      };
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Partial<FinalParityScopeSidecar>;
      return {
        scopeId: typeof obj.scopeId === 'string' ? obj.scopeId : scopeId,
        targetTreeOid: typeof obj.targetTreeOid === 'string' ? obj.targetTreeOid : '',
        recordedAt: typeof obj.recordedAt === 'string' ? obj.recordedAt : '',
        fixes: Array.isArray(obj.fixes) ? obj.fixes : [],
        coverage: Array.isArray(obj.coverage) ? obj.coverage : [],
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function persistCoverageSummary(
  ctx: MigrationFlowContext,
  summary: FinalParityCoverageSummary,
  iterationTag?: string,
): Promise<string> {
  await ensureDir(ctx.paths.artifactsPlanningDir);
  const latestPath = finalParityCoverageArtifactPath(ctx);
  await writeJson(latestPath, summary);
  if (iterationTag) {
    const iterPath = finalParityCoverageArtifactPath(ctx, iterationTag);
    await writeJson(iterPath, summary);
    return iterPath;
  }
  return latestPath;
}

/**
 * Before executing/resuming a check subflow, invalidate any previously
 * checkpointed check step whose sidecar is missing, was recorded for a
 * different shadow-Git target tree OID, or failed coverage validation.
 *
 * Updates ONLY the target subflow checkpoint (`state.subflowCheckpoints[subflowScopeKey]`)
 * so top-level Phase 5 checkpoint progress (such as `final-parity-entry-gate`
 * and completed prior loop iterations) is never wiped on disk.
 */
async function invalidateStaleCheckSubflowProgress(
  ctx: MigrationFlowContext,
  subflowScopeKey: string,
  inventory: FinalParityAuditInventory,
  iterationTag?: string,
): Promise<void> {
  const state = ctx.checkpoint.getState();
  const record = state.subflowCheckpoints?.[subflowScopeKey];
  const completedIds = new Set(record?.snapshot?.completedExecutionIds ?? []);
  const prefixesToStrip: string[] = [];
  let invalidatedAny = false;

  for (const scope of inventory.scopes) {
    const sidecarPath = finalParityUnitArtifactPath(ctx, scope.scopeId, iterationTag);
    const sidecar = await readScopeSidecar(sidecarPath, scope.scopeId);
    const stepPrefix = `${FINAL_PARITY_CHECK_FLOW_ID}/${scope.stepId}`;
    const wasCheckpointed = [...completedIds].some(id => id === stepPrefix || id.endsWith(`/${scope.stepId}`));

    const treeMismatch = Boolean(sidecar && sidecar.targetTreeOid !== inventory.targetTreeOid);
    const missingSidecar = wasCheckpointed && !sidecar;
    const coverageFailure =
      !scope.oversized && (Boolean(sidecar) || wasCheckpointed)
        ? validateScopeCoverage(scope, sidecar, inventory.targetTreeOid, inventory, ctx.config.source.path).failure
        : undefined;

    if (treeMismatch || missingSidecar || Boolean(coverageFailure)) {
      invalidatedAny = true;
      ctx.logger.info(
        `Invalidating Phase 5 check scope "${scope.scopeId}" before resume ` +
        `(${coverageFailure ?? `recorded tree=${sidecar?.targetTreeOid?.slice(0, 12) || 'missing'}, current tree=${inventory.targetTreeOid.slice(0, 12)}`})`,
      );
      if (await fileExists(sidecarPath)) {
        await rm(sidecarPath, { force: true });
      }
      if (wasCheckpointed) {
        prefixesToStrip.push(stepPrefix);
      }
    }
  }

  if (invalidatedAny) {
    prefixesToStrip.push(`${FINAL_PARITY_CHECK_FLOW_ID}/final-parity-aggregate`);
    if (record) {
      record.snapshot = stripSubflowSnapshotPrefixes(record.snapshot, prefixesToStrip);
      record.snapshot.status = 'running';
      record.snapshot.error = undefined;
    }
    state.invalidatedSubflowPrefixes ??= {};
    const existing = state.invalidatedSubflowPrefixes[subflowScopeKey] ?? [];
    const additions = prefixesToStrip.filter(p => !existing.includes(p));
    if (additions.length > 0) {
      state.invalidatedSubflowPrefixes[subflowScopeKey] = [...existing, ...additions];
    }
    await ctx.checkpoint.save(state);
    await invalidateFinalParityCoverage(
      ctx,
      'Stale or invalid Phase 5 scope coverage invalidated before resume',
      inventory.targetTreeOid,
    );
  }
}

async function recordCheckIterationAndCheckStagnation(
  ctx: MigrationFlowContext,
  executionPath: readonly string[],
  targetTreeOid: string,
  blockingFixes: readonly FinalParityFix[],
  advisoryCount: number,
): Promise<void> {
  const iterationTag = extractIterationTag(executionPath);
  const records = await loadFinalParityIterations(ctx);
  const explicitIterNum = extractIterationNumber(executionPath);
  const iterationNumber = explicitIterNum ?? (records.length + 1);
  const iterationKey = iterationTag ?? `direct-${iterationNumber}`;

  const blockingFindingIds = [...new Set(
    blockingFixes.map(f => computeFinalParityFindingId(f, ctx)),
  )].sort();

  // Retain only strictly earlier iterations so re-entering Phase 5 (e.g. --from-phase 5)
  // never compares against stale higher-numbered records or carries over stale groupDiffs.
  const priorRecords = records
    .filter(r => r.iterationNumber < iterationNumber)
    .sort((a, b) => a.iterationNumber - b.iterationNumber);
  const previousRecord = priorRecords[priorRecords.length - 1];

  const stagnated =
    blockingFindingIds.length > 0 &&
    previousRecord !== undefined &&
    previousRecord.blockingFindingIds.length === blockingFindingIds.length &&
    previousRecord.blockingFindingIds.every((id, idx) => id === blockingFindingIds[idx]);

  const nextRecord: FinalParityIterationRecord = {
    iterationKey,
    iterationNumber,
    recordedAt: new Date().toISOString(),
    targetTreeOid,
    blockingFindingIds,
    advisoryCount,
    diffCount: 0,
    nonScopeReducedCount: 0,
    scopeReducedCount: 0,
    groupDiffs: {},
    ...(stagnated ? { stagnated: true } : {}),
  };

  await saveFinalParityIterations(ctx, [...priorRecords, nextRecord]);

  if (stagnated) {
    const sampleDescriptions = blockingFixes.slice(0, 5).map(f => `${f.id ?? computeFinalParityFindingId(f, ctx)}: ${f.description}`);
    assertPhaseSuccess({
      phase: 5,
      name: 'Final Parity Verification',
      success: false,
      duration: 0,
      error:
        `Final parity audit stagnated across consecutive iterations (${previousRecord!.iterationKey} -> ${iterationKey}): ` +
        `identical blocking finding set (${blockingFindingIds.length} issue(s): ${sampleDescriptions.join('; ')})`,
    });
  }
}

async function recordFixGroupDiff(
  ctx: MigrationFlowContext,
  iterationTag: string | undefined,
  nodeId: string,
  changedPathsCount: number,
  nonScopeReducedCount: number,
  scopeReducedCount: number,
): Promise<void> {
  const records = await loadFinalParityIterations(ctx);
  let targetIdx = iterationTag
    ? records.findIndex(r => r.iterationKey === iterationTag)
    : records.length - 1;

  if (targetIdx < 0) {
    const fallbackKey = iterationTag ?? 'direct-1';
    const fallbackNum = iterationTag
      ? Number(ITERATION_SEGMENT_RE.exec(iterationTag)?.[1] ?? records.length + 1)
      : records.length + 1;
    records.push({
      iterationKey: fallbackKey,
      iterationNumber: fallbackNum,
      recordedAt: new Date().toISOString(),
      targetTreeOid: '',
      blockingFindingIds: [],
      advisoryCount: 0,
      diffCount: 0,
      nonScopeReducedCount: 0,
      scopeReducedCount: 0,
      groupDiffs: {},
    });
    targetIdx = records.length - 1;
  }

  const record = { ...records[targetIdx]!, groupDiffs: { ...records[targetIdx]!.groupDiffs } };
  record.groupDiffs[nodeId] = { changedPathsCount, nonScopeReducedCount, scopeReducedCount };

  let totalDiff = 0;
  let totalNonScopeReduced = 0;
  let totalScopeReduced = 0;
  for (const gd of Object.values(record.groupDiffs)) {
    totalDiff += gd.changedPathsCount;
    totalNonScopeReduced += gd.nonScopeReducedCount;
    totalScopeReduced += gd.scopeReducedCount;
  }
  record.diffCount = totalDiff;
  record.nonScopeReducedCount = totalNonScopeReduced;
  record.scopeReducedCount = totalScopeReduced;

  records[targetIdx] = record;
  await saveFinalParityIterations(ctx, records);
}

async function verifyFixIterationDiffProgress(
  ctx: MigrationFlowContext,
  iterationTag: string | undefined,
): Promise<void> {
  const records = await loadFinalParityIterations(ctx);
  const targetIdx = iterationTag
    ? records.findIndex(r => r.iterationKey === iterationTag)
    : records.length - 1;
  if (targetIdx < 0) return;

  const record = records[targetIdx]!;
  if (record.nonScopeReducedCount > 0 && record.diffCount === 0) {
    records[targetIdx] = { ...record, zeroDiffFailure: true };
    await saveFinalParityIterations(ctx, records);
    assertPhaseSuccess({
      phase: 5,
      name: 'Final Parity Verification',
      success: false,
      duration: 0,
      error:
        `Final parity fix iteration (${record.iterationKey}) produced zero target file diffs ` +
        `while ${record.nonScopeReducedCount} non-scopeReduced blocking issue(s) remain`,
    });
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

/** Compute runner options for the dynamic Phase 5 per-unit/shard parity check subflow. */
export function computePhase5CheckRunnerOptions(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): FlowRunnerOptions<MigrationFlowContext> {
  const scopeKey = `phase-5-check:${flowCtx.executionPath.join('/')}`;
  return {
    checkpoint: new SubflowCheckpointAdapter(flowCtx.context.checkpoint, scopeKey, PHASE.FINAL_PARITY),
    concurrency: flowCtx.context.config.execution.maxParallelAgents ?? 3,
    concurrentNodes: true,
  };
}

/**
 * Step 5.1 (dynamic subflow): Build a deterministic audit inventory and run
 * bounded read-only final parity checks with evidence-backed fail-closed
 * coverage accounting, tree-OID binding, and stagnation detection.
 */
export async function buildFinalParityCheckSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
  inventoryOptions?: BuildAuditInventoryOptions,
): Promise<FlowDefinition<MigrationFlowContext>> {
  const ctx = parentCtx.context;
  const iterationTag = extractIterationTag(parentCtx.executionPath);
  const subflowScopeKey = `phase-5-check:${parentCtx.executionPath.join('/')}`;

  await ensureDir(ctx.paths.artifactsPlanningDir);
  const inventory = await buildFinalParityAuditInventory(ctx, inventoryOptions);
  const inventoryPath = await persistFinalParityAuditInventory(ctx, inventory, iterationTag);
  await invalidateStaleCheckSubflowProgress(ctx, subflowScopeKey, inventory, iterationTag);

  if (inventory.mode === 'single') {
    const soleScope = inventory.scopes[0]!;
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
          const targetTreeOid = await innerCtx.targetChanges.captureSnapshotTree();
          const priorResolutions = await loadFinalParityHistory(innerCtx);
          const ctxFile = await innerCtx.contextBuilder.buildContext(
            'final-parity-checker',
            PHASE.FINAL_PARITY,
            undefined,
            {
              scope: buildCheckerScopePayload(soleScope, inventory),
              ...(priorResolutions.length > 0 ? { priorResolutions } : {}),
            },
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

          if (!result.extensions.outputParsed || !Array.isArray(result.extensions.structuredOutput?.['fixes'])) {
            innerCtx.logger.warn('Final-parity-checker structured output unavailable');
            assertPhaseSuccess({
              phase: 5,
              name: 'Final Parity Verification',
              success: false,
              duration: 0,
              error: 'No structured output with fixes array',
            });
          }

          const rawFixes = deduplicateFixes(
            result.extensions.structuredOutput!['fixes'] as FinalParityFix[],
            innerCtx,
          );
          const coverageParsed = extractValidatedCoverageEntries(result.extensions.structuredOutput);
          const sidecar: FinalParityScopeSidecar = {
            scopeId: soleScope.scopeId,
            targetTreeOid,
            recordedAt: new Date().toISOString(),
            fixes: rawFixes,
            coverage: coverageParsed.valid ? coverageParsed.entries : [],
          };
          const sidecarPath = finalParityUnitArtifactPath(innerCtx, soleScope.scopeId, iterationTag);
          await writeJson(sidecarPath, sidecar);

          const postTreeOid = await innerCtx.targetChanges.captureSnapshotTree();
          const validated = validateScopeCoverage(
            soleScope,
            sidecar,
            postTreeOid,
            inventory,
            innerCtx.config.source.path,
          );
          const failures: string[] = [];
          if (!coverageParsed.valid) {
            failures.push(`Scope "${soleScope.scopeId}": ${coverageParsed.error}`);
          } else if (validated.failure) {
            failures.push(validated.failure);
          }

          const coverageSummary: FinalParityCoverageSummary = {
            version: 1,
            ...(iterationTag ? { iterationTag } : {}),
            targetTreeOid: postTreeOid,
            verifiedAt: new Date().toISOString(),
            status: failures.length === 0 ? 'passed' : 'failed',
            inventoryPath,
            expectedScopeIds: [soleScope.scopeId],
            verifiedScopes: [validated.result],
            failures,
          };
          const coveragePath = await persistCoverageSummary(innerCtx, coverageSummary, iterationTag);

          if (failures.length > 0) {
            assertPhaseSuccess({
              phase: 5,
              name: 'Final Parity Verification',
              success: false,
              duration: 0,
              error: `Final parity audit failed closed (incomplete/invalid coverage): ${failures.join(' | ')}`,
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

          await recordCheckIterationAndCheckStagnation(
            innerCtx,
            parentCtx.executionPath,
            postTreeOid,
            blockingFixes,
            advisoryFixes.length,
          );

          if (blockingFixes.length === 0) {
            innerCtx.logger.info('Final parity check passed — evidence-backed coverage verified, no blocking fixes needed');
          } else {
            innerCtx.logger.info(`Final parity found ${blockingFixes.length} blocking issue(s) requiring fix batches`);
          }
          return {
            fixCount: blockingFixes.length,
            fixesPath,
            coveragePath,
            inventoryPath,
            targetTreeOid: postTreeOid,
          } satisfies FinalParityCheckResult;
        },
      }),
    ]);
  }

  const concurrency = ctx.config.execution.maxParallelAgents ?? 3;
  ctx.logger.info(
    `Phase 5 sharded parity check: ${inventory.scopes.length} scope(s) ` +
    `(limits: ${inventory.limits.maxSourceFilesPerShard} files / ${inventory.limits.maxLinesPerShard} lines) with concurrency ${concurrency}`,
  );

  const nodes: FlowNode<MigrationFlowContext>[] = [
    step<MigrationFlowContext>({
      id: 'final-parity-scip-prep',
      run: async (c) => {
        await ensureTargetIndexReadyForPhase5(c.context, 'Phase 5 target index SCIP rebuild');
      },
    }),
  ];

  let activeScopes = 0;
  const scopeStepIds: string[] = [];
  for (const scope of inventory.scopes) {
    scopeStepIds.push(scope.stepId);
    nodes.push(step<MigrationFlowContext>({
      id: scope.stepId,
      dependsOn: ['final-parity-scip-prep'],
      run: async (c) => {
        const innerCtx = c.context;
        if (scope.oversized) {
          innerCtx.logger.warn(
            `Phase 5 scope "${scope.scopeId}" is marked oversized/unverified: ${scope.oversizedReason ?? 'exceeds shard limits'}`,
          );
          return { scopeId: scope.scopeId, oversized: true, fixCount: 0 };
        }

        assertBudgetAvailable(
          innerCtx,
          PHASE.FINAL_PARITY,
          'Final Parity Verification',
          `final-parity-check ${scope.kind} ${scope.scopeId}`,
        );
        activeScopes++;
        innerCtx.peakConcurrency = Math.max(innerCtx.peakConcurrency, activeScopes);
        try {
          const targetTreeOid = await innerCtx.targetChanges.captureSnapshotTree();
          const priorResolutions = await loadFinalParityHistory(innerCtx);
          const scopeCtx = await innerCtx.contextBuilder.buildContext(
            'final-parity-checker',
            PHASE.FINAL_PARITY,
            scope.workItemId,
            {
              scope: buildCheckerScopePayload(scope, inventory),
              ...(priorResolutions.length > 0 ? { priorResolutions } : {}),
            },
          );
          const inv = buildInvocation(innerCtx, 'final-parity-checker', scopeCtx, PHASE.FINAL_PARITY, scope.workItemId);
          const scopeLabel = `${scope.kind} ${scope.scopeId}`;
          const result = await invokeFinalParityChecker(innerCtx, inv, scopeLabel, c.signal);

          if (!result.success && !isUsableFinalParityResult(result)) {
            assertPhaseSuccess({
              phase: 5,
              name: 'Final Parity Verification',
              success: false,
              duration: 0,
              error: `Final parity check failed for ${scopeLabel}: ${result.error ?? 'unknown'}`,
              exitCode: result.exitCode ?? undefined,
              stderr: result.stderr,
            });
          }

          if (!result.extensions.outputParsed || !Array.isArray(result.extensions.structuredOutput?.['fixes'])) {
            innerCtx.logger.warn(`Final-parity-checker structured output unavailable for ${scopeLabel}`);
            assertPhaseSuccess({
              phase: 5,
              name: 'Final Parity Verification',
              success: false,
              duration: 0,
              error: `No structured output with fixes array for ${scopeLabel}`,
            });
          }

          const scopeFixes = result.extensions.structuredOutput!['fixes'] as FinalParityFix[];
          const coverageParsed = extractValidatedCoverageEntries(result.extensions.structuredOutput);
          if (!coverageParsed.valid) {
            assertPhaseSuccess({
              phase: 5,
              name: 'Final Parity Verification',
              success: false,
              duration: 0,
              error: `Invalid coverage output for ${scopeLabel}: ${coverageParsed.error}`,
            });
          }

          const sidecar: FinalParityScopeSidecar = {
            scopeId: scope.scopeId,
            targetTreeOid,
            recordedAt: new Date().toISOString(),
            fixes: scopeFixes,
            coverage: coverageParsed.valid ? coverageParsed.entries : [],
          };
          const sidecarPath = finalParityUnitArtifactPath(innerCtx, scope.scopeId, iterationTag);
          await ensureDir(innerCtx.paths.artifactsPlanningDir);
          await writeJson(sidecarPath, sidecar);
          return { scopeId: scope.scopeId, fixCount: scopeFixes.length, targetTreeOid };
        } finally {
          activeScopes--;
        }
      },
    }));
  }

  nodes.push(step<MigrationFlowContext>({
    id: 'final-parity-aggregate',
    dependsOn: scopeStepIds,
    run: async (c) => {
      const innerCtx = c.context;
      const currentTreeOid = await innerCtx.targetChanges.captureSnapshotTree();
      const allFixes: FinalParityFix[] = [];
      const verifiedScopes: FinalParityScopeCoverageResult[] = [];
      const failures: string[] = [];

      for (const scope of inventory.scopes) {
        const sidecarPath = finalParityUnitArtifactPath(innerCtx, scope.scopeId, iterationTag);
        const sidecar = await readScopeSidecar(sidecarPath, scope.scopeId);
        const { result: scopeCoverage, failure } = validateScopeCoverage(
          scope,
          sidecar,
          currentTreeOid,
          inventory,
          innerCtx.config.source.path,
        );
        verifiedScopes.push(scopeCoverage);
        if (failure) {
          failures.push(failure);
        }
        if (sidecar && sidecar.fixes.length > 0) {
          allFixes.push(...sidecar.fixes);
        }
      }

      const coverageSummary: FinalParityCoverageSummary = {
        version: 1,
        ...(iterationTag ? { iterationTag } : {}),
        targetTreeOid: currentTreeOid,
        verifiedAt: new Date().toISOString(),
        status: failures.length === 0 ? 'passed' : 'failed',
        inventoryPath,
        expectedScopeIds: inventory.scopes.map(s => s.scopeId),
        verifiedScopes,
        failures,
      };
      const coveragePath = await persistCoverageSummary(innerCtx, coverageSummary, iterationTag);

      if (failures.length > 0) {
        assertPhaseSuccess({
          phase: 5,
          name: 'Final Parity Verification',
          success: false,
          duration: 0,
          error: `Final parity audit failed closed (incomplete/invalid coverage): ${failures.join(' | ')}`,
        });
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

      await recordCheckIterationAndCheckStagnation(
        innerCtx,
        parentCtx.executionPath,
        currentTreeOid,
        blockingFixes,
        advisoryFixes.length,
      );

      if (blockingFixes.length === 0) {
        innerCtx.logger.info(
          `Final parity check passed — all ${inventory.scopes.length} scope(s) verified with coverage evidence`,
        );
      } else {
        innerCtx.logger.info(`Final parity found ${blockingFixes.length} blocking issue(s) requiring fix batches`);
      }
      return {
        fixCount: blockingFixes.length,
        fixesPath,
        coveragePath,
        inventoryPath,
        targetTreeOid: currentTreeOid,
      } satisfies FinalParityCheckResult;
    },
  }));

  return defineFlow<MigrationFlowContext>(FINAL_PARITY_CHECK_FLOW_ID, nodes);
}

/** Step 5.1 direct runner: executes the Phase 5 check subflow and returns fix count + artifact path. */
export async function runFinalParityCheck(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
  inventoryOptions?: BuildAuditInventoryOptions,
): Promise<FinalParityCheckResult> {
  const ctx = flowCtx.context;
  const subflowDef = await buildFinalParityCheckSubflow(flowCtx, inventoryOptions);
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
  const iterationTag = extractIterationTag(flowCtx.executionPath);
  return {
    fixCount: fixes.length,
    fixesPath,
    coveragePath: finalParityCoverageArtifactPath(ctx, iterationTag),
    inventoryPath: finalParityInventoryArtifactPath(ctx, iterationTag),
  };
}

/** Conditional predicate for `final-parity-fix-gate`. */
export function hasFinalParityFixes(
  flowCtx: FlowExecutionContext<MigrationFlowContext>,
): boolean {
  const out = readFinalParityCheckOutput(flowCtx);
  if ((out?.fixCount ?? 0) <= 0) return false;
  const maxFixRounds = resolveLoopMaxIterations(
    flowCtx.context.config.pipeline.finalParity.maxIterations,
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
  findingId: string;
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
    const findingId = fix.id?.trim() || computeFinalParityFindingId(fix, ctx);
    return {
      index,
      findingId,
      fix: { ...fix, id: findingId },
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

function hasLegacyFixBatchExecutionIds(
  ctx: MigrationFlowContext,
  subflowKey: string,
): boolean {
  const snapshot = ctx.checkpoint.getState().subflowCheckpoints?.[subflowKey]?.snapshot;
  if (!snapshot?.completedExecutionIds?.length) return false;
  return snapshot.completedExecutionIds.some(
    id => typeof id === 'string' && LEGACY_FIX_BATCH_EXEC_RE.test(id),
  );
}

function hasActiveFixSubflowCheckpoint(
  ctx: MigrationFlowContext,
  subflowKey: string,
): boolean {
  const snapshot = ctx.checkpoint.getState().subflowCheckpoints?.[subflowKey]?.snapshot;
  return Boolean(snapshot && snapshot.completedExecutionIds.length > 0);
}

async function loadOrFreezeFixPlan(
  ctx: MigrationFlowContext,
  fixes: FinalParityFix[],
  fixesPath: string,
  units: readonly CompilationUnit[],
  subflowKey: string,
  iterationTag?: string,
): Promise<FrozenFinalParityFixPlan> {
  const planPath = finalParityFixPlanArtifactPath(ctx, iterationTag);
  const useLegacyNodeIds = hasLegacyFixBatchExecutionIds(ctx, subflowKey);
  const fixesDigest = sha256Hex(
    JSON.stringify(fixes.map(f => computeFinalParityFindingId(f, ctx)).sort()),
  );

  if (await fileExists(planPath)) {
    try {
      const existing = await readJson<FrozenFinalParityFixPlan>(planPath);
      const matchesMode = useLegacyNodeIds
        ? existing.nodeIdMode === 'legacy-fix-batch'
        : existing.nodeIdMode === 'fix-group';
      const shouldReuse =
        existing.version === 1 &&
        Array.isArray(existing.groups) &&
        existing.groups.length > 0 &&
        matchesMode &&
        (existing.fixesDigest === fixesDigest || hasActiveFixSubflowCheckpoint(ctx, subflowKey));
      if (shouldReuse) {
        return existing;
      }
    } catch {
      // Rebuild frozen plan if unreadable
    }
  }

  const batches = partitionFixesIntoSafeBatches(ctx, fixes, units);
  const targetRoot = resolve(ctx.config.target.outputPath);
  const groups: FrozenFixGroup[] = batches.map((batch, batchIdx) => {
    const findingIds = batch.map(item => item.findingId).sort();
    const groupHash = sha256Hex(JSON.stringify(findingIds)).slice(0, 8);
    const nodeId = useLegacyNodeIds
      ? `fix-batch-${batchIdx}`
      : `fix-group-${batchIdx}-${groupHash}`;
    const targetFiles = [...new Set(batch.flatMap(item => item.resolvedTargetFiles))].sort();
    const unitId = batch[0]?.resolvedTargetFile
      ? resolveOwningUnitId(targetRoot, batch[0].resolvedTargetFile, units)
      : undefined;
    return {
      nodeId,
      groupKey: groupHash,
      ...(unitId ? { unitId } : {}),
      targetFiles,
      items: batch.map(item => ({
        index: item.index,
        findingId: item.findingId,
        fix: item.fix,
      })),
    };
  });

  const plan: FrozenFinalParityFixPlan = {
    version: 1,
    ...(iterationTag ? { iterationTag } : {}),
    createdAt: new Date().toISOString(),
    fixesPath,
    fixesDigest,
    nodeIdMode: useLegacyNodeIds ? 'legacy-fix-batch' : 'fix-group',
    groups,
  };
  await ensureDir(ctx.paths.artifactsPlanningDir);
  await writeJson(planPath, plan);
  return plan;
}

/**
 * Step 5.2 (dynamic subflow): Freeze partitioned fix groups to disk with
 * distinct `fix-group-*` node IDs (retaining legacy `fix-batch-*` fallback
 * when resuming pre-existing checkpoints) and enforce zero-diff detection.
 */
export async function buildFinalParityFixSubflow(
  parentCtx: FlowExecutionContext<MigrationFlowContext>,
  options?: { subflowKey?: string },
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
  const subflowKey = options?.subflowKey ?? `phase-5-fixes:${parentCtx.executionPath.join('/')}`;
  const iterationTag = extractIterationTag(parentCtx.executionPath);
  const plan = await loadOrFreezeFixPlan(ctx, fixes, fixesPath, units, subflowKey, iterationTag);

  const nodes: FlowNode<MigrationFlowContext>[] = [];
  let prevId: string | undefined;

  for (const group of plan.groups) {
    const nodeId = group.nodeId;
    const batchScope = `phase-5-${nodeId}`;
    const batch: IndexedFix[] = group.items.map(item => {
      const resolvedTargetFiles = resolveFixTargetFiles(ctx, item.fix);
      return {
        index: item.index,
        findingId: item.findingId,
        fix: item.fix,
        resolvedTargetFile: resolvedTargetFiles[0] ?? '',
        resolvedTargetFiles,
      };
    });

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
        let nonScopeReducedCount = 0;
        let scopeReducedCount = 0;
        try {
          for (const { index, findingId, fix, resolvedTargetFiles } of batch) {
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
            const waiversPolicy = resolveMigrationPolicy(innerCtx.config).waivers;
            if (scopeReduced && waiversPolicy === 'disallow') {
              assertPhaseSuccess({
                phase: 5,
                name: 'Final Parity Verification',
                success: false,
                duration: 0,
                error:
                  `Phase 5 ${fixTaskId} (${findingId}) attempted scopeReduced=true waiver, ` +
                  `which is prohibited by policy.waivers="disallow": ${fix.description}`,
              });
            }
            if (scopeReduced) {
              scopeReducedCount++;
            } else {
              nonScopeReducedCount++;
            }
            const structured = fixResult.extensions.structuredOutput as Record<string, unknown> | undefined;
            const strategyApplied = typeof structured?.['strategyApplied'] === 'string' && structured['strategyApplied'].trim().length > 0
              ? structured['strategyApplied'].trim()
              : undefined;
            const notes = typeof structured?.['notes'] === 'string' && structured['notes'].trim().length > 0
              ? structured['notes'].trim()
              : undefined;
            if (scopeReduced) {
              const logFn = waiversPolicy === 'record-and-report'
                ? innerCtx.logger.warn.bind(innerCtx.logger)
                : innerCtx.logger.info.bind(innerCtx.logger);
              const prefix = waiversPolicy === 'record-and-report' ? '[WAIVER] ' : '';
              logFn(
                `${prefix}Phase 5 ${fixTaskId} (${findingId}) adjudicated as out-of-scope / constraint-impossible (scopeReduced=true): ${fix.description}`,
              );
            }
            batchResolutions.push({
              findingId,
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
            innerCtx.config.languages,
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
              await recordFixGroupDiff(
                innerCtx,
                iterationTag,
                nodeId,
                accepted.changedPaths.length,
                nonScopeReducedCount,
                scopeReducedCount,
              );
              if (accepted.changedPaths.length > 0) {
                await invalidateFinalParityCoverage(
                  innerCtx,
                  `Phase 5 fix group ${nodeId} modified ${accepted.changedPaths.length} target path(s)`,
                  accepted.candidateTree,
                );
              }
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
          await invalidateFinalParityCoverage(
            innerCtx,
            `Phase 5 fix group ${nodeId} rolled back`,
          );
          throw error;
        }
      },
    }));
    prevId = nodeId;
  }

  nodes.push(step<MigrationFlowContext>({
    id: 'final-parity-fix-finalize',
    dependsOn: prevId ? [prevId] : undefined,
    run: async (c) => {
      await verifyFixIterationDiffProgress(c.context, iterationTag);
      return { verified: true };
    },
  }));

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
  inventoryOptions?: BuildAuditInventoryOptions,
): Promise<FinalParityIterationResult> {
  const { FlowRunner } = await import('@cadre-dev/framework/flow');
  const check = await runFinalParityCheck(flowCtx, inventoryOptions);
  if (check.fixCount === 0) {
    return { detected: 0, applied: 0, failed: 0, remaining: 0 };
  }
  const subflowDef = await buildFinalParityFixSubflow(flowCtx, { subflowKey: 'phase-5-fixes:direct' });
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
