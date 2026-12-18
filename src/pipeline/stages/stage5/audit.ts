/**
 * Stage 5 Sharded Seam Discovery, Oversized Sub-Sharding, and Diff-Anchored
 * Confirmation.
 *
 * @module pipeline/stages/stage5/audit
 */

import { randomUUID } from 'node:crypto';
import { defineFlow, map } from '@cadre-dev/framework/flow';
import type { AuditorOutput } from '../../../agents/index.js';
import { buildUnitPrefix } from '../../../agents/unit-prefix.js';
import type {
  GateFinding,
  GateResult,
  Stage5InvalidFinding,
  Stage5ObligationVerdictEvidence,
} from '../../../spec/contracts.js';
import type { OperatorWaiver } from '../../../spec/schema.js';
import {
  auditFindingToWaiverTarget,
  findMatchingObligationWaiver,
  findingIdentityKey,
  uniqueFindingId,
} from '../../../verification/index.js';
import { enforcePositiveEvidence } from '../../../verification/gate-runner.js';
import { isBlockingFinding } from '../../../policy/repair.js';
import { recordGateDispositionToLedger, runRecordedGate } from '../../../verification/workspace/ledger.js';
import type { Stage5AuditContext } from '../../runtime/capabilities.js';
import { runCadreFlowUnwrapped, runWithSpan } from '../../runtime/context.js';
import { buildStage5AuditShardPromptSections, discoveryEvidenceError } from './audit-prompts.js';
import {
  collectStage5VerdictObligations,
  didChangesInvalidateShard,
  makeShardEvidence,
  type Stage5AuditShardEvidence,
  type Stage5AuditShardState,
  type Stage5CrossUnitAuditShard,
  type Stage5CrossUnitAuditState,
} from './audit-shards.js';
import {
  buildStage5ObligationVerdictItem,
  launchStage5AuditJob,
  runStage5ObligationVerdicts,
  type Stage5ObligationVerdictItem,
} from './audit-verdicts.js';
import { createSourceParityEvidenceCheck, sourceParityWitnessVerdict } from './source-parity.js';

export { runStage5ObligationVerdicts, type Stage5ObligationVerdictItem } from './audit-verdicts.js';

export {
  applyStage5DiffConfirmationGuardrails,
  buildStage5AuditShardPromptSections,
  buildStage5DiffConfirmationPromptSections,
  runStage5DiffConfirmation,
  type ApplyStage5DiffConfirmationGuardrailsInput,
  type ApplyStage5DiffConfirmationGuardrailsResult,
  type RunStage5DiffConfirmationInput,
  type RunStage5DiffConfirmationResult,
} from './audit-prompts.js';
export {
  MAX_SHARD_OBLIGATIONS_IN_PROMPT,
  buildStage5CrossUnitAuditShards,
  collectStage5VerdictObligations,
  collectStage5UnitAuditFiles,
  createStage5CrossUnitAuditState,
  didChangesInvalidateShard,
  hydrateStage5AuditState,
  serializeStage5AuditState,
  type BuildStage5ShardsOptions,
  type Stage5AuditShardEvidence,
  type Stage5AuditShardKind,
  type Stage5AuditShardState,
  type Stage5CrossUnitAuditShard,
  type Stage5CrossUnitAuditState,
  type Stage5ShardPlanInput,
} from './audit-shards.js';

const SEVERITY_RANK: Readonly<Record<GateFinding['severity'], number>> = {
  critical: 3,
  major: 2,
  minor: 1,
};

export interface RunShardedCrossUnitAuditInput {
  readonly ctx: Stage5AuditContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly auditState: Stage5CrossUnitAuditState;
  readonly operatorOraclePassed: boolean;
  readonly attempt: number;
  readonly discoveryPass?: number;
  readonly invalidFindings?: readonly Stage5InvalidFinding[];
  readonly onlyInvalidatedSinceTree?: string;
  readonly verdictsOnly?: boolean;
  readonly parityOnly?: boolean;
  readonly auditSpanId?: string;
}

interface PlannedShard {
  readonly shard: Stage5CrossUnitAuditShard;
  readonly state: Stage5AuditShardState;
  readonly discover: boolean;
  readonly verdictItems: readonly Stage5ObligationVerdictItem[];
}

interface ShardRunContext extends RunShardedCrossUnitAuditInput {
  readonly gateName: string;
  readonly generation: number;
  readonly effectivePass: number;
}

interface ShardLaunchOutcome {
  readonly discoveryOutput?: AuditorOutput;
  readonly verdictOutputs: readonly AuditorOutput[];
  readonly verdicts: ReadonlyMap<string, Stage5ObligationVerdictEvidence>;
  readonly errors: readonly string[];
}

interface ShardExecutionOutcome {
  readonly shard: Stage5CrossUnitAuditShard;
  readonly findings: readonly GateFinding[];
  readonly checkedFiles: readonly string[];
  readonly checkedSymbols: readonly string[];
  readonly obligationFindingIds?: ReadonlySet<string>;
  readonly evidence: Stage5AuditShardEvidence;
}

async function launchShardDiscovery(
  env: ShardRunContext,
  shard: Stage5CrossUnitAuditShard,
  leasePath: string,
): Promise<{ readonly effectiveOutput?: AuditorOutput; readonly errorMessage?: string }> {
  const { ctx, scopeLabel, treeOid, generation, attempt, effectivePass, operatorOraclePassed, invalidFindings } = env;
  const workspaceUnit = shard.unitId ? undefined : buildUnitPrefix(ctx);
  return launchStage5AuditJob(
    {
      ctx, generation, attempt, leasePath, treeOid,
      scope: `${scopeLabel}:discovery:p${effectivePass}:r${attempt}:${shard.id}:0`,
      ...(shard.unitId ? { unitId: shard.unitId } : {}),
    },
    (retryFeedback) => {
      const { 'Cross-Unit Final Audit Scope': scope, ...extraSections } = buildStage5AuditShardPromptSections({
        shard, treeOid, discoveryPass: effectivePass, operatorOraclePassed, invalidFindings, retryFeedback,
      });
      return ctx.promptAssembler.assemble({
        role: 'auditor',
        auditProfile: 'discovery',
        ...(shard.unitId ? { unitId: shard.unitId } : workspaceUnit ? { unit: workspaceUnit } : {}),
        taskContext: { requiredSections: { 'Cross-Unit Final Audit Scope': scope! }, extraSections },
      });
    },
    (output) => discoveryEvidenceError(output, shard, treeOid),
  );
}

function shardCoverage(outputs: readonly AuditorOutput[], prior?: Stage5AuditShardState) {
  return {
    checkedFiles: [...new Set([...(prior?.lastCheckedFiles ?? []), ...outputs.flatMap(o => o.coverage.checkedFiles)])],
    checkedSymbols: [...new Set([...(prior?.lastCheckedSymbols ?? []), ...outputs.flatMap(o => o.coverage.checkedSymbols)])],
  };
}

async function launchShardAudit(
  env: ShardRunContext,
  planItem: PlannedShard,
  leasePath: string,
): Promise<ShardLaunchOutcome> {
  const { ctx, treeOid, scopeLabel, effectivePass, generation, attempt } = env;
  const { shard, discover, verdictItems } = planItem;
  const discovery = discover ? await launchShardDiscovery(env, shard, leasePath) : undefined;
  const focused = await runStage5ObligationVerdicts({
    ctx, treeOid, generation, attempt, leasePath, items: verdictItems,
    scope: `${scopeLabel}:obligation-verdict:p${effectivePass}:r${attempt}:${shard.id}`,
    ...(shard.unitId ? { unitId: shard.unitId } : {}),
  });
  return {
    ...(discovery?.effectiveOutput ? { discoveryOutput: discovery.effectiveOutput } : {}),
    verdictOutputs: focused.outputs,
    verdicts: focused.verdicts,
    errors: [...(discovery?.errorMessage ? [discovery.errorMessage] : []), ...focused.errors],
  };
}

function evaluateShardOutput(
  env: ShardRunContext,
  planItem: PlannedShard,
  shardDurationMs: number,
  outcome: ShardLaunchOutcome,
): ShardExecutionOutcome {
  const { ctx, auditState, gateName, scopeLabel, treeOid, effectivePass } = env;
  const { shard, state: st, discover } = planItem;
  const { discoveryOutput, verdictOutputs, verdicts, errors } = outcome;
  const waivers = ctx.spec.policy.waivers;
  const isUnwaived = (finding: GateFinding) =>
    auditState.sourceParityScopes.has(finding.id)
    || findMatchingObligationWaiver(waivers, auditFindingToWaiverTarget(finding, shard.unitId)) === undefined;

  if (discover) {
    st.discoveryPassed = discoveryOutput?.status === 'completed'
      && !discoveryOutput.findings.some((f) => isBlockingFinding(f) && isUnwaived(f));
    if (discoveryOutput) {
      st.discoveryPassesRun = Math.max(st.discoveryPassesRun + 1, effectivePass);
      st.lastAuditedTree = treeOid;
    }
  }

  const obligationFindings = verdictOutputs.flatMap(out => out.findings);
  const reports = discoveryOutput ? [...verdictOutputs, discoveryOutput] : verdictOutputs;
  const findings = [...obligationFindings, ...(discoveryOutput?.findings ?? [])];
  const prior = discover ? undefined : st;
  const { checkedFiles, checkedSymbols } = shardCoverage(reports, prior);
  const auditorInvocationFailed = errors.length > 0;
  const shardGate = auditState.shards.length === 1 ? gateName : `${gateName}:${shard.id}`;
  const errorFinding: GateFinding | undefined = auditorInvocationFailed ? {
    id: `${shardGate}:error`,
    severity: 'critical',
    category: 'audit-error',
    message: errors.join('; '),
    ...(shard.targetPath ? { filePath: shard.targetPath } : {}),
  } : undefined;

  const unwaivedFindings = findings.filter(isUnwaived);
  const waivedCount = findings.length - unwaivedFindings.length;
  if (waivedCount > 0) {
    ctx.logger.info(
      `Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}) waived ${waivedCount} finding(s) via policy.waivers`,
    );
  }

  const blocked = unwaivedFindings.some(isBlockingFinding);
  const retainedDiscovery = st.discoveryPassesRun > 0 && (st.discoveryPassed ?? st.lastPassed);
  const complete = !auditorInvocationFailed && reports.every(out => out.status === 'completed');
  const passed = complete && (discover || retainedDiscovery) && !blocked
    && !verdictOutputs.some(out => out.verdicts?.some(v => v.status === 'incomplete'));
  const enforcedShard = enforcePositiveEvidence(
    {
      gateName: shardGate, tier: 3, treeOid, durationMs: shardDurationMs, passed,
      findings: [...unwaivedFindings, ...(errorFinding ? [errorFinding] : [])],
      evidence: { gateKind: 'semantic-audit', status: passed ? 'passed' : 'failed', checkedFiles, checkedSymbols },
    },
    { expectedTreeOid: treeOid, gateKind: 'semantic-audit', waivers },
  );

  st.lastPassed = enforcedShard.passed;
  st.pendingConfirmation = complete && blocked;
  if (reports.length) {
    // A focused parity review must not expand the discovery shard's invalidation set.
    const seamCoverage = shardCoverage([
      ...(discoveryOutput ? [discoveryOutput] : []),
      ...verdictOutputs.filter((out) => !out.verdicts?.some((v) => auditState.sourceParityScopes.has(v.findingId))),
    ], prior);
    st.lastCheckedFiles = seamCoverage.checkedFiles;
    st.lastCheckedSymbols = seamCoverage.checkedSymbols;
  }
  if (verdicts.size > 0) {
    st.obligationVerdicts = { ...st.obligationVerdicts, ...Object.fromEntries(verdicts) };
  }

  return {
    shard,
    findings: enforcedShard.findings,
    checkedFiles,
    checkedSymbols,
    obligationFindingIds: new Set(obligationFindings.map(f => f.id)),
    evidence: makeShardEvidence(shard, {
      skippedClean: !discover,
      discoveryPass: discover ? effectivePass : st.discoveryPassesRun,
      passed: enforcedShard.passed,
      findingCount: enforcedShard.findings.length,
      durationMs: shardDurationMs,
      ...(auditorInvocationFailed ? { auditorInvocationFailed: true } : {}),
    }),
  };
}

function aggregateShardOutcomes(
  env: ShardRunContext,
  outcomes: readonly ShardExecutionOutcome[],
  durationMs: number,
): GateResult {
  const { ctx, gateName, treeOid, effectivePass } = env;
  const aggregatedFindings: GateFinding[] = [];
  const dedupIndex = new Map<string, number>();
  const usedIds = new Set<string>();
  const checkedFilesSet = new Set<string>();
  const checkedSymbolsSet = new Set<string>();
  let anyInvocationFailed = false;
  let allPassed = true;
  const reservedObligationIds = new Set(outcomes.flatMap((outcome) => [...(outcome.obligationFindingIds ?? [])]));

  for (const outcome of outcomes) {
    if (!outcome.evidence.passed) allPassed = false;
    if (outcome.evidence.auditorInvocationFailed) anyInvocationFailed = true;
    for (const f of outcome.findings) {
      const dupKey = env.auditState.sourceParityScopes.has(f.id) && outcome.obligationFindingIds?.has(f.id)
        ? f.id : findingIdentityKey(f);
      const existingIdx = dedupIndex.get(dupKey);
      if (existingIdx !== undefined) {
        let existing = aggregatedFindings[existingIdx]!;
        if (existing.id !== f.id && outcome.obligationFindingIds?.has(f.id) && !usedIds.has(f.id)) {
          usedIds.delete(existing.id);
          usedIds.add(f.id);
          existing = { ...existing, id: f.id };
          aggregatedFindings[existingIdx] = existing;
        }
        const mergedRepairPaths =
          existing.repairPaths || f.repairPaths
            ? [...new Set([...(existing.repairPaths ?? []), ...(f.repairPaths ?? [])])].sort()
            : undefined;
        if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[existing.severity]) {
          aggregatedFindings[existingIdx] = {
            ...f,
            id: existing.id,
            ...(mergedRepairPaths && mergedRepairPaths.length > 0 ? { repairPaths: mergedRepairPaths } : {}),
          };
        } else if (mergedRepairPaths && mergedRepairPaths.length > 0) {
          aggregatedFindings[existingIdx] = { ...existing, repairPaths: mergedRepairPaths };
        }
        continue;
      }
      const requestedId = reservedObligationIds.has(f.id) && !outcome.obligationFindingIds?.has(f.id)
        ? `${outcome.shard.id}:${f.id}`
        : f.id;
      const finalId = uniqueFindingId(requestedId, outcome.shard.id, usedIds);
      dedupIndex.set(dupKey, aggregatedFindings.length);
      aggregatedFindings.push(finalId === f.id ? f : { ...f, id: finalId });
    }
    for (const cf of outcome.checkedFiles) checkedFilesSet.add(cf);
    for (const cs of outcome.checkedSymbols) checkedSymbolsSet.add(cs);
  }

  const activeCount = outcomes.filter((o) => !o.evidence.skippedClean).length;
  const passed = allPassed && !anyInvocationFailed;

  return enforcePositiveEvidence(
    {
      gateName,
      tier: 3,
      passed,
      treeOid,
      durationMs,
      findings: aggregatedFindings,
      evidence: {
        gateKind: 'semantic-audit',
        status: passed ? 'passed' : 'failed',
        checkedFiles: [...checkedFilesSet],
        checkedSymbols: [...checkedSymbolsSet],
        discoveryPass: effectivePass,
        activeShardCount: activeCount,
        skippedShardCount: outcomes.length - activeCount,
        shards: outcomes.map((o) => o.evidence),
        ...(anyInvocationFailed ? { auditorInvocationFailed: true } : {}),
      },
    },
    { expectedTreeOid: treeOid, gateKind: 'semantic-audit', waivers: ctx.spec.policy.waivers },
  );
}

export async function runShardedCrossUnitAudit(input: RunShardedCrossUnitAuditInput): Promise<GateResult> {
  const { ctx, commitOid, treeOid, scopeLabel, auditState, attempt, onlyInvalidatedSinceTree, auditSpanId } = input;
  const overallStart = Date.now();
  const effectivePass = input.discoveryPass ?? 1;
  const changedFilesCache = new Map<string, ReadonlySet<string>>();

  const getChangedFilesSince = async (prevTree?: string): Promise<ReadonlySet<string>> => {
    if (!prevTree || prevTree === treeOid) return new Set<string>();
    let files = changedFilesCache.get(prevTree);
    if (!files) {
      files = new Set((await ctx.gitRepo.diffTrees(prevTree, treeOid)).map((d) => d.path));
      changedFilesCache.set(prevTree, files);
    }
    return files;
  };

  const env: ShardRunContext = {
    ...input,
    gateName: `${scopeLabel}-cross-unit-audit`,
    generation: ctx.getGeneration(),
    effectivePass,
  };

  const pass2ChangedFiles = onlyInvalidatedSinceTree
    ? await getChangedFilesSince(onlyInvalidatedSinceTree)
    : undefined;
  const obligations = new Map(ctx.obligationLedger.list().map((ob) => [ob.id, ob]));
  for (const id of auditState.sourceParityScopes.keys()) {
    if (obligations.get(id)?.kind !== 'stage4-source-parity') throw new Error(`Missing Stage 4 source-parity obligation ${id}`);
  }
  const checkParityEvidence = createSourceParityEvidenceCheck(ctx, treeOid);
  const obligationsByShard = collectStage5VerdictObligations(obligations, auditState.shards, treeOid);

  const planned: PlannedShard[] = await Promise.all(
    auditState.shards.map(async (shard) => {
      const state = auditState.shardStates.get(shard.id)!;
      const changedFiles = pass2ChangedFiles ?? await getChangedFilesSince(state.lastAuditedTree);
      const alreadyDiscovered = state.lastAuditedTree === treeOid && state.discoveryPassesRun >= effectivePass;
      const discover = !input.verdictsOnly && (
        state.discoveryPassesRun === 0
        || !(state.discoveryPassed ?? state.lastPassed)
        || (!alreadyDiscovered && didChangesInvalidateShard(shard, changedFiles, auditState.allUnitTargetPaths, state.lastCheckedFiles))
      );
      const verdictItems: Stage5ObligationVerdictItem[] = [];
      for (const ob of obligationsByShard.get(shard.id)!) {
        const priorVerdict = state.obligationVerdicts?.[ob.id];
        if (ob.kind === 'stage4-source-parity') {
          const candidates = [priorVerdict, sourceParityWitnessVerdict(ob)];
          let carried: Stage5ObligationVerdictEvidence | undefined;
          for (const candidate of candidates) {
            if (candidate && await checkParityEvidence(ob, candidate, auditState.sourceParityScopes.get(ob.id))) {
              carried = { ...candidate, treeOid };
              break;
            }
          }
          if (carried) state.obligationVerdicts = { ...state.obligationVerdicts, [ob.id]: carried };
          else verdictItems.push(await buildStage5ObligationVerdictItem(
            ctx, ob, candidates.find((candidate) => candidate?.sourceParity),
            { scope: auditState.sourceParityScopes.get(ob.id), treeOid },
          ));
        } else if (!input.parityOnly && priorVerdict?.treeOid !== treeOid && !findMatchingObligationWaiver(ctx.spec.policy.waivers, ob)) {
          verdictItems.push(await buildStage5ObligationVerdictItem(ctx, ob, priorVerdict));
        }
      }
      return { shard, state, discover, verdictItems };
    }),
  );

  const skippedIds = planned.filter((p) => !p.discover).map((p) => p.shard.id);
  if (skippedIds.length > 0) {
    ctx.logger.info(
      `Stage 5 cross-unit discovery pass ${effectivePass} (${scopeLabel}) skipping ${skippedIds.length} clean untouched shard(s): ${skippedIds.join(', ')}`,
    );
  }

  const hasWork = (p: PlannedShard) => p.discover || p.verdictItems.length > 0;
  const lease = planned.some(hasWork)
    ? await ctx.worktreePool.acquire(commitOid, { leaseId: `stage5-audit-${scopeLabel}-${randomUUID().slice(0, 8)}` })
    : undefined;

  try {
    const executeShard = async (planItem: PlannedShard): Promise<ShardExecutionOutcome> => {
      const { shard, state: st, discover } = planItem;
      if (!hasWork(planItem)) {
        return {
          shard,
          findings: [],
          checkedFiles: [...st.lastCheckedFiles],
          checkedSymbols: [...st.lastCheckedSymbols],
          evidence: makeShardEvidence(shard, {
            skippedClean: true,
            discoveryPass: st.discoveryPassesRun,
            passed: st.lastPassed,
            findingCount: 0,
            durationMs: 0,
          }),
        };
      }

      const shardStart = Date.now();
      return runWithSpan(
        ctx,
        {
          stage: 5,
          kind: 'stage5-audit-shard',
          ...(auditSpanId ? { parentSpanId: auditSpanId } : {}),
          ...(shard.unitId ? { unitId: shard.unitId } : {}),
          label: `Cross-unit ${discover ? 'discovery shard' : 'obligation verdicts'} (pass ${effectivePass}): ${shard.label}`,
          meta: { scopeLabel, shardId: shard.id, shardKind: shard.kind, discoveryPass: effectivePass, attempt, obligationCount: planItem.verdictItems.length },
        },
        async () => {
          const launchOutcome = await launchShardAudit(env, planItem, lease!.path);
          return evaluateShardOutput(env, planItem, Date.now() - shardStart, launchOutcome);
        },
      );
    };

    const shardMapFlow = defineFlow<Stage5AuditContext>(
      `stage5-audit-shards-${scopeLabel}-p${effectivePass}-a${attempt}`,
      [
        map<Stage5AuditContext, unknown, ShardExecutionOutcome>({
          id: 'stage5-audit-shards',
          items: planned,
          concurrency: Math.max(1, ctx.spec.agents.concurrency),
          do: async (_execCtx, item) => executeShard(item as PlannedShard),
        }),
      ],
    );
    const evaluate = async () => {
      const flowRes = await runCadreFlowUnwrapped(shardMapFlow, ctx, {
        cancelMessage: `Stage 5 cross-unit audit (${scopeLabel}) cancelled`,
      });
      const shardOutcomes =
        (flowRes.outputs['stage5-audit-shards'] as ShardExecutionOutcome[] | undefined) ?? [];
      const result = aggregateShardOutcomes(env, shardOutcomes, Date.now() - overallStart);
      return { ...result, evidence: { ...result.evidence, auditScope: input.verdictsOnly ? 'obligation-verdict' : 'discovery' } };
    };

    if (lease) return await runRecordedGate(ctx, env.generation, { stage: 5, kind: 'stage', id: scopeLabel, treeOid }, evaluate);
    const result = await evaluate();
    recordGateDispositionToLedger(ctx, env.generation, 'stage', scopeLabel, result,
      'assurance', 'Cross-unit shard selection did not require a new audit', 5);
    return result;
  } finally {
    if (lease) await lease.release();
  }
}

export function synthesizeStage5PassingAuditGateResult(input: {
  readonly scopeLabel: string;
  readonly treeOid: string;
  readonly auditState: Stage5CrossUnitAuditState;
  readonly discoveryPass: number;
  readonly confirmationCheckedFiles?: readonly string[];
  readonly confirmationCheckedSymbols?: readonly string[];
  readonly waivers?: readonly OperatorWaiver[];
  readonly durationMs?: number;
}): GateResult {
  const {
    scopeLabel,
    treeOid,
    auditState,
    discoveryPass,
    confirmationCheckedFiles = [],
    confirmationCheckedSymbols = [],
    waivers,
    durationMs = 0,
  } = input;

  const checkedFiles = new Set<string>();
  const checkedSymbols = new Set<string>();
  const shardSummaries: Stage5AuditShardEvidence[] = [];

  for (const shard of auditState.shards) {
    const st = auditState.shardStates.get(shard.id);
    if (!st?.lastPassed) {
      throw new Error(`Cannot certify unaudited Stage 5 shard "${shard.id}"`);
    }
    for (const f of st.lastCheckedFiles) checkedFiles.add(f);
    for (const s of st.lastCheckedSymbols) checkedSymbols.add(s);
    shardSummaries.push(
      makeShardEvidence(shard, {
        skippedClean: st.lastAuditedTree !== treeOid,
        discoveryPass: st.discoveryPassesRun,
        passed: true,
        findingCount: 0,
        durationMs: 0,
      }),
    );
  }
  for (const f of confirmationCheckedFiles) checkedFiles.add(f);
  for (const s of confirmationCheckedSymbols) checkedSymbols.add(s);

  return enforcePositiveEvidence(
    {
      gateName: `${scopeLabel}-cross-unit-audit`,
      tier: 3,
      passed: true,
      treeOid,
      durationMs,
      findings: [],
      evidence: {
        gateKind: 'semantic-audit',
        status: 'passed',
        checkedFiles: [...checkedFiles],
        checkedSymbols: [...checkedSymbols],
        discoveryPass,
        shards: shardSummaries,
      },
    },
    { expectedTreeOid: treeOid, gateKind: 'semantic-audit', waivers },
  );
}
