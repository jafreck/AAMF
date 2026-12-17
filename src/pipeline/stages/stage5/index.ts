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
 *       2. `stage5-finalization` (`e2e-tester` → `doc-writer` →
 *          `final` audit, guarded by Cadre `catchError` rollback
 *          to `safe/verified`)
 *       3. `stage5-write-reports` (`safe/final` + `ReportGenerator`)
 *
 * @module pipeline/stages/stage5
 */

import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { getMigrationPolicy, MAX_AUDIT_BURNDOWN_ROUNDS } from '../../../policy/index.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  FlowExecutionError, catchError, defineFlow, loop, step, type FlowCheckpointSnapshot, type FlowExecutionContext, } from '@cadre-dev/framework/flow';
import { E2eSuiteRecordSchema, type E2eTesterOutput } from '../../../agents/index.js';
import { ReportGenerator } from '../../../observability/report.js';
import {
  Stage5AuditShardSnapshotSchema, Stage5FlowStateSchema, type GateFinding, type GateResult, type RemediationBatch, type RemediationFindingAttempt, type Stage5AuditShardSnapshot, type Stage5FlowState, type Stage5InvalidFinding, type Stage5ResolverFeedback, type UnitCertificate, } from '../../../spec/contracts.js';
import {
  buildDiagnosticPack, findMatchingObligationWaiver, isBlockingFinding, openAuditDebtUnits, type ClosureReport, } from '../../../verification/index.js';
import {
  ConvergenceRounds, readIntegrationTip, hasBehavioralOracleOnTree, flushStageCheckpointMetadata, hasColdCertificationOnTree, verificationProfileId, prepareStageCheckpointForResume, recordStageGates, resolveConvergenceCacheKey, rollbackIntegrationToTree, runCadreFlowUnwrapped, runFullVerification, type FullVerifyOutcome, } from '../../convergence/helpers.js';
import { checkManifestPolicy, snapshotWithManifestAwareLockfiles } from '../../convergence/policy.js';
import {
  buildSourceContextSection, resumeRemediationBatch, startRemediationBatch, } from '../../convergence/remediation.js';
import { formatFullStage4Diagnostics } from '../../../verification/workspace/diagnostics.js';
import {
  assertStage5E2eTestPaths, collectStage4DiffHotspotFiles, collectStage5UnitAuditFiles, createStage5CrossUnitAuditState, didChangesInvalidateShard, filterStage5E2eTestEdits, hydrateStage5AuditState, runShardedCrossUnitAudit, runStage5DiffConfirmation, serializeStage5AuditState, stage5E2eTestPath, synthesizeStage5PassingAuditGateResult, type Stage5CrossUnitAuditState, } from './audit.js';
import {
  launchStageAgent, authoredDeltaFromDiffs, buildStage4WorkspaceUnitPrefix, parseStopBoundary, type Stage5Output } from '../../types.js';
import { LedgerCheckpointAdapter } from '../../runtime/checkpoint-adapter.js';
import { normalizeRepoRelativePath } from '../../../workspace/paths.js';

export const STAGE5_TOP_FLOW_ID = 'aamf-migration/stage5';
export const STAGE5_STATE_METADATA_KEY = 'stage5State';
export const STAGE5_FINALIZATION_FLOW_ID = 'stage5-finalization';
export const STAGE5_FINALIZATION_METADATA_KEY = 'stage5Finalization';
export const MAX_STAGE5_ZERO_BURNDOWN_ROUNDS = MAX_AUDIT_BURNDOWN_ROUNDS;

export function stage5ScopeFlowId(scopeLabel: string): string {
  return `aamf-migration/stage5/${scopeLabel}`;
}

const MAX_STAGE5_COLD_REPAIR_ATTEMPTS = 2;
const MAX_STAGE5_REPAIR_DIAG_CHARS = 16_000;

function hasOpenBlockingFindings(findings: readonly GateFinding[]): boolean {
  return findings.some(isBlockingFinding);
}

function countCriticalFindings(findings: readonly GateFinding[]): number {
  return findings.filter((finding) => finding.severity === 'critical').length;
}

function allShardsPassed(auditState: Stage5CrossUnitAuditState): boolean {
  for (const st of auditState.shardStates.values()) {
    if (!st.lastPassed) return false;
  }
  return true;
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
  ctx: Pick<PipelineContext, 'migrationPolicy'> = {},
): EvaluateStage5BurndownResult {
  return getMigrationPolicy(ctx).repair.auditBurndown(input);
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

function stage5ObligationClosure(ctx: PipelineContext, treeOid: string): ClosureReport {
  const certs = ctx.ledger.listUnits().flatMap((unit) => unit.cert ? [unit.cert] : []);
  const unitTrees = new Map(certs.map((cert) => [cert.unitId, cert.treeOid]));
  const historical = new Map(ctx.ledger.listSafePoints().flatMap((point) =>
    point.unitCerts.map((cert) => [cert.treeOid, cert.unitId] as const),
  ));
  // Extra arguments are consumed by the observability closure API when present;
  // the fallback below keeps standalone lifecycle branches compatible.
  const assertClosed = Reflect.get(ctx.obligationLedger, 'assertClosed') as (...args: unknown[]) => ClosureReport;
  const closure = Reflect.apply(assertClosed, ctx.obligationLedger, [treeOid, unitTrees, historical]) as ClosureReport;
  const validSource = (id: string): boolean => {
    const ob = ctx.obligationLedger.get(id);
    if (ob?.kind !== 'source-file' || !ob.evidenceTreeOid) return false;
    const current = ob.unitId ? unitTrees.get(ob.unitId) : [...unitTrees.values()].find((tree) => tree === ob.evidenceTreeOid);
    const historicalUnit = historical.get(ob.evidenceTreeOid);
    return ob.evidenceTreeOid === current || Boolean(historicalUnit && unitTrees.has(historicalUnit)
      && (ob.unitId === undefined || ob.unitId === historicalUnit));
  };
  const mismatchedTreeIds = closure.mismatchedTreeIds.filter((id) => !validSource(id));
  return { ...closure, closed: closure.open === 0 && mismatchedTreeIds.length === 0, mismatchedTreeIds };
}

function assertStage5FinalObligations(ctx: PipelineContext, finalTree: string): void {
  const closure = stage5ObligationClosure(ctx, finalTree);
  if (!closure.closed) {
    throw new Error(`Stage 5 Obligation Ledger not closed for safe/final: ${closure.open} open (${closure.openIds.join(', ')}); ${closure.mismatchedTreeIds.length} mismatched (${closure.mismatchedTreeIds.join(', ')})`);
  }
  const ledgerRows = ctx.ledger.listObligations();
  const inMemory = new Map(ctx.obligationLedger.list().map((ob) => [ob.id, ob]));
  const ledgerIds = new Set(ledgerRows.map((ob) => ob.id));
  const divergent = ledgerRows.filter((ob) => {
    const current = inMemory.get(ob.id);
    return !current || current.status !== ob.status || current.evidenceTreeOid !== ob.evidenceTreeOid;
  }).map((ob) => ob.id);
  divergent.push(...[...inMemory.keys()].filter((id) => !ledgerIds.has(id)));
  if (divergent.length > 0) {
    throw new Error(`Stage 5 SQLite obligation projection diverged from safe/final closure: ${divergent.join(', ')}`);
  }
}

function rebindFinalObligations(ctx: PipelineContext, finalTree: string): void {
  for (const ob of ctx.obligationLedger.list({ status: 'discharged' })) {
    if (ob.kind === 'source-file' || !ob.evidenceTreeOid || ob.evidenceTreeOid === finalTree) continue;
    const updated = ctx.obligationLedger.discharge(ob.id, finalTree, ob.evidence);
    ctx.ledger.upsertObligation(ctx.getGeneration(), updated);
  }
}

interface Stage5AuditConvergenceOptions {
  readonly ctx: PipelineContext;
  readonly scopeLabel: 'verified' | 'final';
  readonly initialCommit: string;
  readonly initialTree: string;
  readonly parentSpanId?: string;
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
          return launchStageAgent(ctx, {
            role: 'resolver',
            stage: 5,
            generation,
            taskId: `stage5-cold-repair-${scopeLabel}-r${round}-a${attempt}`,
            prompt,
            workspace: { path: lease.path, env: lease.env },
            attempt,
            retryKind: 'localized-fix',
          });
        },
      );

      const disposition = getMigrationPolicy(ctx).repair.disposition({
        ...resolved, cancelled: ctx.signal?.aborted, mode: 'bounded',
      });
      if (disposition === 'cancelled') {
        throw new Error(`Stage 5 cold-cache repair (${scopeLabel}) cancelled: ${resolved.ok ? 'cancelled' : resolved.error}`);
      }
      if (disposition === 'skip') {
        ctx.logger.warn(
          `Stage 5 cold-cache repair attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS} skipped: ${resolved.ok ? 'resolver skipped' : resolved.error}`,
        );
        continue;
      }
      if (disposition === 'reject-api') {
        ctx.logger.warn(`Stage 5 cold-cache repair attempt ${attempt}/${MAX_STAGE5_COLD_REPAIR_ATTEMPTS} rejected apiChangeRequest`);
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
    parentSpanId,
    auditFailurePrefix,
    verifyFailurePrefix,
    stallPrefix,
  } = options;

  const rounds = new ConvergenceRounds(ctx, scopeLabel, parentSpanId);
  const { priorRounds, maxAttempts } = rounds;
  const generation = ctx.getGeneration();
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
  let resolverFeedback: Stage5ResolverFeedback[] = [...flowState.resolverFeedback];
  let lastAuditedTree: string | undefined = flowState.lastAuditedTree;
  let auditResult: GateResult | undefined =
    flowState.lastAuditedTree === activeTree ? flowState.lastAuditResult : undefined;
  let consecutiveZeroBurndownRounds = flowState.consecutiveZeroBurndownRounds;
  let previousOpenBlockingCount = flowState.previousOpenBlockingCount;
  let previousOpenCriticalCount = flowState.previousOpenCriticalCount;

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

  const buildFlowStateSnapshot = (batchToSave?: RemediationBatch): Stage5FlowState => {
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

  const persistBatch = (batch: RemediationBatch): void => {
    if (discoveryPass === 1 && batch.lastPromotedTree !== batch.preBatchTree) pass1PromotedEdits = true;
    persistState(batch);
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
          const activeBatch = flowState.activeBatch;
          if (!activeBatch) {
            persistState(undefined, false);
            return { resumed: false };
          }
          ({ activeCommit, activeTree } = await readIntegrationTip(ctx));
          const batchPreTree = preRoundTree ?? activeBatch.preBatchTree;
          const resumed = await resumeRemediationBatch({
            ctx, stage: 5, scopeLabel, commitOid: activeCommit, treeOid: activeTree,
            findingHistory, onPersist: persistBatch, parentSpanId,
          }, activeBatch);
          if (resumed) {
            preRoundTree = batchPreTree;
            activeCommit = resumed.commitOid;
            activeTree = resumed.treeOid;
            resolverFeedback.push(...resumed.resolverFeedback);
            const promoted = resumed.promotedCount > 0 || activeTree !== batchPreTree;
            if (discoveryPass === 1 && promoted) pass1PromotedEdits = true;
            if (promoted || resumed.resolverFeedback.length > 0) needsConfirmation = true;
          }
          persistState(undefined, false);
          return { resumed: resumed !== undefined };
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
              ({ activeCommit, activeTree } = await readIntegrationTip(ctx));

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

              if (targetPass === 1) pass1StartTree = activeTree;
              await refreshShardMembership();
              rounds.begin(targetPass);
              const discoverRoundSpanId = rounds.spanId;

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
                      attempt: rounds.globalRound,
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
                      operatorOraclePassed: hasBehavioralOracleOnTree(ctx, generation, activeTree),
                      attempt: Math.max(1, rounds.globalRound),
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
                    `Stage 5 cross-unit discovery (${scopeLabel}) cancelled (${rounds.label})`,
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

                rounds.end('ok');
                return {
                  discoveryPass,
                  passed: openFindings.length === 0,
                  findingCount: openFindings.length,
                };
              } catch (err) {
                rounds.end(ctx.signal?.aborted ? 'cancelled' : 'failed', err instanceof Error ? err.message : String(err));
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
            while: () => hasOpenBlockingFindings(openFindings) && rounds.sessionAttempt < maxAttempts,
            do: [
              // 2b-i: $0 deterministic connected-component partitioning + parallel CoW remediation
              step<PipelineContext>({
                id: 'stage5-remediate',
                name: `Stage 5 (${scopeLabel}): Deterministic Partition & Verify-Before-Promote Remediation`,
                run: async (execCtx) => {
                  currentExecCtx = execCtx;
                  ({ activeCommit, activeTree } = await readIntegrationTip(ctx));

                  const action = getMigrationPolicy(ctx).repair.selectAudit({
                    openBlockingFindings: hasOpenBlockingFindings(openFindings),
                    needsConfirmation,
                  });
                  if (action === 'skip') {
                    return { skipped: true };
                  }

                  rounds.begin();
                  if (action === 'confirm') return { skippedForConfirmation: true };

                  preRoundTree = activeTree;
                  const batchRes = await startRemediationBatch({
                    ctx,
                    stage: 5,
                    scopeLabel,
                    commitOid: activeCommit,
                    treeOid: activeTree,
                    globalRound: rounds.globalRound,
                    blockingFindings: openFindings.filter(isBlockingFinding),
                    findingHistory,
                    onPersist: persistBatch,
                    parentSpanId: rounds.spanId,
                  });
                  activeCommit = batchRes.commitOid;
                  activeTree = batchRes.treeOid;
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
                      `Stage 5 remediation batch ${batchRes.batch.batchId} (${rounds.label}) promoted 0 edits with resolver feedback for ${batchRes.resolverFeedback.reduce((n, f) => n + f.findingIds.length, 0)} contested finding(s); forcing diff-anchored confirmation`,
                    );
                    return { promotedCount: 0, forcedConfirmation: true };
                  }

                  // 0 edits promoted WITHOUT resolverFeedback -> increment stall counter immediately
                  needsConfirmation = false;
                  consecutiveZeroBurndownRounds += 1;
                  persistState();
                  ctx.logger.warn(
                    `Stage 5 remediation batch ${batchRes.batch.batchId} (${rounds.label}) promoted 0 items without resolver feedback — zero-burn-down ${consecutiveZeroBurndownRounds}/${MAX_STAGE5_ZERO_BURNDOWN_ROUNDS}`,
                  );
                  if (consecutiveZeroBurndownRounds >= MAX_STAGE5_ZERO_BURNDOWN_ROUNDS) {
                    const pack = buildDiagnosticPack([
                      makeOpenFindingsDiagnosticGate(scopeLabel, activeTree, openFindings),
                    ]);
                    rounds.end('failed', 'zero-burn-down stall');
                    throw new Error(
                      `${stallPrefix} after ${consecutiveZeroBurndownRounds} consecutive zero-burn-down round(s) (${rounds.label}): ${pack.summary}`,
                    );
                  }
                  rounds.end('ok');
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

                    ({ activeCommit, activeTree } = await readIntegrationTip(ctx));
                    const effectivePreRoundTree = preRoundTree ?? activeTree;
                    const feedbackForConfirm = [...resolverFeedback];

                    const confirmRes = await runStage5DiffConfirmation({
                      ctx,
                      commitOid: activeCommit,
                      treeOid: activeTree,
                      preRoundTree: effectivePreRoundTree,
                      scopeLabel,
                      round: Math.max(1, rounds.globalRound),
                      openFindings,
                      operatorOraclePassed: hasBehavioralOracleOnTree(ctx, generation, activeTree),
                      ...(feedbackForConfirm.length > 0 ? { resolverFeedback: feedbackForConfirm } : {}),
                      parentSpanId: rounds.spanId,
                    });

                    if (ctx.signal?.aborted) {
                      throw new Error(
                        `Stage 5 diff-anchored confirmation (${scopeLabel}) cancelled (${rounds.label})`,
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
                    }, ctx);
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
                        `${stallPrefix} after ${consecutiveZeroBurndownRounds} consecutive zero-burn-down round(s) (${rounds.label}): ${pack.summary}`,
                      );
                    }

                    return {
                      remainingOpen: openFindings.length,
                      confirmedFixed: confirmRes.confirmedFixedIds.length,
                      invalidClosed: confirmRes.newlyInvalidFindings.length,
                      regressionsAdded: confirmRes.newlyAddedRegressions.length,
                    };
                  } finally {
                    rounds.end(ctx.signal?.aborted ? 'cancelled' : 'ok');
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
          ({ activeCommit, activeTree } = await readIntegrationTip(ctx));

          if (hasOpenBlockingFindings(openFindings)) {
            const pack = buildDiagnosticPack([
              makeOpenFindingsDiagnosticGate(scopeLabel, activeTree, openFindings),
            ]);
            throw new Error(
              priorRounds > 0
                ? `${auditFailurePrefix} after ${maxAttempts} attempt(s) (${rounds.label}): ${pack.summary}`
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

            if (!coldVerify.passed) {
              const coldPack = buildDiagnosticPack(coldVerify.results);
              if (rounds.sessionAttempt >= maxAttempts) {
                throw new Error(
                  `${verifyFailurePrefix} after ${maxAttempts} attempt(s) (${rounds.label}): ${coldPack.summary}`,
                );
              }
              ctx.logger.warn(
                `Stage 5 cold-cache verification (${scopeLabel}) failed (${rounds.label}); running bounded in-lease cold repair`,
              );
              const preRepairTree = activeTree;
              const repairRes = await runInLeaseColdRepair({
                ctx,
                commitOid: activeCommit,
                treeOid: activeTree,
                scopeLabel,
                round: Math.max(1, rounds.globalRound),
                initialVerify: coldVerify,
                ...(parentSpanId ? { parentSpanId } : {}),
              });
              if (!repairRes.repaired) {
                throw new Error(
                  `${verifyFailurePrefix} (${rounds.label}): cold-cache verification failed and could not be repaired in-lease: ${coldPack.summary}`,
                );
              }
              activeCommit = repairRes.commitOid;
              activeTree = repairRes.treeOid;
              await refreshShardMembership();
              const postRepairAudit = await runShardedCrossUnitAudit({
                ctx,
                commitOid: activeCommit,
                treeOid: activeTree,
                scopeLabel,
                auditState,
                operatorOraclePassed: hasBehavioralOracleOnTree(ctx, generation, activeTree),
                attempt: Math.max(1, rounds.globalRound + 1),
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

  await rounds.run(stage5ConvergenceFlow, `Stage 5 cross-unit audit (${scopeLabel}) cancelled`);

  if (flowState.converged && auditResult) {
    return {
      commitOid: activeCommit,
      treeOid: activeTree,
      auditResult,
      auditShards: serializeStage5AuditState(auditState),
    };
  }

  throw new Error(`${auditFailurePrefix} after ${maxAttempts} attempt(s)`);
}

type FinalizationRole = 'e2e-tester' | 'doc-writer';

const finalizationIntegrationSchema = z.object({
  commitOid: z.string().min(1),
  treeOid: z.string().min(1),
}).strict();

const e2eProtectionSchema = z.object({
  testPaths: z.array(z.string().min(1)),
  suites: z.array(E2eSuiteRecordSchema),
}).strict();

const e2eEvidenceSchema = e2eProtectionSchema.extend({
  status: z.enum(['failed', 'needs-review']),
  summary: z.string().min(1),
  notes: z.string().optional(),
}).strict();

const finalizationRoleProgressSchema = finalizationIntegrationSchema.extend({
  completed: z.boolean(),
  retry: z.boolean().optional(),
  repairPromoted: z.boolean().optional(),
}).strict();

const finalizationProgressSchema = z.object({
  verifiedCommit: z.string().min(1),
  verifiedTree: z.string().min(1),
  verifiedAuditShards: z.array(Stage5AuditShardSnapshotSchema).optional(),
  e2eEvidence: e2eEvidenceSchema.optional(),
  e2eProtection: e2eProtectionSchema.optional(),
  roles: z.object({
    'e2e-tester': finalizationRoleProgressSchema.optional(),
    'doc-writer': finalizationRoleProgressSchema.optional(),
  }).strict().default({}),
  finalAudit: finalizationIntegrationSchema.optional(),
  rollbackRequired: z.boolean().default(false),
}).strict();

type FinalizationProgress = z.infer<typeof finalizationProgressSchema>;
type FinalizationIntegration = z.infer<typeof finalizationIntegrationSchema>;
type E2eEvidence = z.infer<typeof e2eEvidenceSchema>;
type E2eProtection = z.infer<typeof e2eProtectionSchema>;

const finalizationRoleIds: Record<FinalizationRole, string> = {
  'e2e-tester': 'stage5-final-e2e-tester',
  'doc-writer': 'stage5-final-doc-writer',
};

function finalizationRoleTaskId(role: FinalizationRole): string {
  return `stage5-final-${role}`;
}

function e2eProtection(output: E2eTesterOutput): E2eProtection {
  const paths = new Set<string>();
  const suitePaths = new Set<string>();
  for (const suite of output.suites) {
    const path = normalizeRepoRelativePath(suite.filePath);
    if (path) { suitePaths.add(path); paths.add(path); }
  }
  for (const path of output.outputFiles) {
    const normalized = normalizeRepoRelativePath(path);
    if (normalized && stage5E2eTestPath(normalized)) paths.add(normalized);
  }
  return {
    testPaths: [...paths].sort(),
    suites: output.suites.filter((suite) => {
      const path = normalizeRepoRelativePath(suite.filePath);
      return path !== undefined && suitePaths.has(path);
    }).map((suite) => ({ ...suite, filePath: normalizeRepoRelativePath(suite.filePath)! })),
  };
}

function partialE2eEvidence(output: E2eTesterOutput, protection: E2eProtection): E2eEvidence | undefined {
  if (output.status !== 'failed' && output.status !== 'needs-review') return undefined;
  return {
    ...protection, status: output.status, summary: output.summary,
    ...(output.notes ? { notes: output.notes } : {}),
  };
}

function checkpointedE2eProtection(ctx: PipelineContext): E2eProtection | undefined {
  const row = ctx.ledger.getFlowSnapshot(STAGE5_FINALIZATION_FLOW_ID);
  if (row?.generation !== ctx.getGeneration()) return undefined;
  const raw = (row.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE5_FINALIZATION_METADATA_KEY];
  const parsed = finalizationProgressSchema.safeParse(raw);
  return parsed.success
    ? parsed.data.e2eProtection?.testPaths.length ? parsed.data.e2eProtection : parsed.data.e2eEvidence
    : undefined;
}

/** Fence shared audit/remediation promotions as well as direct Stage 5 resolver repairs. */
function guardedStage5Context(ctx: PipelineContext): PipelineContext {
  const gitRepo = new Proxy(ctx.gitRepo, {
    get(target, key) {
      if (key === 'writeTreeFromDir') {
        return async (...args: Parameters<typeof target.writeTreeFromDir>) => {
          const tree = await target.writeTreeFromDir(...args);
          const protection = checkpointedE2eProtection(ctx);
          if (protection?.testPaths.length) {
            // Shared remediation snapshots candidates before verification; reject there as well as at promotion.
            const tip = await target.getTipCommit();
            const baseTree = await target.getCommitTree(tip);
            await assertStage5E2eTestPaths(ctx, baseTree, tree, protection);
          }
          return tree;
        };
      }
      if (key === 'promote') {
        return async (ledger: Parameters<typeof target.promote>[0], request: Parameters<typeof target.promote>[1]) => {
          if (request.kind === 'repair' || (request.kind === 'stage' && request.taskId === finalizationRoleTaskId('doc-writer'))) {
            const protection = checkpointedE2eProtection(ctx);
            if (protection?.testPaths.length) {
              const baseTree = await target.getCommitTree(request.expectedParentCommit);
              await assertStage5E2eTestPaths(ctx, baseTree, request.resultTreeOid, protection);
            }
          }
          return target.promote(ledger, request);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...ctx, gitRepo };
}

function e2eEvidenceFinding(evidence: E2eEvidence): GateFinding {
  return {
    id: 'e2e-tester:production-defect',
    severity: 'major',
    category: 'e2e-production-defect',
    ...(evidence.testPaths[0] ? { filePath: evidence.testPaths[0] } : {}),
    message: [evidence.summary, evidence.notes].filter(Boolean).join('\n').slice(0, MAX_STAGE5_REPAIR_DIAG_CHARS),
  };
}

function e2eEvidenceSection(evidence: E2eEvidence): string {
  return [
    `The E2E tester reported status="${evidence.status}"; this is not an implicit pass.`,
    `Summary: ${evidence.summary}`,
    ...(evidence.notes ? [`Notes: ${evidence.notes}`] : []),
    `Preserved explicitly reported test paths: ${evidence.testPaths.join(', ') || '(none)'}`,
    ...evidence.suites.map((suite) =>
      `Suite ${suite.name} (${suite.filePath}): ${suite.scenarios.join(', ') || '(no scenarios reported)'}`),
    'Preserve these regression tests and fixtures. Fix the production defect they expose; do not weaken, delete, or skip the tests.',
  ].join('\n').slice(0, MAX_STAGE5_REPAIR_DIAG_CHARS);
}

function finalizationCheckpoint(ctx: PipelineContext): LedgerCheckpointAdapter<PipelineContext> {
  return new LedgerCheckpointAdapter({
    ledger: ctx.ledger, gitRepo: ctx.gitRepo, getExpectedGeneration: () => ctx.getGeneration(),
  });
}

function loadFinalizationProgress(ctx: PipelineContext, verified: FinalizationIntegration): FinalizationProgress {
  const row = ctx.ledger.getFlowSnapshot(STAGE5_FINALIZATION_FLOW_ID);
  if (row?.generation === ctx.getGeneration()) {
    const raw = (row.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE5_FINALIZATION_METADATA_KEY];
    if (raw !== undefined) {
      const parsed = finalizationProgressSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.logger.warn(`Discarding invalid Stage 5 finalization checkpoint state: ${parsed.error.message}`);
        clearFinalizationProgress(ctx);
      } else if (parsed.data.verifiedCommit === verified.commitOid && parsed.data.verifiedTree === verified.treeOid) {
        return parsed.data;
      } else {
        clearFinalizationProgress(ctx);
      }
    }
  }
  return { verifiedCommit: verified.commitOid, verifiedTree: verified.treeOid, roles: {}, rollbackRequired: false };
}

function persistFinalizationProgress(
  ctx: PipelineContext,
  state: FinalizationProgress,
  execCtx?: FlowExecutionContext<PipelineContext>,
): void {
  flushStageCheckpointMetadata({
    ctx, generation: ctx.getGeneration(), flowId: STAGE5_FINALIZATION_FLOW_ID,
    metadataKey: STAGE5_FINALIZATION_METADATA_KEY, state, execCtx,
  });
}

function clearFinalizationProgress(ctx: PipelineContext): void {
  ctx.ledger.deleteFlowSnapshot(ctx.getGeneration(), STAGE5_FINALIZATION_FLOW_ID);
}

/** Recover a promotion committed in Git before Cadre could checkpoint the role. */
async function recoverFinalizationProgress(
  ctx: PipelineContext,
  state: FinalizationProgress,
  verified: FinalizationIntegration,
): Promise<void> {
  const tip = await readIntegrationTip(ctx);
  const latest = state.finalAudit ?? state.roles['doc-writer'] ?? state.roles['e2e-tester'] ?? verified;
  if (tip.activeCommit === latest.commitOid) return;
  if (tip.activeTree === verified.treeOid && (state.roles['doc-writer'] || state.roles['e2e-tester']?.retry)) return;
  if (!await ctx.gitRepo.isAncestor(verified.commitOid, tip.activeCommit)) {
    throw new Error(`Stage 5 finalization integration diverged from safe/verified ${verified.treeOid.slice(0, 12)}`);
  }
  const receipts = (await ctx.gitRepo.listReceiptsSince(verified.commitOid, tip.activeCommit))
    .filter((item) => item.receipt.generation === ctx.getGeneration());
  for (const { commitOid, receipt } of receipts) {
    for (const role of ['e2e-tester', 'doc-writer'] as const) {
      if (receipt.taskId !== finalizationRoleTaskId(role) || receipt.kind !== 'stage') continue;
      if (role === 'doc-writer' && !state.roles['e2e-tester']) {
        state.roles['e2e-tester'] = { ...verified, completed: true };
      }
      const prior = state.roles[role];
      if (prior?.commitOid !== commitOid) {
        state.roles[role] = {
          commitOid, treeOid: receipt.resultTreeOid,
          completed: prior?.completed === true && prior.treeOid === receipt.resultTreeOid,
          ...(prior?.retry ? { retry: true } : {}),
          repairPromoted: false,
        };
      }
    }
  }
  for (const role of ['e2e-tester', 'doc-writer'] as const) {
    const current = state.roles[role];
    if (!current || current.completed) continue;
    const index = receipts.findIndex((item) => item.commitOid === current.commitOid);
    if (index < 0) continue;
    for (const next of receipts.slice(index + 1)) {
      if (next.receipt.taskId === finalizationRoleTaskId(role) && next.receipt.kind === 'repair') {
        state.roles[role] = {
          commitOid: next.commitOid, treeOid: next.receipt.resultTreeOid, completed: false,
          ...(current.retry ? { retry: true } : {}),
          repairPromoted: true,
        };
      } else if (next.receipt.taskId === finalizationRoleTaskId('doc-writer') && role === 'e2e-tester') {
        state.roles[role] = { ...state.roles[role]!, completed: true };
        break;
      } else {
        break;
      }
    }
  }
  const recovered = state.roles['doc-writer'] ?? state.roles['e2e-tester'] ?? verified;
  if (tip.activeCommit !== recovered.commitOid && !state.roles['doc-writer']?.completed) {
    if (tip.activeCommit === verified.commitOid || tip.activeTree === verified.treeOid) return;
    throw new Error(`Stage 5 finalization integration changed without a matching role receipt from safe/verified ${verified.treeOid.slice(0, 12)}`);
  }
}

/** Reapply completed role trees after cleanup, without invoking those roles again. */
async function restoreCompletedFinalizationRoles(
  ctx: PipelineContext,
  state: FinalizationProgress,
  verified: FinalizationIntegration,
): Promise<void> {
  for (const role of ['e2e-tester', 'doc-writer'] as const) {
    const prior = state.roles[role];
    if (!prior || prior.retry) continue;
    const tip = await readIntegrationTip(ctx);
    if (tip.activeTree === prior.treeOid) {
      if (tip.activeCommit !== prior.commitOid) state.roles[role] = { ...prior, commitOid: tip.activeCommit };
      continue;
    }
    if (tip.activeTree !== verified.treeOid && await ctx.gitRepo.isAncestor(prior.commitOid, tip.activeCommit)) continue;
    if (tip.activeTree !== verified.treeOid && (role === 'e2e-tester' || tip.activeTree !== state.roles['e2e-tester']?.treeOid)) {
      throw new Error(`Stage 5 cannot restore completed ${role} from an unrecognized integration tree ${tip.activeTree.slice(0, 12)}`);
    }
    if (await ctx.gitRepo.getCommitTree(prior.commitOid) !== prior.treeOid) {
      throw new Error(`Stage 5 completed ${role} checkpoint does not match its Git tree`);
    }
    const diffs = await ctx.gitRepo.diffTrees(tip.activeTree, prior.treeOid);
    const promoted = await ctx.gitRepo.promote(ctx.ledger, {
      generation: ctx.getGeneration(), planHash: ctx.getRunPlanHash(), kind: prior.repairPromoted ? 'repair' : 'stage',
      taskId: finalizationRoleTaskId(role), expectedParentCommit: tip.activeCommit,
      resultTreeOid: prior.treeOid, authoredDelta: authoredDeltaFromDiffs(diffs),
      subject: `aamf: stage5 ${role} checkpoint replay`,
    });
    state.roles[role] = { ...prior, commitOid: promoted.commitOid, treeOid: promoted.treeOid };
  }
}

function invalidateFinalizationAudit(ctx: PipelineContext, state: FinalizationProgress): void {
  delete state.finalAudit;
  const row = ctx.ledger.getFlowSnapshot(STAGE5_FINALIZATION_FLOW_ID);
  if (row?.generation !== ctx.getGeneration()) return;
  const snapshot = row.snapshot as FlowCheckpointSnapshot<PipelineContext> | undefined;
  if (!snapshot) return;
  const id = `${STAGE5_FINALIZATION_FLOW_ID}/stage5-final-audit`;
  const { [id]: _executionOutput, ...executionOutputs } = snapshot.executionOutputs;
  const { 'stage5-final-audit': _output, ...outputs } = snapshot.outputs;
  ctx.ledger.saveFlowSnapshot(ctx.getGeneration(), STAGE5_FINALIZATION_FLOW_ID, {
    ...snapshot, status: 'running', updatedAt: new Date().toISOString(),
    completedExecutionIds: snapshot.completedExecutionIds.filter((item) => item !== id),
    outputs, executionOutputs,
    metadata: { ...(snapshot.metadata ?? {}), [STAGE5_FINALIZATION_METADATA_KEY]: state },
  });
}

async function runFinalizationRole(
  ctx: PipelineContext,
  role: FinalizationRole,
  description: string,
  parentSpanId?: string,
  promoted?: FinalizationIntegration & { readonly repairPromoted?: boolean },
  onPromotion?: (integration: FinalizationIntegration, repair: boolean) => void,
  onFailure?: () => void,
  e2eEvidence?: E2eEvidence,
  onE2eEvidence?: (evidence: E2eEvidence | undefined, protection?: E2eProtection) => void,
) {
  return runWithSpan(
    ctx,
    {
      stage: 5,
      kind: role === 'e2e-tester' ? 'stage5-e2e' : 'stage5-docs',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Stage 5 ${role}`,
    },
    (roleSpanId) => runFinalizationRoleImpl(ctx, role, description, roleSpanId, promoted, onPromotion, onFailure, e2eEvidence, onE2eEvidence),
  );
}

async function runFinalizationRoleImpl(
  ctx: PipelineContext,
  role: FinalizationRole,
  description: string,
  roleSpanId: string,
  promoted?: FinalizationIntegration & { readonly repairPromoted?: boolean },
  onPromotion?: (integration: FinalizationIntegration, repair: boolean) => void,
  onFailure?: () => void,
  e2eEvidence?: E2eEvidence,
  onE2eEvidence?: (evidence: E2eEvidence | undefined, protection?: E2eProtection) => void,
): Promise<{
  readonly commitOid: string;
  readonly treeOid: string;
}> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxRoleAttempts = 1 + ctx.spec.verification.maxFinalRetries;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const tip = await readIntegrationTip(ctx);
  const baseCommit = promoted?.commitOid ?? tip.activeCommit;
  const baseTree = promoted?.treeOid ?? tip.activeTree;
  const recoveredRepair = promoted?.repairPromoted
    ?? (promoted ? (await ctx.gitRepo.readReceipt(promoted.commitOid)).kind === 'repair' : false);

  let activeCommit = baseCommit;
  let activeTree = baseTree;
  let previousRoleError: string | undefined;

  for (let roleAttempt = 1; !promoted && roleAttempt <= maxRoleAttempts; roleAttempt++) {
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
      const launched = await launchStageAgent(ctx, {
        role,
        stage: 5,
        generation,
        prompt,
        workspace: lease,
        attempt: roleAttempt,
      });

      const output = launched.output;
      if (role === 'e2e-tester' && output && 'suites' in output) {
        const protection = e2eProtection(output);
        e2eEvidence = partialE2eEvidence(output, protection);
        onE2eEvidence?.(e2eEvidence, protection.testPaths.length > 0 ? protection : undefined);
      }
      const partialE2e = role === 'e2e-tester' && e2eEvidence !== undefined;
      if (!launched.ok && !partialE2e) {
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
      if (ctx.signal?.aborted) {
        throw new Error(`Stage 5 ${role} cancelled`);
      }
      if (partialE2e && !launched.ok && launched.errorKind !== 'semantic') {
        throw new Error(`Stage 5 ${role} failed: ${launched.error}`);
      }

      const { treeOid: snapshotTree, changedManifestPaths } = await snapshotWithManifestAwareLockfiles(
        ctx, baseTree, lease.path, { expectedPaths: output?.outputFiles },
      );
      let nextTree = snapshotTree;
      if (partialE2e && e2eEvidence) {
        nextTree = await filterStage5E2eTestEdits(ctx, baseTree, snapshotTree, lease.path, e2eEvidence);
        if (nextTree === baseTree) {
          previousRoleError = `${e2eEvidence.summary}${e2eEvidence.notes ? `: ${e2eEvidence.notes}` : ''} (no explicitly reported E2E test edits)`;
          if (roleAttempt >= maxRoleAttempts) throw new Error(`Stage 5 ${role} failed after ${maxRoleAttempts} attempt(s): ${previousRoleError}`);
          ctx.logger.warn(`Stage 5 ${role} failed on attempt ${roleAttempt}/${maxRoleAttempts} (${previousRoleError}); retrying`);
          continue;
        }
      }

      if (nextTree !== baseTree) {
        const rejected = await checkManifestPolicy(ctx, nextTree, partialE2e ? [] : changedManifestPaths);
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
          taskId: finalizationRoleTaskId(role),
          expectedParentCommit: baseCommit,
          resultTreeOid: nextTree,
          authoredDelta: authoredDeltaFromDiffs(diffs),
          subject: `aamf: stage5 ${role}`,
        });
        activeCommit = promoted.commitOid;
        activeTree = promoted.treeOid;
        onPromotion?.({ commitOid: activeCommit, treeOid: activeTree }, false);
      }
      break;
    } finally {
      await lease.release();
    }
  }

  // Re-verify build, lint, test, and oracle with bounded Stage 5 resolver repair
  // whenever the role mutated the tree (or when the tree is not yet cold-certified).
  if (activeTree === baseTree && !e2eEvidence && hasColdCertificationOnTree(ctx, generation, activeTree)) {
    return {
      commitOid: activeCommit,
      treeOid: activeTree,
    };
  }

  const scopeLabel = `final-${role}`;
  const verificationFailure = (message: string): Error => {
    onFailure?.();
    return new Error(message);
  };

  for (let attempt = 1; attempt <= maxRoleAttempts; attempt++) {
    let verifyRes = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
      stage: 5,
      warmCache: attempt > 1 && hasCacheSeed,
      parentSpanId: roleSpanId,
    });

    if (verifyRes.passed && attempt > 1 && hasCacheSeed && !hasColdCertificationOnTree(ctx, generation, activeTree)) {
      verifyRes = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
        stage: 5,
        warmCache: false,
        parentSpanId: roleSpanId,
      });
    }
    if (e2eEvidence && verifyRes.passed && attempt === 1 && !recoveredRepair) {
      const gate: GateResult = {
        gateName: `${scopeLabel}-agent`, tier: 3, passed: false, treeOid: activeTree, durationMs: 0,
        findings: [e2eEvidenceFinding(e2eEvidence)],
        evidence: { gateKind: 'semantic', status: e2eEvidence.status },
      };
      recordStageGates(ctx, 5, generation, scopeLabel, [gate]);
      verifyRes = { ...verifyRes, passed: false, results: [...verifyRes.results, gate] };
    }
    if (verifyRes.passed) {
      if (e2eEvidence) {
        recordStageGates(ctx, 5, generation, scopeLabel, [{
          gateName: `${scopeLabel}-agent`, tier: 3, passed: true, treeOid: activeTree, durationMs: 0,
          findings: [], evidence: { gateKind: 'semantic', status: 'resolved' },
        }]);
      }
      return {
        commitOid: activeCommit,
        treeOid: activeTree,
      };
    }

    const pack = buildDiagnosticPack(verifyRes.results);
    const evidenceFinding = e2eEvidence ? e2eEvidenceFinding(e2eEvidence) : undefined;
    if (attempt >= maxRoleAttempts) {
      throw verificationFailure(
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
            ...(e2eEvidence ? { 'E2E Tester Production-Defect Evidence': e2eEvidenceSection(e2eEvidence) } : {}),
          },
        },
        diagnosticPack: {
          attempt,
          reason: `Stage 5 post-${role} verification failed (attempt ${attempt}/${maxRoleAttempts})`,
          commandOutput: formatFullStage4Diagnostics(verifyRes.results, MAX_STAGE5_REPAIR_DIAG_CHARS) || pack.summary,
          findings: [
            ...pack.findings,
            ...(evidenceFinding && !pack.findings.some((finding) => finding.id === evidenceFinding.id || finding.rawId === evidenceFinding.id)
              ? [{ ...evidenceFinding, gateName: `${scopeLabel}-agent`, tier: 3 as const, occurrences: 1 }]
              : []),
          ],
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
          return launchStageAgent(ctx, {
            role: 'resolver',
            stage: 5,
            generation,
            taskId: `stage5-${scopeLabel}-repair-a${attempt}`,
            prompt,
            workspace: repairLease,
            attempt,
          });
        },
      );
      const disposition = getMigrationPolicy(ctx).repair.disposition({
        ...resolved, cancelled: ctx.signal?.aborted, mode: 'bounded',
      });
      if (disposition === 'cancelled') {
        throw new Error(`Stage 5 post-${role} repair cancelled: ${resolved.ok ? 'cancelled' : resolved.error}`);
      }
      if (disposition === 'skip') {
        throw verificationFailure(`Stage 5 post-${role} repair skipped: ${resolved.ok ? 'resolver skipped' : resolved.error}`);
      }
      if (disposition === 'reject-api') {
        throw verificationFailure(`Stage 5 post-${role} repair rejected apiChangeRequest`);
      }
      const snap = await snapshotWithManifestAwareLockfiles(ctx, activeTree, repairLease.path, {
        findings: verifyRes.results.flatMap((g) => g.findings),
      });
      const protection = checkpointedE2eProtection(ctx);
      if (protection?.testPaths.length) await assertStage5E2eTestPaths(ctx, activeTree, snap.treeOid, protection);
      if (snap.treeOid === activeTree) {
        throw verificationFailure(`Stage 5 post-${role} verification failed (resolver produced zero edits): ${pack.summary}`);
      }
      const rejected = await checkManifestPolicy(ctx, snap.treeOid, snap.changedManifestPaths);
      if (rejected.length > 0) {
        const message = rejected.flatMap((g) => g.findings.map((f) => f.message)).join('; ');
        throw verificationFailure(`Stage 5 post-${role} repair violated manifest policy: ${message}`);
      }
      const diffs = await ctx.gitRepo.diffTrees(activeTree, snap.treeOid);
      const promoted = await ctx.gitRepo.promote(ctx.ledger, {
        generation,
        planHash: runPlanHash,
        kind: 'repair',
        taskId: finalizationRoleTaskId(role),
        expectedParentCommit: activeCommit,
        resultTreeOid: snap.treeOid,
        authoredDelta: authoredDeltaFromDiffs(diffs),
        subject: `aamf: stage5 post-${role} repair attempt ${attempt}`,
      });
      activeCommit = promoted.commitOid;
      activeTree = promoted.treeOid;
      onPromotion?.({ commitOid: activeCommit, treeOid: activeTree }, true);
    } finally {
      await repairLease.release();
    }
  }

  throw verificationFailure(`Stage 5 post-${role} verification failed after ${maxRoleAttempts} attempt(s)`);
}

/**
 * Execute Stage 5: Cross-Unit Parity Audit, Certification & Finalization
 * (`safe/verified` → `safe/final`).
 */
export async function runStage5(ctx: PipelineContext, input?: import('../../runtime/context.js').WorkspaceStageInput): Promise<Stage5Output> {
  return runWithSpan(
    ctx,
    { stage: 5, kind: 'stage', label: 'Stage 5: Cross-Unit Parity Audit & Finalization' },
    (stageSpanId) => runStage5Impl(ctx, stageSpanId, input),
  );
}

async function runStage5Impl(ctx: PipelineContext, stageSpanId: string, input?: import('../../runtime/context.js').WorkspaceStageInput): Promise<Stage5Output> {
  if (input?.plan) ctx.frozenPlan = input.plan;
  ctx.progress.setStage(5, 'Stage 5: Cross-Unit Parity Audit & Finalization');
  await ctx.progress.writeSnapshot(ctx.stateDir).catch(() => undefined);
  ctx.logger.info('Starting Stage 5: Cross-Unit Parity Audit, Certification & Finalization');

  const generation = ctx.getGeneration();
  const boundary = parseStopBoundary(ctx.until);
  const guardedCtx = guardedStage5Context(ctx);

  let { activeCommit: verifiedCommit, activeTree: verifiedTree } = input?.integration
    ? { activeCommit: input.integration.commitOid, activeTree: input.integration.treeOid }
    : await readIntegrationTip(ctx);

  const existingVerifiedSp = ctx.ledger.getSafePoint('verified');
  const rewoundToVerified =
    ctx.fromSafePoint === 'verified'
    && existingVerifiedSp !== undefined
    && existingVerifiedSp.treeOid === verifiedTree;
  const alreadyAtCurrentGenVerified =
    existingVerifiedSp !== undefined
    && (existingVerifiedSp.generation === generation || rewoundToVerified)
    && hasColdCertificationOnTree(ctx, existingVerifiedSp.generation, existingVerifiedSp.treeOid);
  if (alreadyAtCurrentGenVerified) {
    verifiedCommit = existingVerifiedSp.commitOid;
    verifiedTree = existingVerifiedSp.treeOid;
  }

  let verifiedAuditShards: readonly Stage5AuditShardSnapshot[] = [];
  let unitCerts: UnitCertificate[] = ctx.ledger
    .listUnits()
    .map((u) => u.cert)
    .filter((c): c is UnitCertificate => c !== undefined);

  let finalCommit = verifiedCommit;
  let finalTree = verifiedTree;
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
            finalCommit = verifiedCommit;
            finalTree = verifiedTree;
            const finalSp = ctx.ledger.getSafePoint('final');
            if (finalSp?.generation === generation) {
              finalCommit = finalSp.commitOid;
              finalTree = finalSp.treeOid;
            }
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

          const verifiedConvergence = await runStage5AuditConvergenceLoop({
            ctx: guardedCtx,
            scopeLabel: 'verified',
            initialCommit: verifiedCommit,
            initialTree: verifiedTree,
            parentSpanId: stageSpanId,
            auditFailurePrefix: 'Stage 5 cross-unit audit failed before safe/verified',
            verifyFailurePrefix: 'Stage 5 cold-cache verification failed before safe/verified',
            stallPrefix: 'Stage 5 convergence stalled',
          });

          verifiedCommit = verifiedConvergence.commitOid;
          verifiedTree = verifiedConvergence.treeOid;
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

          settleRemainingObligations(ctx, verifiedTree, hasBehavioralOracleOnTree(ctx, generation, verifiedTree), verifiedAuditShards);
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
                const verified = { commitOid: verifiedCommit, treeOid: verifiedTree };
                const existingFinal = ctx.ledger.getSafePoint('final');
                if (existingFinal?.generation === generation && existingFinal.treeOid === finalTree) {
                  rebindFinalObligations(ctx, finalTree);
                  assertStage5FinalObligations(ctx, finalTree);
                  return { finalCommit, finalTree };
                }
                const progress = loadFinalizationProgress(ctx, verified);
                if (!progress.verifiedAuditShards) {
                  const row = ctx.ledger.getFlowSnapshot(stage5ScopeFlowId('final'));
                  const seeded = row?.generation === generation
                    ? Stage5FlowStateSchema.safeParse((row.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE5_STATE_METADATA_KEY])
                    : undefined;
                  const shards = verifiedAuditShards.length > 0 ? verifiedAuditShards
                    : seeded?.success && seeded.data.discoveryPass === 0 ? seeded.data.auditShards : [];
                  if (shards.length > 0) progress.verifiedAuditShards = [...shards];
                }
                await recoverFinalizationProgress(ctx, progress, verified);
                if (progress.rollbackRequired) {
                  await rollbackIntegrationToTree(ctx, verifiedTree, 'final', {
                    stage: 5, clearScopeState: true, throwOnFailure: true,
                  });
                  progress.rollbackRequired = false;
                  persistFinalizationProgress(ctx, progress);
                }
                if (progress.finalAudit) {
                  const tip = await readIntegrationTip(ctx);
                  if (tip.activeTree === progress.finalAudit.treeOid) {
                    progress.finalAudit = { commitOid: tip.activeCommit, treeOid: tip.activeTree };
                  } else if (tip.activeTree === verifiedTree || await ctx.gitRepo.isAncestor(progress.finalAudit.commitOid, tip.activeCommit)) {
                    invalidateFinalizationAudit(ctx, progress);
                  } else {
                    throw new Error(`Stage 5 finalization integration diverged from completed final audit ${progress.finalAudit.treeOid.slice(0, 12)}`);
                  }
                }
                await restoreCompletedFinalizationRoles(ctx, progress, verified);
                if (progress.finalAudit) {
                  finalCommit = progress.finalAudit.commitOid;
                  finalTree = progress.finalAudit.treeOid;
                } else {
                  const tip = await readIntegrationTip(ctx);
                  finalCommit = tip.activeCommit;
                  finalTree = tip.activeTree;
                }
                const save = (execCtx?: FlowExecutionContext<PipelineContext>) =>
                  persistFinalizationProgress(ctx, progress, execCtx);
                save();
                let finalizationError: Error | undefined;

                const roleStep = (role: FinalizationRole, description: string, dependsOn: string[]) =>
                  step<PipelineContext>({
                    id: finalizationRoleIds[role],
                    name: `Stage 5: ${role}`,
                    dependsOn,
                    run: async (execCtx) => {
                      const prior = progress.roles[role];
                      if (prior?.completed) {
                        finalCommit = prior.commitOid;
                        finalTree = prior.treeOid;
                        if (role === 'doc-writer') {
                          const tip = await readIntegrationTip(ctx);
                          finalCommit = tip.activeCommit;
                          finalTree = tip.activeTree;
                        }
                        return { commitOid: finalCommit, treeOid: finalTree };
                      }
                      if (prior?.retry) delete progress.roles[role];
                      const result = await runFinalizationRole(guardedCtx, role, description, stageSpanId,
                        prior && !prior.completed && !prior.retry ? prior : undefined, (integration, repair) => {
                          progress.roles[role] = { ...integration, completed: false, repairPromoted: repair };
                          save(execCtx);
                        }, () => {
                          if (progress.roles[role] && !(role === 'e2e-tester' && progress.e2eEvidence)) {
                            progress.roles[role] = { ...progress.roles[role]!, retry: true };
                            save(execCtx);
                          }
                        }, role === 'e2e-tester' ? progress.e2eEvidence : undefined, (evidence, protection) => {
                          if (role !== 'e2e-tester') return;
                          if (evidence) progress.e2eEvidence = evidence;
                          else delete progress.e2eEvidence;
                          if (protection) progress.e2eProtection = protection;
                          save(execCtx);
                        });
                      finalCommit = result.commitOid;
                      finalTree = result.treeOid;
                      progress.roles[role] = { ...result, completed: true };
                      save(execCtx);
                      return result;
                    },
                  });

                const finalizationNodes = [
                  roleStep('e2e-tester', 'Author and execute cross-unit end-to-end integration tests.', []),
                  roleStep('doc-writer', 'Generate migration documentation, architecture overview, and usage notes.', ['stage5-final-e2e-tester']),
                  step<PipelineContext>({
                    id: 'stage5-final-audit',
                    name: 'Stage 5: Final Cross-Unit Audit',
                    dependsOn: ['stage5-final-doc-writer'],
                    run: async (execCtx) => {
                      if (progress.finalAudit) {
                        finalCommit = progress.finalAudit.commitOid;
                        finalTree = progress.finalAudit.treeOid;
                        return progress.finalAudit;
                      }
                      if (finalTree !== verifiedTree) {
                        const finalConvergence = await runStage5AuditConvergenceLoop({
                          ctx: guardedCtx,
                          scopeLabel: 'final',
                          initialCommit: finalCommit,
                          initialTree: finalTree,
                          parentSpanId: stageSpanId,
                          ...(progress.verifiedAuditShards?.length
                            ? { initialAuditShards: progress.verifiedAuditShards }
                            : {}),
                          resetInvalidatedShardsFromTree: verifiedTree,
                          auditFailurePrefix: 'Stage 5 final cross-unit audit failed',
                          verifyFailurePrefix: 'Stage 5 final verification failed',
                          stallPrefix: 'Stage 5 final cross-unit audit failed (convergence stalled)',
                        });
                        finalCommit = finalConvergence.commitOid;
                        finalTree = finalConvergence.treeOid;
                      }
                      ctx.ledger.deleteFlowSnapshot(generation, stage5ScopeFlowId('final'));
                      progress.finalAudit = { commitOid: finalCommit, treeOid: finalTree };
                      save(execCtx);
                      return { finalCommit, finalTree };
                    },
                  }),
                ];

                // Cadre deliberately disables checkpoints inside `catch.try`.
                // The role flow is a separate checkpointed runner; the guard
                // still owns non-aborted cleanup and failure propagation.
                const roleFlow = defineFlow<PipelineContext>(STAGE5_FINALIZATION_FLOW_ID, finalizationNodes);
                const finalizationFlow = defineFlow<PipelineContext>('stage5-finalization-guard', [
                  catchError<PipelineContext>({
                    id: 'stage5-finalization-guard',
                    try: [step<PipelineContext>({
                      id: 'stage5-finalization-roles',
                      run: () => runCadreFlowUnwrapped(roleFlow, ctx, {
                        checkpoint: finalizationCheckpoint(ctx),
                        cancelMessage: 'Stage 5 finalization cancelled',
                      }),
                    })],
                    catch: (_execCtx, err) => {
                      finalizationError =
                        err instanceof FlowExecutionError && err.cause instanceof Error ? err.cause : err;
                      return { failed: true };
                    },
                    finally: [
                      step<PipelineContext>({
                        id: 'stage5-finalization-rollback-if-needed',
                        run: async () => {
                          if (progress.finalAudit) return;
                          progress.rollbackRequired = true;
                          save();
                          try {
                            await rollbackIntegrationToTree(ctx, verifiedTree, 'final', {
                              stage: 5, clearScopeState: true, throwOnFailure: true,
                            });
                          } catch (rollbackError) {
                            if (finalizationError && rollbackError instanceof Error) {
                              throw new AggregateError([finalizationError, rollbackError],
                                `${finalizationError.message}; ${rollbackError.message}`);
                            }
                            throw rollbackError;
                          }
                          progress.rollbackRequired = false;
                          save();
                        },
                      }),
                    ],
                  }),
                ]);

                const finalFlowRes = await runCadreFlowUnwrapped(finalizationFlow, ctx, {
                  cancelMessage: 'Stage 5 finalization cancelled',
                });
                if (finalizationError) {
                  throw finalizationError;
                }
                if (!progress.finalAudit || finalFlowRes.status === 'cancelled' || ctx.signal?.aborted) {
                  if (finalFlowRes.error) {
                    throw finalFlowRes.error.cause instanceof Error
                      ? finalFlowRes.error.cause
                      : finalFlowRes.error;
                  }
                  throw new Error('Stage 5 finalization cancelled');
                }

                settleRemainingObligations(ctx, finalTree, hasBehavioralOracleOnTree(ctx, generation, finalTree),
                  progress.verifiedAuditShards ?? verifiedAuditShards);
                rebindFinalObligations(ctx, finalTree);
                assertStage5FinalObligations(ctx, finalTree);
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
            verificationProfileId: verificationProfileId(ctx.spec),
            projectName: ctx.spec.projectName,
            ledger: ctx.ledger,
            obligationLedger: ctx.obligationLedger,
            gitRepo: ctx.gitRepo,
            finalTreeOid: finalTree,
            wallTimeMs: progressSnap.wallTimeMs,
            mergeQueueMetrics: mergeMetrics,
            effectiveParallelWidth: ctx.frozenPlan?.effectiveParallelWidth ?? 0,
            serializationRatio: ctx.frozenPlan?.serializationRatio ?? 0,
          });

          if (!stoppedAtVerified) {
            assertStage5FinalObligations(ctx, finalTree);
            if (!written.report.obligations.closure.closed) {
              throw new Error(`Stage 5 report obligation closure is not closed for safe/final: ${written.report.obligations.closure.openIds.join(', ')}; ${written.report.obligations.closure.mismatchedTreeIds.join(', ')}`);
            }
            ctx.ledger.updateRunStatus(generation, 'completed');
          }
          await ctx.progress.writeSnapshot(ctx.stateDir);

          stage5Output = {
            verifiedCommit,
            verifiedTree,
            finalCommit,
            finalTree,
            assuranceLevel: written.report.assuranceLevel,
            assuranceReasons: written.report.assuranceReasons,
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
