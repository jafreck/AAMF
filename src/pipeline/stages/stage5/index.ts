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

import { launchStageAgent, runWithSpan, type PipelineContext } from '../../runtime/context.js';
import { parseStopBoundary, type Stage5Output } from '../../runtime/contracts.js';
import { getMigrationPolicy, MAX_AUDIT_BURNDOWN_ROUNDS } from '../../../policy/index.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  FlowExecutionError, FlowRunner, catchError, defineFlow, loop, step, type FlowCheckpointSnapshot, type FlowExecutionContext, } from '@cadre-dev/framework/flow';
import { ReportGenerator } from '../../../observability/report.js';
import {
  Stage5FlowStateSchema, type GateFinding, type GateResult, type ObligationRecord, type ObligationWitness, type RemediationBatch, type RemediationFindingAttempt, type Stage5AuditShardSnapshot, type Stage5FlowState, type Stage5InvalidFinding, type Stage5ResolverFeedback, type UnitCertificate, } from '../../../spec/contracts.js';
import { resolveSourceAssetRole } from '../../../spec/schema.js';
import {
  buildDiagnosticPack, evaluateObligationClosure, findMatchingObligationWaiver, formatObligationClosureReason, isBlockingFinding, isPassingBehavioralOracle, openAuditDebtUnits, } from '../../../verification/index.js';
import {
  ConvergenceRounds, readIntegrationTip, hasBehavioralOracleOnTree, flushStageCheckpointMetadata, hasColdCertificationOnTree, verificationProfileId, prepareStageCheckpointForResume, recordStageGates, resolveConvergenceCacheKey, rollbackIntegrationToTree, runCadreFlowUnwrapped, runFullVerification, type FullVerifyOutcome, } from '../../convergence/helpers.js';
import { checkManifestPolicy, snapshotWithManifestAwareLockfiles } from '../../convergence/policy.js';
import {
  buildSourceContextSection, recoverRemediationBatchFence, resumeRemediationBatch, startRemediationBatch, } from '../../convergence/remediation.js';
import { formatFullStage4Diagnostics } from '../../../verification/workspace/diagnostics.js';
import {
  collectStage4DiffHotspotFiles, collectStage5UnitAuditFiles, createStage5CrossUnitAuditState, didChangesInvalidateShard, hydrateStage5AuditState, runShardedCrossUnitAudit, runStage5DiffConfirmation, serializeStage5AuditState, synthesizeStage5PassingAuditGateResult, type Stage5CrossUnitAuditState, } from './audit.js';
import { authoredDeltaFromDiffs, normalizeGitPath } from '../../../workspace/paths.js';
import { buildStage4WorkspaceUnitPrefix } from '../../../agents/unit-prefix.js';
import { bestEffortObservability } from '../../../util/error-policy.js';

export const STAGE5_TOP_FLOW_ID = 'aamf-migration/stage5';
export const STAGE5_STATE_METADATA_KEY = 'stage5State';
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
): EvaluateStage5BurndownResult {
  return getMigrationPolicy({}).repair.auditBurndown(input);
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

function matchTreeArtifacts(
  treeEntries: ReadonlyMap<string, { readonly oid: string }>,
  rawPath: string,
): { readonly paths: readonly string[]; readonly blobOids: Readonly<Record<string, string>> } | undefined {
  const normalized = normalizeGitPath(rawPath);
  if (!normalized) return undefined;
  const exact = treeEntries.get(normalized);
  if (exact) {
    return { paths: [normalized], blobOids: { [normalized]: exact.oid } };
  }
  const prefix = `${normalized}/`;
  const matchedPaths: string[] = [];
  const blobOids: Record<string, string> = {};
  for (const [entryPath, entry] of treeEntries) {
    if (entryPath.startsWith(prefix)) {
      matchedPaths.push(entryPath);
      blobOids[entryPath] = entry.oid;
    }
  }
  if (matchedPaths.length === 0) return undefined;
  matchedPaths.sort((a, b) => a.localeCompare(b));
  return { paths: matchedPaths, blobOids };
}

export async function settleRemainingObligations(
  ctx: PipelineContext,
  targetTreeOid: string,
  operatorOraclePassed: boolean,
  auditShards: readonly Stage5AuditShardSnapshot[],
  options?: { readonly reverifyIds?: ReadonlySet<string> },
): Promise<void> {
  const generation = ctx.getGeneration();
  const profileId = verificationProfileId(ctx.spec);
  const profileByName = new Map(ctx.spec.source.buildProfiles.map((p) => [p.name, p]));
  const assetByPath = new Map(
    ctx.spec.source.assets.map((asset) => [normalizeGitPath(asset.path) ?? asset.path.trim(), asset]),
  );

  const passingGates = ctx.ledger
    .listGateResults({ generation, treeOid: targetTreeOid })
    .filter((row) => row.passed && !row.deferred);
  const findLastGate = (pred: (row: (typeof passingGates)[number]) => boolean) => {
    for (let i = passingGates.length - 1; i >= 0; i--) {
      if (pred(passingGates[i]!)) return passingGates[i]!;
    }
    return undefined;
  };
  const passingBuildGate = findLastGate((g) => g.evidence?.['gateKind'] === 'build');
  const passingTestGate = findLastGate((g) => g.evidence?.['gateKind'] === 'test');
  const passingBoundaryGate = findLastGate(
    (g) => g.evidence?.['gateKind'] === 'boundary-check' || g.gateName.includes('boundary'),
  );
  const passingOracleGate = findLastGate(
    (g) => isPassingBehavioralOracle(g)
      && (!g.evidence?.['verificationProfileId'] || g.evidence['verificationProfileId'] === profileId),
  );
  const executableGate = passingBuildGate ?? passingTestGate;

  const passingShards = auditShards.filter((s) => s.lastPassed);
  const coveredByShard = new Map<string, Stage5AuditShardSnapshot>();
  const debtEvidenceByObId = new Map<string, { readonly shardId: string; readonly evidence: string }>();
  for (const shard of passingShards) {
    for (const obId of shard.coveredObligationIds ?? []) {
      if (!coveredByShard.has(obId)) coveredByShard.set(obId, shard);
    }
    for (const [obId, ev] of Object.entries(shard.debtEvidence ?? {})) {
      if (!debtEvidenceByObId.has(obId)) {
        debtEvidenceByObId.set(obId, { shardId: shard.shardId, evidence: ev });
      }
    }
  }

  let treeEntriesCache: ReadonlyMap<string, { readonly oid: string }> | undefined;
  const getTreeEntries = async (): Promise<ReadonlyMap<string, { readonly oid: string }>> => {
    if (!treeEntriesCache) {
      treeEntriesCache = await ctx.gitRepo.readTreeEntries(targetTreeOid);
    }
    return treeEntriesCache;
  };

  const reverifyIds = options?.reverifyIds;
  const candidates = ctx.obligationLedger.list().filter(
    (ob) => ob.status === 'open' || (reverifyIds?.has(ob.id) === true && ob.status === 'discharged'),
  );

  const dischargeWithWitness = (ob: ObligationRecord, witness: ObligationWitness): void => {
    const updated = ctx.obligationLedger.discharge(ob.id, witness);
    ctx.ledger.upsertObligation(generation, updated);
  };

  const failReverifyIfNeeded = (ob: ObligationRecord): void => {
    if (ob.status === 'discharged' && reverifyIds?.has(ob.id)) {
      const reopened = ctx.obligationLedger.reopen(ob.id);
      ctx.ledger.upsertObligation(generation, reopened);
    }
  };

  for (const ob of candidates) {
    const matchingWaiver = findMatchingObligationWaiver(ctx.spec.policy.waivers, ob);
    if (matchingWaiver) {
      const updated = ctx.obligationLedger.waive(ob.id, matchingWaiver);
      ctx.ledger.upsertObligation(generation, updated);
      continue;
    }

    if (ob.kind === 'audit-debt') {
      const debtEntry = debtEvidenceByObId.get(ob.id);
      if (debtEntry && (operatorOraclePassed || ob.id.startsWith('routed-audit:'))) {
        if (!ob.id.startsWith('routed-audit:') && operatorOraclePassed && passingOracleGate) {
          const rawCmds = passingOracleGate.evidence?.['commandsRun'];
          const commandsRun = Array.isArray(rawCmds)
            ? rawCmds.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
            : [];
          dischargeWithWitness(ob, {
            kind: 'behavioral-oracle',
            treeOid: targetTreeOid,
            gateName: passingOracleGate.gateName,
            commandsRun: commandsRun.length > 0 ? commandsRun : ['verify'],
            verificationProfileId: profileId,
            provenance: `auditor-shard:${debtEntry.shardId}`,
            summary: `${debtEntry.evidence} (confirmed by oracle "${passingOracleGate.gateName}")`,
          });
        } else {
          dischargeWithWitness(ob, {
            kind: 'auditor-verdict',
            treeOid: targetTreeOid,
            shardId: debtEntry.shardId,
            verdict: 'confirmed-fixed',
            evidenceText: debtEntry.evidence,
            verificationProfileId: profileId,
            summary: debtEntry.evidence,
          });
        }
      } else {
        failReverifyIfNeeded(ob);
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
      if (executableGate) {
        const coveringShard = coveredByShard.get(ob.id);
        const effectiveCommand = typeof executableGate.evidence?.['effectiveCommand'] === 'string'
          ? executableGate.evidence['effectiveCommand']
          : undefined;
        const gateProfile = typeof executableGate.evidence?.['verificationProfileId'] === 'string'
          ? executableGate.evidence['verificationProfileId']
          : profileId;
        dischargeWithWitness(ob, {
          kind: 'command',
          treeOid: targetTreeOid,
          gateName: executableGate.gateName,
          ...(effectiveCommand ? { command: effectiveCommand } : {}),
          exitCode: 0,
          passed: true,
          verificationProfileId: gateProfile,
          provenance: coveringShard ? `auditor-shard:${coveringShard.shardId}` : `host-platform:${process.platform}`,
          summary: `Build profile "${ob.subject}" verified on host "${process.platform}" via passing gate "${executableGate.gateName}"`,
        });
      } else {
        const debtEntry = debtEvidenceByObId.get(ob.id);
        if (debtEntry) {
          dischargeWithWitness(ob, {
            kind: 'auditor-verdict',
            treeOid: targetTreeOid,
            shardId: debtEntry.shardId,
            verdict: 'verified',
            evidenceText: debtEntry.evidence,
            verificationProfileId: profileId,
            summary: debtEntry.evidence,
          });
        } else {
          failReverifyIfNeeded(ob);
        }
      }
      continue;
    }

    if (ob.kind === 'non-code-asset') {
      const assetKey = normalizeGitPath(ob.subject) ?? ob.subject.trim();
      const asset = assetByPath.get(assetKey);
      const role = asset ? resolveSourceAssetRole(asset) : 'deliverable';
      const expectedTargetPath = asset?.targetPath ?? ob.subject;
      const treeEntries = await getTreeEntries();
      const matched = matchTreeArtifacts(treeEntries, expectedTargetPath);
      if (matched) {
        const preview = matched.paths.slice(0, 3).join(', ');
        const suffix = matched.paths.length > 3 ? ` (+${matched.paths.length - 3} more)` : '';
        dischargeWithWitness(ob, {
          kind: 'verified-artifact',
          treeOid: targetTreeOid,
          paths: [...matched.paths],
          blobOids: { ...matched.blobOids },
          provenance: `git-tree:${targetTreeOid.slice(0, 12)}`,
          summary: `Verified non-code asset "${ob.subject}" in candidate tree at ${preview}${suffix}`,
        });
        continue;
      }
      const debtEntry = debtEvidenceByObId.get(ob.id);
      if (debtEntry) {
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict',
          treeOid: targetTreeOid,
          shardId: debtEntry.shardId,
          verdict: 'verified',
          evidenceText: debtEntry.evidence,
          verificationProfileId: profileId,
          summary: debtEntry.evidence,
        });
        continue;
      }
      const coveringShard = coveredByShard.get(ob.id);
      if (role !== 'deliverable' && coveringShard) {
        const checked = coveringShard.lastCheckedFiles.slice(0, 5).join(', ') || 'workspace';
        const evidenceText = `Non-deliverable ${role} asset "${ob.subject}" audited by shard "${coveringShard.shardId}" (checked: ${checked})`;
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict',
          treeOid: targetTreeOid,
          shardId: coveringShard.shardId,
          verdict: 'verified',
          evidenceText,
          verificationProfileId: profileId,
          provenance: `asset-role:${role}`,
          summary: evidenceText,
        });
        continue;
      }
      failReverifyIfNeeded(ob);
      continue;
    }

    if (ob.kind === 'boundary-contract') {
      if (passingBoundaryGate) {
        const effectiveCommand = typeof passingBoundaryGate.evidence?.['effectiveCommand'] === 'string'
          ? passingBoundaryGate.evidence['effectiveCommand']
          : undefined;
        dischargeWithWitness(ob, {
          kind: 'command',
          treeOid: targetTreeOid,
          gateName: passingBoundaryGate.gateName,
          ...(effectiveCommand ? { command: effectiveCommand } : {}),
          exitCode: 0,
          passed: true,
          verificationProfileId: profileId,
          summary: `Boundary contract "${ob.subject}" verified by passing gate "${passingBoundaryGate.gateName}"`,
        });
        continue;
      }
      const debtEntry = debtEvidenceByObId.get(ob.id);
      if (debtEntry) {
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict',
          treeOid: targetTreeOid,
          shardId: debtEntry.shardId,
          verdict: 'verified',
          evidenceText: debtEntry.evidence,
          verificationProfileId: profileId,
          summary: debtEntry.evidence,
        });
        continue;
      }
      const coveringShard = coveredByShard.get(ob.id);
      if (coveringShard && executableGate) {
        const checked = coveringShard.lastCheckedFiles.slice(0, 5).join(', ') || 'workspace';
        const evidenceText = `Boundary contract "${ob.subject}" verified by passing shard "${coveringShard.shardId}" and gate "${executableGate.gateName}" (checked: ${checked})`;
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict',
          treeOid: targetTreeOid,
          shardId: coveringShard.shardId,
          verdict: 'verified',
          evidenceText,
          verificationProfileId: profileId,
          provenance: `gate:${executableGate.gateName}`,
          summary: evidenceText,
        });
        continue;
      }
      failReverifyIfNeeded(ob);
      continue;
    }

    if (ob.kind === 'entry-point') {
      const debtEntry = debtEvidenceByObId.get(ob.id);
      if (debtEntry) {
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict',
          treeOid: targetTreeOid,
          shardId: debtEntry.shardId,
          verdict: 'verified',
          evidenceText: debtEntry.evidence,
          verificationProfileId: profileId,
          summary: debtEntry.evidence,
        });
        continue;
      }
      const coveringShard = coveredByShard.get(ob.id);
      if (coveringShard && executableGate) {
        const checked = coveringShard.lastCheckedFiles.slice(0, 5).join(', ') || 'workspace';
        const evidenceText = `Entry point "${ob.subject}" verified by passing shard "${coveringShard.shardId}" and gate "${executableGate.gateName}" (checked: ${checked})`;
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict',
          treeOid: targetTreeOid,
          shardId: coveringShard.shardId,
          verdict: 'verified',
          evidenceText,
          verificationProfileId: profileId,
          provenance: `gate:${executableGate.gateName}`,
          summary: evidenceText,
        });
        continue;
      }
      failReverifyIfNeeded(ob);
    }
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
    routedAuditObs: ctx.obligationLedger.list({ kind: 'audit-debt' })
      .filter((ob) => (
        ob.status === 'open'
        || (
          options.resetInvalidatedShardsFromTree !== undefined
          && ob.status === 'discharged'
          && ob.evidenceTreeOid === options.resetInvalidatedShardsFromTree
        )
      ) && !findMatchingObligationWaiver(ctx.spec.policy.waivers, ob)),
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
    && flowState.checkpointTree !== activeTree
    && !(flowState.activeBatch && await recoverRemediationBatchFence(ctx, flowState.activeBatch, activeCommit, activeTree))) {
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
    const finalChangedFiles = new Set(finalDiffs.map((d) => d.path));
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
                await bestEffortObservability(
                  'Stage 5 discovery progress snapshot',
                  () => ctx.progress.writeSnapshot(ctx.stateDir),
                  ctx.logger,
                );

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
                      const covered = new Set<string>(st.coveredObligationIds ?? []);
                      for (const ob of shard.routedObligations) {
                        const evidence = confirmRes.resolvedEvidence?.get(ob.id);
                        if (evidence) {
                          (st.debtEvidence ??= {})[ob.id] = evidence;
                          covered.add(ob.id);
                        }
                      }
                      if (covered.size > 0) {
                        st.coveredObligationIds = [...covered].sort((a, b) => a.localeCompare(b));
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

                    const burndown = getMigrationPolicy(ctx).repair.auditBurndown({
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
                    await bestEffortObservability(
                      'Stage 5 burn-down progress snapshot',
                      () => ctx.progress.writeSnapshot(ctx.stateDir),
                      ctx.logger,
                    );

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

async function runFinalizationRole(
  ctx: PipelineContext,
  role: FinalizationRole,
  description: string,
  parentSpanId?: string,
) {
  return runWithSpan(
    ctx,
    {
      stage: 5,
      kind: role === 'e2e-tester' ? 'stage5-e2e' : 'stage5-docs',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Stage 5 ${role}`,
    },
    (roleSpanId) => runFinalizationRoleImpl(ctx, role, description, roleSpanId),
  );
}

async function runFinalizationRoleImpl(
  ctx: PipelineContext,
  role: FinalizationRole,
  description: string,
  roleSpanId: string,
): Promise<{
  readonly commitOid: string;
  readonly treeOid: string;
}> {
  const generation = ctx.getGeneration();
  const runPlanHash = ctx.getRunPlanHash();
  const maxRoleAttempts = 1 + ctx.spec.verification.maxFinalRetries;
  const cacheKey = resolveConvergenceCacheKey(ctx);
  const hasCacheSeed = ctx.languagePack.cacheSeed !== undefined;
  const { activeCommit: baseCommit, activeTree: baseTree } = await readIntegrationTip(ctx);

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
      const launched = await launchStageAgent(ctx, {
        role,
        stage: 5,
        generation,
        prompt,
        workspace: lease,
        attempt: roleAttempt,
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
    return {
      commitOid: activeCommit,
      treeOid: activeTree,
    };
  }

  const scopeLabel = `final-${role}`;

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
    if (verifyRes.passed) {
      return {
        commitOid: activeCommit,
        treeOid: activeTree,
      };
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
  await bestEffortObservability(
    'Stage 5 start progress snapshot',
    () => ctx.progress.writeSnapshot(ctx.stateDir),
    ctx.logger,
  );
  ctx.logger.info('Starting Stage 5: Cross-Unit Parity Audit, Certification & Finalization');

  const generation = ctx.getGeneration();
  const boundary = parseStopBoundary(ctx.until);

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
    && existingVerifiedSp.treeOid === verifiedTree
    && (existingVerifiedSp.generation === generation || rewoundToVerified)
    && hasColdCertificationOnTree(ctx, existingVerifiedSp.generation, verifiedTree);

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
              await bestEffortObservability(
                'Stage 5 refreshed verified safe-point progress snapshot',
                () => ctx.progress.writeSnapshot(ctx.stateDir),
                ctx.logger,
              );
            }
            const savedFinalFlow = ctx.ledger.getFlowSnapshot(stage5ScopeFlowId('final'));
            const savedSnap = savedFinalFlow?.snapshot && typeof savedFinalFlow.snapshot === 'object'
              ? (savedFinalFlow.snapshot as FlowCheckpointSnapshot<PipelineContext>)
              : undefined;
            const savedMeta = savedSnap?.metadata?.[STAGE5_STATE_METADATA_KEY];
            const parsedSaved = savedMeta ? Stage5FlowStateSchema.safeParse(savedMeta) : undefined;
            if (parsedSaved?.success && parsedSaved.data.auditShards.length > 0) {
              verifiedAuditShards = parsedSaved.data.auditShards;
            }
            finalCommit = verifiedCommit;
            finalTree = verifiedTree;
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
            ctx,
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

          await settleRemainingObligations(
            ctx,
            verifiedTree,
            hasBehavioralOracleOnTree(ctx, generation, verifiedTree),
            verifiedAuditShards,
          );

          unitCerts = ctx.ledger
            .listUnits()
            .map((u) => u.cert)
            .filter((c): c is UnitCertificate => c !== undefined);
          const safePointsBeforeVerified = ctx.ledger.listSafePoints();
          const verifiedObligations = ctx.obligationLedger.list();
          const closure = evaluateObligationClosure({
            obligations: verifiedObligations,
            expectedTreeOid: verifiedTree,
            unitCertificates: unitCerts,
            safePoints: safePointsBeforeVerified,
          });
          if (!closure.closed) {
            throw new Error(
              `Stage 5 Obligation Ledger not closed before safe/verified: ${formatObligationClosureReason(closure)}`,
            );
          }

          const unsettledUnits = openAuditDebtUnits(unitCerts, verifiedObligations, verifiedTree);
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
          await bestEffortObservability(
            'Stage 5 verified safe-point progress snapshot',
            () => ctx.progress.writeSnapshot(ctx.stateDir),
            ctx.logger,
          );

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
                let finalizationSucceeded = false;
                let finalizationError: Error | undefined;
                const preFinalObligations = ctx.obligationLedger.list();
                let mutatedObligationsInFinal = false;

                const restorePreFinalObligations = (): void => {
                  if (!mutatedObligationsInFinal) return;
                  for (const orig of preFinalObligations) {
                    if (orig.status === 'open') {
                      ctx.ledger.upsertObligation(generation, ctx.obligationLedger.reopen(orig.id));
                    } else if (orig.status === 'discharged' && orig.evidenceTreeOid) {
                      const restored = orig.witness
                        ? ctx.obligationLedger.discharge(orig.id, orig.witness)
                        : ctx.obligationLedger.discharge(orig.id, orig.evidenceTreeOid, orig.evidence);
                      ctx.ledger.upsertObligation(generation, restored);
                    } else if (orig.status === 'unverified' && orig.evidence) {
                      ctx.ledger.upsertObligation(generation, ctx.obligationLedger.markUnverified(orig.id, orig.evidence));
                    } else if (orig.status === 'waived') {
                      const waiver = findMatchingObligationWaiver(ctx.spec.policy.waivers, orig);
                      if (waiver) {
                        ctx.ledger.upsertObligation(generation, ctx.obligationLedger.waive(orig.id, waiver));
                      }
                    }
                  }
                  mutatedObligationsInFinal = false;
                };

                const roleStep = (role: FinalizationRole, description: string, dependsOn: string[]) =>
                  step<PipelineContext>({
                    id: `stage5-final-${role}`,
                    name: `Stage 5: ${role}`,
                    dependsOn,
                    run: async () => {
                      const result = await runFinalizationRole(ctx, role, description, stageSpanId);
                      finalCommit = result.commitOid;
                      finalTree = result.treeOid;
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
                    run: async () => {
                      let finalAuditShards = verifiedAuditShards;
                      if (finalTree !== verifiedTree) {
                        const finalConvergence = await runStage5AuditConvergenceLoop({
                          ctx,
                          scopeLabel: 'final',
                          initialCommit: finalCommit,
                          initialTree: finalTree,
                          parentSpanId: stageSpanId,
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
                        finalAuditShards = finalConvergence.auditShards;

                        unitCerts = ctx.ledger
                          .listUnits()
                          .map((u) => u.cert)
                          .filter((c): c is UnitCertificate => c !== undefined);
                        const safePointsBeforeFinal = ctx.ledger.listSafePoints();
                        const preFinalClosure = evaluateObligationClosure({
                          obligations: ctx.obligationLedger.list(),
                          expectedTreeOid: finalTree,
                          unitCertificates: unitCerts,
                          safePoints: safePointsBeforeFinal,
                        });
                        if (!preFinalClosure.closed) {
                          mutatedObligationsInFinal = true;
                          await settleRemainingObligations(
                            ctx,
                            finalTree,
                            hasBehavioralOracleOnTree(ctx, generation, finalTree),
                            finalAuditShards,
                            { reverifyIds: new Set(preFinalClosure.mismatchedTreeIds) },
                          );
                        }
                        const finalObligations = ctx.obligationLedger.list();
                        const finalClosure = evaluateObligationClosure({
                          obligations: finalObligations,
                          expectedTreeOid: finalTree,
                          unitCertificates: unitCerts,
                          safePoints: safePointsBeforeFinal,
                        });
                        if (!finalClosure.closed) {
                          throw new Error(
                            `Stage 5 Obligation Ledger not closed before safe/final: ${formatObligationClosureReason(finalClosure)}`,
                          );
                        }
                        const finalUnsettledUnits = openAuditDebtUnits(unitCerts, finalObligations, finalTree);
                        if (finalUnsettledUnits.length > 0) {
                          throw new Error(
                            `Stage 5 cannot certify safe/final while provisional unit(s) carry unwaived open audit debt: ${finalUnsettledUnits.join(', ')}`,
                          );
                        }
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
                            restorePreFinalObligations();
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

          const terminalStatus = stoppedAtVerified ? 'stopped' : 'completed';
          ctx.ledger.updateRunStatus(generation, terminalStatus);
          if (stoppedAtVerified) {
            ctx.progress.setRunStatus('stopped', 'Stopped cleanly at --until verified');
          } else {
            ctx.progress.setRunStatus('completed');
          }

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

          await bestEffortObservability(
            'Stage 5 report progress snapshot',
            () => ctx.progress.writeSnapshot(ctx.stateDir),
            ctx.logger,
          );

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
