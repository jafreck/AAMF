/**
 * Stage 4: Functional & Oracle Convergence (`safe/oracle`).
 *
 * Single responsibility:
 *   1. Materialize any missing declared `deliverable` assets with `targetPath`.
 *   2. Converge the full workspace until cold-certified `build + lint + test +
 *      policy + oracle` pass (`safe/oracle`) using:
 *      - Direct source-grounded full-workspace serial `resolver` when deterministic
 *        gates (build/lint/test) fail;
 *      - Disjoint parallel cluster waves (`runStage4ParallelWave`) when deterministic
 *        gates pass and `>= 2` clean clusters exist;
 *      - Architect-triaged Work Packages (`runRemediationTriage` + `executeRemediationBatch`)
 *        for non-disjoint / cross-unit oracle failures (carrying forward any
 *        ownership-blocked handoffs directly into triage/WP prompts);
 *      - Incremental diff-scoped parity audits (`runStage4DiffAudit`) after high-risk
 *        or seam-spanning oracle promotions, preserving any remaining blocking findings
 *        as `handoffFindings` in `stage4_oracle_state` for Stage 5 Sweep 1.
 *   3. Record `safe/oracle` (`kind: 'stage'`). Never marks the run `'completed'`.
 *
 * Also exports parameterized `runFullVerification`, `runVerificationInLease`,
 * `hasColdCertificationOnTree`, `recordStageGates`, and `rollbackIntegrationToTree`
 * for Stage 5 reuse.
 *
 * @module pipeline/stage4
 */

import { createHash, randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { countConvergenceRounds } from '../observability/convergence-progress.js';
import type {
  CompilationUnitSpec,
  GateFinding,
  GateResult,
  RemediationBatch,
  RemediationFindingAttempt,
  Stage4OwnershipBlockedFinding,
  Stage4PendingSerialHandoff,
  UnitCertificate,
} from '../spec/contracts.js';
import { resolveSourceAssetRole } from '../spec/schema.js';
import { ensureDir } from '../util/fs.js';
import {
  GateRunner,
  buildDiagnosticPack,
  computeFindingId,
  normalizeDiagnosticMessage,
  validateSynthesizedOracle,
  type BoundGateStep,
} from '../verification/index.js';
import type { WorktreeLease } from '../workspace/index.js';
import {
  buildSourceContextSection,
  executeRemediationBatch,
  runRemediationTriage,
  snapshotWithManifestAwareLockfiles,
} from './remediation-batch.js';
import {
  evaluateStage4DiffAuditTrigger,
  formatDiffAuditFindingsSection,
  runStage4DiffAudit,
} from './stage4-diff-audit.js';
import {
  areDeterministicGatesPassing,
  buildStage4DeterministicGateSteps,
  buildStage4FailureManifestJson,
  extractGateRawStreams,
  extractStage4FailureItems,
  formatFullStage4Diagnostics,
  formatStage4FailureSummaryMarkdown,
  isPureTimeoutOracleFailure,
  mergeOwnershipBlockedFindings,
  normalizeStage4DiagnosticText,
  partitionStage4FailureClusters,
  runStage4ParallelWave,
} from './stage4-waves.js';
import {
  authoredDeltaFromDiffs,
  buildStage4WorkspaceUnitPrefix,
  materializeDeclaredAssets,
  runWithSpan,
  type PipelineContext,
  type Stage4Output,
} from './types.js';

export { normalizeStage4DiagnosticText } from './stage4-waves.js';

export function resolveConvergenceCacheKey(ctx: PipelineContext): string {
  return ctx.cacheKey ?? 'stage4-verify';
}

const MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS = 2;
const MAX_STAGE4_SAME_FAILURE_WITH_EDITS = 4;

export interface Stage4FailureSignature {
  readonly failedGateCount: number;
  readonly totalUniqueFindings: number;
  readonly signature: string;
}

export interface ReconcileStage4PendingHandoffResult {
  /** Blocked findings whose gate was evaluated and still reports them as failing. */
  readonly activeInCurrentRound: readonly Stage4OwnershipBlockedFinding[];
  /** Blocked findings whose gate was not evaluated in this round (retained durably). */
  readonly deferredUntilGateRuns: readonly Stage4OwnershipBlockedFinding[];
  /** Blocked findings empirically cleared by verification in this round. */
  readonly cleared: readonly Stage4OwnershipBlockedFinding[];
}

export interface FullVerifyOutcome {
  readonly passed: boolean;
  readonly results: readonly GateResult[];
  readonly operatorOraclePassed: boolean;
  readonly synthesizedOracleVerified: boolean;
}

/**
 * Reconcile a persisted Stage 4 ownership-blocked handoff against live
 * verification results so ONLY verification — never a worker's self-reported
 * resolution — clears pending cross-boundary repairs.
 */
export function reconcileStage4PendingHandoff(
  handoff: Stage4PendingSerialHandoff,
  roundResults: readonly GateResult[],
  units?: readonly CompilationUnitSpec[],
): ReconcileStage4PendingHandoffResult {
  const evaluatedGateNames = new Set(roundResults.map((r) => r.gateName));
  const failedGatesByName = new Map(
    roundResults.filter((r) => !r.passed).map((r) => [r.gateName, r]),
  );

  const activeFindingIdsByGate = new Map<string, Set<string>>();
  const activeSubjectsByGate = new Map<string, Set<string>>();
  const allActiveFindingIds = new Set<string>();
  const allActiveSubjects = new Set<string>();

  const addGateId = (gateName: string, id: string): void => {
    let set = activeFindingIdsByGate.get(gateName);
    if (!set) {
      set = new Set<string>();
      activeFindingIdsByGate.set(gateName, set);
    }
    set.add(id);
    allActiveFindingIds.add(id);
  };
  const addGateSubject = (gateName: string, subject: string): void => {
    let set = activeSubjectsByGate.get(gateName);
    if (!set) {
      set = new Set<string>();
      activeSubjectsByGate.set(gateName, set);
    }
    set.add(subject);
    allActiveSubjects.add(subject);
  };

  for (const gate of failedGatesByName.values()) {
    if (gate.findings.length === 0) {
      addGateId(gate.gateName, `${gate.gateName}:fallback`);
    }
    for (const f of gate.findings) {
      addGateId(gate.gateName, f.id);
      addGateId(
        gate.gateName,
        computeFindingId(
          gate.gateName,
          f.category,
          f.filePath,
          normalizeDiagnosticMessage(f.message),
        ),
      );
    }
  }

  for (const item of extractStage4FailureItems(roundResults, units)) {
    addGateSubject(item.gateName, item.subject);
    if (item.findingId) addGateId(item.gateName, item.findingId);
    if (item.diagnosticFindingId) addGateId(item.gateName, item.diagnosticFindingId);
  }

  const activeInCurrentRound: Stage4OwnershipBlockedFinding[] = [];
  const deferredUntilGateRuns: Stage4OwnershipBlockedFinding[] = [];
  const cleared: Stage4OwnershipBlockedFinding[] = [];

  for (const b of handoff.blockedFindings) {
    if (b.gateName && !evaluatedGateNames.has(b.gateName)) {
      deferredUntilGateRuns.push(b);
      continue;
    }
    if (b.gateName && !failedGatesByName.has(b.gateName)) {
      cleared.push(b);
      continue;
    }

    const failedGate = b.gateName ? failedGatesByName.get(b.gateName) : undefined;
    const gateIds = b.gateName ? activeFindingIdsByGate.get(b.gateName) : allActiveFindingIds;
    const gateSubjects = b.gateName ? activeSubjectsByGate.get(b.gateName) : allActiveSubjects;

    const idMatch = Boolean(
      gateIds?.has(b.findingId)
      || (b.rawFindingId !== undefined && gateIds?.has(b.rawFindingId)),
    );
    const subjectMatch =
      b.rawFindingId === undefined
      && b.subject !== undefined
      && Boolean(gateSubjects?.has(b.subject));
    const coarseGateMatch = Boolean(
      failedGate
      && failedGate.findings.length === 0
      && (gateSubjects?.size ?? 0) === 0,
    );

    if (idMatch || subjectMatch || coarseGateMatch) {
      activeInCurrentRound.push(b);
    } else {
      cleared.push(b);
    }
  }

  return { activeInCurrentRound, deferredUntilGateRuns, cleared };
}

function formatPendingOwnershipHandoffSection(
  sourceRound: number,
  blockedFindings: readonly Stage4OwnershipBlockedFinding[],
): string {
  const lines: string[] = [
    `A prior parallel convergence wave (round ${sourceRound}) deferred ${blockedFindings.length} ownership-blocked finding(s) that required edits outside their assigned cluster boundaries.`,
    'You now have **full-workspace write access** on the latest merged tree (preserving sibling workers\' promoted edits). Apply the cross-boundary fixes directly in the required paths below:',
  ];
  for (const b of blockedFindings) {
    const loc = b.subject ? ` (${b.subject})` : '';
    const note = b.note ? ` — ${b.note}` : '';
    lines.push(
      `- \`${b.findingId}\`${loc} [from cluster \`${b.clusterLabel}\`]: edit ${b.requiredPaths.map((p) => `\`${p}\``).join(', ')}${note}`,
    );
  }
  return lines.join('\n');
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

function isOracleGateName(gateName: string): boolean {
  return (
    gateName === 'oracle-verify'
    || gateName === 'oracle'
    || gateName.endsWith('-oracle')
    || gateName.endsWith('-synthesized-oracle')
  );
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
 * Execute ALL workspace verification gates (optional extra static policy steps,
 * build, strict lint, full tests, and oracle) inside an already-acquired worktree
 * lease, stamping `coldCertified: !warmCache` into every gate's `evidence`.
 */
export async function runVerificationInLease(
  ctx: PipelineContext,
  lease: WorktreeLease,
  treeOid: string,
  scopeLabel: string,
  options?: {
    readonly stage?: 4 | 5;
    readonly warmCache?: boolean;
    readonly extraSteps?: readonly BoundGateStep[];
    readonly recordInLedger?: boolean;
    readonly promoteCacheSeed?: boolean;
  },
): Promise<FullVerifyOutcome> {
  const stage = options?.stage ?? 4;
  const warmCache = options?.warmCache === true && ctx.languagePack.cacheSeed !== undefined;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const writableRoots = [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])];
  const gateEnv = warmCache && Object.keys(lease.env).length > 0 ? lease.env : undefined;

  const steps: BoundGateStep[] = [
    ...(options?.extraSteps ?? []),
    ...buildStage4DeterministicGateSteps(ctx, lease, treeOid, scopeLabel, gateEnv),
  ];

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

  const runner = new GateRunner({
    failFast: false,
    waivers: ctx.spec.policy.waivers,
  });
  const summary = await runner.runAll(treeOid, steps);
  const coldCertified = !warmCache;
  const stampedResults: GateResult[] = summary.results.map((r) => ({
    ...r,
    evidence: {
      ...(r.evidence ?? {}),
      coldCertified,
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
      operatorOraclePassed = stampedResults.some(
        (r) => r.passed && r.evidence?.['gateKind'] === 'oracle' && r.evidence?.['oracleSource'] !== 'synthesized',
      );
    } else if (hasSynthesizedOracle) {
      synthesizedOracleVerified = stampedResults.some(
        (r) => r.passed && r.evidence?.['gateKind'] === 'oracle' && r.evidence?.['oracleSource'] === 'synthesized',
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
 * Stamped with `coldCertified: !warmCache` for cross-stage reuse.
 */
export async function runFullVerification(
  ctx: PipelineContext,
  commitOid: string,
  treeOid: string,
  scopeLabel: string,
  options?: {
    readonly stage?: 4 | 5;
    readonly warmCache?: boolean;
    readonly parentSpanId?: string;
  },
): Promise<FullVerifyOutcome> {
  const stage = options?.stage ?? 4;
  const warmCache = options?.warmCache === true && ctx.languagePack.cacheSeed !== undefined;
  return runWithSpan(
    ctx,
    {
      stage,
      kind: stage === 4 ? 'stage4-verify' : 'stage5-verify',
      ...(options?.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
      label: `${warmCache ? 'Warm' : 'Cold'} full verification (${scopeLabel})`,
      meta: { scopeLabel, warmCache },
    },
    async () => {
      const cacheKey = resolveConvergenceCacheKey(ctx);
      const lease = await ctx.worktreePool.acquire(commitOid, {
        leaseId: `stage${stage}-${scopeLabel}-${warmCache ? 'warm' : 'cold'}-${randomUUID().slice(0, 8)}`,
        ...(warmCache
          ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey }
          : {}),
      });
      try {
        return await runVerificationInLease(ctx, lease, treeOid, scopeLabel, {
          stage,
          warmCache,
          recordInLedger: true,
          promoteCacheSeed: true,
        });
      } finally {
        await lease.release();
      }
    },
  );
}

/**
 * Return true iff `treeOid` already has passing cold-certified gate results
 * for every required workspace verification gate at `generation`.
 *
 * Strictly scoped to `generation` so rewinding `--from-safe-point oracle`
 * (which bumps `generation` to `G + 1`) forces fresh cold certification.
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

  const rows = ctx.ledger
    .listGateResults({ generation })
    .filter((row) => row.treeOid === treeOid && row.passed && row.evidence?.['coldCertified'] === true);

  if (requiredKinds.length === 0) {
    const oracleSp = ctx.ledger.getSafePoint('oracle');
    return (
      rows.length > 0
      || (oracleSp !== undefined && oracleSp.generation === generation && oracleSp.treeOid === treeOid)
    );
  }

  const satisfiedKinds = new Set<string>();
  for (const row of rows) {
    const kind = typeof row.evidence?.['gateKind'] === 'string' ? row.evidence['gateKind'] : undefined;
    if (kind) satisfiedKinds.add(kind);
    if (row.gateName.endsWith('-build')) satisfiedKinds.add('build');
    if (row.gateName.endsWith('-lint')) satisfiedKinds.add('lint');
    if (row.gateName.endsWith('-test')) satisfiedKinds.add('test');
    if (isOracleGateName(row.gateName)) satisfiedKinds.add('oracle');
  }

  return requiredKinds.every((k) => satisfiedKinds.has(k));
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
  },
): Promise<{ readonly commitOid: string; readonly treeOid: string } | undefined> {
  const stage = options?.stage ?? 5;
  const clearScopeState = options?.clearScopeState ?? true;
  try {
    if (clearScopeState) {
      if (stage === 4) {
        ctx.ledger.clearStage4PendingHandoff(ctx.getGeneration(), scopeLabel);
        ctx.ledger.clearStage4OracleState(ctx.getGeneration(), scopeLabel);
      } else {
        ctx.ledger.clearStage5RemediationState(ctx.getGeneration(), scopeLabel);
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
    ctx.logger.warn(
      `Stage ${stage} failed to roll back unverified ${scopeLabel} edits: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
    );
    return undefined;
  }
}

function collectOracleRemediationFindings(
  failedOracleGates: readonly GateResult[],
  units: readonly CompilationUnitSpec[] | undefined,
): GateFinding[] {
  const items = extractStage4FailureItems(failedOracleGates, units);
  const rawFindings = failedOracleGates.flatMap((g) => g.findings);
  if (items.length > rawFindings.length) {
    return items.map((item) => ({
      id: item.findingId ?? `oracle:${item.subject}`,
      severity: 'critical' as const,
      category: 'oracle-failure',
      ...(item.filePath ? { filePath: item.filePath } : {}),
      ...(item.repairPaths && item.repairPaths.length > 0
        ? { repairPaths: [...item.repairPaths] }
        : {}),
      message: `${item.subject}: ${item.reason}`,
    }));
  }
  if (rawFindings.length > 0) return [...rawFindings];
  return failedOracleGates.map((g) => ({
    id: `${g.gateName}:failed`,
    severity: 'critical' as const,
    category: 'oracle-failure',
    message: `Oracle gate ${g.gateName} failed`,
  }));
}

/**
 * Execute Stage 4: Functional & Oracle Convergence (`safe/oracle`).
 */
export async function runStage4(ctx: PipelineContext): Promise<Stage4Output> {
  return runWithSpan(
    ctx,
    { stage: 4, kind: 'stage', label: 'Stage 4: Functional & Oracle Convergence' },
    (stageSpanId) => runStage4Impl(ctx, stageSpanId),
  );
}

async function runStage4Impl(ctx: PipelineContext, stageSpanId: string): Promise<Stage4Output> {
  ctx.progress.setStage(4, 'Stage 4: Functional & Oracle Convergence');
  await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
  ctx.logger.info('Starting Stage 4: Functional & Oracle Convergence (safe/oracle)');

  const scopeLabel = 'oracle';
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxAttempts = ctx.spec.verification.maxConvergenceRounds;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const stage4DiagRoot = join(ctx.stateDir, 'stage4-diagnostics', randomUUID().slice(0, 8));

  let activeCommit = await ctx.gitRepo.getTipCommit();
  let activeTree = await ctx.gitRepo.getCommitTree(activeCommit);

  // 1. Materialize any missing declared `deliverable` assets with targetPath
  const targetAssets = ctx.spec.source.assets.filter(
    (a) => resolveSourceAssetRole(a) === 'deliverable' && Boolean(a.targetPath),
  );
  if (targetAssets.length > 0) {
    const existingEntries = await ctx.gitRepo.readTreeEntries(activeTree);
    const hasMissingAsset = targetAssets.some((a) => {
      const norm = a.targetPath!.replaceAll('\\', '/').replace(/^\.\//, '');
      return !existingEntries.has(norm);
    });
    if (hasMissingAsset) {
      const assetLease = await ctx.worktreePool.acquire(activeCommit, {
        leaseId: `stage4-assets-${randomUUID().slice(0, 8)}`,
      });
      try {
        const copied = await materializeDeclaredAssets(
          ctx.spec.source.path,
          targetAssets,
          assetLease.path,
          ctx.logger,
        );
        if (copied.length > 0) {
          const nextTree = await ctx.gitRepo.writeTreeFromDir(assetLease.path, ctx.excludeMatcher);
          if (nextTree !== activeTree) {
            const diffs = await ctx.gitRepo.diffTrees(activeTree, nextTree);
            const promoted = await ctx.gitRepo.promote(ctx.ledger, {
              generation,
              planHash: runPlanHash,
              kind: 'stage',
              expectedParentCommit: activeCommit,
              resultTreeOid: nextTree,
              authoredDelta: authoredDeltaFromDiffs(diffs),
              subject: 'aamf: materialize declared source assets',
            });
            activeCommit = promoted.commitOid;
            activeTree = promoted.treeOid;
            ctx.logger.info(
              `Stage 4 materialized ${copied.length} missing declared source asset(s): ${copied.join(', ')}`,
            );
          }
        }
      } finally {
        await assetLease.release();
      }
    }
  }

  // 2. Count prior Stage 4 rounds for resume continuity
  const priorGateRounds = countConvergenceRounds(
    ctx.ledger.listGateResults({ generation, scopeId: scopeLabel }),
    scopeLabel,
  );
  const priorStage4Spans = ctx.ledger
    .listSpans({ generation, stage: 4 })
    .filter((span) => span.spanId !== stageSpanId);
  let maxPriorRoundSpan = 0;
  let maxPriorActionSpan = 0;
  for (const span of priorStage4Spans) {
    if (span.kind === 'stage4-round') {
      const rawRound = span.meta?.['round'] ?? span.meta?.['attempt'];
      if (typeof rawRound === 'number' && Number.isFinite(rawRound) && rawRound > maxPriorRoundSpan) {
        maxPriorRoundSpan = Math.floor(rawRound);
      }
    } else if (
      span.kind === 'stage4-resolver'
      || span.kind === 'stage4-wave'
      || span.kind === 'stage4-triage'
    ) {
      const rawAttempt = span.meta?.['round'] ?? span.meta?.['attempt'];
      if (typeof rawAttempt === 'number' && Number.isFinite(rawAttempt) && rawAttempt > maxPriorActionSpan) {
        maxPriorActionSpan = Math.floor(rawAttempt);
      }
    }
  }
  const priorRounds = Math.max(priorGateRounds, maxPriorRoundSpan, maxPriorActionSpan);
  if (priorRounds > 0) {
    ctx.logger.info(
      `Stage 4 resuming after ${priorRounds} prior round(s); per-invocation budget is ${maxAttempts} round(s)`,
    );
  }

  // 3. Hydrate durable Stage4OracleState + pendingSerialHandoff
  const findingHistory: Record<string, RemediationFindingAttempt[]> = {};
  let activeBatch: RemediationBatch | undefined;
  let pendingDiffAuditFindings: GateFinding[] = [];
  let pendingSerialHandoff: Stage4PendingSerialHandoff | undefined =
    ctx.ledger.loadStage4PendingHandoff(generation, scopeLabel);
  if (pendingSerialHandoff) {
    ctx.logger.info(
      `Stage 4 (${scopeLabel}): restored ${pendingSerialHandoff.blockedFindings.length} pending ownership-blocked finding(s) from round ${pendingSerialHandoff.sourceRound}`,
    );
  }

  const savedOracleState = ctx.ledger.loadStage4OracleState(generation, scopeLabel);
  if (savedOracleState) {
    for (const [fid, attempts] of Object.entries(savedOracleState.findingHistory)) {
      findingHistory[fid] = [...attempts];
    }
    activeBatch = savedOracleState.activeBatch;
    pendingDiffAuditFindings = [...(savedOracleState.pendingDiffAuditFindings ?? [])];
    ctx.logger.info(
      `Stage 4 (${scopeLabel}): hydrated oracle state (${Object.keys(findingHistory).length} tracked finding(s)${activeBatch ? `, active batch ${activeBatch.batchId}` : ''}${pendingDiffAuditFindings.length > 0 ? `, ${pendingDiffAuditFindings.length} pending diff-audit finding(s)` : ''})`,
    );
  }

  const persistOracleState = (batchOverride?: RemediationBatch): void => {
    const batchToSave = batchOverride ?? activeBatch;
    ctx.ledger.saveStage4OracleState(generation, {
      scopeLabel,
      findingHistory,
      ...(batchToSave ? { activeBatch: batchToSave } : {}),
      ...(pendingDiffAuditFindings.length > 0 ? { pendingDiffAuditFindings } : {}),
    });
  };

  const runPostOraclePromotionDiffAudit = async (
    preRoundTree: string,
    round: number,
    roundSpanId: string | undefined,
  ): Promise<void> => {
    pendingDiffAuditFindings = [];
    if (activeTree === preRoundTree) {
      persistOracleState();
      return;
    }
    const diffs = await ctx.gitRepo.diffTrees(preRoundTree, activeTree);
    const patch = await ctx.gitRepo.diffTreesPatch(preRoundTree, activeTree).catch(() => '');
    const trigger = evaluateStage4DiffAuditTrigger(
      diffs,
      patch,
      ctx.frozenPlan?.units,
      ctx.languagePack,
    );
    if (trigger.shouldAudit) {
      const diffAudit = await runStage4DiffAudit({
        ctx,
        commitOid: activeCommit,
        treeOid: activeTree,
        scopeLabel,
        round,
        changedProductionFiles: trigger.changedProductionFiles,
        triggerReasons: trigger.reasons,
        patch,
        ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
      });
      if (diffAudit.gateResult) {
        recordStageGates(ctx, 4, generation, scopeLabel, [diffAudit.gateResult]);
      }
      if (diffAudit.blockingFindings.length > 0) {
        pendingDiffAuditFindings = [...diffAudit.blockingFindings];
      }
    }
    persistOracleState();
  };

  let verifyOutcome: FullVerifyOutcome | undefined;
  let lastVerifiedTree: string | undefined;
  let lastColdCertifiedTree: string | undefined;
  let previousFailureSig: Stage4FailureSignature | undefined;
  let consecutiveZeroEditRounds = 0;
  let consecutiveSameFailureWithEdits = 0;
  let previousStallReminder: string | undefined;
  let forceSerialNextRound = false;

  try {
    // 4. Mid-batch resume: drain pending WPs matching activeCommit && activeTree
    if (activeBatch && activeBatch.packages.some((p) => p.status === 'pending')) {
      activeCommit = await ctx.gitRepo.getTipCommit();
      activeTree = await ctx.gitRepo.getCommitTree(activeCommit);
      if (
        activeBatch.lastPromotedCommit === activeCommit
        && activeBatch.lastPromotedTree === activeTree
      ) {
        const pendingCount = activeBatch.packages.filter((p) => p.status === 'pending').length;
        ctx.logger.info(
          `Stage 4 (${scopeLabel}): resuming active oracle remediation batch ${activeBatch.batchId} (${pendingCount} pending Work Package(s) on tree ${activeTree.slice(0, 12)})`,
        );
        const resumedFindingsById = new Map<string, GateFinding>(
          (activeBatch.findings ?? []).map((f) => [f.id, f]),
        );
        const resumed = await executeRemediationBatch({
          ctx,
          stage: 4,
          kind: 'oracle',
          scopeLabel,
          globalRound: activeBatch.sourceRound,
          batch: activeBatch,
          blockingFindingsById: resumedFindingsById,
          findingHistory,
          cacheKey,
          allowDisputes: false,
          onPersist: (updatedBatch) => persistOracleState(updatedBatch),
          ...(pendingDiffAuditFindings.length > 0 ? { pendingDiffAuditFindings } : {}),
          parentSpanId: stageSpanId,
        });
        activeCommit = resumed.commitOid;
        activeTree = resumed.treeOid;
        activeBatch = undefined;
        if (resumed.batch.packages.some((p) => p.status === 'promoted')) {
          await runPostOraclePromotionDiffAudit(
            resumed.batch.preBatchTree,
            resumed.batch.sourceRound,
            stageSpanId,
          );
        } else {
          persistOracleState();
        }
      } else {
        ctx.logger.warn(
          `Stage 4 (${scopeLabel}): discarding stale active oracle batch ${activeBatch.batchId} (expected ${activeBatch.lastPromotedCommit.slice(0, 12)}/${activeBatch.lastPromotedTree.slice(0, 12)}, current tip is ${activeCommit.slice(0, 12)}/${activeTree.slice(0, 12)})`,
        );
        activeBatch = undefined;
        persistOracleState();
      }
    }

    // 5. Main Stage 4 convergence loop
    for (let sessionAttempt = 1; sessionAttempt <= maxAttempts; sessionAttempt++) {
      const globalRound = priorRounds + sessionAttempt;
      const roundLabel =
        priorRounds > 0
          ? `round ${globalRound} (session ${sessionAttempt}/${maxAttempts})`
          : `round ${globalRound}/${maxAttempts}`;

      const roundStatus = await runWithSpan(
        ctx,
        {
          stage: 4,
          kind: 'stage4-round',
          parentSpanId: stageSpanId,
          label: `Stage 4 ${roundLabel}`,
          meta: { round: globalRound, attempt: globalRound, sessionAttempt, maxAttempts },
        },
        async (roundSpanId): Promise<'passed' | 'continue'> => {
          activeCommit = await ctx.gitRepo.getTipCommit();
          activeTree = await ctx.gitRepo.getCommitTree(activeCommit);

          let evaluatedThisRound = false;

          if (!verifyOutcome || lastVerifiedTree !== activeTree) {
            evaluatedThisRound = true;
            const useWarmVerify = sessionAttempt > 1 && hasCacheSeed;
            verifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
              stage: 4,
              warmCache: useWarmVerify,
              parentSpanId: roundSpanId,
            });
            lastVerifiedTree = activeTree;
            if (!useWarmVerify && verifyOutcome.passed) {
              lastColdCertifiedTree = activeTree;
            }
            await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

            if (ctx.signal?.aborted) {
              throw new Error(`Stage 4 verification (${scopeLabel}) cancelled (${roundLabel})`);
            }
          }

          if (verifyOutcome.passed) {
            if (hasCacheSeed && lastColdCertifiedTree !== activeTree) {
              evaluatedThisRound = true;
              ctx.logger.info(
                `Stage 4 ${roundLabel} warm verification (${scopeLabel}) passed; running mandatory cold-cache certification`,
              );
              verifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
                stage: 4,
                warmCache: false,
                parentSpanId: roundSpanId,
              });
              await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

              if (ctx.signal?.aborted) {
                throw new Error(
                  `Stage 4 cold-cache verification (${scopeLabel}) cancelled (${roundLabel})`,
                );
              }

              if (verifyOutcome.passed) {
                lastColdCertifiedTree = activeTree;
                return 'passed';
              }
              ctx.logger.warn(
                `Stage 4 cold-cache certification (${scopeLabel}) failed after warm pass (${roundLabel}); continuing convergence loop`,
              );
            } else {
              return 'passed';
            }
          }

          const roundResults = verifyOutcome.results;

          if (evaluatedThisRound) {
            const currentSig = computeStage4FailureSignature(roundResults);
            if (previousFailureSig) {
              if (currentSig.signature === previousFailureSig.signature) {
                consecutiveSameFailureWithEdits += 1;
                ctx.logger.warn(
                  `Stage 4 ${roundLabel} (${scopeLabel}) produced identical failure signature after edits (${currentSig.signature}; ${currentSig.failedGateCount} failed gate(s), ${currentSig.totalUniqueFindings} finding(s)) — unchanged-failure ${consecutiveSameFailureWithEdits}/${MAX_STAGE4_SAME_FAILURE_WITH_EDITS}`,
                );
                if (consecutiveSameFailureWithEdits >= MAX_STAGE4_SAME_FAILURE_WITH_EDITS) {
                  const stallPack = buildDiagnosticPack(roundResults);
                  throw new Error(
                    `Stage 4 convergence stalled after ${consecutiveSameFailureWithEdits} consecutive edit round(s) with identical failure signature (${roundLabel}): ${stallPack.summary}`,
                  );
                }
              } else {
                ctx.logger.info(
                  `Stage 4 ${roundLabel} (${scopeLabel}) progressed: ${previousFailureSig.failedGateCount} -> ${currentSig.failedGateCount} failed gate(s), ${previousFailureSig.totalUniqueFindings} -> ${currentSig.totalUniqueFindings} finding(s)`,
                );
                consecutiveSameFailureWithEdits = 0;
              }
            }
            previousFailureSig = currentSig;
          }

          const pack = buildDiagnosticPack(roundResults);
          if (sessionAttempt >= maxAttempts) {
            throw new Error(
              priorRounds > 0
                ? `Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s) (${roundLabel}): ${pack.summary}`
                : `Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s): ${pack.summary}`,
            );
          }

          // Prepare read-only diagnostics outside the worktree
          const preRoundTree = activeTree;
          const roundDiagDir = join(stage4DiagRoot, `round-${globalRound}`);
          await ensureDir(roundDiagDir);
          const diagLogPath = join(roundDiagDir, 'verification-output.log');
          const failureSummaryPath = join(roundDiagDir, 'failure-summary.md');
          const failureManifestPath = join(roundDiagDir, 'failure-clusters.json');

          const effectiveWaveWidth = Math.min(
            ctx.spec.verification.stage4ParallelWidth,
            ctx.spec.agents.concurrency,
          );
          const deterministicGatesPassed = areDeterministicGatesPassing(roundResults);
          const failedOracleGates = roundResults.filter(
            (r) =>
              !r.passed
              && (r.evidence?.['gateKind'] === 'oracle'
                || (r.evidence?.['gateKind'] === undefined && isOracleGateName(r.gateName))),
          );
          const hasOracleFailure = failedOracleGates.length > 0;
          const failurePartition = partitionStage4FailureClusters({
            results: roundResults,
            maxClusters: effectiveWaveWidth,
            units: ctx.frozenPlan?.units,
          });
          const diffAuditFindingsSection = formatDiffAuditFindingsSection(pendingDiffAuditFindings);

          await Promise.all([
            writeFile(diagLogPath, formatFullStage4Diagnostics(roundResults), 'utf-8'),
            writeFile(
              failureSummaryPath,
              formatStage4FailureSummaryMarkdown(failurePartition, roundResults),
              'utf-8',
            ),
            writeFile(
              failureManifestPath,
              `${JSON.stringify(buildStage4FailureManifestJson(failurePartition, roundResults), null, 2)}\n`,
              'utf-8',
            ),
          ]);

          let activeBlockedFindings: readonly Stage4OwnershipBlockedFinding[] = [];
          let pendingHandoffSourceRound: number | undefined;
          if (pendingSerialHandoff) {
            const reconciled = reconcileStage4PendingHandoff(
              pendingSerialHandoff,
              roundResults,
              ctx.frozenPlan?.units,
            );
            activeBlockedFindings = reconciled.activeInCurrentRound;
            pendingHandoffSourceRound = pendingSerialHandoff.sourceRound;
            const remaining = [
              ...reconciled.activeInCurrentRound,
              ...reconciled.deferredUntilGateRuns,
            ];
            if (remaining.length === 0) {
              ctx.logger.info(
                `Stage 4 ${roundLabel} (${scopeLabel}): verification cleared all ${reconciled.cleared.length} pending ownership-blocked finding(s); clearing serial handoff`,
              );
              ctx.ledger.clearStage4PendingHandoff(generation, scopeLabel);
              pendingSerialHandoff = undefined;
            } else if (reconciled.cleared.length > 0) {
              ctx.logger.info(
                `Stage 4 ${roundLabel} (${scopeLabel}): verification cleared ${reconciled.cleared.length} pending ownership-blocked finding(s); ${remaining.length} remain pending`,
              );
              pendingSerialHandoff = ctx.ledger.saveStage4PendingHandoff(generation, {
                scopeLabel,
                sourceRound: pendingSerialHandoff.sourceRound,
                baseTreeOid: activeTree,
                blockedFindings: remaining,
              });
            }
          }

          const hasActiveOwnershipHandoff = activeBlockedFindings.length > 0;
          const ownershipHandoffSection = hasActiveOwnershipHandoff
            ? formatPendingOwnershipHandoffSection(
                pendingHandoffSourceRound ?? globalRound,
                activeBlockedFindings,
              )
            : undefined;

          // Branch A: Deterministic gates (build/lint/test) failed -> direct full-workspace serial resolver
          if (!deterministicGatesPassed) {
            forceSerialNextRound = false;
            ctx.logger.warn(
              `Stage 4 deterministic gates (${scopeLabel}) failed (${roundLabel}); invoking full-workspace serial resolver`,
            );
            const fullPack =
              pack.truncatedFindings > 0
                ? buildDiagnosticPack(roundResults, { maxFindings: Number.MAX_SAFE_INTEGER })
                : pack;

            await runWithSpan(
              ctx,
              {
                stage: 4,
                kind: 'stage4-resolver',
                parentSpanId: roundSpanId,
                label: `Stage 4 resolver round ${globalRound}`,
                meta: {
                  round: globalRound,
                  attempt: globalRound,
                  sessionAttempt,
                  maxAttempts,
                  scopeLabel,
                  ...(hasActiveOwnershipHandoff
                    ? { ownershipHandoffCount: activeBlockedFindings.length }
                    : {}),
                },
              },
              async () => {
                const extraSections: Record<string, string> = {
                  'Stage 4 Full-Workspace Repair Contract': [
                    'You have write access to **ALL compilation units and packages** in this Stage 4 workspace.',
                    '**There is NO `ApiEvolutionCoordinator` in Stage 4 — DO NOT emit `apiChangeRequest`!** Edit upstream and downstream units directly.',
                    'Compare failing target behavior directly against the mapped upstream source files and preserve behavioral parity — never introduce stubs, test-specific special cases, or weaken clean cross-unit invariants.',
                    'For multi-subsystem repairs, land clean compiling incremental progress and note remaining work in `summary` for the next round.',
                    'Prefer fast targeted repro commands (single test / filtered case) while iterating before running the full test suite.',
                  ].join('\n'),
                  'Full Untruncated Verification Log & Failure Map': [
                    `- Grouped failure summary: \`${failureSummaryPath}\` (structured JSON: \`${failureManifestPath}\`). Start here to see all distinct failing families.`,
                    `- Read-only full verification/oracle output: \`${diagLogPath}\`. Inspect it directly if the summary below is truncated.`,
                  ].join('\n'),
                };

                if (diffAuditFindingsSection) {
                  extraSections['Incremental Diff-Scoped Parity Audit Findings'] =
                    diffAuditFindingsSection;
                }
                if (ownershipHandoffSection) {
                  extraSections['Ownership-Blocked Findings From Prior Parallel Wave'] =
                    ownershipHandoffSection;
                }
                if (previousStallReminder) {
                  extraSections['Previous Round Stall Reminder'] = previousStallReminder;
                  previousStallReminder = undefined;
                }

                let serialFindings = pack.findings;
                if (hasActiveOwnershipHandoff) {
                  const activeBlockedIdSet = new Set<string>();
                  for (const b of activeBlockedFindings) {
                    activeBlockedIdSet.add(b.findingId);
                    if (b.rawFindingId) activeBlockedIdSet.add(b.rawFindingId);
                  }
                  const prioritized = fullPack.findings.filter(
                    (f) =>
                      activeBlockedIdSet.has(f.id)
                      || (f.rawId !== undefined && activeBlockedIdSet.has(f.rawId)),
                  );
                  const prioritizedIds = new Set(prioritized.map((f) => f.id));
                  const remainder = pack.findings.filter((f) => !prioritizedIds.has(f.id));
                  serialFindings = [...prioritized, ...remainder].slice(
                    0,
                    Math.max(pack.findings.length, prioritized.length),
                  );
                }

                const touchedUnits = new Set<string>(
                  failurePartition.families.flatMap((f) => f.targetUnits),
                );
                const serialSourceContext = buildSourceContextSection(ctx, {
                  targetUnitIds: [...touchedUnits],
                  findings: [...serialFindings, ...pendingDiffAuditFindings],
                  extraPaths: activeBlockedFindings.flatMap((b) => b.requiredPaths),
                });
                if (serialSourceContext) {
                  extraSections['Upstream Source Context'] = serialSourceContext;
                }

                const repairLease = await ctx.worktreePool.acquire(activeCommit, {
                  leaseId: `stage4-resolver-${scopeLabel}-a${globalRound}-${randomUUID().slice(0, 6)}`,
                  ...(hasCacheSeed
                    ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey }
                    : {}),
                });

                try {
                  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
                  const prompt = await ctx.promptAssembler.assemble({
                    role: 'resolver',
                    ...(workspaceUnit ? { unit: workspaceUnit } : {}),
                    taskContext: { extraSections },
                    diagnosticPack: {
                      attempt: globalRound,
                      reason: `Stage 4 deterministic verification (${scopeLabel}) failed (${roundLabel})`,
                      commandOutput: pack.commandOutput ?? pack.summary,
                      findings: serialFindings.map((f) => ({
                        id: f.id,
                        severity: f.severity,
                        category: f.category,
                        message: f.message,
                        ...(f.filePath ? { filePath: f.filePath } : {}),
                        ...(f.line !== undefined ? { line: f.line } : {}),
                        ...(f.repairPaths && f.repairPaths.length > 0
                          ? { repairPaths: [...f.repairPaths] }
                          : {}),
                        ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
                      })),
                    },
                  });
                  ctx.progress.notify();
                  const resolved = await ctx.launcher.launch({
                    role: 'resolver',
                    stage: 'stage4',
                    generation,
                    prompt,
                    cwd: repairLease.path,
                    writableDirs: [
                      repairLease.path,
                      ...(repairLease.cacheDir ? [repairLease.cacheDir] : []),
                    ],
                    readOnlyDirs: [ctx.spec.source.path, roundDiagDir],
                    attempt: globalRound,
                    mcpServers: ctx.getMcpServers(),
                    signal: ctx.signal,
                    extraEnv: repairLease.env,
                  });
                  if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
                    throw new Error(`Stage 4 resolver cancelled on attempt ${globalRound}: ${resolved.error}`);
                  }
                  const canPreservePartial =
                    !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
                  if (!resolved.ok && !canPreservePartial) {
                    throw new Error(`Stage 4 resolver failed on attempt ${globalRound}: ${resolved.error}`);
                  }

                  const resolverOut = resolved.ok ? resolved.output : resolved.output!;
                  const emittedApiReq = Boolean(resolverOut.apiChangeRequest);
                  const snap = await snapshotWithManifestAwareLockfiles(
                    ctx,
                    activeTree,
                    repairLease.path,
                  );
                  if (snap.treeOid !== activeTree) {
                    consecutiveZeroEditRounds = 0;
                    const diffs = await ctx.gitRepo.diffTrees(activeTree, snap.treeOid);
                    const promoted = await ctx.gitRepo.promote(ctx.ledger, {
                      generation,
                      planHash: runPlanHash,
                      kind: 'repair',
                      expectedParentCommit: activeCommit,
                      resultTreeOid: snap.treeOid,
                      authoredDelta: authoredDeltaFromDiffs(diffs),
                      subject: `aamf: stage4 repair attempt ${globalRound}`,
                    });
                    activeCommit = promoted.commitOid;
                    activeTree = promoted.treeOid;
                    if (hasOracleFailure) {
                      await runPostOraclePromotionDiffAudit(preRoundTree, globalRound, roundSpanId);
                    } else if (pendingDiffAuditFindings.length > 0) {
                      pendingDiffAuditFindings = [];
                      persistOracleState();
                    }
                    if (emittedApiReq) {
                      ctx.logger.warn(
                        `Stage 4 resolver ${roundLabel} emitted apiChangeRequest (unsupported in Stage 4); ignoring request and promoting ${diffs.length} workspace file edit(s)`,
                      );
                      previousStallReminder =
                        'Your previous round emitted `apiChangeRequest`, which is ignored in Stage 4. Edit upstream and downstream units directly in this worktree.';
                    } else if (!resolved.ok) {
                      ctx.logger.info(
                        `Stage 4 resolver ${roundLabel} reported partial progress (status=${resolverOut.status}); promoted ${diffs.length} workspace file edit(s) for next convergence round`,
                      );
                    }
                  } else {
                    consecutiveZeroEditRounds += 1;
                    ctx.logger.warn(
                      emittedApiReq
                        ? `Stage 4 resolver ${roundLabel} emitted apiChangeRequest (unsupported in Stage 4) with zero file edits — stall ${consecutiveZeroEditRounds}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`
                        : `Stage 4 resolver ${roundLabel} produced zero file edits — stall ${consecutiveZeroEditRounds}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`,
                    );
                    previousStallReminder = emittedApiReq
                      ? 'Your previous round emitted `apiChangeRequest` with zero file edits. There is NO ApiEvolutionCoordinator in Stage 4 — edit all required units directly in this worktree.'
                      : 'Your previous round produced zero file edits. Apply concrete compiling fixes directly across the workspace.';
                    if (consecutiveZeroEditRounds >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
                      throw new Error(
                        `Stage 4 convergence stalled after ${consecutiveZeroEditRounds} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
                      );
                    }
                  }
                } finally {
                  await repairLease.release();
                  await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
                }
              },
            );
            return 'continue';
          }

          // Branch B: Deterministic gates passed, oracle failed -> parallel wave when cleanly disjoint
          const canRunParallelWave =
            !forceSerialNextRound
            && !hasActiveOwnershipHandoff
            && effectiveWaveWidth >= 2
            && failurePartition.clusters.length >= 2;

          if (canRunParallelWave) {
            const wavePack =
              pack.truncatedFindings > 0
                ? buildDiagnosticPack(roundResults, {
                    maxFindings: Math.max(pack.findings.length, pack.deduplicatedCount),
                  })
                : pack;

            await runWithSpan(
              ctx,
              {
                stage: 4,
                kind: 'stage4-wave',
                parentSpanId: roundSpanId,
                label: `Stage 4 parallel wave round ${globalRound} (${failurePartition.clusters.length} clusters)`,
                meta: {
                  round: globalRound,
                  attempt: globalRound,
                  sessionAttempt,
                  maxAttempts,
                  scopeLabel,
                  clusterCount: failurePartition.clusters.length,
                  verifiedTree: activeTree,
                  clusters: failurePartition.clusters.map((c) => ({
                    clusterId: c.clusterId,
                    clusterIndex: c.clusterIndex,
                    label: c.label,
                    families: c.families,
                    itemCount: c.items.length,
                    targetUnits: c.targetUnits,
                  })),
                },
              },
              async (waveSpanId) => {
                const waveRes = await runStage4ParallelWave({
                  ctx,
                  attempt: globalRound,
                  sessionAttempt,
                  maxAttempts,
                  roundLabel,
                  verifiedCommit: activeCommit,
                  verifiedTree: activeTree,
                  clusters: failurePartition.clusters,
                  pack: wavePack,
                  allFindings: wavePack.findings,
                  roundDiagDir,
                  diagLogPath,
                  failureSummaryPath,
                  failureManifestPath,
                  stage4CacheKey: cacheKey,
                  ...(diffAuditFindingsSection ? { diffAuditFindingsSection } : {}),
                  ...(waveSpanId ? { parentSpanId: waveSpanId } : {}),
                });
                await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

                if (waveRes.promotedCount > 0) {
                  activeCommit = waveRes.mergedCommit;
                  activeTree = waveRes.mergedTree;
                  consecutiveZeroEditRounds = 0;
                  forceSerialNextRound = false;
                  await runPostOraclePromotionDiffAudit(preRoundTree, globalRound, roundSpanId);
                }

                if (waveRes.ownershipBlockedFindings.length > 0) {
                  const mergedBlocked = mergeOwnershipBlockedFindings([
                    pendingSerialHandoff?.blockedFindings,
                    waveRes.ownershipBlockedFindings,
                  ]);
                  pendingSerialHandoff = ctx.ledger.saveStage4PendingHandoff(generation, {
                    scopeLabel,
                    sourceRound: globalRound,
                    baseTreeOid: activeTree,
                    blockedFindings: mergedBlocked,
                  });
                  ctx.logger.info(
                    `Stage 4 ${roundLabel} (${scopeLabel}): ${waveRes.ownershipBlockedFindings.length} finding(s) reported ownership-blocked across cluster boundaries; queued durable full-workspace follow-up on tree ${activeTree.slice(0, 12)}`,
                  );
                }

                if (waveRes.promotedCount === 0) {
                  consecutiveZeroEditRounds += 1;
                  forceSerialNextRound = true;
                  previousStallReminder =
                    waveRes.ownershipBlockedFindings.length > 0
                      ? 'The previous parallel convergence wave produced zero promotions because cluster workers reported ownership-blocked findings requiring edits outside their assigned paths. Apply the cross-boundary fixes serially with full-workspace access.'
                      : 'The previous parallel convergence wave promoted zero candidates (workers made no edits, conflicted on 3-way merge, or regressed build/lint/test). Apply concrete compiling fixes serially in this worktree.';
                  if (consecutiveZeroEditRounds >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
                    throw new Error(
                      `Stage 4 convergence stalled after ${consecutiveZeroEditRounds} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
                    );
                  }
                }
              },
            );
            return 'continue';
          }

          // Branch C: Deterministic gates passed, oracle failed (non-disjoint or ownership handoff)
          // -> unified runRemediationTriage + executeRemediationBatch (with $0 bypass for <=2 findings, <=1 unit, 0 history).
          forceSerialNextRound = false;
          const oracleFindings = collectOracleRemediationFindings(
            failedOracleGates.length > 0 ? failedOracleGates : roundResults.filter((r) => !r.passed),
            ctx.frozenPlan?.units,
          );
          const oracleFindingsById = new Map<string, GateFinding>(
            oracleFindings.map((f) => [f.id, f]),
          );

          const triageRes = await runRemediationTriage({
            ctx,
            stage: 4,
            kind: 'oracle',
            commitOid: activeCommit,
            treeOid: activeTree,
            scopeLabel,
            globalRound,
            blockingFindings: oracleFindings,
            findingHistory,
            allowDisputes: false,
            oracleDiagnosticSummary: pack.commandOutput ?? pack.summary,
            roundDiagDir,
            diagLogPath,
            failureSummaryPath,
            failureManifestPath,
            ...(pendingDiffAuditFindings.length > 0 ? { pendingDiffAuditFindings } : {}),
            ...(ownershipHandoffSection
              ? { pendingOwnershipHandoffSection: ownershipHandoffSection }
              : {}),
            parentSpanId: roundSpanId,
          });

          activeBatch = triageRes.batch;
          persistOracleState();

          const batchRes = await executeRemediationBatch({
            ctx,
            stage: 4,
            kind: 'oracle',
            scopeLabel,
            globalRound,
            roundLabel,
            batch: activeBatch,
            blockingFindingsById: oracleFindingsById,
            findingHistory,
            cacheKey,
            allowDisputes: false,
            onPersist: (updatedBatch) => persistOracleState(updatedBatch),
            ...(pendingDiffAuditFindings.length > 0 ? { pendingDiffAuditFindings } : {}),
            ...(ownershipHandoffSection
              ? { pendingOwnershipHandoffSection: ownershipHandoffSection }
              : {}),
            roundDiagDir,
            diagLogPath,
            failureSummaryPath,
            failureManifestPath,
            oracleCommandOutput: pack.commandOutput ?? pack.summary,
            parentSpanId: roundSpanId,
          });

          activeCommit = batchRes.commitOid;
          activeTree = batchRes.treeOid;
          activeBatch = undefined;

          if (batchRes.promotedCount > 0) {
            consecutiveZeroEditRounds = 0;
            await runPostOraclePromotionDiffAudit(preRoundTree, globalRound, roundSpanId);
          } else {
            consecutiveZeroEditRounds += 1;
            persistOracleState();
            ctx.logger.warn(
              `Stage 4 oracle remediation batch ${batchRes.batch.batchId} (${roundLabel}) promoted 0 Work Packages — stall ${consecutiveZeroEditRounds}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`,
            );
            if (consecutiveZeroEditRounds >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
              throw new Error(
                `Stage 4 convergence stalled after ${consecutiveZeroEditRounds} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
              );
            }
          }

          return 'continue';
        },
      );

      if (roundStatus === 'passed') {
        break;
      }
    }
  } finally {
    await rm(stage4DiagRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  if (!verifyOutcome || !verifyOutcome.passed) {
    throw new Error(`Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s)`);
  }

  // 6. Clean up Stage 4 transient state while preserving any non-empty diff-audit
  //    findings as `handoffFindings` for Stage 5 Sweep 1 (surviving `--until oracle` + resume).
  if (pendingSerialHandoff) {
    ctx.ledger.clearStage4PendingHandoff(generation, scopeLabel);
    pendingSerialHandoff = undefined;
  }
  if (pendingDiffAuditFindings.length > 0) {
    ctx.ledger.saveStage4OracleState(generation, {
      scopeLabel,
      findingHistory: {},
      handoffFindings: [...pendingDiffAuditFindings],
    });
  } else {
    ctx.ledger.clearStage4OracleState(generation, scopeLabel);
  }

  const unitCerts: UnitCertificate[] = ctx.ledger
    .listUnits()
    .map((u) => u.cert)
    .filter((c): c is UnitCertificate => c !== undefined);

  const oracleSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
    generation,
    name: 'oracle',
    kind: 'stage',
    commitOid: activeCommit,
    treeOid: activeTree,
    unitCerts,
  });
  ctx.progress.onSafePointRecorded(oracleSp.name, oracleSp.kind);
  await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

  const output: Stage4Output = {
    oracleCommit: activeCommit,
    oracleTree: activeTree,
    operatorOraclePassed: verifyOutcome.operatorOraclePassed,
    synthesizedOracleVerified: verifyOutcome.synthesizedOracleVerified,
  };
  ctx.stage4 = output;
  return output;
}
