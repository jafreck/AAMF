/**
 * Stage 4 convergence loop steps: verification, mandatory cold certification,
 * and serial / parallel-wave / remediation-batch repair strategies.
 *
 * @module pipeline/stages/stage4/convergence-loop
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loop, step, type FlowExecutionContext, type FlowNode } from '@cadre-dev/framework/flow';
import { buildStage4WorkspaceUnitPrefix } from '../../../agents/unit-prefix.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import type {
  CompilationUnitSpec,
  GateFinding,
  GateResult,
  Stage4FlowState,
  Stage4OwnershipBlockedFinding,
  Stage4PendingSerialHandoff,
} from '../../../spec/contracts.js';
import { bestEffortObservability } from '../../../util/error-policy.js';
import { ensureDir } from '../../../util/fs.js';
import { buildDiagnosticPack, type DiagnosticPack } from '../../../verification/index.js';
import { authoredDeltaFromDiffs } from '../../../workspace/paths.js';
import {
  evaluateFailureSignatureProgress,
  isOracleGateRow,
  runFullVerification,
  type ConvergenceRounds,
  type FullVerifyOutcome,
} from '../../convergence/helpers.js';
import { checkManifestPolicy, snapshotWithManifestAwareLockfiles } from '../../convergence/policy.js';
import { buildSourceContextSection, startRemediationBatch } from '../../convergence/remediation.js';
import {
  launchStageAgent,
  runWithSpan,
  type IntegrationCursor,
  type PipelineContext,
} from '../../runtime/context.js';
import {
  formatPendingOwnershipHandoffSection,
  reconcileStage4PendingHandoff,
} from './handoff.js';
import {
  areDeterministicGatesPassing,
  mergeOwnershipBlockedFindings,
  partitionStage4FailureClusters,
  runStage4ParallelWave,
  type Stage4FailurePartition,
} from './waves.js';

const MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS = 2;
const MAX_STAGE4_SAME_FAILURE_WITH_EDITS = 4;

export interface Stage4LoopStateHolder {
  flowState: Stage4FlowState;
  lastVerifyOutcome: FullVerifyOutcome | undefined;
  pendingSerialHandoff: Stage4PendingSerialHandoff | undefined;
}

export interface Stage4ConvergenceLoopDeps {
  readonly ctx: PipelineContext;
  readonly scopeLabel: string;
  readonly generation: number;
  readonly runPlanHash: string;
  readonly rounds: ConvergenceRounds;
  readonly cacheKey: string;
  readonly hasCacheSeed: boolean;
  readonly stage4DiagRoot: string;
  readonly integration: IntegrationCursor;
  readonly currentTip: () => Promise<{ readonly activeCommit: string; readonly activeTree: string }>;
  readonly holder: Stage4LoopStateHolder;
  readonly checkpointState: (
    execCtx: FlowExecutionContext<PipelineContext>,
    batch?: Stage4FlowState['activeBatch'],
  ) => void;
  readonly writeRoundDiagnostics: (input: {
    readonly diagLogPath: string;
    readonly failureSummaryPath: string;
    readonly failureManifestPath: string;
    readonly roundResults: readonly GateResult[];
    readonly failurePartition: Stage4FailurePartition;
  }) => Promise<void>;
  readonly collectOracleFindings: (
    failedOracleGates: readonly GateResult[],
    units: readonly CompilationUnitSpec[] | undefined,
  ) => GateFinding[];
}

async function runStage4SerialRepair(
  deps: Stage4ConvergenceLoopDeps,
  execCtx: FlowExecutionContext<PipelineContext>,
  params: {
    readonly activeCommit: string;
    readonly activeTree: string;
    readonly roundResults: readonly GateResult[];
    readonly pack: DiagnosticPack;
    readonly failurePartition: Stage4FailurePartition;
    readonly roundDiagDir: string;
    readonly diagLogPath: string;
    readonly failureSummaryPath: string;
    readonly failureManifestPath: string;
    readonly activeBlockedFindings: readonly Stage4OwnershipBlockedFinding[];
    readonly ownershipHandoffSection: string | undefined;
  },
): Promise<void> {
  const { ctx, holder, scopeLabel, generation, runPlanHash, rounds, cacheKey, hasCacheSeed, integration, checkpointState } = deps;
  const { globalRound, sessionAttempt, maxAttempts, label: roundLabel, spanId: roundSpanId } = rounds;
  const { roundResults, pack, failurePartition, activeBlockedFindings, ownershipHandoffSection } = params;
  const hasActiveOwnershipHandoff = activeBlockedFindings.length > 0;
  let { activeCommit, activeTree } = params;

  holder.flowState = { ...holder.flowState, forceSerialNextRound: false };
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
      ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
      label: `Stage 4 resolver round ${globalRound}`,
      meta: {
        round: globalRound,
        attempt: globalRound,
        sessionAttempt,
        maxAttempts,
        scopeLabel,
        ...(hasActiveOwnershipHandoff ? { ownershipHandoffCount: activeBlockedFindings.length } : {}),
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
          `- Grouped failure summary: \`${params.failureSummaryPath}\` (structured JSON: \`${params.failureManifestPath}\`). Start here to see all distinct failing families.`,
          `- Read-only full verification/oracle output: \`${params.diagLogPath}\`. Inspect it directly if the summary below is truncated.`,
        ].join('\n'),
      };

      if (ownershipHandoffSection) {
        extraSections['Ownership-Blocked Findings From Prior Parallel Wave'] = ownershipHandoffSection;
      }
      if (holder.flowState.previousStallReminder) {
        extraSections['Previous Round Stall Reminder'] = holder.flowState.previousStallReminder;
        holder.flowState = { ...holder.flowState, previousStallReminder: undefined };
      }

      let serialFindings = pack.findings;
      if (hasActiveOwnershipHandoff) {
        const activeBlockedIdSet = new Set<string>();
        for (const b of activeBlockedFindings) {
          activeBlockedIdSet.add(b.findingId);
          if (b.rawFindingId) activeBlockedIdSet.add(b.rawFindingId);
        }
        const prioritized = fullPack.findings.filter(
          (f) => activeBlockedIdSet.has(f.id) || (f.rawId !== undefined && activeBlockedIdSet.has(f.rawId)),
        );
        const prioritizedIds = new Set(prioritized.map((f) => f.id));
        const remainder = pack.findings.filter((f) => !prioritizedIds.has(f.id));
        serialFindings = [...prioritized, ...remainder].slice(0, Math.max(pack.findings.length, prioritized.length));
      }

      const touchedUnits = new Set<string>(failurePartition.families.flatMap((f) => f.targetUnits));
      const serialSourceContext = buildSourceContextSection(ctx, {
        targetUnitIds: [...touchedUnits],
        findings: serialFindings,
        extraPaths: activeBlockedFindings.flatMap((b) => b.requiredPaths),
      });
      if (serialSourceContext) extraSections['Upstream Source Context'] = serialSourceContext;

      const repairLease = await ctx.worktreePool.acquire(activeCommit, {
        leaseId: `stage4-resolver-${scopeLabel}-a${globalRound}-${randomUUID().slice(0, 6)}`,
        ...(hasCacheSeed ? { cacheSeed: ctx.languagePack.cacheSeed, cacheKey } : {}),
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
              ...(f.repairPaths && f.repairPaths.length > 0 ? { repairPaths: [...f.repairPaths] } : {}),
              ...(f.suggestedFix ? { suggestedFix: f.suggestedFix } : {}),
            })),
          },
        });
        ctx.progress.notify();
        const resolved = await launchStageAgent(ctx, {
          role: 'resolver',
          stage: 4,
          generation,
          prompt,
          workspace: repairLease,
          readOnlyDirs: [params.roundDiagDir],
          attempt: globalRound,
        });
        if (!resolved.ok && (resolved.errorKind === 'cancelled' || ctx.signal?.aborted)) {
          throw new Error(`Stage 4 resolver cancelled on attempt ${globalRound}: ${resolved.error}`);
        }
        const canPreservePartial = !resolved.ok && resolved.errorKind === 'semantic' && resolved.output !== undefined;
        if (!resolved.ok && !canPreservePartial) {
          throw new Error(`Stage 4 resolver failed on attempt ${globalRound}: ${resolved.error}`);
        }

        const resolverOut = resolved.ok ? resolved.output : resolved.output!;
        const emittedApiReq = Boolean(resolverOut.apiChangeRequest);
        const snap = await snapshotWithManifestAwareLockfiles(ctx, activeTree, repairLease.path, {
          findings: roundResults.flatMap((g) => g.findings),
        });
        const rejected = await checkManifestPolicy(ctx, snap.treeOid, snap.changedManifestPaths);
        if (rejected.length > 0) {
          const message = rejected.flatMap((g) => g.findings.map((f) => f.message)).join('; ');
          ctx.logger.warn(`Stage 4 rejected serial repair before promotion: ${message}`);
          holder.flowState = {
            ...holder.flowState,
            previousStallReminder: `The previous repair was rejected by manifest policy: ${message}`,
            consecutiveZeroEditRounds: holder.flowState.consecutiveZeroEditRounds + 1,
          };
          if (holder.flowState.consecutiveZeroEditRounds >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
            throw new Error(`Stage 4 serial repair repeatedly violated manifest policy: ${message}`);
          }
          return;
        }
        if (snap.treeOid !== activeTree) {
          holder.flowState = { ...holder.flowState, consecutiveZeroEditRounds: 0 };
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
          integration.advance(activeCommit, activeTree);
          if (emittedApiReq) {
            ctx.logger.warn(
              `Stage 4 resolver ${roundLabel} emitted apiChangeRequest (unsupported in Stage 4); ignoring request and promoting ${diffs.length} workspace file edit(s)`,
            );
            holder.flowState = {
              ...holder.flowState,
              previousStallReminder:
                'Your previous round emitted `apiChangeRequest`, which is ignored in Stage 4. Edit upstream and downstream units directly in this worktree.',
            };
          } else if (!resolved.ok) {
            ctx.logger.info(
              `Stage 4 resolver ${roundLabel} reported partial progress (status=${resolverOut.status}); promoted ${diffs.length} workspace file edit(s) for next convergence round`,
            );
          }
        } else {
          const nextZero = holder.flowState.consecutiveZeroEditRounds + 1;
          const lockNote =
            snap.revertedLockfiles.length > 0
              ? ` (only auto-generated lockfiles [${snap.revertedLockfiles.join(', ')}] changed and were reverted)`
              : '';
          holder.flowState = {
            ...holder.flowState,
            consecutiveZeroEditRounds: nextZero,
            previousStallReminder: emittedApiReq
              ? 'Your previous round emitted `apiChangeRequest` with zero file edits. There is NO ApiEvolutionCoordinator in Stage 4 — edit all required units directly in this worktree.'
              : `Your previous round produced zero promotable file edits${lockNote}. Apply concrete compiling fixes directly across the workspace.`,
          };
          ctx.logger.warn(
            emittedApiReq
              ? `Stage 4 resolver ${roundLabel} emitted apiChangeRequest (unsupported in Stage 4) with zero file edits — stall ${nextZero}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`
              : `Stage 4 resolver ${roundLabel} produced zero promotable file edits${lockNote} — stall ${nextZero}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`,
          );
          if (nextZero >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
            checkpointState(execCtx);
            throw new Error(
              `Stage 4 convergence stalled after ${nextZero} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
            );
          }
        }
      } finally {
        await repairLease.release();
        await bestEffortObservability(
          'Stage 4 serial repair progress snapshot',
          () => ctx.progress.writeSnapshot(ctx.stateDir),
          ctx.logger,
        );
      }
    },
  );
}

async function runStage4WaveRepair(
  deps: Stage4ConvergenceLoopDeps,
  execCtx: FlowExecutionContext<PipelineContext>,
  params: {
    readonly activeCommit: string;
    readonly activeTree: string;
    readonly roundResults: readonly GateResult[];
    readonly pack: DiagnosticPack;
    readonly failurePartition: Stage4FailurePartition;
    readonly roundDiagDir: string;
    readonly diagLogPath: string;
    readonly failureSummaryPath: string;
    readonly failureManifestPath: string;
  },
): Promise<void> {
  const { ctx, holder, scopeLabel, generation, rounds, cacheKey, integration, checkpointState } = deps;
  const { globalRound, sessionAttempt, maxAttempts, label: roundLabel, spanId: roundSpanId } = rounds;
  const { roundResults, pack, failurePartition } = params;
  let { activeCommit, activeTree } = params;

  const wavePack =
    pack.truncatedFindings > 0
      ? buildDiagnosticPack(roundResults, { maxFindings: Math.max(pack.findings.length, pack.deduplicatedCount) })
      : pack;

  await runWithSpan(
    ctx,
    {
      stage: 4,
      kind: 'stage4-wave',
      ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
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
        roundDiagDir: params.roundDiagDir,
        diagLogPath: params.diagLogPath,
        failureSummaryPath: params.failureSummaryPath,
        failureManifestPath: params.failureManifestPath,
        stage4CacheKey: cacheKey,
        ...(waveSpanId ? { parentSpanId: waveSpanId } : {}),
      });
      await bestEffortObservability(
        'Stage 4 parallel wave progress snapshot',
        () => ctx.progress.writeSnapshot(ctx.stateDir),
        ctx.logger,
      );

      if (waveRes.promotedCount > 0) {
        activeCommit = waveRes.mergedCommit;
        activeTree = waveRes.mergedTree;
        integration.advance(activeCommit, activeTree);
        holder.flowState = { ...holder.flowState, consecutiveZeroEditRounds: 0, forceSerialNextRound: false };
      }

      if (waveRes.ownershipBlockedFindings.length > 0) {
        const mergedBlocked = mergeOwnershipBlockedFindings([
          holder.pendingSerialHandoff?.blockedFindings,
          waveRes.ownershipBlockedFindings,
        ]);
        holder.pendingSerialHandoff = ctx.ledger.saveStage4PendingHandoff(generation, {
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
        const nextZero = holder.flowState.consecutiveZeroEditRounds + 1;
        holder.flowState = {
          ...holder.flowState,
          consecutiveZeroEditRounds: nextZero,
          forceSerialNextRound: true,
          previousStallReminder:
            waveRes.ownershipBlockedFindings.length > 0
              ? 'The previous parallel convergence wave produced zero promotions because cluster workers reported ownership-blocked findings requiring edits outside their assigned paths. Apply the cross-boundary fixes serially with full-workspace access.'
              : 'The previous parallel convergence wave promoted zero candidates (workers made no edits, conflicted on 3-way merge, or regressed build/lint/test). Apply concrete compiling fixes serially in this worktree.',
        };
        if (nextZero >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
          checkpointState(execCtx);
          throw new Error(
            `Stage 4 convergence stalled after ${nextZero} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
          );
        }
      }
    },
  );
}

export function buildStage4ConvergenceLoop(deps: Stage4ConvergenceLoopDeps): FlowNode<PipelineContext> {
  const { ctx, scopeLabel, generation, rounds, hasCacheSeed, stage4DiagRoot, integration, currentTip, holder, checkpointState, writeRoundDiagnostics } = deps;
  const { maxAttempts, priorRounds } = rounds;

  return loop<PipelineContext>({
    id: 'stage4-convergence-loop',
    name: 'Stage 4: Oracle Convergence Loop',
    dependsOn: ['stage4-resume-active-batch'],
    maxIterations: maxAttempts,
    until: () => holder.flowState.converged,
    do: [
      step<PipelineContext>({
        id: 'stage4-verify',
        name: 'Stage 4: Verify Workspace & Oracle',
        run: async (execCtx) => {
          rounds.begin();
          const { activeCommit, activeTree } = await currentTip();
          const useWarmVerify = rounds.sessionAttempt > 1 && hasCacheSeed;

          const treeChanged = holder.flowState.lastVerifiedTree !== activeTree;
          if (!holder.lastVerifyOutcome || treeChanged) {
            holder.lastVerifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
              stage: 4,
              warmCache: useWarmVerify,
              parentSpanId: rounds.spanId,
            });
            holder.flowState = {
              ...holder.flowState,
              lastVerifiedTree: activeTree,
              ...(!useWarmVerify && holder.lastVerifyOutcome.passed
                ? {
                    lastColdCertifiedTree: activeTree,
                    operatorOraclePassed: holder.lastVerifyOutcome.operatorOraclePassed,
                  }
                : {}),
            };
          }

          if (!holder.lastVerifyOutcome.passed && (treeChanged || !holder.flowState.previousFailureSig)) {
            const sigEval = evaluateFailureSignatureProgress({
              results: holder.lastVerifyOutcome.results,
              previousFailureSig: holder.flowState.previousFailureSig,
              consecutiveSameFailureWithEdits: holder.flowState.consecutiveSameFailureWithEdits,
              maxSameFailureWithEdits: MAX_STAGE4_SAME_FAILURE_WITH_EDITS,
              stage: 4,
              scopeLabel,
              roundLabel: rounds.label,
              stallPrefix: 'Stage 4 convergence stalled',
              logger: ctx.logger,
            });
            holder.flowState = {
              ...holder.flowState,
              consecutiveSameFailureWithEdits: sigEval.consecutiveSameFailureWithEdits,
              previousFailureSig: sigEval.currentSig,
            };
            if (sigEval.stallError) {
              checkpointState(execCtx);
              throw new Error(sigEval.stallError);
            }
          }

          checkpointState(execCtx);
          return { passed: holder.lastVerifyOutcome.passed, treeOid: activeTree };
        },
      }),

      step<PipelineContext>({
        id: 'stage4-cold-certify',
        name: 'Stage 4: Mandatory Cold Certification',
        dependsOn: ['stage4-verify'],
        run: async (execCtx) => {
          if (!holder.lastVerifyOutcome?.passed) return { converged: false };
          const { activeCommit, activeTree } = await currentTip();

          if (holder.flowState.lastVerifiedTree !== activeTree) {
            throw new Error('Stage 4 integration changed during verification; resume to verify the new tree');
          }
          if (hasCacheSeed && holder.flowState.lastColdCertifiedTree !== activeTree) {
            ctx.logger.info(
              `Stage 4 ${rounds.label} warm verification (${scopeLabel}) passed; running mandatory cold-cache certification`,
            );
            holder.lastVerifyOutcome = await runFullVerification(ctx, activeCommit, activeTree, scopeLabel, {
              stage: 4,
              warmCache: false,
              parentSpanId: rounds.spanId,
            });
            if (!holder.lastVerifyOutcome.passed) {
              ctx.logger.warn(
                `Stage 4 cold-cache certification (${scopeLabel}) failed after warm pass (${rounds.label}); continuing convergence loop`,
              );
              checkpointState(execCtx);
              return { converged: false };
            }
          }

          holder.flowState = {
            ...holder.flowState,
            lastColdCertifiedTree: activeTree,
            operatorOraclePassed: holder.lastVerifyOutcome.operatorOraclePassed,
            converged: true,
          };
          checkpointState(execCtx);
          rounds.end('ok');
          return { converged: true };
        },
      }),

      step<PipelineContext>({
        id: 'stage4-remediate',
        name: 'Stage 4: Remediate Verification / Oracle Failures',
        dependsOn: ['stage4-cold-certify'],
        run: async (execCtx) => {
          if (holder.flowState.converged) return { skipped: true };

          const roundSpanId = rounds.spanId;
          const globalRound = rounds.globalRound;
          const roundLabel = rounds.label;

          try {
            const { activeCommit, activeTree } = await currentTip();
            const { sessionAttempt } = rounds;

            if (!holder.lastVerifyOutcome || holder.flowState.lastVerifiedTree !== activeTree) {
              throw new Error('Stage 4 remediation requires verification of the current integration tree; resume to reverify');
            }

            const roundResults = holder.lastVerifyOutcome.results;
            const pack = buildDiagnosticPack(roundResults);
            if (sessionAttempt >= maxAttempts) {
              throw new Error(
                priorRounds > 0
                  ? `Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s) (${roundLabel}): ${pack.summary}`
                  : `Stage 4 functional/oracle verification failed after ${maxAttempts} attempt(s): ${pack.summary}`,
              );
            }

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
            const failedOracleGates = getMigrationPolicy(ctx).repair.failedOracleGates(roundResults, isOracleGateRow);
            const failurePartition = partitionStage4FailureClusters({
              results: roundResults,
              maxClusters: effectiveWaveWidth,
              units: ctx.frozenPlan?.units,
            });

            await writeRoundDiagnostics({
              diagLogPath,
              failureSummaryPath,
              failureManifestPath,
              roundResults,
              failurePartition,
            });

            let activeBlockedFindings: readonly Stage4OwnershipBlockedFinding[] = [];
            let pendingHandoffSourceRound: number | undefined;
            if (holder.pendingSerialHandoff) {
              const reconciled = reconcileStage4PendingHandoff(
                holder.pendingSerialHandoff,
                roundResults,
                ctx.frozenPlan?.units,
              );
              activeBlockedFindings = reconciled.activeInCurrentRound;
              pendingHandoffSourceRound = holder.pendingSerialHandoff.sourceRound;
              const remaining = [...reconciled.activeInCurrentRound, ...reconciled.deferredUntilGateRuns];
              if (remaining.length === 0) {
                ctx.logger.info(
                  `Stage 4 ${roundLabel} (${scopeLabel}): verification cleared all ${reconciled.cleared.length} pending ownership-blocked finding(s); clearing serial handoff`,
                );
                ctx.ledger.clearStage4PendingHandoff(generation, scopeLabel);
                holder.pendingSerialHandoff = undefined;
              } else if (reconciled.cleared.length > 0) {
                ctx.logger.info(
                  `Stage 4 ${roundLabel} (${scopeLabel}): verification cleared ${reconciled.cleared.length} pending ownership-blocked finding(s); ${remaining.length} remain pending`,
                );
                holder.pendingSerialHandoff = ctx.ledger.saveStage4PendingHandoff(generation, {
                  scopeLabel,
                  sourceRound: holder.pendingSerialHandoff.sourceRound,
                  baseTreeOid: activeTree,
                  blockedFindings: remaining,
                });
              }
            }

            const hasActiveOwnershipHandoff = activeBlockedFindings.length > 0;
            const repairDecision = getMigrationPolicy(ctx).repair.selectWorkspace({
              deterministicGatesPassing: deterministicGatesPassed,
              forceSerial: holder.flowState.forceSerialNextRound,
              ownershipHandoff: hasActiveOwnershipHandoff,
              waveWidth: effectiveWaveWidth,
              clusterCount: failurePartition.clusters.length,
              dominantGlobalBlocker: failurePartition.fallbackReason === 'dominant-global-blocker',
            });
            const ownershipHandoffSection = hasActiveOwnershipHandoff
              ? formatPendingOwnershipHandoffSection(
                  pendingHandoffSourceRound ?? globalRound,
                  activeBlockedFindings,
                )
              : undefined;

            if (repairDecision.strategy === 'serial') {
              await runStage4SerialRepair(deps, execCtx, {
                activeCommit,
                activeTree,
                roundResults,
                pack,
                failurePartition,
                roundDiagDir,
                diagLogPath,
                failureSummaryPath,
                failureManifestPath,
                activeBlockedFindings,
                ownershipHandoffSection,
              });
              checkpointState(execCtx);
              return { branch: 'serial' };
            }

            if (repairDecision.strategy === 'wave') {
              await runStage4WaveRepair(deps, execCtx, {
                activeCommit,
                activeTree,
                roundResults,
                pack,
                failurePartition,
                roundDiagDir,
                diagLogPath,
                failureSummaryPath,
                failureManifestPath,
              });
              checkpointState(execCtx);
              return { branch: 'wave' };
            }

            const wasForcedSerial = repairDecision.forceSerial;
            holder.flowState = { ...holder.flowState, forceSerialNextRound: false };
            const rawOracleFindings = deps.collectOracleFindings(
              failedOracleGates.length > 0 ? failedOracleGates : roundResults.filter((r) => !r.passed),
              ctx.frozenPlan?.units,
            );
            const oracleFindings = getMigrationPolicy(ctx).repair.mergeHandoff(rawOracleFindings, activeBlockedFindings);
            const batchRes = await startRemediationBatch({
              ctx,
              stage: 4,
              scopeLabel,
              commitOid: activeCommit,
              treeOid: activeTree,
              globalRound,
              roundLabel,
              blockingFindings: oracleFindings,
              findingHistory: holder.flowState.findingHistory,
              onPersist: (updated) => checkpointState(execCtx, updated),
              forceSerial: wasForcedSerial,
              ...(ownershipHandoffSection ? { pendingOwnershipHandoffSection: ownershipHandoffSection } : {}),
              roundDiagDir,
              diagLogPath,
              failureSummaryPath,
              failureManifestPath,
              oracleCommandOutput: pack.commandOutput ?? pack.summary,
              ...(roundSpanId ? { parentSpanId: roundSpanId } : {}),
            });

            if (batchRes.promotedCount > 0) {
              integration.advance(batchRes.commitOid, batchRes.treeOid);
              holder.flowState = { ...holder.flowState, consecutiveZeroEditRounds: 0 };
            } else {
              const nextZero = holder.flowState.consecutiveZeroEditRounds + 1;
              holder.flowState = { ...holder.flowState, consecutiveZeroEditRounds: nextZero };
              ctx.logger.warn(
                `Stage 4 oracle remediation batch ${batchRes.batch.batchId} (${roundLabel}) promoted 0 items — stall ${nextZero}/${MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS}`,
              );
              if (nextZero >= MAX_STAGE4_CONSECUTIVE_ZERO_EDIT_ROUNDS) {
                checkpointState(execCtx);
                throw new Error(
                  `Stage 4 convergence stalled after ${nextZero} consecutive zero-edit round(s) (${roundLabel}): ${pack.summary}`,
                );
              }
            }

            checkpointState(execCtx);
            return { branch: 'remediation', promotedCount: batchRes.promotedCount };
          } finally {
            rounds.end(ctx.signal?.aborted ? 'cancelled' : 'ok');
          }
        },
      }),
    ],
  });
}
