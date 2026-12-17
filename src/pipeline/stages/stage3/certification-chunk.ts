import { join } from 'node:path';
import { UnitRepairEngine } from '../../units/repair.js';
import type { ApiChangeRequest } from '../../../agents/index.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import type { GateFinding } from '../../../spec/index.js';
import { buildDiagnosticPack, recordGateResultsToLedger } from '../../../verification/index.js';
import type { WorktreeLease } from '../../../workspace/index.js';
import {
  buildApiEvolutionConstraintSection,
  type UnitGateRuntime,
} from './certification-deterministic.js';

const MAX_UNIT_AUDIT_DET_REPAIR_ATTEMPTS = 2;

export type ChunkResolutionOutcome =
  | { readonly status: 'skipped' }
  | {
      readonly status: 'api-pending';
      readonly request: ApiChangeRequest;
      readonly candidateTree?: string;
      readonly paths: readonly string[];
      readonly resolvedIds: readonly string[];
    }
  | {
      readonly status: 'landed';
      readonly treeOid: string;
      readonly changedPaths: readonly string[];
      readonly resolvedIds: readonly string[];
    };

export async function resolveAuditFindingChunk(
  runtime: UnitGateRuntime,
  chunkFindings: readonly GateFinding[],
  round: number,
  chunkLabel: string,
  isolated = false,
  baseTreeOid = runtime.activeTreeOid,
  isolatedLease?: WorktreeLease,
): Promise<ChunkResolutionOutcome> {
  const {
    ctx, unit, generation, wiringOptions, ensureLease, releaseLease, acquireOrYieldSlot,
    schedulePriorities, apiEvolutionNotes, runDeterministicGates,
  } = runtime;
  const policyEngine = getMigrationPolicy(ctx);

  if (!isolated) {
    await acquireOrYieldSlot(
      schedulePriorities.getUnitGatePriority(unit.id, `audit-resolver:${round}:${chunkLabel}`),
      releaseLease,
    );
  }
  const getLease = (treeOid: string): Promise<WorktreeLease> =>
    isolatedLease ? Promise.resolve(isolatedLease) : ensureLease(treeOid);
  const chunkLease = await getLease(baseTreeOid);
  await ctx.gitRepo.materializeTreeToDir(baseTreeOid, chunkLease.path);

  const paths = [...new Set(chunkFindings.flatMap((finding) =>
    finding.repairPaths?.length ? finding.repairPaths : finding.filePath ? [finding.filePath] : [],
  ))];
  const allowedPaths = policyEngine.unit.repairPaths(unit, paths);
  const resolverPrompt = await ctx.promptAssembler.assemble({
    role: 'resolver',
    unitId: unit.id,
    taskContext: {
      targetFiles: allowedPaths,
      ...buildApiEvolutionConstraintSection(apiEvolutionNotes),
    },
    diagnosticPack: {
      attempt: round,
      reason: `Resolve frozen Unit Gate audit queue F_0 for unit "${unit.id}"${chunkLabel}`,
      findings: chunkFindings,
    },
  });
  const resolved = await new UnitRepairEngine(ctx).launch({
    unitId: unit.id,
    generation,
    prompt: resolverPrompt,
    worktreePath: chunkLease.path,
    cacheDir: chunkLease.cacheDir,
    env: chunkLease.env,
    attempt: round,
    label: `Unit audit resolver: ${unit.id}${chunkLabel}`,
    meta: { round, phase: 'audit' },
    ...(isolated ? { writablePaths: allowedPaths.map((path) => join(chunkLease.path, path)) } : {}),
  });

  const disposition = policyEngine.repair.disposition({ ...resolved, cancelled: ctx.signal?.aborted, mode: 'audit', isolated });
  if (disposition === 'cancelled') {
    throw new Error(`Unit "${unit.id}" audit resolver cancelled: ${resolved.ok ? 'cancelled' : resolved.error}`);
  }
  const isPartial =
    !resolved.ok
    && resolved.errorKind === 'semantic'
    && resolved.output !== undefined
    && resolved.output.resolvedFindingIds.length > 0;
  if (disposition === 'skip') {
    await ctx.gitRepo.materializeTreeToDir(baseTreeOid, chunkLease.path);
    return { status: 'skipped' };
  }

  const resolverOut = resolved.ok ? resolved.output : resolved.output!;
  let finalized = await new UnitRepairEngine(ctx).finalize({
    unit,
    worktreePath: chunkLease.path,
    baseTreeOid,
    allowedPaths,
    wiringDelta: resolverOut.wiringDelta,
    wiringOptions,
  });

  if (resolverOut.apiChangeRequest) {
    // Audit API requests are recorded in the audit ledger before dispatch by the remediation round.
    await ctx.gitRepo.materializeTreeToDir(baseTreeOid, chunkLease.path);
    return {
      status: 'api-pending',
      request: resolverOut.apiChangeRequest,
      paths: allowedPaths,
      resolvedIds: resolverOut.resolvedFindingIds.length > 0 ? resolverOut.resolvedFindingIds : chunkFindings.map((f) => f.id),
      ...(finalized.violation === undefined && finalized.treeOid !== baseTreeOid ? { candidateTree: finalized.treeOid } : {}),
    };
  }

  if (finalized.violation) {
    await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, chunkLease.path);
    return { status: 'skipped' };
  }

  let recheckDet = await runDeterministicGates(
    chunkLease.path, finalized.treeOid, chunkLease.env, chunkLease.cacheDir,
  );
  recordGateResultsToLedger(ctx, generation, 'unit', unit.id, recheckDet.results);

  for (
    let repairAttempt = 1;
    !recheckDet.passed && repairAttempt <= MAX_UNIT_AUDIT_DET_REPAIR_ATTEMPTS;
    repairAttempt++
  ) {
    if (!isolated) {
      await acquireOrYieldSlot(
        schedulePriorities.getUnitGatePriority(unit.id, `audit-det-repair:${round}:${repairAttempt}`),
        releaseLease,
      );
    }
    const repairLease = await getLease(finalized.treeOid);
    if (isolated) await ctx.gitRepo.materializeTreeToDir(finalized.treeOid, repairLease.path);
    const failPack = buildDiagnosticPack(recheckDet.failedResults);
    ctx.logger.warn(
      `Unit "${unit.id}" audit resolver edit${chunkLabel} failed deterministic recheck (${failPack.summary}); running localized deterministic repair ${repairAttempt}/${MAX_UNIT_AUDIT_DET_REPAIR_ATTEMPTS} on candidate tree`,
    );
    const repairPrompt = await ctx.promptAssembler.assemble({
      role: 'resolver',
      unitId: unit.id,
      taskContext: {
        targetFiles: [unit.targetPath],
        extraSections: {
          'Preserve Semantic Fixes':
            'Your semantic audit fixes are already materialized in this worktree. Keep all semantic fixes intact and make ONLY the minimal edits needed to fix the deterministic build/test/lint errors below. Do NOT emit `apiChangeRequest`.',
        },
      },
      diagnosticPack: {
        attempt: repairAttempt,
        reason: `Fix deterministic build/test/lint failure after Unit Gate audit resolution for "${unit.id}"${chunkLabel}`,
        commandOutput: failPack.commandOutput ?? failPack.summary,
        findings: failPack.findings,
      },
    });
    const repaired = await new UnitRepairEngine(ctx).launch({
      unitId: unit.id,
      generation,
      prompt: repairPrompt,
      worktreePath: repairLease.path,
      cacheDir: repairLease.cacheDir,
      env: repairLease.env,
      attempt: round + repairAttempt,
      label: `Unit audit deterministic repair: ${unit.id}${chunkLabel}`,
      meta: { round, repairAttempt, phase: 'audit-det-repair' },
      ...(isolated ? { writablePaths: allowedPaths.map((path) => join(repairLease.path, path)) } : {}),
    });
    const repairDisp = policyEngine.repair.disposition({ ...repaired, cancelled: ctx.signal?.aborted, mode: 'bounded' });
    if (repairDisp === 'cancelled') {
      throw new Error(`Unit "${unit.id}" deterministic repair cancelled: ${repaired.ok ? 'cancelled' : repaired.error}`);
    }
    if (repairDisp !== 'candidate') {
      await ctx.gitRepo.materializeTreeToDir(finalized.treeOid, repairLease.path);
      continue;
    }
    const repairOut = repaired.ok ? repaired.output : repaired.output!;
    const repairedFinalized = await new UnitRepairEngine(ctx).finalize({
      unit,
      worktreePath: repairLease.path,
      baseTreeOid,
      allowedPaths,
      wiringDelta: repairOut.wiringDelta,
      wiringOptions,
    });
    if (repairedFinalized.violation) {
      await ctx.gitRepo.materializeTreeToDir(finalized.treeOid, repairLease.path);
      continue;
    }
    finalized = repairedFinalized;
    recheckDet = await runDeterministicGates(
      repairLease.path, finalized.treeOid, repairLease.env, repairLease.cacheDir,
    );
    recordGateResultsToLedger(ctx, generation, 'unit', unit.id, recheckDet.results);
  }

  if (!recheckDet.passed) {
    ctx.logger.warn(
      `Unit "${unit.id}" rolling back audit resolver chunk${chunkLabel} after deterministic repair failed`,
    );
    const rollbackLease = await getLease(runtime.activeTreeOid);
    await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, rollbackLease.path);
    return { status: 'skipped' };
  }

  return {
    status: 'landed',
    treeOid: finalized.treeOid,
    changedPaths: finalized.diffs.map((d) => d.path),
    resolvedIds: isPartial ? resolverOut.resolvedFindingIds : chunkFindings.map((f) => f.id),
  };
}
