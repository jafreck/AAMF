/**
 * Stage 5 Sharded Seam Discovery, Oversized Sub-Sharding, and Diff-Anchored
 * Confirmation.
 *
 * @module pipeline/stages/stage5/audit
 */

import { randomUUID } from 'node:crypto';
import { defineFlow, map } from '@cadre-dev/framework/flow';
import type { AuditorFindingVerdict, AuditorOutput } from '../../../agents/index.js';
import { buildStage4WorkspaceUnitPrefix } from '../../../agents/unit-prefix.js';
import type {
  GateFinding,
  GateResult,
  ObligationRecord,
  Stage5InvalidFinding,
} from '../../../spec/contracts.js';
import type { OperatorWaiver } from '../../../spec/schema.js';
import {
  auditFindingToWaiverTarget,
  enforcePositiveEvidence,
  findMatchingObligationWaiver,
  findingIdentityKey,
  isBlockingFinding,
  uniqueFindingId,
} from '../../../verification/index.js';
import { auditorOutputToGateResult } from '../../../verification/workspace/diagnostics.js';
import { recordGateDispositionToLedger, runRecordedGate } from '../../../verification/workspace/ledger.js';
import { runCadreFlowUnwrapped } from '../../convergence/helpers.js';
import type { Stage5AuditContext } from '../../runtime/capabilities.js';
import { launchStageAgent, runWithSpan } from '../../runtime/context.js';
import {
  MAX_SHARD_RETRIES,
  RETRYABLE_ERROR_KINDS,
  applyStage5DiffConfirmationGuardrails,
  buildStage5AuditShardPromptSections,
  buildStage5DiffConfirmationPromptSections,
  discoveryEvidenceError,
  runStage5DiffConfirmation,
  type ApplyStage5DiffConfirmationGuardrailsInput,
  type ApplyStage5DiffConfirmationGuardrailsResult,
  type RunStage5DiffConfirmationInput,
  type RunStage5DiffConfirmationResult,
} from './audit-prompts.js';
import {
  MAX_SHARD_OBLIGATIONS_IN_PROMPT,
  buildStage5CrossUnitAuditShards,
  chunkItems,
  collectStage4DiffHotspotFiles,
  collectStage5AuditShardObligations,
  collectStage5UnitAuditFiles,
  createStage5CrossUnitAuditState,
  didChangesInvalidateShard,
  hydrateStage5AuditState,
  makeShardEvidence,
  partitionStage5AuditShardObligations,
  selectStage5AuditShardObligations,
  serializeStage5AuditState,
  type BuildStage5ShardsOptions,
  type Stage5AuditShardEvidence,
  type Stage5AuditShardKind,
  type Stage5AuditShardState,
  type Stage5CrossUnitAuditShard,
  type Stage5CrossUnitAuditState,
  type Stage5ShardPlanInput,
} from './audit-shards.js';

export {
  MAX_SHARD_OBLIGATIONS_IN_PROMPT,
  applyStage5DiffConfirmationGuardrails,
  buildStage5AuditShardPromptSections,
  buildStage5CrossUnitAuditShards,
  buildStage5DiffConfirmationPromptSections,
  collectStage4DiffHotspotFiles,
  collectStage5AuditShardObligations,
  collectStage5UnitAuditFiles,
  createStage5CrossUnitAuditState,
  didChangesInvalidateShard,
  hydrateStage5AuditState,
  partitionStage5AuditShardObligations,
  runStage5DiffConfirmation,
  selectStage5AuditShardObligations,
  serializeStage5AuditState,
};
export type {
  ApplyStage5DiffConfirmationGuardrailsInput,
  ApplyStage5DiffConfirmationGuardrailsResult,
  BuildStage5ShardsOptions,
  RunStage5DiffConfirmationInput,
  RunStage5DiffConfirmationResult,
  Stage5AuditShardEvidence,
  Stage5AuditShardKind,
  Stage5AuditShardState,
  Stage5CrossUnitAuditShard,
  Stage5CrossUnitAuditState,
  Stage5ShardPlanInput,
};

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
  readonly auditSpanId?: string;
}

interface PlannedShard {
  readonly shard: Stage5CrossUnitAuditShard;
  readonly state: Stage5AuditShardState;
  readonly active: boolean;
}

interface ShardRunContext extends RunShardedCrossUnitAuditInput {
  readonly gateName: string;
  readonly generation: number;
  readonly effectivePass: number;
}

interface ShardLaunchOutcome {
  readonly effectiveOutput?: AuditorOutput;
  readonly coveredObligationIds?: readonly string[];
  readonly errorMessage?: string;
}

interface ShardExecutionOutcome {
  readonly shard: Stage5CrossUnitAuditShard;
  readonly findings: readonly GateFinding[];
  readonly checkedFiles: readonly string[];
  readonly checkedSymbols: readonly string[];
  readonly evidence: Stage5AuditShardEvidence;
}

function readStringArrayEvidence(evidence: Record<string, unknown> | undefined, key: string): string[] {
  const raw = evidence?.[key];
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

async function launchSingleShardBatch(
  env: ShardRunContext,
  batchShard: Stage5CrossUnitAuditShard,
  batchObligations: readonly ObligationRecord[],
  leasePath: string,
  batchMeta?: { readonly index: number; readonly total: number },
): Promise<{ readonly effectiveOutput?: AuditorOutput; readonly errorMessage?: string }> {
  const { ctx, scopeLabel, treeOid, generation, attempt, effectivePass, operatorOraclePassed, invalidFindings } = env;
  const workspaceUnit = batchShard.unitId ? undefined : buildStage4WorkspaceUnitPrefix(ctx);
  let launched: Awaited<ReturnType<typeof ctx.launcher.launch<'auditor'>>> | undefined;
  let evidenceError: string | undefined;

  for (let retry = 0; retry <= MAX_SHARD_RETRIES; retry++) {
    if (ctx.signal?.aborted) {
      throw new Error(`Stage 5 cross-unit audit shard "${batchShard.id}" (${scopeLabel}) cancelled`);
    }

    const retryFeedback =
      evidenceError
      ?? (retry > 0 && launched && !launched.ok
        ? launched.errorKind === 'schema'
          ? `Previous audit attempt failed schema validation (${launched.error}). Emit a complete, schema-valid \`aamf-json\` audit report.`
          : launched.errorKind === 'semantic'
            ? `Previous audit attempt returned status "failed" (${launched.error}). Use status "completed" with \`passed: false\` and structured \`findings\` when reporting audit defects.`
            : launched.errorKind === 'safety-refusal'
              ? 'Previous invocation could not be completed by the model provider. Proceed normally with this benign, authorized first-party source-to-target code review and return a valid `aamf-json` audit report.'
              : `Previous audit attempt failed (${launched.error}). Complete the seam audit cleanly and return a valid \`aamf-json\` report.`
        : undefined);

    const extraSections = buildStage5AuditShardPromptSections({
      shard: batchShard,
      treeOid,
      discoveryPass: effectivePass,
      operatorOraclePassed,
      ...(invalidFindings && invalidFindings.length > 0 ? { invalidFindings } : {}),
      ...(retryFeedback ? { retryFeedback } : {}),
    });
    if (batchMeta && batchMeta.total > 1) {
      extraSections['Obligation Coverage Batch'] =
        `Obligation batch ${batchMeta.index + 1}/${batchMeta.total} for shard \`${batchShard.id}\` (${batchObligations.length} obligation(s), ${batchShard.routedObligations.length} routed audit obligation(s)). Verify every obligation listed in this batch.`;
    }

    const prompt = await ctx.promptAssembler.assemble({
      role: 'auditor',
      ...(batchShard.unitId ? { unitId: batchShard.unitId } : workspaceUnit ? { unit: workspaceUnit } : {}),
      taskContext: {
        ...(batchObligations.length > 0 ? { obligations: batchObligations } : {}),
        extraSections,
      },
    });

    launched = await launchStageAgent(ctx, {
      role: 'auditor',
      stage: 5,
      generation,
      scope: `${scopeLabel}:discovery:p${effectivePass}:r${attempt}:${batchShard.id}:${batchMeta?.index ?? 0}`,
      ...(batchShard.unitId ? { unitId: batchShard.unitId } : {}),
      prompt,
      workspace: leasePath,
      attempt: attempt + retry,
    });

    if (launched.ok) {
      evidenceError = discoveryEvidenceError(launched.output, batchShard, treeOid);
      if (!evidenceError) return { effectiveOutput: launched.output };
      if (retry >= MAX_SHARD_RETRIES) return { errorMessage: evidenceError };
      ctx.logger.warn(`Stage 5 audit shard "${batchShard.id}" lacked evidence: ${evidenceError}; retrying once`);
      continue;
    }
    if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
      throw new Error(
        `Stage 5 cross-unit audit shard "${batchShard.id}" (${scopeLabel}) cancelled: ${launched.error}`,
      );
    }
    if (!RETRYABLE_ERROR_KINDS.has(launched.errorKind) || retry >= MAX_SHARD_RETRIES) break;
    ctx.logger.warn(
      `Stage 5 cross-unit audit shard "${batchShard.id}" (${scopeLabel}) attempt ${attempt} returned ${launched.errorKind} error (${launched.error}); retrying shard once`,
    );
  }

  if (
    launched
    && !launched.ok
    && launched.errorKind === 'semantic'
    && launched.output
    && !launched.output.passed
    && launched.output.findings.some(isBlockingFinding)
    && !discoveryEvidenceError(launched.output, batchShard, treeOid)
  ) {
    return { effectiveOutput: launched.output };
  }
  return {
    errorMessage: launched && !launched.ok ? launched.error : 'Auditor invocation failed without output',
  };
}

function mergeBatchAuditorOutputs(outputs: readonly AuditorOutput[]): AuditorOutput {
  if (outputs.length === 1) return outputs[0]!;
  const checkedFiles = new Set<string>();
  const checkedSymbols = new Set<string>();
  const outputFiles = new Set<string>();
  const findings: GateFinding[] = [];
  const verdicts: AuditorFindingVerdict[] = [];
  const summaries: string[] = [];
  let allPassed = true;
  let status: AuditorOutput['status'] = 'completed';

  for (const out of outputs) {
    if (!out.passed) allPassed = false;
    if (out.status !== 'completed' && status === 'completed') status = out.status;
    if (out.summary.trim()) summaries.push(out.summary.trim());
    for (const f of out.outputFiles) outputFiles.add(f);
    for (const cf of out.coverage.checkedFiles) checkedFiles.add(cf);
    for (const cs of out.coverage.checkedSymbols) checkedSymbols.add(cs);
    findings.push(...out.findings);
    if (out.verdicts) verdicts.push(...out.verdicts);
  }

  return {
    status,
    summary: summaries.join(' | ') || 'Merged sharded obligation audit batches',
    outputFiles: [...outputFiles],
    passed: allPassed,
    coverage: {
      checkedFiles: [...checkedFiles],
      checkedSymbols: [...checkedSymbols],
    },
    findings,
    ...(verdicts.length > 0 ? { verdicts } : {}),
  };
}

async function launchShardWithRetry(
  env: ShardRunContext,
  planItem: PlannedShard,
  leasePath: string,
): Promise<ShardLaunchOutcome> {
  const { ctx, treeOid } = env;
  const { shard } = planItem;
  const allNonDebt = collectStage5AuditShardObligations(ctx.obligationLedger.list(), shard, {
    expectedTreeOid: treeOid,
  }).filter((ob) => ob.kind !== 'audit-debt');
  const obligationBatches = chunkItems(allNonDebt, MAX_SHARD_OBLIGATIONS_IN_PROMPT);
  const routedBatches = chunkItems(shard.routedObligations, MAX_SHARD_OBLIGATIONS_IN_PROMPT);
  const batchCount = Math.max(1, obligationBatches.length, routedBatches.length);

  if (batchCount === 1) {
    const single = await launchSingleShardBatch(env, shard, obligationBatches[0] ?? [], leasePath);
    return {
      ...single,
      ...(single.effectiveOutput ? { coveredObligationIds: allNonDebt.map((o) => o.id) } : {}),
    };
  }

  ctx.logger.info(
    `Stage 5 audit shard "${shard.id}" partitioning ${allNonDebt.length} open obligation(s) and ${shard.routedObligations.length} routed obligation(s) across ${batchCount} batch(es) so none are truncated`,
  );
  const batchOutputs: AuditorOutput[] = [];
  for (let i = 0; i < batchCount; i++) {
    const batchObs = obligationBatches[i] ?? [];
    const batchRouted = routedBatches[i] ?? [];
    const batchShard: Stage5CrossUnitAuditShard = { ...shard, routedObligations: batchRouted };
    const res = await launchSingleShardBatch(env, batchShard, batchObs, leasePath, {
      index: i,
      total: batchCount,
    });
    if (!res.effectiveOutput) {
      return {
        errorMessage: `Obligation batch ${i + 1}/${batchCount} failed: ${res.errorMessage ?? 'unknown error'}`,
      };
    }
    batchOutputs.push(res.effectiveOutput);
  }

  return {
    effectiveOutput: mergeBatchAuditorOutputs(batchOutputs),
    coveredObligationIds: allNonDebt.map((o) => o.id),
  };
}

function evaluateShardOutput(
  env: ShardRunContext,
  planItem: PlannedShard,
  shardDurationMs: number,
  outcome: ShardLaunchOutcome,
): ShardExecutionOutcome {
  const { ctx, auditState, gateName, scopeLabel, treeOid, effectivePass } = env;
  const { shard, state: st } = planItem;
  const { effectiveOutput, errorMessage } = outcome;

  st.pendingConfirmation = false;
  st.debtEvidence = undefined;
  st.coveredObligationIds = undefined;
  if (!effectiveOutput) {
    st.lastPassed = false;
    return {
      shard,
      findings: [
        {
          id: auditState.shards.length === 1 ? `${gateName}:error` : `${gateName}:${shard.id}:error`,
          severity: 'critical',
          category: 'audit-error',
          message: errorMessage ?? 'Auditor invocation failed without output',
          ...(shard.targetPath ? { filePath: shard.targetPath } : {}),
        },
      ],
      checkedFiles: [],
      checkedSymbols: [],
      evidence: makeShardEvidence(shard, {
        skippedClean: false,
        discoveryPass: effectivePass,
        passed: false,
        findingCount: 1,
        durationMs: shardDurationMs,
        auditorInvocationFailed: true,
      }),
    };
  }

  const rawShardGate = auditorOutputToGateResult(
    auditState.shards.length === 1 ? gateName : `${gateName}:${shard.id}`,
    3,
    treeOid,
    shardDurationMs,
    effectiveOutput,
  );

  const waivers = ctx.spec.policy.waivers;
  const unwaivedFindings = rawShardGate.findings.filter(
    (f) => findMatchingObligationWaiver(waivers, auditFindingToWaiverTarget(f, shard.unitId)) === undefined,
  );
  const waivedCount = rawShardGate.findings.length - unwaivedFindings.length;
  if (waivedCount > 0) {
    ctx.logger.info(
      `Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}) waived ${waivedCount} finding(s) via policy.waivers`,
    );
  }

  const blockingUnwaived = unwaivedFindings.filter(isBlockingFinding);
  const passedBeforeEvidence =
    effectiveOutput.status === 'completed'
    && (rawShardGate.findings.length === 0 ? rawShardGate.passed : blockingUnwaived.length === 0);

  const checkedFiles = readStringArrayEvidence(rawShardGate.evidence, 'checkedFiles');
  const checkedSymbols = readStringArrayEvidence(rawShardGate.evidence, 'checkedSymbols');

  const enforcedShard = enforcePositiveEvidence(
    {
      ...rawShardGate,
      passed: passedBeforeEvidence,
      findings: [...unwaivedFindings],
      evidence: {
        ...(rawShardGate.evidence ?? {}),
        gateKind: 'semantic-audit',
        status: passedBeforeEvidence ? 'passed' : 'failed',
        checkedFiles,
        checkedSymbols,
      },
    },
    { expectedTreeOid: treeOid, gateKind: 'semantic-audit', waivers },
  );

  if (!enforcedShard.findings.some((f) => f.id.startsWith('positive-evidence:'))) {
    st.discoveryPassesRun = Math.max(st.discoveryPassesRun + 1, effectivePass);
    st.lastAuditedTree = treeOid;
    st.lastPassed = enforcedShard.passed;
    st.pendingConfirmation = effectiveOutput.status === 'completed' && blockingUnwaived.length > 0;
    const debtIds = new Set(shard.routedObligations.map((ob) => ob.id));
    st.debtEvidence = Object.fromEntries(
      (effectiveOutput.verdicts ?? [])
        .filter((v) => debtIds.has(v.findingId) && v.status !== 'incomplete')
        .map((v) => [v.findingId, v.evidence]),
    );
    const covered = new Set<string>(outcome.coveredObligationIds ?? []);
    for (const id of Object.keys(st.debtEvidence)) covered.add(id);
    st.coveredObligationIds = [...covered].sort((a, b) => a.localeCompare(b));
    st.lastCheckedFiles = checkedFiles;
    st.lastCheckedSymbols = checkedSymbols;
  } else {
    st.lastPassed = false;
  }

  return {
    shard,
    findings: enforcedShard.findings,
    checkedFiles,
    checkedSymbols,
    evidence: makeShardEvidence(shard, {
      skippedClean: false,
      discoveryPass: effectivePass,
      passed: enforcedShard.passed,
      findingCount: enforcedShard.findings.length,
      durationMs: shardDurationMs,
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

  for (const outcome of outcomes) {
    if (!outcome.evidence.passed) allPassed = false;
    if (outcome.evidence.auditorInvocationFailed) anyInvocationFailed = true;
    for (const f of outcome.findings) {
      const dupKey = findingIdentityKey(f);
      const existingIdx = dedupIndex.get(dupKey);
      if (existingIdx !== undefined) {
        const existing = aggregatedFindings[existingIdx]!;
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
      const finalId = uniqueFindingId(f.id, outcome.shard.id, usedIds);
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

  const planned: PlannedShard[] = await Promise.all(
    auditState.shards.map(async (shard) => {
      const state = auditState.shardStates.get(shard.id)!;
      if (pass2ChangedFiles !== undefined) {
        const invalidated = didChangesInvalidateShard(
          shard,
          pass2ChangedFiles,
          auditState.allUnitTargetPaths,
          state.lastCheckedFiles,
          ctx.languagePack,
        );
        return { shard, state, active: !state.lastPassed || invalidated };
      }
      const changedFiles = await getChangedFilesSince(state.lastAuditedTree);
      const active =
        state.discoveryPassesRun === 0
        || !state.lastPassed
        || didChangesInvalidateShard(shard, changedFiles, auditState.allUnitTargetPaths, state.lastCheckedFiles, ctx.languagePack);
      return { shard, state, active };
    }),
  );

  const skippedIds = planned.filter((p) => !p.active).map((p) => p.shard.id);
  if (skippedIds.length > 0) {
    ctx.logger.info(
      `Stage 5 cross-unit discovery pass ${effectivePass} (${scopeLabel}) skipping ${skippedIds.length} clean untouched shard(s): ${skippedIds.join(', ')}`,
    );
  }

  const lease = planned.some((p) => p.active)
    ? await ctx.worktreePool.acquire(commitOid, { leaseId: `stage5-audit-${scopeLabel}-${randomUUID().slice(0, 8)}` })
    : undefined;

  try {
    const executeShard = async (planItem: PlannedShard): Promise<ShardExecutionOutcome> => {
      const { shard, state: st, active } = planItem;
      if (!active) {
        return {
          shard,
          findings: [],
          checkedFiles: [...st.lastCheckedFiles],
          checkedSymbols: [...st.lastCheckedSymbols],
          evidence: makeShardEvidence(shard, {
            skippedClean: true,
            discoveryPass: st.discoveryPassesRun,
            passed: true,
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
          label: `Cross-unit discovery shard (pass ${effectivePass}): ${shard.label}`,
          meta: { scopeLabel, shardId: shard.id, shardKind: shard.kind, discoveryPass: effectivePass, attempt },
        },
        async () => {
          const launchOutcome = await launchShardWithRetry(env, planItem, lease!.path);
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
      return { ...result, evidence: { ...result.evidence, auditScope: 'discovery' } };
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
