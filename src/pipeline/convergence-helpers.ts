/**
 * Shared Stage 4 & Stage 5 convergence helpers:
 *   - Session budgets, prior round counting and span lifecycle (`ConvergenceRounds`)
 *   - Cadre `flow_snapshots` checkpoint hydration/resume/flush
 *     (`hydrateStageFlowState`, `prepareStageCheckpointForResume`, `flushStageCheckpointMetadata`)
 *   - Shared failure-signature stall evaluation (`evaluateFailureSignatureProgress`)
 *   - Unwrapped Cadre `FlowRunner` execution (`runCadreFlowUnwrapped`)
 *   - Shared verification, cold certification, gate recording, and rollback
 *     (`runVerificationInLease`, `runFullVerification`, `hasColdCertificationOnTree`,
 *      `recordStageGates`, `rollbackIntegrationToTree`)
 *
 * @module pipeline/convergence-helpers
 */

import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { z } from 'zod';
import {
  FlowExecutionError,
  FlowRunner,
  type FlowCheckpointSnapshot,
  type FlowDefinition,
  type FlowExecutionContext,
  type FlowRunResult,
  type FlowRunnerOptions,
} from '@cadre-dev/framework/flow';
import { countConvergenceRounds } from '../observability/convergence-progress.js';
import type { ConvergenceFailureSignature, GateResult } from '../spec/contracts.js';
import {
  buildDiagnosticPack,
  isOracleGateName,
  isPassingBehavioralOracle,
  validateSynthesizedOracle,
  type BoundGateStep,
} from '../verification/index.js';
import type { WorktreeLease } from '../workspace/index.js';
import { LedgerCheckpointAdapter } from './checkpoint-adapter.js';
import { runConvergenceGates } from './convergence-policy.js';
import {
  buildStage4DeterministicGateSteps,
  extractGateRawStreams,
  isPureTimeoutOracleFailure,
  normalizeStage4DiagnosticText,
} from './stage4-waves.js';
import { authoredDeltaFromDiffs, runWithSpan, type PipelineContext } from './types.js';

export type Stage4FailureSignature = ConvergenceFailureSignature;

export interface FullVerifyOutcome {
  readonly passed: boolean;
  readonly results: readonly GateResult[];
  readonly operatorOraclePassed: boolean;
  readonly synthesizedOracleVerified: boolean;
}

export function resolveConvergenceCacheKey(ctx: PipelineContext): string {
  return ctx.cacheKey ?? 'stage4-verify';
}

export function isOracleGateRow(row: {
  readonly gateName: string;
  readonly evidence?: Record<string, unknown>;
}): boolean {
  if (row.evidence?.['gateKind'] === 'oracle') return true;
  if (row.evidence?.['gateKind'] !== undefined) return false;
  return isOracleGateName(row.gateName);
}

export function detectOracleStatusFromLedger(
  ctx: PipelineContext,
  generation: number,
  treeOid: string,
): { readonly operatorOraclePassed: boolean; readonly synthesizedOracleVerified: boolean } {
  const rows = ctx.ledger
    .listGateResults({ generation, treeOid })
    .filter((row) => row.passed);
  const operatorOraclePassed = rows.some(isPassingBehavioralOracle);
  const synthesizedOracleVerified =
    !operatorOraclePassed
    && rows.some((r) => isOracleGateRow(r) && r.evidence?.['oracleSource'] === 'synthesized');
  return { operatorOraclePassed, synthesizedOracleVerified };
}

function hasConfiguredOperatorOracle(ctx: PipelineContext): boolean {
  return Boolean(
    ctx.spec.oracle.verifyCommand
    || ctx.spec.oracle.differentialCommand
    || ctx.spec.oracle.policyCommand,
  );
}

function hasConfiguredSynthesizedOracle(ctx: PipelineContext): boolean {
  return Boolean(
    !hasConfiguredOperatorOracle(ctx)
    && ctx.spec.oracle.synthesize
    && ctx.synthesizedOracleConfig
    && ctx.oracleBaselineDir,
  );
}

/**
 * Count prior convergence rounds across both gate history and recorded spans
 * so resumed Stage 4 / Stage 5 sessions preserve continuous round numbering.
 */
function countPriorStageRounds(ctx: PipelineContext, stage: 4 | 5, scopeLabel: string): number {
  const generation = ctx.getGeneration();
  let prior = countConvergenceRounds(
    ctx.ledger.listGateResults({ generation, scopeId: scopeLabel }),
    scopeLabel,
  );
  const kinds = new Set([`stage${stage}-round`, `stage${stage}-resolver`, `stage${stage}-merge-resolve`]);
  if (stage === 4) kinds.add('stage4-wave');
  for (const span of ctx.ledger.listSpans({ generation, stage })) {
    if (!kinds.has(span.kind)) continue;
    const scope = span.meta?.['scopeLabel'];
    if (stage === 5 && scope !== undefined && scope !== scopeLabel) continue;
    const round = span.meta?.['round'] ?? span.meta?.['attempt'];
    if (typeof round === 'number' && Number.isFinite(round)) prior = Math.max(prior, Math.floor(round));
  }
  return prior;
}

export async function readIntegrationTip(ctx: PipelineContext) {
  const activeCommit = await ctx.gitRepo.getTipCommit();
  return { activeCommit, activeTree: await ctx.gitRepo.getCommitTree(activeCommit) };
}

/** Session-local budgets, durable round numbers and spans for checkpointed convergence. */
export class ConvergenceRounds {
  readonly maxAttempts: number;
  readonly priorRounds: number;
  private readonly stage: 4 | 5;
  private attempts = 0;
  private activeSpan?: string;

  constructor(
    private readonly ctx: PipelineContext,
    private readonly scope: 'oracle' | 'verified' | 'final',
    private readonly parentSpanId?: string,
  ) {
    this.stage = scope === 'oracle' ? 4 : 5;
    this.maxAttempts = ctx.spec.verification.maxConvergenceRounds;
    // Finalization is nested under Stage 5, not another verified round.
    this.priorRounds = scope === 'final' ? 0 : countPriorStageRounds(ctx, this.stage, scope);
    if (this.priorRounds > 0) {
      ctx.logger.info(`Stage ${this.stage} resuming after ${this.priorRounds} prior round(s); per-invocation budget is ${this.maxAttempts} round(s)`);
    }
  }

  get sessionAttempt(): number { return this.attempts; }
  get globalRound(): number { return this.priorRounds + this.attempts; }
  get spanId(): string | undefined { return this.scope === 'final' ? this.parentSpanId : this.activeSpan; }

  get label(): string {
    return this.priorRounds > 0
      ? `round ${this.globalRound} (session ${this.attempts}/${this.maxAttempts})`
      : `round ${this.globalRound}/${this.maxAttempts}`;
  }

  begin(discoveryPass?: 1 | 2): void {
    // Pass 2 checks invalidated seams in the current round, not a new repair attempt.
    if (discoveryPass !== 2) this.attempts++;
    if (this.scope === 'final') return;
    this.activeSpan = this.ctx.startSpan?.({
      stage: this.stage,
      kind: `stage${this.stage}-round`,
      parentSpanId: this.parentSpanId,
      label: discoveryPass
        ? `Stage ${this.stage} discovery pass ${discoveryPass} (${this.label})`
        : `Stage ${this.stage} ${this.label}`,
      meta: {
        round: this.globalRound, attempt: this.globalRound, sessionAttempt: this.attempts,
        maxAttempts: this.maxAttempts, scopeLabel: this.scope, ...(discoveryPass && { discoveryPass }),
      },
    });
  }

  end(status: 'ok' | 'failed' | 'cancelled', error?: string): void {
    if (!this.activeSpan) return;
    this.ctx.endSpan?.(this.activeSpan, status, error ? { error } : undefined);
    this.activeSpan = undefined;
  }

  async run(flow: FlowDefinition<PipelineContext>, cancelMessage: string): Promise<void> {
    const { ctx } = this;
    const checkpoint = new LedgerCheckpointAdapter<PipelineContext>({
      ledger: ctx.ledger, gitRepo: ctx.gitRepo, getExpectedGeneration: () => ctx.getGeneration(),
    });
    try {
      await runCadreFlowUnwrapped(flow, ctx, { checkpoint, cancelMessage });
    } catch (err) {
      this.end(ctx.signal?.aborted ? 'cancelled' : 'failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }
}

/**
 * Validate raw persisted stage checkpoint state against `schema`, logging a
 * warning and returning `createDefault()` when corrupt/incompatible.
 */
function hydrateStageFlowState<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  createDefault: () => T,
  stageLabel: string,
  onWarn?: (msg: string) => void,
): T {
  if (raw === undefined) return createDefault();
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    onWarn?.(`Discarding invalid ${stageLabel} checkpoint state: ${issues}`);
    return createDefault();
  }
  return parsed.data;
}

/**
 * Hydrate persisted Cadre `flow_snapshots` state for Stage 4 / Stage 5 resume.
 * When a prior session failed or was cancelled, reset status to `'running'` and
 * prune completed step IDs per `keepCompletedId` so the new session gets a full
 * round budget while preserving durable metadata.
 */
export function prepareStageCheckpointForResume<T>(input: {
  readonly ctx: PipelineContext;
  readonly generation: number;
  readonly flowId: string;
  readonly metadataKey: string;
  readonly schema: z.ZodType<T>;
  readonly createDefault: () => T;
  readonly stageLabel: string;
  readonly keepCompletedId?: (id: string) => boolean;
}): T {
  const { ctx, generation, flowId, metadataKey, schema, createDefault, stageLabel, keepCompletedId } =
    input;
  const existing = ctx.ledger.getFlowSnapshot(flowId);
  if (
    !existing
    || existing.generation !== generation
    || !existing.snapshot
    || typeof existing.snapshot !== 'object'
  ) {
    return createDefault();
  }
  const snap = existing.snapshot as FlowCheckpointSnapshot<PipelineContext>;
  const hydrated = hydrateStageFlowState(
    schema,
    snap.metadata?.[metadataKey],
    createDefault,
    stageLabel,
    (m) => ctx.logger.warn(m),
  );
  const keptIds = keepCompletedId ? snap.completedExecutionIds.filter(keepCompletedId) : [];
  if (snap.status !== 'running' || keptIds.length !== snap.completedExecutionIds.length) {
    const { error: _staleError, ...rest } = snap as FlowCheckpointSnapshot<PipelineContext> & {
      error?: unknown;
    };
    ctx.ledger.saveFlowSnapshot(generation, flowId, {
      ...rest,
      status: 'running',
      updatedAt: new Date().toISOString(),
      completedExecutionIds: keptIds,
      metadata: {
        ...(snap.metadata ?? {}),
        [metadataKey]: hydrated,
      },
    });
  }
  return hydrated;
}

/**
 * Update Cadre checkpoint metadata in-memory (when `execCtx` is provided) and
 * optionally flush it immediately to SQLite `flow_snapshots` for mid-step
 * crash safety (e.g. after each Work Package in a flat remediation batch).
 */
export function flushStageCheckpointMetadata<T>(input: {
  readonly ctx: PipelineContext;
  readonly generation: number;
  readonly flowId: string;
  readonly metadataKey: string;
  readonly state: T;
  readonly execCtx?: FlowExecutionContext<PipelineContext>;
  readonly flushToLedger?: boolean;
}): void {
  const { ctx, generation, flowId, metadataKey, state, execCtx, flushToLedger = true } = input;
  execCtx?.setCheckpointMetadata(metadataKey, state);
  if (!flushToLedger) return;

  const existing = ctx.ledger.getFlowSnapshot(flowId);
  const now = new Date().toISOString();
  const baseSnap: FlowCheckpointSnapshot<PipelineContext> =
    existing
    && existing.generation === generation
    && existing.snapshot
    && typeof existing.snapshot === 'object'
      ? (existing.snapshot as FlowCheckpointSnapshot<PipelineContext>)
      : {
          flowId,
          status: 'running',
          startedAt: now,
          updatedAt: now,
          completedExecutionIds: [],
          outputs: {},
          executionOutputs: {},
        };
  ctx.ledger.saveFlowSnapshot(generation, flowId, {
    ...baseSnap,
    updatedAt: now,
    metadata: {
      ...(baseSnap.metadata ?? {}),
      [metadataKey]: state,
    },
  });
}

/**
 * Compute a deterministic fingerprint of verification/audit failures across
 * rounds so Stage 4 and Stage 5 convergence loops distinguish genuine progress
 * from stalls.
 */
export function computeStage4FailureSignature(
  results: readonly GateResult[],
): Stage4FailureSignature {
  const failed = results.filter((r) => !r.passed);
  const uniqueFindings = new Set<string>();
  const gateParts = failed
    .map((r) => {
      const rawStreams = extractGateRawStreams(r)
        .map(
          (s) =>
            `${s.label}\0${normalizeStage4DiagnosticText(s.stderr)}\0${normalizeStage4DiagnosticText(s.stdout)}`,
        )
        .join('\0');
      const normalizedFindings = r.findings
        .map((f) => `${f.category}:${f.id}:${normalizeStage4DiagnosticText(f.message)}`)
        .sort();
      if (normalizedFindings.length === 0) {
        uniqueFindings.add(`${r.gateName}:<no-findings>`);
      } else {
        for (const item of normalizedFindings) uniqueFindings.add(`${r.gateName}:${item}`);
      }
      const outputHash = createHash('sha256')
        .update(`${normalizedFindings.join('\n')}\0${rawStreams}`)
        .digest('hex')
        .slice(0, 12);
      return `${r.gateName}#${r.findings.length}#${outputHash}`;
    })
    .sort();
  const signature = createHash('sha256').update(gateParts.join('\n')).digest('hex').slice(0, 16);
  return {
    failedGateCount: failed.length,
    totalUniqueFindings: uniqueFindings.size,
    signature,
  };
}

/**
 * Evaluate identical-failure-signature progress across convergence rounds and
 * return updated counters plus a formatted stall error when the threshold is hit.
 */
export function evaluateFailureSignatureProgress(input: {
  readonly results: readonly GateResult[];
  readonly previousFailureSig?: Stage4FailureSignature;
  readonly consecutiveSameFailureWithEdits: number;
  readonly maxSameFailureWithEdits: number;
  readonly stage: 4 | 5;
  readonly scopeLabel: string;
  readonly roundLabel: string;
  readonly stallPrefix: string;
  readonly logger: PipelineContext['logger'];
}): {
  readonly currentSig: Stage4FailureSignature;
  readonly consecutiveSameFailureWithEdits: number;
  readonly progressed: boolean;
  readonly stallError?: string;
} {
  const {
    results,
    previousFailureSig,
    maxSameFailureWithEdits,
    stage,
    scopeLabel,
    roundLabel,
    stallPrefix,
    logger,
  } = input;

  const currentSig = computeStage4FailureSignature(results);
  let nextSame = input.consecutiveSameFailureWithEdits;
  let progressed = false;

  if (previousFailureSig) {
    if (currentSig.signature === previousFailureSig.signature) {
      nextSame += 1;
      logger.warn(
        `Stage ${stage} ${roundLabel} (${scopeLabel}) produced identical failure signature (${currentSig.signature}; ${currentSig.failedGateCount} failed gate(s), ${currentSig.totalUniqueFindings} finding(s)) — unchanged-failure ${nextSame}/${maxSameFailureWithEdits}`,
      );
      if (nextSame >= maxSameFailureWithEdits) {
        const stallPack = buildDiagnosticPack(results);
        return {
          currentSig,
          consecutiveSameFailureWithEdits: nextSame,
          progressed: false,
          stallError: `${stallPrefix} after ${nextSame} consecutive edit round(s) with identical failure signature (${roundLabel}): ${stallPack.summary}`,
        };
      }
    } else {
      logger.info(
        `Stage ${stage} ${roundLabel} (${scopeLabel}) progressed: ${previousFailureSig.failedGateCount} -> ${currentSig.failedGateCount} failed gate(s), ${previousFailureSig.totalUniqueFindings} -> ${currentSig.totalUniqueFindings} finding(s)`,
      );
      nextSame = 0;
      progressed = true;
    }
  }

  return {
    currentSig,
    consecutiveSameFailureWithEdits: nextSame,
    progressed,
  };
}

/**
 * Execute a Cadre flow, unwrapping `FlowExecutionError` causes and throwing a
 * clean cancellation error when cancelled or aborted.
 */
export async function runCadreFlowUnwrapped(
  flow: FlowDefinition<PipelineContext>,
  ctx: PipelineContext,
  options: FlowRunnerOptions<PipelineContext> & { readonly cancelMessage: string },
): Promise<FlowRunResult<PipelineContext>> {
  const { cancelMessage, ...runOpts } = options;
  const runner = new FlowRunner<PipelineContext>();
  try {
    const res = await runner.run(flow, ctx, { ...runOpts, signal: ctx.signal });
    if (res.status === 'cancelled' || ctx.signal?.aborted) {
      if (res.error) {
        throw res.error.cause instanceof Error ? res.error.cause : res.error;
      }
      throw new Error(cancelMessage);
    }
    return res;
  } catch (err) {
    if (err instanceof FlowExecutionError && err.cause instanceof Error) {
      throw err.cause;
    }
    throw err;
  }
}

/**
 * Record stage-scoped gate results into the ledger with explicit `stage4:` or
 * `stage5:` ID prefixes for accurate observability attribution.
 */
export function recordStageGates(
  ctx: PipelineContext,
  stage: 4 | 5,
  generation: number,
  scopeId: string,
  results: readonly GateResult[],
): void {
  const prefix = `stage${stage}`;
  for (const r of results) {
    ctx.ledger.recordGateResult(generation, {
      id: `${prefix}:${scopeId}:${r.gateName}:${randomUUID().slice(0, 8)}`,
      scopeKind: 'stage',
      scopeId,
      gateName: r.gateName,
      treeOid: r.treeOid,
      passed: r.passed,
      findings: r.findings,
      evidence: r.evidence,
      deferred: r.deferred,
      deferralReason: r.deferralReason,
      durationMs: r.durationMs,
      sessionId: ctx.sessionId,
    });
  }
  ctx.progress.notify();
}

/**
 * Execute ALL workspace verification gates (optional extra static policy steps,
 * build, strict lint, full tests, and oracle) inside an already-acquired worktree
 * lease, stamping `coldCertified` only on a fresh unseeded checkout, `verificationRunId`, and
 * `runPassed` into every gate's `evidence`.
 */
export async function runVerificationInLease(
  ctx: PipelineContext,
  lease: WorktreeLease,
  treeOid: string,
  scopeLabel: string,
  options?: {
    readonly stage?: 4 | 5;
    readonly warmCache?: boolean;
    readonly changedManifestPaths?: readonly string[];
    readonly freshCheckout?: boolean;
    readonly recordInLedger?: boolean;
    readonly promoteCacheSeed?: boolean;
  },
): Promise<FullVerifyOutcome> {
  const stage = options?.stage ?? 4;
  const warmCache = options?.warmCache === true && ctx.languagePack.cacheSeed !== undefined;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const writableRoots = [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])];
  const gateEnv = warmCache && Object.keys(lease.env).length > 0 ? lease.env : undefined;

  const steps: BoundGateStep[] = buildStage4DeterministicGateSteps(ctx, lease, treeOid, scopeLabel, gateEnv);

  const hasOperatorOracle = hasConfiguredOperatorOracle(ctx);
  const hasSynthesizedOracle = hasConfiguredSynthesizedOracle(ctx);
  let operatorOraclePassed = false;
  let synthesizedOracleVerified = false;

  if (hasOperatorOracle) {
    const baselineDir = ctx.oracleBaselineDir ?? join(ctx.stateDir, 'oracle-baseline');
    const oracleTimeoutMs = ctx.spec.oracle.timeoutMs ?? ctx.spec.verification.commandTimeoutMs;
    steps.push({
      name: `${scopeLabel}-oracle`,
      tier: 3,
      gateKind: 'oracle',
      run: async () => {
        const runOracle = () =>
          ctx.oracleRunner.verifyTarget(lease.path, baselineDir, {
            treeOid,
            mode: 'full',
            sourceRoot: ctx.spec.source.path,
            requireBaselineManifest: ctx.hasCapturedBaseline ?? false,
            ...(gateEnv ? { env: gateEnv } : {}),
            ...(lease.cacheDir ? { writableRoots } : {}),
            signal: ctx.signal,
          });
        const first = await runOracle();
        if (
          !first.passed
          && !ctx.signal?.aborted
          && isPureTimeoutOracleFailure(first)
          && first.durationMs < oracleTimeoutMs * 0.5
        ) {
          ctx.logger.warn(
            `Stage ${stage} oracle (${scopeLabel}) failed solely due to wall-clock timeout(s); retrying once to rule out transient host contention`,
          );
          const retried = await runOracle();
          return {
            ...retried,
            evidence: {
              ...(retried.evidence ?? {}),
              timeoutRetried: true,
            },
          };
        }
        return first;
      },
    });
  } else if (hasSynthesizedOracle) {
    const synCfg = ctx.synthesizedOracleConfig!;
    const baselineDir = ctx.oracleBaselineDir!;
    steps.push({
      name: `${scopeLabel}-synthesized-oracle`,
      tier: 3,
      gateKind: 'oracle',
      run: async (): Promise<GateResult> => {
        const start = Date.now();
        const val = await validateSynthesizedOracle({
          sandbox: ctx.sandbox,
          sourceRoot: ctx.spec.source.path,
          baselineDir,
          agentWritableRoots: [ctx.worktreePool.runWorktreesDir],
          verifyCommand: synCfg.verifyCommand,
          mutatedTargetDir: synCfg.mutatedTargetDir,
          sourceCommitOid: synCfg.sourceCommitOid,
          capturedFromCommitOid: synCfg.capturedFromCommitOid,
          signal: ctx.signal,
        });
        if (!val.valid) {
          return {
            gateName: `${scopeLabel}-synthesized-oracle`,
            tier: 3,
            passed: false,
            treeOid,
            durationMs: Date.now() - start,
            findings: val.reasons.map((msg, i) => ({
              id: `synthesized-oracle:${i}`,
              severity: 'critical' as const,
              category: 'synthesized-oracle-invalid',
              message: msg,
            })),
            evidence: { gateKind: 'oracle', oracleSource: 'synthesized', valid: false },
          };
        }
        const runRes = await ctx.sandbox.exec({
          command: synCfg.verifyCommand,
          shell: true,
          cwd: lease.path,
          profile: 'offline-verify',
          writableRoots,
          readableRoots: [baselineDir, lease.path, ctx.spec.source.path],
          env: {
            ...(gateEnv ?? {}),
            AAMF_SOURCE_PATH: ctx.spec.source.path,
            AAMF_TARGET_PATH: lease.path,
            AAMF_ORACLE_DIR: baselineDir,
          },
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
        });
        const passed = runRes.exitCode === 0 && !runRes.timedOut && !runRes.cancelled;
        return {
          gateName: `${scopeLabel}-synthesized-oracle`,
          tier: 3,
          passed,
          treeOid,
          durationMs: Date.now() - start,
          findings: passed
            ? []
            : [
                {
                  id: 'synthesized-oracle:exec-failed',
                  severity: 'critical',
                  category: 'oracle-failure',
                  message: `Synthesized oracle failed (exit ${runRes.exitCode})`,
                },
              ],
          evidence: {
            gateKind: 'oracle',
            oracleSource: 'synthesized',
            valid: true,
            exitCode: runRes.exitCode,
            stdout: runRes.stdout,
            stderr: runRes.stderr,
          },
        };
      },
    });
  }

  const summary = await runConvergenceGates(ctx, treeOid, steps, {
    failFast: false,
    changedManifestPaths: options?.changedManifestPaths,
  });
  const coldCertified = options?.freshCheckout === true && !warmCache && summary.passed;
  const verificationRunId = randomUUID();
  const stampedResults: GateResult[] = summary.results.map((r) => ({
    ...r,
    evidence: {
      ...(r.evidence ?? {}),
      coldCertified,
      verificationRunId,
      runPassed: summary.passed,
    },
  }));

  if (options?.recordInLedger !== false) {
    recordStageGates(ctx, stage, ctx.getGeneration(), scopeLabel, stampedResults);
  }

  if (
    options?.promoteCacheSeed !== false
    && warmCache
    && lease.cacheDir
    && ctx.languagePack.cacheSeed
  ) {
    const buildGate = stampedResults.find((r) => r.evidence?.['gateKind'] === 'build');
    if (!buildGate || buildGate.passed) {
      await ctx.worktreePool
        .promoteSeed(lease.cacheDir, cacheKey, ctx.languagePack.cacheSeed)
        .catch(() => undefined);
    }
  }

  if (summary.passed) {
    if (hasOperatorOracle) {
      operatorOraclePassed = stampedResults.some(isPassingBehavioralOracle);
    } else if (hasSynthesizedOracle) {
      synthesizedOracleVerified = stampedResults.some(
        (r) =>
          r.passed
          && r.evidence?.['gateKind'] === 'oracle'
          && r.evidence?.['oracleSource'] === 'synthesized',
      );
    }
  }

  return {
    passed: summary.passed,
    results: stampedResults,
    operatorOraclePassed,
    synthesizedOracleVerified,
  };
}

/**
 * Execute ALL workspace verification gates (build, strict lint, full tests,
 * and oracle) under `offline-verify` confinement in a disposable worktree.
 */
export async function runFullVerification(
  ctx: PipelineContext,
  commitOid: string,
  treeOid: string,
  scopeLabel: string,
  options: {
    readonly stage: 4 | 5;
    readonly warmCache?: boolean;
    readonly parentSpanId?: string;
    readonly recordInLedger?: boolean;
  },
): Promise<FullVerifyOutcome> {
  const { stage, parentSpanId, recordInLedger = true } = options;
  const warmCache = options.warmCache === true && ctx.languagePack.cacheSeed !== undefined;
  const outcome = await runWithSpan(
    ctx,
    {
      stage,
      kind: `stage${stage}-verify`,
      parentSpanId,
      label: `${warmCache ? 'Warm' : 'Cold'} full verification (${scopeLabel})`,
      meta: { scopeLabel, warmCache },
    },
    async () => {
      const cacheKey = resolveConvergenceCacheKey(ctx);
      const lease = await ctx.worktreePool.acquire(commitOid, {
        leaseId: `stage${stage}-${scopeLabel}-${warmCache ? 'warm' : 'cold'}-${randomUUID().slice(0, 8)}`,
        ...(warmCache ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey } : {}),
      });
      try {
        return await runVerificationInLease(ctx, lease, treeOid, scopeLabel, {
          stage,
          warmCache,
          freshCheckout: !warmCache,
          recordInLedger,
          promoteCacheSeed: true,
        });
      } finally {
        await lease.release();
      }
    },
  );
  if (recordInLedger) {
    await ctx.progress.writeSnapshot(ctx.stateDir).catch((error: unknown) => {
      ctx.logger.warn(`Stage ${stage} verification progress write failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  if (ctx.signal?.aborted) throw new Error(`Stage ${stage} verification (${scopeLabel}) cancelled`);
  return outcome;
}

/**
 * Return true iff `treeOid` has a single complete, passing cold-certified
 * verification run covering every required workspace gate at `generation`.
 *
 * Grouping by `verificationRunId` with `runPassed === true` prevents fabricating
 * cold certification by combining passing gates from multiple failed runs.
 */
export function hasColdCertificationOnTree(
  ctx: PipelineContext,
  generation: number,
  treeOid: string,
): boolean {
  const requiredKinds: string[] = [];
  if (ctx.spec.target.commands.build) requiredKinds.push('build');
  if (ctx.spec.target.commands.lint) requiredKinds.push('lint');
  if (ctx.spec.target.commands.test) requiredKinds.push('test');
  if (hasConfiguredOperatorOracle(ctx) || hasConfiguredSynthesizedOracle(ctx)) {
    requiredKinds.push('oracle');
  }

  const allColdRows = ctx.ledger
    .listGateResults({ generation, treeOid })
    .filter((row) => row.evidence?.['coldCertified'] === true);

  if (requiredKinds.length === 0) {
    const oracleSp = ctx.ledger.getSafePoint('oracle');
    const hasPassingCold = allColdRows.some(
      (row) => row.passed && row.evidence?.['runPassed'] !== false,
    );
    return (
      hasPassingCold
      || (oracleSp !== undefined && oracleSp.generation === generation && oracleSp.treeOid === treeOid)
    );
  }

  const collectRowKinds = (
    row: { readonly gateName: string; readonly evidence?: Record<string, unknown> },
    target: Set<string>,
  ): void => {
    const kind = typeof row.evidence?.['gateKind'] === 'string' ? row.evidence['gateKind'] : undefined;
    if (kind) target.add(kind);
    if (row.gateName.endsWith('-build')) target.add('build');
    if (row.gateName.endsWith('-lint')) target.add('lint');
    if (row.gateName.endsWith('-test')) target.add('test');
    if (isOracleGateName(row.gateName)) target.add('oracle');
  };

  const kindsByRunId = new Map<string, Set<string>>();
  const failedRunIds = new Set<string>();
  for (const row of allColdRows) {
    const runId =
      typeof row.evidence?.['verificationRunId'] === 'string'
        ? row.evidence['verificationRunId']
        : undefined;
    if (runId !== undefined) {
      if (!row.passed || row.evidence?.['runPassed'] === false) {
        failedRunIds.add(runId);
        continue;
      }
      if (row.evidence?.['runPassed'] !== true) continue;
      let kinds = kindsByRunId.get(runId);
      if (!kinds) {
        kinds = new Set<string>();
        kindsByRunId.set(runId, kinds);
      }
      collectRowKinds(row, kinds);
    }
  }

  for (const [runId, kinds] of kindsByRunId.entries()) {
    if (failedRunIds.has(runId)) continue;
    if (requiredKinds.every((k) => kinds.has(k))) return true;
  }

  return false;
}

/**
 * Promote an append-only rollback commit restoring `baseTree` on `integration`
 * without honoring `ctx.signal`, ensuring cancellation or failure never leaves
 * an unverified tree at `integration` tip.
 */
export async function rollbackIntegrationToTree(
  ctx: PipelineContext,
  baseTree: string,
  scopeLabel: string,
  options?: {
    readonly stage?: 4 | 5;
    readonly clearScopeState?: boolean;
    readonly throwOnFailure?: boolean;
  },
): Promise<{ readonly commitOid: string; readonly treeOid: string } | undefined> {
  const stage = options?.stage ?? 5;
  const clearScopeState = options?.clearScopeState ?? true;
  const throwOnFailure = options?.throwOnFailure ?? true;
  try {
    if (clearScopeState) {
      const gen = ctx.getGeneration();
      if (stage === 4) {
        ctx.ledger.clearStage4PendingHandoff(gen, scopeLabel);
        ctx.ledger.deleteFlowSnapshot(gen, 'aamf-migration/stage4');
      } else {
        ctx.ledger.deleteFlowSnapshot(gen, `aamf-migration/stage5/${scopeLabel}`);
      }
    }
    const currentCommit = await ctx.gitRepo.getTipCommit();
    const currentTree = await ctx.gitRepo.getCommitTree(currentCommit);
    if (currentTree === baseTree) {
      return { commitOid: currentCommit, treeOid: currentTree };
    }
    const diffs = await ctx.gitRepo.diffTrees(currentTree, baseTree);
    const promoted = await ctx.gitRepo.promote(ctx.ledger, {
      generation: ctx.getGeneration(),
      planHash: ctx.getRunPlanHash(),
      kind: 'repair',
      expectedParentCommit: currentCommit,
      resultTreeOid: baseTree,
      authoredDelta: authoredDeltaFromDiffs(diffs),
      subject: `aamf: rollback failed stage${stage} ${scopeLabel}`,
    });
    ctx.logger.warn(
      `Stage ${stage} rolled back unverified ${scopeLabel} edits on integration to prior verified tree ${baseTree.slice(0, 12)}`,
    );
    return { commitOid: promoted.commitOid, treeOid: promoted.treeOid };
  } catch (rollbackErr) {
    const message = `Stage ${stage} failed to roll back unverified ${scopeLabel} edits to ${baseTree.slice(0, 12)}: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`;
    ctx.logger.warn(message);
    if (throwOnFailure) {
      throw new Error(message, { cause: rollbackErr });
    }
    return undefined;
  }
}
