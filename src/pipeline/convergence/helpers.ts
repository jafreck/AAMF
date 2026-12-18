/**
 * Shared Stage 4 & Stage 5 convergence helpers:
 *   - Session budgets, prior round counting and span lifecycle (`ConvergenceRounds`)
 *   - Cadre `flow_snapshots` checkpoint hydration/resume/flush
 *     (`hydrateStageFlowState`, `prepareStageCheckpointForResume`, `flushStageCheckpointMetadata`)
 *   - Shared failure-signature stall evaluation (`evaluateFailureSignatureProgress`)
 *   - Unwrapped Cadre `FlowRunner` execution (`runCadreFlowUnwrapped`)
 *   - Shared verification, cold certification, gate recording, and rollback
 *     (`runVerificationInLease`, `runFullVerification`, `hasColdCertificationOnTree`,
 *      `rollbackIntegrationToTree`)
 *
 * @module pipeline/convergence/helpers
 */

import { runWithSpan } from '../runtime/context.js';
import type {
  CacheKeyContext,
  ConvergenceRollbackContext,
  ConvergenceRoundContext,
  ConvergenceVerificationContext,
  GenerationContext,
  GitTipContext,
  LedgerContext,
  SignalContext,
  SpecContext,
  StageCheckpointContext,
} from '../runtime/capabilities.js';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { z } from 'zod';
import type { Logger } from '../../logging/logger.js';
import {
  FlowExecutionError, FlowRunner, type FlowCheckpointSnapshot, type FlowDefinition, type FlowExecutionContext, type FlowRunResult, type FlowRunnerOptions, } from '@cadre-dev/framework/flow';
import type { ConvergenceFailureSignature, GateResult } from '../../spec/contracts.js';
import type { MigrationSpec } from '../../spec/schema.js';
import {
  buildDiagnosticPack, isOracleGateName, isPassingBehavioralOracle, type BoundGateStep, } from '../../verification/index.js';
import type { WorktreeLease } from '../../workspace/index.js';
import { isPureTimeoutOracleFailure } from '../../verification/workspace/diagnostics.js';
import { bindResolvedDependencyGate, dependencyGraphGateKind, requiresResolvedDependencies } from '../../verification/resolved-dependencies.js';
import { bindSourcePolicyGate, SOURCE_POLICY_GATE, SOURCE_POLICY_PROTOCOL } from '../../verification/source-policy.js';
import { runRecordedGateExecution } from '../../verification/workspace/ledger.js';
import { unavailableCertificationEvidence, verificationService, workspaceTreeGuard } from '../../verification/workspace/gates.js';
import { LedgerCheckpointAdapter } from '../runtime/checkpoint-adapter.js';
import { convergenceWaiverOptions, runConvergenceGates } from '../../verification/workspace/gates.js';
import { authoredDeltaFromDiffs } from '../../workspace/paths.js';
import { bestEffortCleanup } from '../../util/error-policy.js';

export type Stage4FailureSignature = ConvergenceFailureSignature;

export interface FullVerifyOutcome {
  readonly passed: boolean;
  readonly results: readonly GateResult[];
  readonly operatorOraclePassed: boolean;
}

export function resolveConvergenceCacheKey(ctx: CacheKeyContext): string {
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

/**
 * Identity of every configured input that can change a verification outcome:
 * host platform, target toolchain and commands, language/build profiles,
 * offline mode, command timeout, policy, and the full oracle section (commands
 * and `oracle.timeoutMs`). A passing cold execution is reused only under an
 * identical ID.
 *
 * Deliberately excluded: loop budgets and scheduling (`auditMode`,
 * `sampleRate`, retry/round limits, `stage4ParallelWidth`,
 * `maxApiEvolutionsPerUnit`) and agent/model settings, which decide whether
 * verification runs, not what it reports; and warm-cache environment, which
 * cold executions never receive.
 */
export function verificationProfileId(spec: MigrationSpec, unitCommands?: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([
    'deterministic-migration-evidence-v1', SOURCE_POLICY_PROTOCOL, process.platform, process.arch,
    spec.target.language, spec.target.framework, spec.target.commands, unitCommands, spec.languages, spec.source.buildProfiles,
    spec.verification.offlineVerify, spec.verification.commandTimeoutMs, spec.policy, spec.oracle,
  ])).digest('hex');
}

export function hasBehavioralOracleOnTree(ctx: SpecContext & LedgerContext, generation: number, treeOid: string): boolean {
  const profileId = verificationProfileId(ctx.spec);
  return ctx.ledger.listEffectiveGateResults(generation, treeOid).some((row) =>
    isPassingBehavioralOracle(row) && row.evidence?.['verificationProfileId'] === profileId,
  );
}

function hasConfiguredOracle(ctx: SpecContext): boolean {
  return Boolean(
    ctx.spec.oracle.verifyCommand
    || ctx.spec.oracle.differentialCommand
    || ctx.spec.oracle.policyCommand,
  );
}

/**
 * Continue display ordinals from the rounds allocated by this producer.
 */
function countPriorStageRounds(ctx: LedgerContext & GenerationContext, stage: 4 | 5, scopeLabel: string): number {
  const generation = ctx.getGeneration();
  let prior = 0;
  for (const span of ctx.ledger.listSpans({ generation, stage })) {
    if (span.kind !== `stage${stage}-round` || span.meta?.['scopeLabel'] !== scopeLabel) continue;
    const round = span.meta['round'];
    if (typeof round === 'number') prior = Math.max(prior, round);
  }
  return prior;
}

export async function readIntegrationTip(ctx: GitTipContext) {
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
    private readonly ctx: ConvergenceRoundContext,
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

  async run<TCtx extends SignalContext = ConvergenceRoundContext>(
    flow: FlowDefinition<TCtx>,
    cancelMessage: string,
    flowCtx?: TCtx,
  ): Promise<void> {
    const { ctx } = this;
    const runtimeCtx = (flowCtx ?? ctx) as TCtx;
    const checkpoint = new LedgerCheckpointAdapter<TCtx>({
      ledger: ctx.ledger, gitRepo: ctx.gitRepo, getExpectedGeneration: () => ctx.getGeneration(),
    });
    try {
      const execute = () => runCadreFlowUnwrapped(flow, runtimeCtx, { checkpoint, cancelMessage });
      if (this.spanId && ctx.runInSpan) await ctx.runInSpan(this.spanId, ctx.getGeneration(), this.stage, execute);
      else await execute();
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
export function prepareStageCheckpointForResume<T, TCtx = unknown>(input: {
  readonly ctx: StageCheckpointContext;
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
  const snap = existing.snapshot as FlowCheckpointSnapshot<TCtx>;
  const hydrated = hydrateStageFlowState(
    schema,
    snap.metadata?.[metadataKey],
    createDefault,
    stageLabel,
    (m) => ctx.logger.warn(m),
  );
  const keptIds = keepCompletedId ? snap.completedExecutionIds.filter(keepCompletedId) : [];
  if (snap.status !== 'running' || keptIds.length !== snap.completedExecutionIds.length) {
    const { error: _staleError, ...rest } = snap as FlowCheckpointSnapshot<TCtx> & {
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
export function flushStageCheckpointMetadata<T, TCtx = unknown>(input: {
  readonly ctx: LedgerContext;
  readonly generation: number;
  readonly flowId: string;
  readonly metadataKey: string;
  readonly state: T;
  readonly execCtx?: FlowExecutionContext<TCtx>;
  readonly flushToLedger?: boolean;
}): void {
  const { ctx, generation, flowId, metadataKey, state, execCtx, flushToLedger = true } = input;
  execCtx?.setCheckpointMetadata(metadataKey, state);
  if (!flushToLedger) return;

  const existing = ctx.ledger.getFlowSnapshot(flowId);
  const now = new Date().toISOString();
  const baseSnap: FlowCheckpointSnapshot<TCtx> =
    existing
    && existing.generation === generation
    && existing.snapshot
    && typeof existing.snapshot === 'object'
      ? (existing.snapshot as FlowCheckpointSnapshot<TCtx>)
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
 * Structured exit identity for a failed gate: process exit codes and timeout
 * flags only. Raw stdout/stderr never participate in failure identity.
 */
function gateExitIdentity(gate: GateResult): unknown {
  const status = (rec: Record<string, unknown>) => [
    typeof rec['exitCode'] === 'number' ? rec['exitCode'] : null,
    rec['timedOut'] === true,
  ];
  const evidence = gate.evidence ?? {};
  const outputs = evidence['outputs'];
  const commandStatuses = outputs && typeof outputs === 'object' && !Array.isArray(outputs)
    ? Object.keys(outputs).sort().flatMap((label) => {
      const entry = (outputs as Record<string, unknown>)[label];
      return entry && typeof entry === 'object' ? [[label, ...status(entry as Record<string, unknown>)]] : [];
    })
    : [];
  return [status(evidence), commandStatuses];
}

/**
 * Compute a deterministic fingerprint of verification/audit failures across
 * rounds so Stage 4 and Stage 5 convergence loops distinguish genuine progress
 * from stalls. Identity derives only from structured finding facts (category,
 * ID, severity, location, repair paths) and the gate's exit status; finding
 * messages and raw command output are descriptive and excluded.
 */
export function computeStage4FailureSignature(
  results: readonly GateResult[],
): Stage4FailureSignature {
  const failed = results.filter((r) => !r.passed);
  const uniqueFindings = new Set<string>();
  const gateParts = failed
    .map((r) => {
      const normalizedFindings = r.findings
        .map((f) => JSON.stringify([f.category, f.id, f.severity, f.filePath ?? null, f.line ?? null, [...(f.repairPaths ?? [])].sort()]))
        .sort();
      if (normalizedFindings.length === 0) {
        uniqueFindings.add(`${r.gateName}:<no-findings>`);
      } else {
        for (const item of normalizedFindings) uniqueFindings.add(`${r.gateName}:${item}`);
      }
      const identityHash = createHash('sha256')
        .update(JSON.stringify([normalizedFindings, gateExitIdentity(r)]))
        .digest('hex')
        .slice(0, 12);
      return `${r.gateName}#${r.findings.length}#${identityHash}`;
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
  readonly logger: Logger;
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
export async function runCadreFlowUnwrapped<TCtx extends SignalContext>(
  flow: FlowDefinition<TCtx>,
  ctx: TCtx,
  options: FlowRunnerOptions<TCtx> & { readonly cancelMessage: string },
): Promise<FlowRunResult<TCtx>> {
  const { cancelMessage, ...runOpts } = options;
  const runner = new FlowRunner<TCtx>();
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
/**
 * Execute ALL workspace verification gates (optional extra static policy steps,
 * build, strict lint, full tests, and oracle) inside an already-acquired worktree
 * lease, stamping `coldCertified` only on a fresh unseeded checkout, `verificationRunId`, and
 * `runPassed` into every gate's `evidence`.
 */
export async function runVerificationInLease(
  ctx: ConvergenceVerificationContext,
  lease: WorktreeLease,
  treeOid: string,
  scopeLabel: string,
  options?: {
    readonly stage?: 4 | 5;
    readonly warmCache?: boolean;
    readonly changedManifestPaths?: readonly string[];
    readonly freshCheckout?: boolean;
    readonly promoteCacheSeed?: boolean;
  },
): Promise<FullVerifyOutcome> {
  const stage = options?.stage ?? 4;
  if (ctx.withSpan && ctx.getActivity?.()?.stage !== stage) {
    return runWithSpan(ctx, {
      stage, kind: `stage${stage}-verify`, label: `Workspace verification (${scopeLabel})`, meta: { scopeLabel },
    }, () => verifyInLease(ctx, lease, treeOid, scopeLabel, stage, options));
  }
  return verifyInLease(ctx, lease, treeOid, scopeLabel, stage, options);
}

async function verifyInLease(
  ctx: ConvergenceVerificationContext,
  lease: WorktreeLease,
  treeOid: string,
  scopeLabel: string,
  stage: 4 | 5,
  options?: Parameters<typeof runVerificationInLease>[4],
): Promise<FullVerifyOutcome> {
  const warmCache = options?.warmCache === true && ctx.languagePack.cacheSeed !== undefined;
  const cold = options?.freshCheckout === true && !warmCache;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const writableRoots = [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])];
  const gateEnv = warmCache && Object.keys(lease.env).length > 0 ? lease.env : undefined;
  const assertTreeUnchanged = workspaceTreeGuard(ctx, lease, treeOid);
  const profileId = verificationProfileId(ctx.spec);

  const workspace = verificationService(ctx).workspace(lease, treeOid, scopeLabel, gateEnv, convergenceWaiverOptions(stage));
  const commands = workspace.map((step) => step.command);
  const steps: BoundGateStep[] = [...workspace];
  if (cold) {
    steps.push(bindSourcePolicyGate(ctx, lease, treeOid, { profileId, commands }));
    steps.push(...bindResolvedDependencyGate({ ctx, treeOid, profileId, worktreePath: lease.path, env: gateEnv, commands }));
  }

  if (hasConfiguredOracle(ctx)) {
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
            sourceFingerprint: ctx.sourceIndex?.fingerprint,
            requireBaselineManifest: ctx.oracleBaselineDir !== undefined,
            mutationWorkspace: { leaseRoot: lease.leaseRoot, gitRepo: ctx.gitRepo, excludeMatcher: ctx.excludeMatcher },
            ...(gateEnv ? { env: gateEnv } : {}),
            ...(lease.cacheDir ? { writableRoots } : {}),
            onCommandComplete: async () => assertTreeUnchanged(`${scopeLabel}-oracle`),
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
  }

  const summary = await runRecordedGateExecution(
    ctx, ctx.getGeneration(),
    { stage, kind: 'stage', id: scopeLabel, treeOid, profileId, cold },
    () => runConvergenceGates(ctx, treeOid, steps, {
      failFast: false, changedManifestPaths: options?.changedManifestPaths, assertTreeUnchanged, includeExecutionResults: true,
    }),
    outcome => outcome.results.map(result => ({
      ...result,
      evidence: {
        ...result.evidence,
        runPassed: outcome.passed, verificationProfileId: profileId,
      },
    })),
  );
  const stampedResults = summary.results;

  // A broken control is a verifier problem, not a defect to send to a repair agent.
  const invalidControl = stampedResults.flatMap((r) => r.findings).find((f) => f.category === 'oracle-mutation-invalid');
  if (invalidControl) throw new Error(`Oracle mutation validation failed: ${invalidControl.message}`);
  const unavailable = unavailableCertificationEvidence(stampedResults);
  if (unavailable) throw new Error(`Certification could not verify required evidence: ${unavailable.message}`);

  if (
    options?.promoteCacheSeed !== false
    && warmCache
    && lease.cacheDir
    && ctx.languagePack.cacheSeed
  ) {
    const buildGate = stampedResults.find((r) => r.evidence?.['gateKind'] === 'build');
    if (!buildGate || buildGate.passed) {
      await bestEffortCleanup(
        `promote Stage ${stage} verification cache seed`,
        () => ctx.worktreePool.promoteSeed(lease.cacheDir!, cacheKey, ctx.languagePack.cacheSeed!),
        ctx.logger,
      );
    }
  }

  return {
    passed: summary.passed,
    results: stampedResults,
    operatorOraclePassed: summary.passed && stampedResults.some(isPassingBehavioralOracle),
  };
}

/**
 * Execute ALL workspace verification gates (build, strict lint, full tests,
 * and oracle) under `offline-verify` confinement in a disposable worktree.
 */
export async function runFullVerification(
  ctx: ConvergenceVerificationContext,
  commitOid: string,
  treeOid: string,
  scopeLabel: string,
  options: {
    readonly stage: 4 | 5;
    readonly warmCache?: boolean;
    readonly parentSpanId?: string;
  },
): Promise<FullVerifyOutcome> {
  const { stage, parentSpanId } = options;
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
          promoteCacheSeed: true,
        });
      } finally {
        await lease.release();
      }
    },
  );
  if (ctx.signal?.aborted) throw new Error(`Stage ${stage} verification (${scopeLabel}) cancelled`);
  return outcome;
}

/**
 * Return true iff `treeOid` has a single complete, passing cold-certified
 * verification run covering every required workspace gate at `generation`.
 *
 * Coverage is restricted to gates recorded against a single passing execution.
 */
export function hasColdCertificationOnTree(
  ctx: SpecContext & LedgerContext,
  generation: number,
  treeOid: string,
): boolean {
  const requiredKinds: string[] = [];
  if (ctx.spec.target.commands.build) requiredKinds.push('build');
  if (ctx.spec.target.commands.lint) requiredKinds.push('lint');
  if (ctx.spec.target.commands.test) requiredKinds.push('test');
  if (requiresResolvedDependencies(ctx.spec.policy)) requiredKinds.push(dependencyGraphGateKind);
  if (hasConfiguredOracle(ctx)) {
    requiredKinds.push('oracle');
  }

  const profileId = verificationProfileId(ctx.spec);
  const executions = ctx.ledger.getVerificationSourceGenerations(generation, treeOid)
    .flatMap(source => ctx.ledger.listVerifications(source, treeOid)).filter(row =>
    row.cold && row.status === 'passed' && row.profileId === profileId,
  );
  const gates = ctx.ledger.listEffectiveGateResults(generation, treeOid);
  return executions.some(execution => {
    const executionGates = gates.filter(gate => gate.verificationId === execution.id && gate.passed && !gate.deferred);
    return executionGates.some(gate => gate.gateName === SOURCE_POLICY_GATE
      && gate.evidence?.['sourcePolicyVersion'] === SOURCE_POLICY_PROTOCOL && gate.evidence['sourcePolicyScope'] === 'workspace')
      && requiredKinds.every(kind => executionGates.some(({ gateName, evidence }) => {
        if (evidence?.['gateKind'] !== kind) return false;
        if (kind !== dependencyGraphGateKind) return true;
        return gateName === dependencyGraphGateKind && evidence['verificationProfileId'] === profileId
          && (evidence['dependencyGraphStatus'] === 'verified' || evidence['dependencyGraphStatus'] === 'waived');
      }));
  });
}

/**
 * Promote an append-only rollback commit restoring `baseTree` on `integration`
 * without honoring `ctx.signal`, ensuring cancellation or failure never leaves
 * an unverified tree at `integration` tip.
 */
export async function rollbackIntegrationToTree(
  ctx: ConvergenceRollbackContext,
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
