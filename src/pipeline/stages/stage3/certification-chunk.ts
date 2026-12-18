import type { ApiChangeRequest } from '../../../agents/index.js';
import type { EvidenceClass, GateFinding, GateResult } from '../../../spec/index.js';
import { buildDiagnosticPack } from '../../../verification/index.js';
import type { WorktreeLease } from '../../../workspace/index.js';
import {
  evolveResolverEdit,
  resolveUnitEdit,
  type UnitGateRuntime,
} from './certification-deterministic.js';

const MAX_UNIT_AUDIT_DET_REPAIR_ATTEMPTS = 2;

export type ChunkResolutionOutcome =
  | {
      readonly status: 'rebased';
      readonly treeOid: string;
      readonly detResults?: readonly GateResult[];
      readonly evidenceClass?: EvidenceClass;
    }
  | { readonly status: 'skipped' }
  | { readonly status: 'api-pending'; readonly request: ApiChangeRequest; readonly candidateTree?: string; readonly paths: readonly string[] }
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
  baseTreeOid: string,
  isolatedLease?: WorktreeLease,
  allowConstraintRetry = true,
): Promise<ChunkResolutionOutcome> {
  const {
    ctx, unit, ensureLease, releaseLease, acquireOrYieldSlot, schedulePriorities, runDeterministicGates,
  } = runtime;
  const policyEngine = ctx.migrationPolicy;
  const isolated = isolatedLease !== undefined;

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
  const result = await resolveUnitEdit(runtime, chunkLease, baseTreeOid, allowedPaths, {
    subjectTree: baseTreeOid, isolated,
    label: `Unit audit resolver: ${unit.id}${chunkLabel}`,
    meta: { round, phase: 'audit' },
    diagnosticPack: {
      attempt: round,
      reason: `Resolve frozen Unit Gate audit queue F_0 for unit "${unit.id}"${chunkLabel}`,
      findings: chunkFindings,
    },
  });
  if (result.skipped) return { status: 'skipped' };

  const { output, changed, resolved } = result;
  let finalized = result.edit;
  const landed = (): ChunkResolutionOutcome => ({
    status: 'landed',
    treeOid: finalized.treeOid,
    changedPaths: finalized.diffs.map(d => d.path),
    resolvedIds: (!resolved.ok || output.apiChangeRequest) && output.resolvedFindingIds.length
      ? output.resolvedFindingIds : chunkFindings.map(f => f.id),
  });
  if (output.apiChangeRequest) {
    if (result.disposition === 'defer-api') {
      return {
        status: 'api-pending',
        request: output.apiChangeRequest,
        paths: allowedPaths,
        ...(changed ? { candidateTree: finalized.treeOid } : {}),
      };
    }
    const evo = await evolveResolverEdit(
      runtime, output.apiChangeRequest, round, `audit resolver${chunkLabel}`, changed ? finalized.treeOid : undefined,
    );
    if (evo.rebasedTreeOid) {
      if (evo.overlay) {
        const rebasedDet = await runDeterministicGates(evo.lease, evo.overlay);
        if (rebasedDet.passed) {
          ctx.logger.info(
            `Unit "${unit.id}" audit resolver${chunkLabel} preserved and rebased ${finalized.diffs.length} compiling scoped edit(s) onto evolved upstream`,
          );
          return {
            status: 'rebased',
            treeOid: evo.overlay,
            detResults: rebasedDet.results,
            evidenceClass: rebasedDet.evidenceClass,
          };
        }
        ctx.logger.info(
          `Unit "${unit.id}" audit resolver${chunkLabel} partial edits did not pass deterministic gates after rebase onto evolved upstream; continuing from clean rebased tree`,
        );
        await ctx.gitRepo.materializeTreeToDir(evo.rebasedTreeOid, evo.lease.path);
      }
      return { status: 'rebased', treeOid: evo.rebasedTreeOid };
    }

    if (evo.recheck?.passed) {
      ctx.logger.info(
        `Unit "${unit.id}" audit resolver${chunkLabel} apiChangeRequest rejected, but ${finalized.diffs.length} valid compiling scoped edit(s) passed deterministic gates — preserving edits`,
      );
      return landed();
    }

    const resetLease = await getLease(runtime.activeTreeOid);
    await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, resetLease.path);
    if (allowConstraintRetry) {
      ctx.logger.info(
        `Unit "${unit.id}" retrying audit resolver chunk${chunkLabel} once with API Evolution Constraints injected`,
      );
      return resolveAuditFindingChunk(runtime, chunkFindings, round, chunkLabel, runtime.activeTreeOid, undefined, false);
    }
    return { status: 'skipped' };
  }

  if (finalized.violation) return { status: 'skipped' };

  let recheckDet = await runDeterministicGates(chunkLease, finalized.treeOid);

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
    const repair = await resolveUnitEdit(runtime, repairLease, baseTreeOid, allowedPaths, {
      subjectTree: finalized.treeOid, isolated,
      label: `Unit audit deterministic repair: ${unit.id}${chunkLabel}`,
      meta: { round, repairAttempt, phase: 'audit-det-repair' },
      diagnosticPack: {
        attempt: repairAttempt,
        reason: `Fix deterministic build/test/lint failure after Unit Gate audit resolution for "${unit.id}"${chunkLabel}`,
        commandOutput: failPack.commandOutput ?? failPack.summary,
        findings: failPack.findings,
      },
    });
    if (repair.skipped || repair.edit.violation) continue;
    finalized = repair.edit;
    recheckDet = await runDeterministicGates(repairLease, finalized.treeOid);
  }

  if (!recheckDet.passed) {
    ctx.logger.warn(
      `Unit "${unit.id}" rolling back audit resolver chunk${chunkLabel} after deterministic repair failed`,
    );
    const rollbackLease = await getLease(runtime.activeTreeOid);
    await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, rollbackLease.path);
    return { status: 'skipped' };
  }

  return landed();
}
