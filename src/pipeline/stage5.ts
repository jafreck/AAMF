/**
 * Stage 5: Cross-Unit Parity Audit, Certification & Finalization
 * (`safe/verified` → `safe/final`).
 *
 * Hydrates durably from SQLite (`safe_points`, `gate_results`, and Cadre
 * `flow_snapshots`) + Git `integration` tip — never reads `ctx.stage4`.
 *
 * Decomposed into real checkpointed Cadre flows with explicit serializable
 * `Stage5FlowState` stored in Cadre checkpoint metadata:
 *   - `aamf-migration/stage5/<scope>` (`verified` / `final`):
 *       1. `stage5-resume-active-batch`
 *       2. `stage5-discovery-loop-<scope>` (outer bounded discovery, max 2
 *          passes in `verified`, 1 in `final`):
 *          - `stage5-discover` (sharded discovery via Cadre `map`)
 *          - `stage5-burndown-loop-<scope>` (inner fast burn-down):
 *              - `stage5-remediate` (`$0` connected-component partitioning +
 *                parallel CoW worktrees + verify-before-promote)
 *              - `stage5-confirm` (live read-only diff-anchored confirmation
 *                with per-ID `verdicts` & net burn-down stall tracking)
 *       3. `stage5-cold-certify` (synthesizes ONE passing aggregated audit
 *          `GateResult` + atomic cold verification with bounded in-lease repair)
 *   - `aamf-migration/stage5`:
 *       1. `stage5-verified-certification` (`safe/verified`)
 *       2. `stage5-finalization` (`e2e-tester` → `doc-writer` → optional
 *          `refactorer` → `final` audit, guarded by Cadre `catchError` rollback
 *          to `safe/verified`)
 *       3. `stage5-write-reports` (`safe/final` + `ReportGenerator`)
 *
 * @module pipeline/stage5
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  FlowExecutionError,
  FlowRunner,
  catchError,
  defineFlow,
  loop,
  step,
  type FlowExecutionContext,
} from '@cadre-dev/framework/flow';
import { ReportGenerator } from '../observability/report.js';
import {
  Stage5FlowStateSchema,
  type GateFinding,
  type GateResult,
  type RemediationBatch,
  type RemediationFindingAttempt,
  type Stage5AuditShardSnapshot,
  type Stage5FlowState,
  type Stage5InvalidFinding,
  type Stage5ResolverFeedback,
  type UnitCertificate,
} from '../spec/contracts.js';
import {
  buildDiagnosticPack,
  explainAssuranceLevel,
  findMatchingObligationWaiver,
  openAuditDebtUnits,
} from '../verification/index.js';
import { LedgerCheckpointAdapter } from './checkpoint-adapter.js';
import {
  countPriorStageRounds,
  detectOracleStatusFromLedger,
  flushStageCheckpointMetadata,
  hasColdCertificationOnTree,
  prepareStageCheckpointForResume,
  recordStageGates,
  resolveConvergenceCacheKey,
  rollbackIntegrationToTree,
  runCadreFlowUnwrapped,
  runFullVerification,
  type FullVerifyOutcome,
} from './convergence-helpers.js';
import { checkManifestPolicy, snapshotWithManifestAwareLockfiles } from './convergence-policy.js';
import {
  buildDeterministicRemediationBatch,
  buildSourceContextSection,
  executeRemediationBatch,
} from './remediation-batch.js';
import { formatFullStage4Diagnostics } from './stage4-waves.js';
import {
  collectStage4DiffHotspotFiles,
  collectStage5UnitAuditFiles,
  createStage5CrossUnitAuditState,
  didChangesInvalidateShard,
  hydrateStage5AuditState,
  runShardedCrossUnitAudit,
  runStage5DiffConfirmation,
  serializeStage5AuditState,
  synthesizeStage5PassingAuditGateResult,
  type Stage5CrossUnitAuditState,
} from './stage5-audit.js';
import {
  authoredDeltaFromDiffs,
  buildStage4WorkspaceUnitPrefix,
  parseStopBoundary,
  runWithSpan,
  type PipelineContext,
  type Stage5Output,
} from './types.js';

export const STAGE5_TOP_FLOW_ID = 'aamf-migration/stage5';
export const STAGE5_STATE_METADATA_KEY = 'stage5State';
export const MAX_STAGE5_ZERO_BURNDOWN_ROUNDS = 3;

export function stage5ScopeFlowId(scopeLabel: string): string {
  return `aamf-migration/stage5/${scopeLabel}`;
}

const MAX_STAGE5_COLD_REPAIR_ATTEMPTS = 2;
const MAX_STAGE5_REPAIR_DIAG_CHARS = 16_000;
const STAGE5_ACTION_SPAN_KINDS = new Set(['stage5-resolver', 'stage5-merge-resolve']);

function isBlockingFinding(f: GateFinding): boolean {
  return f.severity === 'critical' || f.severity === 'major';
}

function hasOpenBlockingFindings(findings: readonly GateFinding[]): boolean {
  return findings.some(isBlockingFinding);
}

function countCriticalFindings(findings: readonly GateFinding[]): number {
  return findings.filter((f) => f.severity === 'critical').length;
}

function allShardsPassed(auditState: Stage5CrossUnitAuditState): boolean {
  for (const st of auditState.shardStates.values()) {
    if (!st.lastPassed) return false;
  }
  return true;
}

function indexFindingsById(
  openFindings: readonly GateFinding[],
  extraFindings?: readonly GateFinding[],
): Map<string, GateFinding> {
  const byId = new Map<string, GateFinding>();
  for (const f of openFindings) byId.set(f.id, f);
  for (const f of extraFindings ?? []) byId.set(f.id, f);
  return byId;
}

export interface EvaluateStage5BurndownInput {
  readonly openFindings: readonly GateFinding[];
  readonly previousOpenBlockingCount?: number;
  readonly previousOpenCriticalCount?: number;
  readonly consecutiveZeroBurndownRounds: number;
  readonly maxZeroBurndownRounds?: number;
}

export interface EvaluateStage5BurndownResult {
  readonly openBlockingCount: number;
  readonly openCriticalCount: number;
  readonly burnedDown: boolean;
  readonly consecutiveZeroBurndownRounds: number;
  readonly stalled: boolean;
}

/**
 * Net blocking burn-down tracker over `(openBlockingCount, openCriticalCount)`.
 * Compare against the best count pair of the discovery pass. Trading one
 * critical for several majors and then back again must not reset the stall.
 */
export function evaluateStage5BurndownProgress(
  input: EvaluateStage5BurndownInput,
): EvaluateStage5BurndownResult {
  const openBlockingCount = input.openFindings.filter(isBlockingFinding).length;
  const openCriticalCount = countCriticalFindings(input.openFindings);
  const threshold = input.maxZeroBurndownRounds ?? MAX_STAGE5_ZERO_BURNDOWN_ROUNDS;

  const burnedDown =
    input.previousOpenBlockingCount === undefined
    || openBlockingCount < input.previousOpenBlockingCount
    || (openBlockingCount === input.previousOpenBlockingCount
      && input.previousOpenCriticalCount !== undefined
      && openCriticalCount < input.previousOpenCriticalCount);

  const consecutiveZeroBurndownRounds = burnedDown ? 0 : input.consecutiveZeroBurndownRounds + 1;
  return {
    openBlockingCount,
    openCriticalCount,
    burnedDown,
    consecutiveZeroBurndownRounds,
    stalled: openBlockingCount > 0 && consecutiveZeroBurndownRounds >= threshold,
  };
}

function makeOpenFindingsDiagnosticGate(
  scopeLabel: string,
  treeOid: string,
  findings: readonly GateFinding[],
): GateResult {
  return {
    gateName: `${scopeLabel}-cross-unit-audit`,
    tier: 3,
    passed: false,
    treeOid,
    durationMs: 0,
    findings: [...findings],
    evidence: { gateKind: 'semantic-audit', status: 'failed' },
  };
}

function settleRemainingObligations(
  ctx: PipelineContext,
  verifiedTreeOid: string,
  operatorOraclePassed: boolean,
  auditShards: readonly Stage5AuditShardSnapshot[],
): void {
  const generation = ctx.getGeneration();
  const profileByName = new Map(ctx.spec.source.buildProfiles.map((p) => [p.name, p]));
  const debtEvidence = new Map(auditShards.flatMap((s) => Object.entries(s.debtEvidence ?? {})));

  for (const ob of ctx.obligationLedger.list({ status: 'open' })) {
    if (ob.kind === 'audit-debt') {
      const matchingWaiver = findMatchingObligationWaiver(ctx.spec.policy.waivers, ob);
      const evidence = debtEvidence.get(ob.id);
      if (matchingWaiver) {
        const updated = ctx.obligationLedger.waive(ob.id, matchingWaiver);
        ctx.ledger.upsertObligation(generation, updated);
      } else if (evidence && (operatorOraclePassed || ob.id.startsWith('routed-audit:'))) {
        const updated = ctx.obligationLedger.discharge(ob.id, verifiedTreeOid, evidence);
        ctx.ledger.upsertObligation(generation, updated);
      }
      continue;
    }

    if (ob.kind === 'build-profile') {
      const profile = profileByName.get(ob.subject);
      if (profile?.platform && profile.platform !== process.platform) {
        const updated = ctx.obligationLedger.markUnverified(
          ob.id,
          `Build profile "${ob.subject}" targets platform "${profile.platform}", unavailable on host "${process.platform}"`,
        );
        ctx.ledger.upsertObligation(generation, updated);
        continue;
      }
      const updated = ctx.obligationLedger.discharge(
        ob.id,
        verifiedTreeOid,
        `Verified on host platform "${process.platform}"`,
      );
      ctx.ledger.upsertObligation(generation, updated);
      continue;
    }

    if (ob.kind === 'entry-point' || ob.kind === 'non-code-asset' || ob.kind === 'boundary-contract') {
      const updated = ctx.obligationLedger.discharge(
        ob.id,
        verifiedTreeOid,
        'Verified during Stage 5 certification',
      );
      ctx.ledger.upsertObligation(generation, updated);
    }
  }
}

interface Stage5AuditConvergenceOptions {
  readonly ctx: PipelineContext;
  readonly scopeLabel: string;
  readonly initialCommit: string;
  readonly initialTree: string;
  readonly maxAttempts: number;
  readonly priorRounds?: number;
  readonly parentSpanId?: string;
  readonly emitRoundSpans?: boolean;
  readonly initialAuditShards?: readonly Stage5AuditShardSnapshot[];
  /** When carrying shard state from `verified` into `final`, reset every invalidated shard to Sweep 1 discovery regardless of `lastAuditedTree`. */
  readonly resetInvalidatedShardsFromTree?: string;
  readonly auditFailurePrefix: string;
  readonly verifyFailurePrefix: string;
  readonly stallPrefix: string;
}

interface Stage5AuditConvergenceResult {
  readonly commitOid: string;
  readonly treeOid: string;
  readonly operatorOraclePassed: boolean;
  readonly synthesizedOracleVerified: boolean;
  readonly auditResult: GateResult;
  readonly auditShards: readonly Stage5AuditShardSnapshot[];
}

function createDefaultStage5FlowState(): Stage5FlowState {
  return Stage5FlowStateSchema.parse({});
}

/**
 * Bounded in-lease cold-cache verification repair when cold certification fails
 * after a warm pass. A separate unseeded checkout verifies the exact candidate
 * before promotion, without the resolver's build artifacts.
 */
async function runInLeaseColdRepair(input: {
  readonly ctx: PipelineContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly round: number;
  readonly initialVerify: FullVerifyOutcome;
  readonly parentSpanId?: string;
}): Promise<
  | {
      readonly repaired: true;
      readonly commitOid: string;
      readonly treeOid: string;
      readonly operatorOraclePassed: boolean;
      readonly synthesizedOracleVerified: boolean;
    }
  | { readonly repaired: false }
> {
  const { ctx, commitOid, treeOid, scopeLabel, round, initialVerify, parentSpanId } = input;
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);

  const lease = await ctx.worktreePool.acquire(commitOid, {
    leaseId: `stage5-cold-repair-${scopeLabel}-r${round}-${randomUUID().slice(0, 6)}`,
  });

  let currentVerify = initialVerify;
  let lastTree = treeOid;

  try {
    for (
      let attempt = 1;
      attempt <= MAX_STAGE5_COLD_REPAIR_ATTEMPTS && !ctx.signal?.aborted;
      attempt++
    ) {
      const pack = buildDiagnosticPack(currentVerify.results);
      const fullDiag = formatFullStage4Diagnostics(
        currentVerify.results,
        MAX_STAGE5_REPAIR_DIAG_CHARS,
      );
      const sourceContext = buildSourceContextSection(ctx, {
        findings: currentVerify.results.flatMap((r) => r.findings),
      });
      const extraSections: Record<string, string> = {
        'Stage 5 Cold-Cache Certification Repair': [
          `Mandatory cold-cache verification (${scopeLabel}) failed after a warm-cache pass (attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS}).`,
          'Fix the cold-build, lint, test, or oracle failure cleanly in-place while preserving all cross-unit audit fixes and behavioral parity. **Do NOT emit `apiChangeRequest`.**',
        ].join('\n'),
      };
      if (sourceContext) {
        extraSections['Upstream Source Context'] = sourceContext;
      }

      const prompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: { extraSections },
        diagnosticPack: {
          attempt,
          reason: `Stage 5 cold-cache verification (${scopeLabel}) failed (attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS})`,
          commandOutput: fullDiag || pack.commandOutput || pack.summary,
          findings: pack.findings,
        },
      });

      const resolved = await runWithSpan(
        ctx,
        {
          stage: 5,
          kind: 'stage5-resolver',
          ...(parentSpanId ? { parentSpanId } : {}),
          label: `Stage 5 cold repair ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS}`,
          meta: { scopeLabel, round, attempt, coldRepair: true },
        },
        async () => {
          ctx.progress.notify();
          return ctx.launcher.launch({
            role: 'resolver',
            stage: 'stage5',
            generation,
            taskId: `stage5-cold-repair-${scopeLabel}-r${round}-a${attempt}`,
            prompt,
            cwd: lease.path,
            writableDirs: [lease.path],
            readOnlyDirs: [ctx.spec.source.path],
            attempt,
            retryKind: 'localized-fix',
            mcpServers: ctx.getMcpServers(),
            signal: ctx.signal,
            extraEnv: lease.env,
          });
        },
      );

      if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
        throw new Error(`Stage 5 cold-cache repair (${scopeLabel}) cancelled: ${resolved.error}`);
      }
      if (!resolved.ok && !(resolved.errorKind === 'semantic' && resolved.output)) {
        ctx.logger.warn(
          `Stage 5 cold-cache repair attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS} failed: ${resolved.error}`,
        );
        continue;
      }

      const snap = await snapshotWithManifestAwareLockfiles(ctx, treeOid, lease.path, {
        findings: currentVerify.results.flatMap((g) => g.findings),
      });
      if (snap.treeOid === treeOid || snap.treeOid === lastTree) {
        ctx.logger.warn(
          `Stage 5 cold-cache repair attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS} produced zero new edits`,
        );
        break;
      }
      lastTree = snap.treeOid;

      const checkpoint = await ctx.gitRepo.createLocalCheckpointCommit(
        commitOid,
        snap.treeOid,
        `aamf: stage5 cold repair candidate ${attempt}`,
      );
      const coldRecheck = await runFullVerification(ctx, checkpoint, snap.treeOid, scopeLabel, {
        stage: 5,
        warmCache: false,
        recordInLedger: false,
        parentSpanId,
      });

      if (ctx.signal?.aborted) {
        throw new Error(`Stage 5 cold-cache repair (${scopeLabel}) cancelled during verification`);
      }

      if (coldRecheck.passed) {
        const diffs = await ctx.gitRepo.diffTrees(treeOid, snap.treeOid);
        const promoted = await ctx.gitRepo.promote(ctx.ledger, {
          generation,
          planHash: runPlanHash,
          kind: 'repair',
          expectedParentCommit: commitOid,
          resultTreeOid: snap.treeOid,
          authoredDelta: authoredDeltaFromDiffs(diffs),
          subject: `aamf: stage5 cold-certify repair attempt ${attempt}`,
        });
        recordStageGates(ctx, 5, generation, scopeLabel, coldRecheck.results);
        ctx.logger.info(
          `Stage 5 cold-cache repair (${scopeLabel}) passed cold verification and promoted commit ${promoted.commitOid.slice(0, 12)}`,
        );
        return {
          repaired: true,
          commitOid: promoted.commitOid,
          treeOid: promoted.treeOid,
          operatorOraclePassed: coldRecheck.operatorOraclePassed,
          synthesizedOracleVerified: coldRecheck.synthesizedOracleVerified,
        };
      }

      currentVerify = coldRecheck;
    }

    return { repaired: false };
  } finally {
    await lease.release();
  }
}

/**
 * Execute Stage 5 audit convergence as a real checkpointed Cadre flow
 * (`aamf-migration/stage5/<scopeLabel>`) with explicit serializable
 * `Stage5FlowState` persisted in Cadre checkpoint metadata.
 */
async function runStage5AuditConvergenceLoop(
  options: Stage5AuditConvergenceOptions,
): Promise<Stage5AuditConvergenceResult> {
  const {
    ctx,
    scopeLabel,
    maxAttempts,
    parentSpanId,
    emitRoundSpans = false,
    auditFailurePrefix,
    verifyFailurePrefix,
    stallPrefix,
  } = options;

  const priorRounds = options.priorRounds ?? 0;
  const generation = ctx.getGeneration();
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const flowId = stage5ScopeFlowId(scopeLabel);
  const maxDiscoveryPasses = scopeLabel === 'verified' ? 2 : 1;

  let activeCommit = options.initialCommit;
  let activeTree = options.initialTree;

  const stage4HotspotFiles = await collectStage4DiffHotspotFiles(ctx);
  const buildAuditState = async () => createStage5CrossUnitAuditState({
    plan: ctx.frozenPlan,
    spec: ctx.spec,
    routedAuditObs: ctx.obligationLedger.list({ kind: 'audit-debt', status: 'open' })
      .filter((ob) => !findMatchingObligationWaiver(ctx.spec.policy.waivers, ob)),
    unitAuditFiles: await collectStage5UnitAuditFiles(ctx, activeTree, ctx.frozenPlan?.units),
    stage4HotspotFiles,
  });
  let auditState = await buildAuditState();
  let plannedTree = activeTree;
  const refreshShardMembership = async (): Promise<void> => {
    if (plannedTree === activeTree) return;
    const changes = await ctx.gitRepo.diffTrees(plannedTree, activeTree);
    if (changes.some((d) => d.status !== 'M')) {
      const next = await buildAuditState();
      hydrateStage5AuditState(next, serializeStage5AuditState(auditState));
      auditState = next;
    }
    plannedTree = activeTree;
  };

  if (options.initialAuditShards && options.initialAuditShards.length > 0) {
    hydrateStage5AuditState(auditState, options.initialAuditShards);
  }

  let flowState = prepareStageCheckpointForResume({
    ctx,
    generation,
    flowId,
    metadataKey: STAGE5_STATE_METADATA_KEY,
    schema: Stage5FlowStateSchema,
    createDefault: createDefaultStage5FlowState,
    stageLabel: 'Stage 5',
  });
  if ((flowState.discoveryPass > 0 || flowState.activeBatch || flowState.converged)
    && flowState.checkpointTree !== activeTree) {
    ctx.logger.warn(`Stage 5 (${scopeLabel}): integration changed since the last checkpoint; restarting discovery`);
    ctx.ledger.deleteFlowSnapshot(generation, flowId);
    flowState = createDefaultStage5FlowState();
  }
  if (flowState.auditShards.length > 0) {
    hydrateStage5AuditState(auditState, flowState.auditShards);
  }

  const findingHistory: Record<string, RemediationFindingAttempt[]> = {};
  for (const [fid, attempts] of Object.entries(flowState.findingHistory)) {
    findingHistory[fid] = [...attempts];
  }
  let openFindings: GateFinding[] = [...flowState.openFindings];
  let invalidFindings: Stage5InvalidFinding[] = [...flowState.invalidFindings];
  let discoveryPass = flowState.discoveryPass;
  let discoveryDone = flowState.discoveryDone;
  let pass1StartTree: string | undefined = flowState.pass1StartTree;
  let pass1PromotedEdits = flowState.pass1PromotedEdits;
  let preRoundTree: string | undefined = flowState.preRoundTree;
  let needsConfirmation = flowState.needsConfirmation;
  const confirmationCheckedFiles = new Set<string>(flowState.confirmationCheckedFiles);
  const confirmationCheckedSymbols = new Set<string>(flowState.confirmationCheckedSymbols);
  let activeBatch: RemediationBatch | undefined = flowState.activeBatch;
  let resolverFeedback: Stage5ResolverFeedback[] = [...flowState.resolverFeedback];
  let lastAuditedTree: string | undefined = flowState.lastAuditedTree;
  let auditResult: GateResult | undefined =
    flowState.lastAuditedTree === activeTree ? flowState.lastAuditResult : undefined;
  let consecutiveZeroBurndownRounds = flowState.consecutiveZeroBurndownRounds;
  let previousOpenBlockingCount = flowState.previousOpenBlockingCount;
  let previousOpenCriticalCount = flowState.previousOpenCriticalCount;
  let oracleStatus = detectOracleStatusFromLedger(ctx, generation, activeTree);

  // When entering `final` audit with carried-over `verified` shard snapshots,
  // reset ONLY shards invalidated by `verifiedTree -> activeTree` so Pass 1
  // runs strictly on invalidated shards while untouched shards stay skipped-clean.
  if (
    options.resetInvalidatedShardsFromTree
    && options.resetInvalidatedShardsFromTree !== activeTree
    && discoveryPass === 0
  ) {
    const finalDiffs = await ctx.gitRepo.diffTrees(
      options.resetInvalidatedShardsFromTree,
      activeTree,
    );
    const finalChangedFiles = new Set(
      finalDiffs.map((d) => d.path.replaceAll('\\', '/').replace(/^\.\//, '')),
    );
    for (const shard of auditState.shards) {
      const st = auditState.shardStates.get(shard.id);
      if (!st) continue;
      if (
        st.lastPassed
        && didChangesInvalidateShard(shard, finalChangedFiles, auditState.allUnitTargetPaths, st.lastCheckedFiles)
      ) {
        st.discoveryPassesRun = 0;
        st.lastAuditedTree = undefined;
        st.lastPassed = false;
      }
    }
  }

  const buildFlowStateSnapshot = (batchOverride?: RemediationBatch): Stage5FlowState => {
    const batchToSave = batchOverride ?? activeBatch;
    return Stage5FlowStateSchema.parse({
      checkpointTree: batchToSave?.lastPromotedTree ?? activeTree,
      auditShards: serializeStage5AuditState(auditState),
      openFindings,
      invalidFindings,
      discoveryPass,
      discoveryDone,
      ...(pass1StartTree ? { pass1StartTree } : {}),
      pass1PromotedEdits,
      ...(preRoundTree ? { preRoundTree } : {}),
      needsConfirmation,
      confirmationCheckedFiles: [...confirmationCheckedFiles],
      confirmationCheckedSymbols: [...confirmationCheckedSymbols],
      findingHistory,
      ...(batchToSave ? { activeBatch: batchToSave } : {}),
      resolverFeedback,
      ...(lastAuditedTree ? { lastAuditedTree } : {}),
      ...(auditResult && lastAuditedTree === activeTree ? { lastAuditResult: auditResult } : {}),
      consecutiveZeroBurndownRounds,
      ...(previousOpenBlockingCount !== undefined ? { previousOpenBlockingCount } : {}),
      ...(previousOpenCriticalCount !== undefined ? { previousOpenCriticalCount } : {}),
      operatorOraclePassed: oracleStatus.operatorOraclePassed,
      synthesizedOracleVerified: oracleStatus.synthesizedOracleVerified,
      converged: flowState.converged,
    });
  };

  let currentExecCtx: FlowExecutionContext<PipelineContext> | undefined;

  const persistState = (batchOverride?: RemediationBatch, flushToLedger = true): void => {
    flowState = buildFlowStateSnapshot(batchOverride);
    flushStageCheckpointMetadata({
      ctx,
      generation,
      flowId,
      metadataKey: STAGE5_STATE_METADATA_KEY,
      state: flowState,
      execCtx: currentExecCtx,
      flushToLedger,
    });
  };

  let sessionAttemptsUsed = 0;
  let activeGlobalRound = priorRounds;
  let activeRoundLabel = `round ${priorRounds}/${maxAttempts}`;
  let activeRoundSpanId: string | undefined;

  const formatRoundLabel = (sessionAttempt: number, globalRound: number): string =>
    priorRounds > 0
      ? `round ${globalRound} (session ${sessionAttempt}/${maxAttempts})`
      : `round ${globalRound}/${maxAttempts}`;

  const endActiveRoundSpan = (status: 'ok' | 'failed' | 'cancelled', error?: string): void => {
    if (emitRoundSpans && activeRoundSpanId) {
      ctx.endSpan?.(activeRoundSpanId, status, error ? { error } : undefined);
      activeRoundSpanId = undefined;
    }
  };

  const stage5ConvergenceFlow = defineFlow<PipelineContext>(
    flowId,
    [
      // Step 1: Mid-batch resume (drain interrupted remediation batch matching tip)
      step<PipelineContext>({
        id: 'stage5-resume-active-batch',
        name: `Stage 5 (${scopeLabel}): Resume Active Remediation Batch`,
        run: async (execCtx) => {
          currentExecCtx = execCtx;
          if (!activeBatch) {
            persistState(undefined, false);
            return { resumed: false };
          }
          activeCommit = await ctx.gitRepo.getTipCommit();
          activeTree = await ctx.gitRepo.getCommitTree(activeCommit);
          if (
            activeBatch.lastPromotedCommit === activeCommit
            && activeBatch.lastPromotedTree === activeTree
          ) {
            const pendingCount = activeBatch.packages.filter((p) => p.status === 'pending').length;
            ctx.logger.info(
              `Stage 5 (${scopeLabel}): resuming active audit remediation batch ${activeBatch.batchId} (${pendingCount} pending item(s) on tree ${activeTree.slice(0, 12)})`,
            );
            const batchPreTree = preRoundTree ?? activeBatch.preBatchTree;
            preRoundTree = batchPreTree;
            const resumed = await executeRemediationBatch({
              ctx,
              stage: 5,
              kind: 'audit',
              scopeLabel,
              globalRound: activeBatch.sourceRound,
              batch: activeBatch,
              blockingFindingsById: indexFindingsById(openFindings, activeBatch.findings),
              findingHistory,
              cacheKey,
              onPersist: (updatedBatch) => {
                if (discoveryPass === 1 && updatedBatch.lastPromotedTree !== updatedBatch.preBatchTree) {
                  pass1PromotedEdits = true;
                }
                persistState(updatedBatch);
              },
              ...(parentSpanId ? { parentSpanId } : {}),
            });
            activeCommit = resumed.commitOid;
            activeTree = resumed.treeOid;
            activeBatch = undefined;
            if (resumed.verifiedOracleStatus) {
              oracleStatus = resumed.verifiedOracleStatus;
            }
            if (resumed.resolverFeedback.length > 0) {
              resolverFeedback = [...resolverFeedback, ...resumed.resolverFeedback];
            }
            const promotedSinceBatchStart = resumed.promotedCount > 0 || activeTree !== batchPreTree;
            if (promotedSinceBatchStart) {
              if (discoveryPass === 1) pass1PromotedEdits = true;
              needsConfirmation = true;
            } else if (resumed.resolverFeedback.length > 0) {
              needsConfirmation = true;
            }
            persistState(undefined, false);
            return { resumed: true };
          }
          ctx.logger.warn(
            `Stage 5 (${scopeLabel}): discarding stale active audit batch ${activeBatch.batchId} (expected ${activeBatch.lastPromotedCommit.slice(0, 12)}/${activeBatch.lastPromotedTree.slice(0, 12)}, current tip is ${activeCommit.slice(0, 12)}/${activeTree.slice(0, 12)})`,
          );
          activeBatch = undefined;
          persistState(undefined, false);
          return { resumed: false };
        },
      }),

      // Step 2: Outer Bounded Discovery Loop (max 2 passes in verified, 1 in final)
      loop<PipelineContext>({
        id: `stage5-discovery-loop-${scopeLabel}`,
        name: `Stage 5 (${scopeLabel}): Outer Discovery Loop`,
        dependsOn: ['stage5-resume-active-batch'],
        maxIterations: maxDiscoveryPasses,
        until: () => discoveryDone,
        do: [
          // 2a: Sharded discovery pass (Pass 1 across active shards; Pass 2 only on Pass-1-invalidated shards)
          step<PipelineContext>({
            id: 'stage5-discover',
            name: `Stage 5 (${scopeLabel}): Sharded Seam Discovery`,
            run: async (execCtx) => {
              currentExecCtx = execCtx;
              activeCommit = await ctx.gitRepo.getTipCommit();
              activeTree = await ctx.gitRepo.getCommitTree(activeCommit);

              // Resumed session with open findings already discovered: skip redundant discovery
              if (discoveryPass >= 1 && hasOpenBlockingFindings(openFindings)) {
                return { skipped: true, discoveryPass, openFindings: openFindings.length };
              }

              const targetPass = discoveryPass === 0 ? 1 : 2;
              if (
                targetPass > maxDiscoveryPasses
                || (targetPass === 2 && !pass1PromotedEdits && allShardsPassed(auditState))
              ) {
                discoveryDone = true;
                persistState(undefined, false);
                return { skipped: true, discoveryDone: true };
              }

              if (targetPass === 1) {
                pass1StartTree = activeTree;
                sessionAttemptsUsed += 1;
                activeGlobalRound = priorRounds + sessionAttemptsUsed;
                activeRoundLabel = formatRoundLabel(sessionAttemptsUsed, activeGlobalRound);
              }
              await refreshShardMembership();

              const discoverRoundSpanId = emitRoundSpans
                ? ctx.startSpan?.({
                    stage: 5,
                    kind: 'stage5-round',
                    ...(parentSpanId ? { parentSpanId } : {}),
                    label: `Stage 5 discovery pass ${targetPass} (${activeRoundLabel})`,
                    meta: {
                      round: activeGlobalRound,
                      attempt: activeGlobalRound,
                      discoveryPass: targetPass,
                      maxAttempts,
                    },
                  })
                : parentSpanId;

              try {
                const res = await runWithSpan(
                  ctx,
                  {
                    stage: 5,
                    kind: 'stage5-audit',
                    ...(discoverRoundSpanId ? { parentSpanId: discoverRoundSpanId } : {}),
                    label: `Cross-unit discovery pass ${targetPass} (${scopeLabel})`,
                    meta: {
                      scopeLabel,
                      attempt: activeGlobalRound,
                      discoveryPass: targetPass,
                      shardCount: auditState.shards.length,
                    },
                  },
                  async (auditSpanId) => {
                    const out = await runShardedCrossUnitAudit({
                      ctx,
                      commitOid: activeCommit,
                      treeOid: activeTree,
                      scopeLabel,
                      auditState,
                      operatorOraclePassed: oracleStatus.operatorOraclePassed,
                      attempt: Math.max(1, activeGlobalRound),
                      discoveryPass: targetPass,
                      ...(targetPass === 2 && invalidFindings.length > 0 ? { invalidFindings } : {}),
                      ...(targetPass === 2
                        ? { onlyInvalidatedSinceTree: pass1StartTree ?? options.initialTree }
                        : {}),
                      ...(auditSpanId ? { auditSpanId } : {}),
                    });
                    if (!out.passed) {
                      recordStageGates(ctx, 5, generation, scopeLabel, [out]);
                    }
                    return out;
                  },
                );

                if (ctx.signal?.aborted) {
                  throw new Error(
                    `Stage 5 cross-unit discovery (${scopeLabel}) cancelled (${activeRoundLabel})`,
                  );
                }

                const actionableBlocking = res.findings.filter(
                  (f) => f.category !== 'audit-error' && isBlockingFinding(f),
                );
                if (res.evidence?.['auditorInvocationFailed'] === true) {
                  if (actionableBlocking.length === 0) {
                    const auditErrPack = buildDiagnosticPack([res]);
                    const errors = res.findings.filter((f) => f.category === 'audit-error')
                      .map((f) => `${f.id}: ${f.message}`).join('; ');
                    throw new Error(`${auditFailurePrefix}: ${auditErrPack.summary}; ${errors}`);
                  }
                  const erroredShardCount = res.findings.filter((f) => f.category === 'audit-error').length;
                  ctx.logger.warn(
                    `Stage 5 discovery pass ${targetPass} (${scopeLabel}) had ${erroredShardCount} failed shard(s) alongside ${actionableBlocking.length} actionable blocking finding(s); remediating healthy findings now`,
                  );
                }

                discoveryPass = targetPass;
                lastAuditedTree = activeTree;
                auditResult = res;
                openFindings = actionableBlocking;
                needsConfirmation = false;
                preRoundTree = activeTree;
                previousOpenBlockingCount = openFindings.length;
                previousOpenCriticalCount = countCriticalFindings(openFindings);
                consecutiveZeroBurndownRounds = 0;

                if (openFindings.length === 0) {
                  if (discoveryPass >= maxDiscoveryPasses || (!pass1PromotedEdits && allShardsPassed(auditState))) {
                    discoveryDone = true;
                  }
                } else {
                  discoveryDone = false;
                }

                persistState(undefined, false);
                await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

                if (emitRoundSpans && discoverRoundSpanId) {
                  ctx.endSpan?.(discoverRoundSpanId, 'ok');
                }
                return {
                  discoveryPass,
                  passed: openFindings.length === 0,
                  findingCount: openFindings.length,
                };
              } catch (err) {
                if (emitRoundSpans && discoverRoundSpanId) {
                  ctx.endSpan?.(discoverRoundSpanId, ctx.signal?.aborted ? 'cancelled' : 'failed', {
                    error: err instanceof Error ? err.message : String(err),
                  });
                }
                throw err;
              }
            },
          }),

          // 2b: Inner Fast Burn-Down + Diff-Anchored Confirmation Loop
          loop<PipelineContext>({
            id: `stage5-burndown-loop-${scopeLabel}`,
            name: `Stage 5 (${scopeLabel}): Inner Burn-Down Loop`,
            dependsOn: ['stage5-discover'],
            maxIterations: maxAttempts,
            while: () => hasOpenBlockingFindings(openFindings) && sessionAttemptsUsed < maxAttempts,
            do: [
              // 2b-i: $0 deterministic connected-component partitioning + parallel CoW remediation
              step<PipelineContext>({
                id: 'stage5-remediate',
                name: `Stage 5 (${scopeLabel}): Deterministic Partition & Verify-Before-Promote Remediation`,
                run: async (execCtx) => {
                  currentExecCtx = execCtx;
                  activeCommit = await ctx.gitRepo.getTipCommit();
                  activeTree = await ctx.gitRepo.getCommitTree(activeCommit);

                  if (!hasOpenBlockingFindings(openFindings)) {
                    return { skipped: true };
                  }

                  // Resumed right after stage5-resume-active-batch drained edits/feedback -> confirm first
                  if (needsConfirmation) {
                    sessionAttemptsUsed += 1;
                    activeGlobalRound = priorRounds + sessionAttemptsUsed;
                    activeRoundLabel = formatRoundLabel(sessionAttemptsUsed, activeGlobalRound);
                    activeRoundSpanId = emitRoundSpans
                      ? ctx.startSpan?.({
                          stage: 5,
                          kind: 'stage5-round',
                          ...(parentSpanId ? { parentSpanId } : {}),
                          label: `Stage 5 ${activeRoundLabel}`,
                          meta: { round: activeGlobalRound, attempt: activeGlobalRound, sessionAttempt: sessionAttemptsUsed, maxAttempts },
                        })
                      : parentSpanId;
                    return { skippedForConfirmation: true };
                  }

                  sessionAttemptsUsed += 1;
                  activeGlobalRound = priorRounds + sessionAttemptsUsed;
                  activeRoundLabel = formatRoundLabel(sessionAttemptsUsed, activeGlobalRound);
                  activeRoundSpanId = emitRoundSpans
                    ? ctx.startSpan?.({
                        stage: 5,
                        kind: 'stage5-round',
                        ...(parentSpanId ? { parentSpanId } : {}),
                        label: `Stage 5 ${activeRoundLabel}`,
                        meta: { round: activeGlobalRound, attempt: activeGlobalRound, sessionAttempt: sessionAttemptsUsed, maxAttempts },
                      })
                    : parentSpanId;

                  const blockingFindings = openFindings.filter(isBlockingFinding);
                  preRoundTree = activeTree;

                  activeBatch = buildDeterministicRemediationBatch({
                    ctx,
                    stage: 5,
                    kind: 'audit',
                    commitOid: activeCommit,
                    treeOid: activeTree,
                    scopeLabel,
                    globalRound: activeGlobalRound,
                    blockingFindings,
                    findingHistory,
                  });
                  persistState();

                  const batchRes = await executeRemediationBatch({
                    ctx,
                    stage: 5,
                    kind: 'audit',
                    scopeLabel,
                    globalRound: activeGlobalRound,
                    batch: activeBatch,
                    blockingFindingsById: indexFindingsById(blockingFindings),
                    findingHistory,
                    cacheKey,
                    onPersist: (updatedBatch) => {
                      if (discoveryPass === 1 && updatedBatch.lastPromotedTree !== updatedBatch.preBatchTree) {
                        pass1PromotedEdits = true;
                      }
                      persistState(updatedBatch);
                    },
                    ...(activeRoundSpanId ? { parentSpanId: activeRoundSpanId } : {}),
                  });

                  activeCommit = batchRes.commitOid;
                  activeTree = batchRes.treeOid;
                  activeBatch = undefined;
                  if (batchRes.verifiedOracleStatus) {
                    oracleStatus = batchRes.verifiedOracleStatus;
                  }

                  if (batchRes.promotedCount > 0) {
                    if (discoveryPass === 1) pass1PromotedEdits = true;
                    resolverFeedback = [...batchRes.resolverFeedback];
                    needsConfirmation = true;
                    persistState(undefined, false);
                    return { promotedCount: batchRes.promotedCount };
                  }

                  if (batchRes.resolverFeedback.length > 0) {
                    // Do NOT increment stall counter yet — force diff-anchored confirmation
                    // on the unchanged tree so the auditor re-evaluates contested findings.
                    resolverFeedback = [...batchRes.resolverFeedback];
                    needsConfirmation = true;
                    persistState(undefined, false);
                    ctx.logger.info(
                      `Stage 5 remediation batch ${batchRes.batch.batchId} (${activeRoundLabel}) promoted 0 edits with resolver feedback for ${batchRes.resolverFeedback.reduce((n, f) => n + f.findingIds.length, 0)} contested finding(s); forcing diff-anchored confirmation`,
                    );
                    return { promotedCount: 0, forcedConfirmation: true };
                  }

                  // 0 edits promoted WITHOUT resolverFeedback -> increment stall counter immediately
                  needsConfirmation = false;
                  consecutiveZeroBurndownRounds += 1;
                  persistState();
                  ctx.logger.warn(
                    `Stage 5 remediation batch ${batchRes.batch.batchId} (${activeRoundLabel}) promoted 0 items without resolver feedback — zero-burn-down ${consecutiveZeroBurndownRounds}/${MAX_STAGE5_ZERO_BURNDOWN_ROUNDS}`,
                  );
                  if (consecutiveZeroBurndownRounds >= MAX_STAGE5_ZERO_BURNDOWN_ROUNDS) {
                    const pack = buildDiagnosticPack([
                      makeOpenFindingsDiagnosticGate(scopeLabel, activeTree, openFindings),
                    ]);
                    endActiveRoundSpan('failed', 'zero-burn-down stall');
                    throw new Error(
                      `${stallPrefix} after ${consecutiveZeroBurndownRounds} consecutive zero-burn-down round(s) (${activeRoundLabel}): ${pack.summary}`,
                    );
                  }
                  endActiveRoundSpan('ok');
                  return { promotedCount: 0 };
                },
              }),

              // 2b-ii: Live read-only diff-anchored confirmation with per-ID verdicts & net burn-down check
              step<PipelineContext>({
                id: 'stage5-confirm',
                name: `Stage 5 (${scopeLabel}): Diff-Anchored Confirmation`,
                dependsOn: ['stage5-remediate'],
                run: async (execCtx) => {
                  currentExecCtx = execCtx;
                  try {
                    if (!needsConfirmation || !hasOpenBlockingFindings(openFindings)) {
                      return { skipped: true };
                    }

                    activeCommit = await ctx.gitRepo.getTipCommit();
                    activeTree = await ctx.gitRepo.getCommitTree(activeCommit);
                    const effectivePreRoundTree = preRoundTree ?? activeTree;
                    const feedbackForConfirm = [...resolverFeedback];

                    const confirmRes = await runStage5DiffConfirmation({
                      ctx,
                      commitOid: activeCommit,
                      treeOid: activeTree,
                      preRoundTree: effectivePreRoundTree,
                      scopeLabel,
                      round: Math.max(1, activeGlobalRound),
                      openFindings,
                      operatorOraclePassed: oracleStatus.operatorOraclePassed,
                      ...(feedbackForConfirm.length > 0 ? { resolverFeedback: feedbackForConfirm } : {}),
                      ...(activeRoundSpanId ? { parentSpanId: activeRoundSpanId } : {}),
                    });

                    if (ctx.signal?.aborted) {
                      throw new Error(
                        `Stage 5 diff-anchored confirmation (${scopeLabel}) cancelled (${activeRoundLabel})`,
                      );
                    }
                    if (!confirmRes.ok) {
                      throw new Error(
                        `${auditFailurePrefix}: ${confirmRes.errorMessage ?? 'Diff-anchored confirmation failed'}`,
                      );
                    }

                    resolverFeedback = [];
                    needsConfirmation = false;
                    preRoundTree = activeTree;
                    lastAuditedTree = activeTree;
                    for (const shard of auditState.shards) {
                      const st = auditState.shardStates.get(shard.id)!;
                      for (const ob of shard.routedObligations) {
                        const evidence = confirmRes.resolvedEvidence?.get(ob.id);
                        if (evidence) (st.debtEvidence ??= {})[ob.id] = evidence;
                      }
                    }
                    for (const cf of confirmRes.checkedFiles) confirmationCheckedFiles.add(cf);
                    for (const cs of confirmRes.checkedSymbols) confirmationCheckedSymbols.add(cs);

                    if (confirmRes.newlyInvalidFindings.length > 0) {
                      const existingInvalidIds = new Set(invalidFindings.map((i) => i.findingId));
                      for (const inv of confirmRes.newlyInvalidFindings) {
                        if (!existingInvalidIds.has(inv.findingId)) {
                          existingInvalidIds.add(inv.findingId);
                          invalidFindings.push(inv);
                        }
                      }
                    }

                    openFindings = [...confirmRes.remainingOpenFindings];

                    const burndown = evaluateStage5BurndownProgress({
                      openFindings,
                      ...(previousOpenBlockingCount !== undefined
                        ? { previousOpenBlockingCount }
                        : {}),
                      ...(previousOpenCriticalCount !== undefined
                        ? { previousOpenCriticalCount }
                        : {}),
                      consecutiveZeroBurndownRounds,
                    });
                    if (burndown.burnedDown) {
                      previousOpenBlockingCount = burndown.openBlockingCount;
                      previousOpenCriticalCount = burndown.openCriticalCount;
                    }
                    consecutiveZeroBurndownRounds = burndown.consecutiveZeroBurndownRounds;

                    if (openFindings.length > 0) {
                      const failedGate = makeOpenFindingsDiagnosticGate(
                        scopeLabel,
                        activeTree,
                        openFindings,
                      );
                      auditResult = failedGate;
                      recordStageGates(ctx, 5, generation, scopeLabel, [failedGate]);
                    } else {
                      for (const st of auditState.shardStates.values()) {
                        if (st.pendingConfirmation) {
                          st.lastPassed = true;
                          st.pendingConfirmation = false;
                        }
                      }
                      discoveryDone =
                        discoveryPass >= maxDiscoveryPasses
                        || (!pass1PromotedEdits && allShardsPassed(auditState));
                    }

                    persistState(undefined, false);
                    await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

                    if (burndown.stalled) {
                      persistState();
                      const pack = buildDiagnosticPack([
                        makeOpenFindingsDiagnosticGate(scopeLabel, activeTree, openFindings),
                      ]);
                      throw new Error(
                        `${stallPrefix} after ${consecutiveZeroBurndownRounds} consecutive zero-burn-down round(s) (${activeRoundLabel}): ${pack.summary}`,
                      );
                    }

                    return {
                      remainingOpen: openFindings.length,
                      confirmedFixed: confirmRes.confirmedFixedIds.length,
                      invalidClosed: confirmRes.newlyInvalidFindings.length,
                      regressionsAdded: confirmRes.newlyAddedRegressions.length,
                    };
                  } finally {
                    endActiveRoundSpan(ctx.signal?.aborted ? 'cancelled' : 'ok');
                  }
                },
              }),
            ],
          }),
        ],
      }),

      // Step 3: Single end-of-convergence Cold Certification + Synthesized Passing Audit GateResult
      step<PipelineContext>({
        id: 'stage5-cold-certify',
        name: `Stage 5 (${scopeLabel}): Cold Certification & Positive Evidence Synthesis`,
        dependsOn: [`stage5-discovery-loop-${scopeLabel}`],
        run: async (execCtx) => {
          currentExecCtx = execCtx;
          activeCommit = await ctx.gitRepo.getTipCommit();
          activeTree = await ctx.gitRepo.getCommitTree(activeCommit);

          if (hasOpenBlockingFindings(openFindings)) {
            const pack = buildDiagnosticPack([
              makeOpenFindingsDiagnosticGate(scopeLabel, activeTree, openFindings),
            ]);
            throw new Error(
              priorRounds > 0
                ? `${auditFailurePrefix} after ${maxAttempts} attempt(s) (${activeRoundLabel}): ${pack.summary}`
                : `${auditFailurePrefix} after ${maxAttempts} attempt(s): ${pack.summary}`,
            );
          }
          if (!allShardsPassed(auditState)) {
            throw new Error(
              `${auditFailurePrefix}: one or more cross-unit audit shards did not complete cleanly`,
            );
          }

          if (!hasColdCertificationOnTree(ctx, generation, activeTree)) {
            ctx.logger.info(
              `Stage 5 (${scopeLabel}) all discovery passes and burn-down converged with 0 open blocking findings; running mandatory cold-cache verification on tree ${activeTree.slice(0, 12)}`,
            );
            const coldVerify = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
              stage: 5,
              warmCache: false,
              ...(parentSpanId ? { parentSpanId } : {}),
            });
            await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

            if (ctx.signal?.aborted) {
              throw new Error(
                `Stage 5 cold-cache verification (${scopeLabel}) cancelled (${activeRoundLabel})`,
              );
            }

            if (!coldVerify.passed) {
              const coldPack = buildDiagnosticPack(coldVerify.results);
              if (sessionAttemptsUsed >= maxAttempts) {
                throw new Error(
                  `${verifyFailurePrefix} after ${maxAttempts} attempt(s) (${activeRoundLabel}): ${coldPack.summary}`,
                );
              }
              ctx.logger.warn(
                `Stage 5 cold-cache verification (${scopeLabel}) failed (${activeRoundLabel}); running bounded in-lease cold repair`,
              );
              const preRepairTree = activeTree;
              const repairRes = await runInLeaseColdRepair({
                ctx,
                commitOid: activeCommit,
                treeOid: activeTree,
                scopeLabel,
                round: Math.max(1, activeGlobalRound),
                initialVerify: coldVerify,
                ...(parentSpanId ? { parentSpanId } : {}),
              });
              if (!repairRes.repaired) {
                throw new Error(
                  `${verifyFailurePrefix} (${activeRoundLabel}): cold-cache verification failed and could not be repaired in-lease: ${coldPack.summary}`,
                );
              }
              activeCommit = repairRes.commitOid;
              activeTree = repairRes.treeOid;
              oracleStatus = {
                operatorOraclePassed: repairRes.operatorOraclePassed,
                synthesizedOracleVerified: repairRes.synthesizedOracleVerified,
              };

              await refreshShardMembership();
              const postRepairAudit = await runShardedCrossUnitAudit({
                ctx,
                commitOid: activeCommit,
                treeOid: activeTree,
                scopeLabel,
                auditState,
                operatorOraclePassed: oracleStatus.operatorOraclePassed,
                attempt: Math.max(1, activeGlobalRound + 1),
                discoveryPass: Math.min(maxDiscoveryPasses, Math.max(1, discoveryPass)),
                ...(invalidFindings.length > 0 ? { invalidFindings } : {}),
                onlyInvalidatedSinceTree: preRepairTree,
                ...(parentSpanId ? { auditSpanId: parentSpanId } : {}),
              });
              if (!postRepairAudit.passed) {
                recordStageGates(ctx, 5, generation, scopeLabel, [postRepairAudit]);
                auditResult = postRepairAudit;
                lastAuditedTree = activeTree;
                preRoundTree = activeTree;
                discoveryDone = false;
                openFindings = postRepairAudit.findings.filter((f) => f.category !== 'audit-error' && isBlockingFinding(f));
                previousOpenBlockingCount = openFindings.length;
                previousOpenCriticalCount = countCriticalFindings(openFindings);
                consecutiveZeroBurndownRounds = 0;
                persistState();
                const postPack = buildDiagnosticPack([postRepairAudit]);
                throw new Error(`${auditFailurePrefix}: ${postPack.summary}`);
              }
            } else {
              oracleStatus = {
                operatorOraclePassed: coldVerify.operatorOraclePassed,
                synthesizedOracleVerified: coldVerify.synthesizedOracleVerified,
              };
            }
          }

          const synthesizedAuditGate = synthesizeStage5PassingAuditGateResult({
            scopeLabel,
            treeOid: activeTree,
            auditState,
            discoveryPass: Math.max(1, discoveryPass),
            confirmationCheckedFiles: [...confirmationCheckedFiles],
            confirmationCheckedSymbols: [...confirmationCheckedSymbols],
            waivers: ctx.spec.policy.waivers,
          });
          if (!synthesizedAuditGate.passed) {
            const synthPack = buildDiagnosticPack([synthesizedAuditGate]);
            throw new Error(`${auditFailurePrefix}: ${synthPack.summary}`);
          }
          recordStageGates(ctx, 5, generation, scopeLabel, [synthesizedAuditGate]);

          auditResult = synthesizedAuditGate;
          lastAuditedTree = activeTree;
          flowState = { ...flowState, converged: true };
          persistState(undefined, false);
          return { converged: true };
        },
      }),
    ],
    `Stage 5 nested Cadre discovery & burn-down audit convergence flow (${scopeLabel})`,
  );

  const checkpoint = new LedgerCheckpointAdapter<PipelineContext>({
    ledger: ctx.ledger,
    gitRepo: ctx.gitRepo,
    getExpectedGeneration: () => ctx.getGeneration(),
  });
  try {
    await runCadreFlowUnwrapped(stage5ConvergenceFlow, ctx, {
      checkpoint,
      cancelMessage: `Stage 5 cross-unit audit (${scopeLabel}) cancelled`,
    });
  } catch (err) {
    endActiveRoundSpan(
      ctx.signal?.aborted ? 'cancelled' : 'failed',
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }

  if (flowState.converged && auditResult) {
    return {
      commitOid: activeCommit,
      treeOid: activeTree,
      operatorOraclePassed: oracleStatus.operatorOraclePassed,
      synthesizedOracleVerified: oracleStatus.synthesizedOracleVerified,
      auditResult,
      auditShards: serializeStage5AuditState(auditState),
    };
  }

  throw new Error(`${auditFailurePrefix} after ${maxAttempts} attempt(s)`);
}

async function runFinalizationRole(
  ctx: PipelineContext,
  role: 'e2e-tester' | 'doc-writer' | 'refactorer',
  description: string,
  parentSpanId?: string,
): Promise<{
  readonly commitOid: string;
  readonly treeOid: string;
  readonly operatorOraclePassed: boolean;
  readonly synthesizedOracleVerified: boolean;
}> {
  const kind =
    role === 'e2e-tester'
      ? 'stage5-e2e'
      : role === 'doc-writer'
        ? 'stage5-docs'
        : 'stage5-polish';
  return runWithSpan(
    ctx,
    {
      stage: 5,
      kind,
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Stage 5 ${role}`,
    },
    (roleSpanId) => runFinalizationRoleImpl(ctx, role, description, roleSpanId),
  );
}

async function runFinalizationRoleImpl(
  ctx: PipelineContext,
  role: 'e2e-tester' | 'doc-writer' | 'refactorer',
  description: string,
  roleSpanId: string,
): Promise<{
  readonly commitOid: string;
  readonly treeOid: string;
  readonly operatorOraclePassed: boolean;
  readonly synthesizedOracleVerified: boolean;
}> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxRoleAttempts = Math.max(1, 1 + ctx.spec.verification.maxFinalRetries);
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const baseCommit = await ctx.gitRepo.getTipCommit();
  const baseTree = await ctx.gitRepo.getCommitTree(baseCommit);

  let activeCommit = baseCommit;
  let activeTree = baseTree;
  let previousRoleError: string | undefined;

  for (let roleAttempt = 1; roleAttempt <= maxRoleAttempts; roleAttempt++) {
    const lease = await ctx.worktreePool.acquire(baseCommit, {
      leaseId: `stage5-${role}-a${roleAttempt}-${randomUUID().slice(0, 8)}`,
      ...(hasCacheSeed ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey } : {}),
    });

    try {
      const extraSections: Record<string, string> = {
        'Finalization Scope': description,
      };
      if (previousRoleError) {
        extraSections['Previous Attempt Feedback'] =
          `Attempt ${roleAttempt - 1} failed (${previousRoleError}). Complete the task cleanly and return a valid \`aamf-json\` block.`;
      }
      const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
      const prompt = await ctx.promptAssembler.assemble({
        role,
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: { extraSections },
      });

      ctx.progress.notify();
      const launched = await ctx.launcher.launch({
        role,
        stage: 'stage5',
        generation,
        prompt,
        cwd: lease.path,
        writableDirs: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
        readOnlyDirs: [ctx.spec.source.path],
        attempt: roleAttempt,
        mcpServers: ctx.getMcpServers(),
        signal: ctx.signal,
        extraEnv: lease.env,
      });

      if (!launched.ok) {
        if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
          throw new Error(`Stage 5 ${role} cancelled: ${launched.error}`);
        }
        previousRoleError = launched.error;
        if (roleAttempt >= maxRoleAttempts) {
          throw new Error(
            `Stage 5 ${role} failed after ${maxRoleAttempts} attempt(s): ${launched.error}`,
          );
        }
        ctx.logger.warn(
          `Stage 5 ${role} failed on attempt ${roleAttempt}/${maxRoleAttempts} (${launched.error}); retrying`,
        );
        continue;
      }

      const { treeOid: nextTree, changedManifestPaths } = await snapshotWithManifestAwareLockfiles(
        ctx, baseTree, lease.path, { expectedPaths: launched.output.outputFiles },
      );

      if (nextTree !== baseTree) {
        const rejected = await checkManifestPolicy(ctx, nextTree, changedManifestPaths);
        if (rejected.length > 0) {
          previousRoleError = rejected.flatMap((g) => g.findings.map((f) => f.message)).join('; ');
          if (roleAttempt >= maxRoleAttempts) {
            throw new Error(`Stage 5 ${role} violated manifest policy: ${previousRoleError}`);
          }
          ctx.logger.warn(`Stage 5 ${role} rejected before promotion: ${previousRoleError}; retrying`);
          continue;
        }
        const diffs = await ctx.gitRepo.diffTrees(baseTree, nextTree);
        const promoted = await ctx.gitRepo.promote(ctx.ledger, {
          generation,
          planHash: runPlanHash,
          kind: 'stage',
          expectedParentCommit: baseCommit,
          resultTreeOid: nextTree,
          authoredDelta: authoredDeltaFromDiffs(diffs),
          subject: `aamf: stage5 ${role}`,
        });
        activeCommit = promoted.commitOid;
        activeTree = promoted.treeOid;
      }
      break;
    } finally {
      await lease.release();
    }
  }

  // Re-verify build, lint, test, and oracle with bounded Stage 5 resolver repair
  // whenever the role mutated the tree (or when the tree is not yet cold-certified).
  if (activeTree === baseTree && hasColdCertificationOnTree(ctx, generation, activeTree)) {
    const cachedOracleStatus = detectOracleStatusFromLedger(ctx, generation, activeTree);
    return {
      commitOid: activeCommit,
      treeOid: activeTree,
      operatorOraclePassed: cachedOracleStatus.operatorOraclePassed,
      synthesizedOracleVerified: cachedOracleStatus.synthesizedOracleVerified,
    };
  }

  const scopeLabel = `final-${role}`;

  for (let attempt = 1; attempt <= maxRoleAttempts; attempt++) {
    let verifyRes = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
      stage: 5,
      warmCache: attempt > 1 && hasCacheSeed,
      parentSpanId: roleSpanId,
    });
    await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

    if (ctx.signal?.aborted) {
      throw new Error(`Stage 5 post-${role} verification cancelled`);
    }

    if (verifyRes.passed) {
      if (attempt > 1 && hasCacheSeed && !hasColdCertificationOnTree(ctx, generation, activeTree)) {
        const coldRes = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
          stage: 5,
          warmCache: false,
          parentSpanId: roleSpanId,
        });
        await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
        if (ctx.signal?.aborted) {
          throw new Error(`Stage 5 post-${role} verification cancelled`);
        }
        if (coldRes.passed) {
          return {
            commitOid: activeCommit,
            treeOid: activeTree,
            operatorOraclePassed: coldRes.operatorOraclePassed,
            synthesizedOracleVerified: coldRes.synthesizedOracleVerified,
          };
        }
        verifyRes = coldRes;
      } else {
        return {
          commitOid: activeCommit,
          treeOid: activeTree,
          operatorOraclePassed: verifyRes.operatorOraclePassed,
          synthesizedOracleVerified: verifyRes.synthesizedOracleVerified,
        };
      }
    }

    const pack = buildDiagnosticPack(verifyRes.results);
    if (attempt >= maxRoleAttempts) {
      throw new Error(
        `Stage 5 post-${role} verification failed after ${maxRoleAttempts} attempt(s): ${pack.summary}`,
      );
    }

    const repairLease = await ctx.worktreePool.acquire(activeCommit, {
      leaseId: `stage5-resolver-${scopeLabel}-a${attempt}-${randomUUID().slice(0, 6)}`,
      ...(hasCacheSeed ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey } : {}),
    });
    try {
      const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
      const prompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        ...(workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: {
          extraSections: {
            'Stage 5 Post-Finalization Repair Contract': [
              `The Stage 5 \`${role}\` pass introduced a build, lint, test, or oracle regression.`,
              'Fix the regression cleanly while preserving the finalization changes and all existing tests/oracles. **Do NOT emit `apiChangeRequest`.**',
            ].join('\n'),
          },
        },
        diagnosticPack: {
          attempt,
          reason: `Stage 5 post-${role} verification failed (attempt ${attempt}/${maxRoleAttempts})`,
          commandOutput: formatFullStage4Diagnostics(verifyRes.results, MAX_STAGE5_REPAIR_DIAG_CHARS) || pack.summary,
          findings: pack.findings,
        },
      });
      const resolved = await runWithSpan(
        ctx,
        {
          stage: 5,
          kind: 'stage5-resolver',
          parentSpanId: roleSpanId,
          label: `Stage 5 post-${role} repair ${attempt}`,
          meta: { scopeLabel, attempt },
        },
        async () => {
          ctx.progress.notify();
          return ctx.launcher.launch({
            role: 'resolver',
            stage: 'stage5',
            generation,
            taskId: `stage5-${scopeLabel}-repair-a${attempt}`,
            prompt,
            cwd: repairLease.path,
            writableDirs: [repairLease.path, ...(repairLease.cacheDir ? [repairLease.cacheDir] : [])],
            readOnlyDirs: [ctx.spec.source.path],
            attempt,
            mcpServers: ctx.getMcpServers(),
            signal: ctx.signal,
            extraEnv: repairLease.env,
          });
        },
      );
      if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
        throw new Error(`Stage 5 post-${role} repair cancelled: ${resolved.error}`);
      }
      if (!resolved.ok && !(resolved.errorKind === 'semantic' && resolved.output)) {
        throw new Error(`Stage 5 post-${role} repair failed: ${resolved.error}`);
      }
      const snap = await snapshotWithManifestAwareLockfiles(ctx, activeTree, repairLease.path, {
        findings: verifyRes.results.flatMap((g) => g.findings),
      });
      if (snap.treeOid === activeTree) {
        throw new Error(`Stage 5 post-${role} verification failed (resolver produced zero edits): ${pack.summary}`);
      }
      const rejected = await checkManifestPolicy(ctx, snap.treeOid, snap.changedManifestPaths);
      if (rejected.length > 0) {
        const message = rejected.flatMap((g) => g.findings.map((f) => f.message)).join('; ');
        throw new Error(`Stage 5 post-${role} repair violated manifest policy: ${message}`);
      }
      const diffs = await ctx.gitRepo.diffTrees(activeTree, snap.treeOid);
      const promoted = await ctx.gitRepo.promote(ctx.ledger, {
        generation,
        planHash: runPlanHash,
        kind: 'repair',
        expectedParentCommit: activeCommit,
        resultTreeOid: snap.treeOid,
        authoredDelta: authoredDeltaFromDiffs(diffs),
        subject: `aamf: stage5 post-${role} repair attempt ${attempt}`,
      });
      activeCommit = promoted.commitOid;
      activeTree = promoted.treeOid;
    } finally {
      await repairLease.release();
    }
  }

  throw new Error(`Stage 5 post-${role} verification failed after ${maxRoleAttempts} attempt(s)`);
}

/**
 * Execute Stage 5: Cross-Unit Parity Audit, Certification & Finalization
 * (`safe/verified` → `safe/final`).
 */
export async function runStage5(ctx: PipelineContext): Promise<Stage5Output> {
  return runWithSpan(
    ctx,
    { stage: 5, kind: 'stage', label: 'Stage 5: Cross-Unit Parity Audit & Finalization' },
    (stageSpanId) => runStage5Impl(ctx, stageSpanId),
  );
}

async function runStage5Impl(ctx: PipelineContext, stageSpanId: string): Promise<Stage5Output> {
  ctx.progress.setStage(5, 'Stage 5: Cross-Unit Parity Audit & Finalization');
  await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
  ctx.logger.info('Starting Stage 5: Cross-Unit Parity Audit, Certification & Finalization');

  const generation = ctx.getGeneration();
  const maxAttempts = ctx.spec.verification.maxConvergenceRounds;
  const boundary = parseStopBoundary(ctx.until);

  let verifiedCommit = await ctx.gitRepo.getTipCommit();
  let verifiedTree = await ctx.gitRepo.getCommitTree(verifiedCommit);

  const existingVerifiedSp = ctx.ledger.getSafePoint('verified');
  const rewoundToVerified =
    ctx.fromSafePoint === 'verified'
    && existingVerifiedSp !== undefined
    && existingVerifiedSp.treeOid === verifiedTree;
  const alreadyAtCurrentGenVerified =
    existingVerifiedSp !== undefined
    && existingVerifiedSp.treeOid === verifiedTree
    && (existingVerifiedSp.generation === generation || rewoundToVerified);

  let operatorOraclePassed = false;
  let synthesizedOracleVerified = false;
  let verifiedAuditShards: readonly Stage5AuditShardSnapshot[] = [];
  let unitCerts: UnitCertificate[] = ctx.ledger
    .listUnits()
    .map((u) => u.cert)
    .filter((c): c is UnitCertificate => c !== undefined);

  let finalCommit = verifiedCommit;
  let finalTree = verifiedTree;
  let finalOperatorOraclePassed = operatorOraclePassed;
  let finalSynthesizedOracleVerified = synthesizedOracleVerified;
  const stoppedAtVerified = boundary.kind === 'verified';
  let stage5Output: Stage5Output | undefined;

  const topStage5Flow = defineFlow<PipelineContext>(
    STAGE5_TOP_FLOW_ID,
    [
      // Step 1: Certified cross-unit parity audit -> safe/verified
      step<PipelineContext>({
        id: 'stage5-verified-certification',
        name: 'Stage 5: Cross-Unit Parity Audit & safe/verified',
        run: async () => {
          if (alreadyAtCurrentGenVerified) {
            const sourceGen = existingVerifiedSp.generation;
            if (rewoundToVerified && sourceGen !== generation) {
              const priorPassingGates = ctx.ledger
                .listGateResults({ generation: sourceGen, treeOid: verifiedTree })
                .filter((row) => row.passed);
              if (priorPassingGates.length > 0) {
                recordStageGates(
                  ctx,
                  5,
                  generation,
                  'verified',
                  priorPassingGates.map((row) => ({
                    gateName: row.gateName,
                    tier: 3 as const,
                    passed: true,
                    treeOid: row.treeOid,
                    durationMs: 0,
                    findings: [],
                    evidence: {
                      ...(row.evidence ?? {}),
                      carriedFromGeneration: sourceGen,
                    },
                  })),
                );
              }
              const refreshedSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
                generation,
                name: 'verified',
                kind: 'stage',
                commitOid: verifiedCommit,
                treeOid: verifiedTree,
                unitCerts,
              });
              ctx.progress.onSafePointRecorded(refreshedSp.name, refreshedSp.kind);
              await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
            }
            const detected = detectOracleStatusFromLedger(ctx, generation, verifiedTree);
            operatorOraclePassed = detected.operatorOraclePassed;
            synthesizedOracleVerified = detected.synthesizedOracleVerified;
            finalCommit = verifiedCommit;
            finalTree = verifiedTree;
            finalOperatorOraclePassed = operatorOraclePassed;
            finalSynthesizedOracleVerified = synthesizedOracleVerified;
            ctx.logger.info(
              `Stage 5 resuming directly after already-certified safe/verified on tree ${verifiedTree.slice(0, 12)}`,
            );
            return { verifiedCommit, verifiedTree, skipped: true };
          }

          // Rewinding to safe/oracle restores the unit certificates, but the
          // obligation projection may still contain a later tree's verdicts.
          const provisional = new Set(unitCerts.flatMap((cert) =>
            (cert.openAuditDebt ?? []).map((f) => `audit-debt:${cert.unitId}:${f.id}`),
          ));
          for (const ob of ctx.obligationLedger.list({ kind: 'audit-debt' })) {
            if (ob.status !== 'open' && (provisional.has(ob.id) || ob.id.startsWith('routed-audit:'))) {
              ctx.ledger.upsertObligation(generation, ctx.obligationLedger.reopen(ob.id));
            }
          }

          const priorVerifiedRounds = countPriorStageRounds({
            ctx,
            stage: 5,
            generation,
            scopeLabel: 'verified',
            excludeSpanId: stageSpanId,
            roundSpanKind: 'stage5-round',
            actionSpanKinds: STAGE5_ACTION_SPAN_KINDS,
            filterActionScope: true,
          });
          if (priorVerifiedRounds > 0) {
            ctx.logger.info(
              `Stage 5 resuming after ${priorVerifiedRounds} prior round(s); per-invocation budget is ${maxAttempts} round(s)`,
            );
          }

          const verifiedConvergence = await runStage5AuditConvergenceLoop({
            ctx,
            scopeLabel: 'verified',
            initialCommit: verifiedCommit,
            initialTree: verifiedTree,
            maxAttempts,
            priorRounds: priorVerifiedRounds,
            parentSpanId: stageSpanId,
            emitRoundSpans: true,
            auditFailurePrefix: 'Stage 5 cross-unit audit failed before safe/verified',
            verifyFailurePrefix: 'Stage 5 cold-cache verification failed before safe/verified',
            stallPrefix: 'Stage 5 convergence stalled',
          });

          verifiedCommit = verifiedConvergence.commitOid;
          verifiedTree = verifiedConvergence.treeOid;
          operatorOraclePassed = verifiedConvergence.operatorOraclePassed;
          synthesizedOracleVerified = verifiedConvergence.synthesizedOracleVerified;
          verifiedAuditShards = verifiedConvergence.auditShards;

          ctx.ledger.deleteFlowSnapshot(generation, stage5ScopeFlowId('verified'));
          // Seed `final` Cadre checkpoint state with `verified`'s shard snapshots
          // so both same-session finalization and `--until verified` + `resume` carry them cleanly.
          if (verifiedAuditShards.length > 0) {
            flushStageCheckpointMetadata({
              ctx,
              generation,
              flowId: stage5ScopeFlowId('final'),
              metadataKey: STAGE5_STATE_METADATA_KEY,
              state: Stage5FlowStateSchema.parse({ auditShards: [...verifiedAuditShards] }),
            });
          }

          settleRemainingObligations(ctx, verifiedTree, operatorOraclePassed, verifiedAuditShards);
          const closure = ctx.obligationLedger.assertClosed();
          if (!closure.closed) {
            throw new Error(
              `Stage 5 Obligation Ledger not closed before safe/verified: ${closure.open} open (${closure.openIds.join(', ')})`,
            );
          }

          unitCerts = ctx.ledger
            .listUnits()
            .map((u) => u.cert)
            .filter((c): c is UnitCertificate => c !== undefined);

          const unsettledUnits = openAuditDebtUnits(unitCerts, ctx.obligationLedger.list());
          if (unsettledUnits.length > 0) {
            throw new Error(
              `Stage 5 cannot certify safe/verified while provisional unit(s) carry unwaived open audit debt: ${unsettledUnits.join(', ')}`,
            );
          }

          const verifiedSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
            generation,
            name: 'verified',
            kind: 'stage',
            commitOid: verifiedCommit,
            treeOid: verifiedTree,
            unitCerts,
          });
          ctx.progress.onSafePointRecorded(verifiedSp.name, verifiedSp.kind);
          await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);

          finalCommit = verifiedCommit;
          finalTree = verifiedTree;
          finalOperatorOraclePassed = operatorOraclePassed;
          finalSynthesizedOracleVerified = synthesizedOracleVerified;
          return { verifiedCommit, verifiedTree };
        },
      }),

      // Step 2: Post-safe/verified Finalization guarded by Cadre catchError rollback
      ...(!stoppedAtVerified
        ? [
            step<PipelineContext>({
              id: 'stage5-finalization',
              name: 'Stage 5: Finalization & safe/final',
              dependsOn: ['stage5-verified-certification'],
              run: async () => {
                let finalizationSucceeded = false;
                let finalizationError: Error | undefined;

                const finalizationNodes = [
                  step<PipelineContext>({
                    id: 'stage5-final-e2e-tester',
                    name: 'Stage 5: e2e-tester',
                    run: async () => {
                      const e2eRes = await runFinalizationRole(
                        ctx,
                        'e2e-tester',
                        'Author and execute cross-unit end-to-end integration tests.',
                        stageSpanId,
                      );
                      finalCommit = e2eRes.commitOid;
                      finalTree = e2eRes.treeOid;
                      finalOperatorOraclePassed = e2eRes.operatorOraclePassed;
                      finalSynthesizedOracleVerified = e2eRes.synthesizedOracleVerified;
                      return e2eRes;
                    },
                  }),
                  step<PipelineContext>({
                    id: 'stage5-final-doc-writer',
                    name: 'Stage 5: doc-writer',
                    dependsOn: ['stage5-final-e2e-tester'],
                    run: async () => {
                      const docRes = await runFinalizationRole(
                        ctx,
                        'doc-writer',
                        'Generate migration documentation, architecture overview, and usage notes.',
                        stageSpanId,
                      );
                      finalCommit = docRes.commitOid;
                      finalTree = docRes.treeOid;
                      finalOperatorOraclePassed = docRes.operatorOraclePassed;
                      finalSynthesizedOracleVerified = docRes.synthesizedOracleVerified;
                      return docRes;
                    },
                  }),
                  ...(ctx.spec.pipeline.polish.enabled
                    ? [
                        step<PipelineContext>({
                          id: 'stage5-final-refactorer',
                          name: 'Stage 5: refactorer',
                          dependsOn: ['stage5-final-doc-writer'],
                          run: async () => {
                            const polishRes = await runFinalizationRole(
                              ctx,
                              'refactorer',
                              'Perform idiomatic refactoring pass preserving all tests and oracle behavior.',
                              stageSpanId,
                            );
                            finalCommit = polishRes.commitOid;
                            finalTree = polishRes.treeOid;
                            finalOperatorOraclePassed = polishRes.operatorOraclePassed;
                            finalSynthesizedOracleVerified = polishRes.synthesizedOracleVerified;
                            return polishRes;
                          },
                        }),
                      ]
                    : []),
                  step<PipelineContext>({
                    id: 'stage5-final-audit',
                    name: 'Stage 5: Final Cross-Unit Audit',
                    dependsOn: [
                      ctx.spec.pipeline.polish.enabled
                        ? 'stage5-final-refactorer'
                        : 'stage5-final-doc-writer',
                    ],
                    run: async () => {
                      if (finalTree !== verifiedTree) {
                        const finalConvergence = await runStage5AuditConvergenceLoop({
                          ctx,
                          scopeLabel: 'final',
                          initialCommit: finalCommit,
                          initialTree: finalTree,
                          maxAttempts: Math.max(1, 1 + ctx.spec.verification.maxFinalRetries),
                          parentSpanId: stageSpanId,
                          emitRoundSpans: false,
                          ...(verifiedAuditShards.length > 0
                            ? { initialAuditShards: verifiedAuditShards }
                            : {}),
                          resetInvalidatedShardsFromTree: verifiedTree,
                          auditFailurePrefix: 'Stage 5 final cross-unit audit failed',
                          verifyFailurePrefix: 'Stage 5 final verification failed',
                          stallPrefix: 'Stage 5 final cross-unit audit failed (convergence stalled)',
                        });
                        finalCommit = finalConvergence.commitOid;
                        finalTree = finalConvergence.treeOid;
                        finalOperatorOraclePassed = finalConvergence.operatorOraclePassed;
                        finalSynthesizedOracleVerified = finalConvergence.synthesizedOracleVerified;
                      }
                      ctx.ledger.deleteFlowSnapshot(generation, stage5ScopeFlowId('final'));
                      finalizationSucceeded = true;
                      return { finalCommit, finalTree };
                    },
                  }),
                ];

                const finalizationFlow = defineFlow<PipelineContext>('stage5-finalization', [
                  catchError<PipelineContext>({
                    id: 'stage5-finalization-guard',
                    try: finalizationNodes,
                    catch: (_execCtx, err) => {
                      finalizationError =
                        err instanceof FlowExecutionError && err.cause instanceof Error ? err.cause : err;
                      return { failed: true };
                    },
                    finally: [
                      step<PipelineContext>({
                        id: 'stage5-finalization-rollback-if-needed',
                        run: async () => {
                          if (!finalizationSucceeded) {
                            await rollbackIntegrationToTree(ctx, verifiedTree, 'final', {
                              stage: 5,
                              clearScopeState: true,
                              throwOnFailure: false,
                            });
                          }
                        },
                      }),
                    ],
                  }),
                ]);

                const finalRunner = new FlowRunner<PipelineContext>();
                const finalFlowRes = await finalRunner.run(finalizationFlow, ctx, { signal: ctx.signal });
                if (finalizationError) {
                  throw finalizationError;
                }
                if (!finalizationSucceeded || finalFlowRes.status === 'cancelled' || ctx.signal?.aborted) {
                  if (finalFlowRes.error) {
                    throw finalFlowRes.error.cause instanceof Error
                      ? finalFlowRes.error.cause
                      : finalFlowRes.error;
                  }
                  throw new Error('Stage 5 finalization cancelled');
                }

                const finalSp = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
                  generation,
                  name: 'final',
                  kind: 'stage',
                  commitOid: finalCommit,
                  treeOid: finalTree,
                  unitCerts,
                });
                ctx.progress.onSafePointRecorded(finalSp.name, finalSp.kind);
                return { finalCommit, finalTree };
              },
            }),
          ]
        : []),

      // Step 3: Compute AssuranceLevel & write ReportGenerator reports
      step<PipelineContext>({
        id: 'stage5-write-reports',
        name: 'Stage 5: Compute Assurance & Write Reports',
        dependsOn: [stoppedAtVerified ? 'stage5-verified-certification' : 'stage5-finalization'],
        run: async () => {
          const reportGenerator = new ReportGenerator();
          const reportsDir = join(ctx.stateDir, 'reports');
          const mergeMetrics = ctx.mergeQueue.getMetrics();
          const progressSnap = ctx.progress.getSnapshot();

          const written = await reportGenerator.writeReports(reportsDir, {
            projectName: ctx.spec.projectName,
            ledger: ctx.ledger,
            obligationLedger: ctx.obligationLedger,
            gitRepo: ctx.gitRepo,
            finalTreeOid: finalTree,
            wallTimeMs: progressSnap.wallTimeMs,
            mergeQueueMetrics: mergeMetrics,
            effectiveParallelWidth: ctx.frozenPlan?.effectiveParallelWidth ?? 0,
            serializationRatio: ctx.frozenPlan?.serializationRatio ?? 0,
            operatorOraclePassed: finalOperatorOraclePassed,
            synthesizedOracleVerified: finalSynthesizedOracleVerified,
          });

          const gateRows = ctx.ledger.listGateResults({ generation, treeOid: finalTree });
          const assurance = explainAssuranceLevel({
            finalTreeOid: finalTree,
            gateResults: gateRows.map((row) => ({
              gateName: row.gateName,
              tier: 3,
              passed: row.passed,
              treeOid: row.treeOid,
              durationMs: row.durationMs,
              findings: row.findings,
              ...(row.evidence !== undefined ? { evidence: row.evidence } : {}),
              ...(row.deferred ? { deferred: true } : {}),
            })),
            obligationClosure: ctx.obligationLedger.assertClosed(),
            operatorOraclePassed: finalOperatorOraclePassed,
            synthesizedOracleVerified: finalSynthesizedOracleVerified,
            openAuditDebtUnits: openAuditDebtUnits(unitCerts, ctx.obligationLedger.list()),
          });

          if (!stoppedAtVerified) {
            ctx.ledger.updateRunStatus(generation, 'completed');
          }
          await ctx.progress.writeSnapshot(ctx.stateDir);

          stage5Output = {
            verifiedCommit,
            verifiedTree,
            finalCommit,
            finalTree,
            assuranceLevel: assurance.level,
            assuranceReasons: assurance.reasons,
            report: written.report,
            reportJsonPath: written.jsonPath,
            reportMarkdownPath: written.markdownPath,
            stoppedAtVerified,
          };
          return stage5Output;
        },
      }),
    ],
    'Stage 5 top-level Cadre certification, finalization, and reporting flow',
  );

  await runCadreFlowUnwrapped(topStage5Flow, ctx, {
    cancelMessage: 'Stage 5 cancelled',
  });

  ctx.stage5 = stage5Output!;
  return stage5Output!;
}
